# Tensor TUI — Auth & Sessions Integration

Integration reference for authentication, stored auth sessions, plan billing, and conversation sessions in `basecodeTUI`.

This document describes the **code as it exists in this folder**, not the older repository-level `docs/auth-integration.md` contract. Where the two disagree, this document reflects what the TUI actually sends and stores.

- Scope: `basecodeTUI` only
- Verified against: `tensor-cli` 0.2.2-beta, 2026-11-03
- Verification: `bun run typecheck` passes. There are no automated tests for auth, billing, or conversation-session code.

---

## 1. Short version

There are **two different things called “session”** in this app:

| Term | Meaning | Lifetime | Stored where |
| --- | --- | --- | --- |
| **Auth session** | Cencori/Tensor access token, refresh token, user profile | Until sign-out or refresh failure | `~/.basecode/auth-session.json` |
| **Conversation session** | The chat transcript and turn state | Current process only | React state in `ModelProvider` |

The auth session is used for exactly three things:

1. Bearer credentials for Tensor’s inference bridge.
2. Bearer credentials for per-turn plan billing.
3. UI state (`signed-in` / `signed-out`) and greetings.

A conversation session is **never persisted**. `/new`, `/clear`, or exiting the process loses it. There is no resume, export, or thread-sync integration in this folder.

---

## 2. Configuration

### 2.1 Environment variables

| Variable | Default | Read by | Purpose |
| --- | --- | --- | --- |
| `CENCORI_WEB_URL` | `https://cencori.com` | `auth/session.ts`, `auth/billing.ts`, `server/inference.ts` | Web origin every other default is derived from |
| `CENCORI_AUTH_API_URL` | `${CENCORI_WEB_URL}/api/basecode/auth` | `auth/session.ts` | Token exchange, refresh, logout |
| `CENCORI_AUTH_PORTAL_URL` | `${CENCORI_WEB_URL}/basecode/sign-in` | `auth/session.ts` | Browser sign-in page |
| `CENCORI_INFERENCE_URL` | `${CENCORI_WEB_URL}/api/tensor/inference/v1` | `server/inference.ts` | Tensor inference bridge |
| `CENCORI_TENSOR_BILLING_TURN_URL` | `${CENCORI_WEB_URL}/api/tensor/billing/turn` | `auth/billing.ts` | Per-turn plan metering |
| `CENCORI_TENSOR_BILLING_URL` | `${CENCORI_WEB_URL}/api/tensor/billing` | `auth/billing.ts` | Account plan + usage snapshot for `/usage` |
| `CENCORI_BASECODE_BILLING_TURN_URL` | — | `auth/billing.ts` | Deprecated fallback for the billing route |
| `TENSOR_DEV` + `CENCORI_API_KEY` | unset | `server/inference.ts` | Opt-in development mode: skip sign-in and plan quota |
| `CENCORI_BASE_URL` | `https://api.cencori.com/v1` | `server/inference.ts` | Gateway catalog URL in development mode |
| `ACTIVE_MODEL` | `ACTIVE_AGENT.json` | `providers/ModelProvider.tsx` | Filename under `~/.tensor` for the last selected model |
| `PROVIDER_KEY_STORE` | `PROVIDERS.json` | `tools/harness-utils.ts` | Filename under `~/.tensor` for linked provider keys |

Rules:

- `CENCORI_WEB_URL` is trimmed and stripped of a trailing slash before use.
- `CENCORI_AUTH_API_URL`, `CENCORI_AUTH_PORTAL_URL`, `CENCORI_INFERENCE_URL`, `CENCORI_TENSOR_BILLING_TURN_URL`, and `CENCORI_TENSOR_BILLING_URL` replace their derived defaults **entirely**; they are not path prefixes.
- The auth API default uses `/api/basecode/auth`, while billing and inference use `/api/tensor/*`. Both route families must be deployed.
- `CENCORI_API_KEY` alone does **not** enable development mode. It is ignored for inference unless `TENSOR_DEV=1` is also set.

### 2.2 Development mode

`usesDevelopmentKey()` returns true only when:

```sh
TENSOR_DEV=1
CENCORI_API_KEY=csk_...
```

In that mode:

- `/login` is unnecessary for Tensor models.
- `reserveBillingTurn()` and `finishBillingTurn()` become no-ops.
- Model calls go directly to the Cencori gateway with the developer key.
- Model catalog comes from `${CENCORI_BASE_URL}/models`.
- `useAuthStatus()` reports `"dev"`.

---

## 3. Auth session lifecycle

Primary implementation: `src/auth/session.ts`.

### 3.1 Sign-in flow

`signIn(mode)` uses OAuth 2.0 Authorization Code + PKCE with a loopback callback.

```
1. Generate code_verifier = base64url(64 random bytes)
2. code_challenge = base64url(SHA256(code_verifier))
3. Generate state = base64url(32 random bytes)
4. Persist { codeVerifier, state, createdAt } to ~/.basecode/auth-pending.json
5. Bind a Bun HTTP server to 127.0.0.1:<ephemeral port>
6. Probe /auth/ping to confirm the loopback server is reachable
7. Open the browser to CENCORI_AUTH_PORTAL_URL
8. Wait up to 10 minutes for GET /auth/callback?code=&state=
9. Validate state and pending-flow age
10. POST code + code_verifier to {auth API}/exchange
11. Persist the returned session to ~/.basecode/auth-session.json
12. Delete auth-pending.json
```

Important details:

- The server is started **before** the browser opens.
- The listener binds to `127.0.0.1`, never `0.0.0.0`.
- `/auth/ping` is a liveness probe and does not complete the flow.
- The callback path is `/auth/callback`.
- The success page is returned and the server is stopped gracefully (not forced) so the browser can finish receiving it.
- The sign-in URL is also printed to stdout for headless/SSH use.
- There is no cancel API and no custom `tensor://` fallback in the TUI. A failed or abandoned flow ends only on callback, error, or the 10-minute timeout.

### 3.2 Authorize URL

The TUI builds the URL locally:

```
{CENCORI_AUTH_PORTAL_URL}
  ?code_challenge=<base64url(SHA256(verifier))>
  &state=<base64url(32 random bytes)>
  &redirect_uri=http%3A%2F%2F127.0.0.1%3A<port>%2Fauth%2Fcallback
  [&mode=signup]
```

The current TUI does **not** send `client_id`, `response_type`, `scope`, or `code_challenge_method`. The auth portal must infer or default those, or the flow will fail. This is a deliberate implementation detail to verify against a deployment before changing the client.

### 3.3 Callback contract

On `GET /auth/callback`:

| Query | Behaviour |
| --- | --- |
| `error` or `error_description` | Return the error to the UI; do not exchange |
| `code` + valid `state` | Exchange the code |
| Missing/invalid `state` | Fail with “sign-in request expired or could not be verified” |
| Pending flow older than 10 minutes | Fail; the verifier is treated as stale |

State comparison uses `timingSafeEqual` and requires equal length.

### 3.4 Token exchange

Request:

```http
POST {CENCORI_AUTH_API_URL}/exchange
Content-Type: application/json

{
  "code": "<callback code>",
  "code_verifier": "<pending verifier>"
}
```

The TUI does **not** send `grant_type`, `client_id`, or `redirect_uri` to the exchange endpoint. The server must associate the code with the original flow itself.

Expected response:

```json
{
  "access_token": "…",
  "refresh_token": "…",
  "expires_in": 3600,
  "api_key": "optional gateway credential",
  "user": {
    "id": "user-id",
    "email": "user@example.com",
    "user_metadata": {
      "full_name": "User Name",
      "avatar_url": "https://…"
    }
  }
}
```

The TUI rejects the response if `access_token`, `refresh_token`, or positive finite `expires_in` is missing. `parseUserInfo()` requires a non-empty `user.id` and `user.email`; name and avatar are optional and sanitized.

`api_key` is persisted into the auth session when present but is **not read anywhere else in this folder**. It is currently a reserved field, not an inference credential.

### 3.5 Stored auth state

All auth files live under `~/.basecode` (not `~/.tensor`):

| File | Shape | Permissions |
| --- | --- | --- |
| `auth-session.json` | `StoredSession` | file `0600`, directory `0700` |
| `auth-pending.json` | `{ codeVerifier, createdAt, state }` | file `0600`, directory `0700` |
| `known-users.json` | Array of user ids, capped at 20 | file `0600`, directory `0700` |

`StoredSession`:

```ts
{
  accessToken: string
  apiKey?: string | null
  expiresAt: number        // Date.now() + expires_in * 1000
  refreshToken: string
  user: {
    id: string
    email: string
    name: string
    avatarUrl: string | null
  }
}
```

Writes are atomic: a temp file is written and renamed over the target.

### 3.6 Refresh

Refresh is **proactive only** in the TUI.

```
getSession()
  ├─ no in-memory session → read auth-session.json once
  ├─ no stored session → null
  ├─ expiresAt > now + 60s → return current session
  └─ expiresAt <= now + 60s → single-flight refresh
        POST {CENCORI_AUTH_API_URL}/refresh
        { "refresh_token": "<stored>" }
```

Behaviour:

- Every caller inside the process shares one in-flight refresh promise.
- A successful refresh replaces `accessToken`, `expiresAt`, and `refreshToken` if the server rotated it.
- `apiKey` from the response wins; otherwise the stored one is carried forward.
- A `400` or `401` from `/refresh` throws `SessionExpiredError`, clears `memorySession`, and deletes `auth-session.json`.
- Other refresh failures are rethrown by `runRefresh()`, but `getSession()` catches them and returns `null` **without deleting the stored session**. The next poll retries.
- `getAccessToken()` never throws; it returns `null` on any failure.

There is **no reactive 401 handler** in this folder: inference and billing requests do not refresh once and retry once when the server rejects an unexpired-looking token. See §9.

### 3.7 Sign-out

`signOut()`:

1. Reads `auth-session.json`.
2. Clears the in-memory session.
3. Deletes `auth-session.json` and `auth-pending.json`.
4. Fires a best-effort `POST {CENCORI_AUTH_API_URL}/logout` with `{ access_token, refresh_token }`, 10-second timeout, errors ignored.

The local sign-out is immediate. Server-side revocation is not awaited and may fail silently.

### 3.8 Known users and greeting

`useGreeting()` reads the session every 3 seconds:

- No session → signed-out greeting.
- User id not in `known-users.json` → first-time greeting, then add the id.
- Known id → “Welcome back, …”.

This is cosmetic only and is independent of billing or inference state.

---

## 4. What consumes the auth session

### 4.1 Auth status UI

`useAuthStatus()` (`src/hooks/useAuthStatus.ts`) polls every 3 seconds.

| Status | Meaning |
| --- | --- |
| `checking` | Initial read in flight |
| `signed-in` | Session with an access token |
| `signed-out` | No session, expired and not refreshable, or transient refresh failure |
| `dev` | `TENSOR_DEV=1` + `CENCORI_API_KEY` |

Consumers:

- `InputBar` shows “⚠ You're signed out · run /login …” above the prompt.
- `Home` chooses between the signed-out message and “Please select a model” when submitting without a model.
- `UsageProvider` uses the session email in the `/usage` panel and labels development mode.
- `Header` does not show auth state.

### 4.2 Making model calls through the auth session

Implementation: `src/server/inference.ts`.

Signed-in model traffic goes to Tensor’s backend, which checks the user’s plan and calls Cencori with Tensor’s server-side key. The TUI never sends the user’s auth token to Cencori directly, and no user-supplied Cencori key is required.

The token is read from the stored auth session and sent as a bearer credential:

```ts
import { getAccessToken } from "../auth/session";

const accessToken = await getAccessToken(); // refreshes when near expiry
if (!accessToken) throw new Error("You're signed out of Tensor. Run /login to continue.");
```

#### Recommended in-process path

Inside the TUI, use `tensorModels()` so the auth header, timeout, streaming parser, and development-mode routing are handled for you:

```ts
import { tensorModels } from "../server/inference";

const client = tensorModels();

// Non-streaming
const { content } = await client.ai.chat({
  model: "deepseek-v4-flash",
  messages: [{ role: "user", content: "Explain this repository." }],
  temperature: 0.2,
  maxTokens: 1024,
});

// Streaming
for await (const { delta } of client.ai.chatStream({
  model: "deepseek-v4-flash",
  messages: [{ role: "user", content: "Explain this repository." }],
})) {
  process.stdout.write(delta);
}
```

`tensorModels()` returns the Tensor bridge client when signed in, and the direct Cencori gateway client only when `TENSOR_DEV=1` + `CENCORI_API_KEY` is active. The call sites do not change between the two modes.

#### Raw HTTP path

If you are integrating another in-process module rather than using `tensorModels()`, call the bridge directly:

```http
POST {CENCORI_INFERENCE_URL}/chat/completions
Authorization: Bearer <access_token>
Content-Type: application/json

{
  "model": "<model id>",
  "messages": [
    { "role": "user", "content": "Explain this repository." }
  ],
  "stream": false,
  "temperature": 0.2,
  "max_tokens": 1024
}
```

As a shell call:

```sh
curl -sS "https://cencori.com/api/tensor/inference/v1/chat/completions" \
  -H "Authorization: Bearer $TENSOR_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4-flash",
    "messages": [{"role": "user", "content": "Explain this repository."}],
    "stream": false
  }'
```

`$TENSOR_ACCESS_TOKEN` must come from the TUI’s stored auth session, not from a refresh token or a Cencori provider key. For scripts, prefer a small in-process module that imports `getAccessToken()` so refresh stays single-flight.

Optional body fields:

| Field | Notes |
| --- | --- |
| `temperature` | Omitted when undefined |
| `max_tokens` | Omitted when undefined |
| `stop` | String or array; only sent when non-empty |
| `stream` | `false` for one JSON response, `true` for SSE |

Non-streaming response is OpenAI-compatible:

```json
{
  "choices": [
    {
      "message": {
        "role": "assistant",
        "content": "…"
      }
    }
  ]
}
```

The TUI extracts `choices[0].message.content`. A response without that field is treated as empty content.

#### Streaming contract

With `"stream": true`, the bridge returns SSE. The TUI accepts:

```
data: {"choices":[{"delta":{"content":"Hello"}}]}

data: {"choices":[{"delta":{"content":" world"}}]}

data: [DONE]
```

- Events are separated by blank lines.
- Lines must start with `data:`; multiple `data:` lines in one event are joined with `\n`.
- `[DONE]` ends the stream.
- An event containing an `error` field is thrown as a model error.
- If the response is `application/json` instead of SSE, the TUI falls back to reading one non-streaming completion.
- Invalid JSON events are skipped; they do not abort the stream.

Minimal SSE reader example:

```ts
const base = (
  process.env.CENCORI_INFERENCE_URL?.trim() ||
  `${process.env.CENCORI_WEB_URL?.trim() || "https://cencori.com"}/api/tensor/inference/v1`
).replace(/\/+$/, "");

const model = "deepseek-v4-flash";
const messages = [{ role: "user", content: "Explain this repository." }];

const response = await fetch(`${base}/chat/completions`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ model, messages, stream: true }),
  signal: AbortSignal.timeout(120_000),
});

if (!response.ok) throw new Error(`HTTP ${response.status}`);

const reader = response.body!.getReader();
const decoder = new TextDecoder();
let buffer = "";

while (true) {
  const { done, value } = await reader.read();
  buffer += decoder.decode(value, { stream: !done }).replaceAll("\r\n", "\n");

  let boundary = buffer.indexOf("\n\n");
  while (boundary !== -1) {
    const event = buffer.slice(0, boundary);
    buffer = buffer.slice(boundary + 2);
    const data = event
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");

    if (data === "[DONE]") return;
    if (data) {
      const payload = JSON.parse(data);
      const delta = payload.choices?.[0]?.delta?.content;
      if (typeof delta === "string") process.stdout.write(delta);
    }
    boundary = buffer.indexOf("\n\n");
  }

  if (done) return;
}
```

#### Model catalog

```http
GET {CENCORI_INFERENCE_URL}/models?available=true
Authorization: Bearer <access_token>
```

The TUI expects `{ "data": [...] }` and merges in two locally-known offered models that the catalog may not list (`src/server/Models.ts`).

`fetchModelCatalog()` throws `SIGNED_OUT_MESSAGE` when signed out and no development key is active. `ModelProvider` catches that so models from linked provider keys can still load.

#### Helper calls

The TUI uses one cheap helper call for input suggestions:

```http
POST {CENCORI_INFERENCE_URL}/helpers
Authorization: Bearer <access_token>
Content-Type: application/json

{ "messages": [ { "role": "user", "content": "Suggest a task." } ] }
```

This route exists because helper calls happen between turns, when the chat route would refuse them. It returns the same OpenAI-compatible completion shape and has a 15-second timeout.

#### Rules for auth-based model calls

- Send the **access token**, not the refresh token, as `Authorization: Bearer …`.
- Send the session token only to the Tensor bridge. Do not send it to `api.cencori.com` or to another provider.
- Do not use the optional `api_key` field from the session as an inference credential; nothing in this folder reads it.
- Read the token per request through `getSession()` / `getAccessToken()` rather than caching it indefinitely, so the proactive refresh window applies.
- In signed-in mode, plan calls go through the bridge, not the Cencori gateway; the bridge owns the platform key and plan enforcement. A linked `CENCORI` provider key is a separate credential and can still serve a model through the gateway (§4.5).
- Calling the bridge directly bypasses the TUI’s `reserveBillingTurn()` / `finishBillingTurn()` lease. A new client that calls the bridge itself must replicate plan reservation if its deployment expects the concurrency lease to be enforced.
- In development mode (`TENSOR_DEV=1` + `CENCORI_API_KEY`), `tensorModels()` bypasses both the bridge and auth, and calls the gateway on the developer key.

#### Error mapping

| Status | User-facing result |
| --- | --- |
| `401` | “You're signed out of Tensor. Run /login to continue.” or server message |
| `402` / `403` | Plan doesn’t cover the request |
| `429` | Rate limited |
| Other | Server error text or `Tensor returned HTTP <status>` |

Chat requests time out after 120 seconds, helper requests after 15 seconds, and catalog requests after 20 seconds. There is no automatic refresh-and-retry on `401`; see §8.3.

### 4.3 Per-turn plan billing

Implementation: `src/auth/billing.ts`.

A turn is billed when `orchestrator.providerFor(modelId).hasKey` is false. That is the case whenever no active linked provider key serves the model — on a signed-in Tensor plan this means the plan reservation/finish runs and the call goes through Tensor's backend. When an active linked provider key does serve the model, that key wins on a plan too, and no plan reservation is made (§4.5).

Reserve:

```http
POST {CENCORI_TENSOR_BILLING_TURN_URL}
Authorization: Bearer <access_token>
Content-Type: application/json

{ "action": "reserve", "clientTurnKey": "<uuid>", "model": "<model id>" }
```

Finish:

```json
{ "action": "finish", "clientTurnKey": "<uuid>" }
```

Response handling:

- `allowed: true` → the turn runs; the generated `clientTurnKey` is used for `finish`.
- `409` or `reason: "concurrency_limit"` → “Another task is still running…” (the account holds one turn lease at a time)
- `reason: "task_limit"` + `tasks_limit` → “You've used all N tasks on your … plan. It resets …”
- Other refusals use plan/reset fields when present.
- Network failure → “Could not reach Tensor to check your plan. Try again.”
- No access token → `SIGNED_OUT_MESSAGE`.
- Development mode (`TENSOR_DEV=1` + `CENCORI_API_KEY`) skips reserve and finish entirely.

The lease key is a random UUID generated before the request. `finishBillingTurn()` is best-effort, never throws, and is called in the turn’s `finally` block. The TUI awaits it before re-enabling the prompt, so a new turn cannot race the previous turn’s release.

A lease belongs to the **account**, not to a conversation, and it is held for up to two hours if nothing closes it. A TUI that is killed or crashes mid-turn leaves nothing that can call `finish`, so on startup `src/index.tsx` calls `releaseStaleBillingTurns()` (POST `{ "action": "release-stale" }` to the turn route). A freshly started TUI has no turn in flight, so this clears reservations from dead runs without affecting a current one. Starting a new session inside a running TUI does **not** release a lease; only finishing the turn or restarting the process does (or the lease TTL expiring).

### 4.4 Account usage snapshot (`/usage`)

Implementation: `fetchBillingSnapshot()` in `src/auth/billing.ts`, consumed by `src/providers/UsageProvider.tsx`.

`/usage` reads the same account snapshot as the desktop app. It is a **read-only GET**, separate from the per-turn reserve/finish route:

```http
GET {CENCORI_TENSOR_BILLING_URL}
Authorization: Bearer <access_token>
```

Default: `${CENCORI_WEB_URL}/api/tensor/billing`.

Expected response:

```json
{
  "plan": {
    "code": "free",
    "tier": "trial",
    "modelPolicy": "auto",
    "name": "Free",
    "renewsAt": null,
    "price": { "ngnMinor": null, "periodDays": 30, "usdMinor": null }
  },
  "usage": {
    "percentageUsed": 40,
    "resetsAt": "2026-08-17T23:00:00.000Z",
    "tasksUsed": 4,
    "tasksLimit": 10,
    "tokens": {
      "cacheWriteInputTokens": 0,
      "cachedInputTokens": 0,
      "inputTokens": 1200,
      "outputTokens": 800,
      "reasoningOutputTokens": 0,
      "totalTokens": 2000
    }
  }
}
```

Normalization rules, mirroring `apps/desktop/src/main/accountDataHost.ts`:

- `percentageUsed` is required, finite, and clamped to `0..100`.
- `plan.code` must be `free`, `builder`, `pro`, or `enterprise`.
- `plan.modelPolicy` must be `auto`, `open_weight`, `frontier`, or `custom`.
- `plan.tier` is optional; `trial` means the account is on its starting tasks rather than a paid pass.
- `tasksUsed` / `tasksLimit` are read together. `tasksLimit: null` means unlimited; an absent `tasksLimit` means the server predates passes.
- `tokens` is optional. Absent is not zero, so `/usage` only shows an account token total when Cencori reports one.
- `resetsAt` / `renewsAt` are nullable ISO strings.

What the TUI shows:

- Signed-in email from the local auth session.
- Plan name (trial is displayed as `Trial`), price shorthand, and reset date.
- Percentage used / left with a progress bar.
- Tasks used against the plan’s limit, when reported.
- Account-wide token spend, when reported.
- Current-process session stats from the orchestrator: context used against the model’s window, session input/output tokens, and request count.

Behaviour:

- The snapshot is fetched when `/usage` opens and is considered stale after 30 seconds; `ctrl+r` refreshes it while the panel is open, and `ctrl+x` closes it.
- Signed out, the panel shows `SIGNED_OUT_MESSAGE` and still shows current-session stats.
- Development mode (`TENSOR_DEV=1` + `CENCORI_API_KEY`) has no plan snapshot; the panel says plan usage is not billed in that mode.
- A failed refresh keeps the panel open and shows the error; it does not block the turn pipeline.

### 4.5 Provider-key precedence

An active linked provider key wins whether or not the user is on a Tensor plan:

- **An active provider key serves the model** (signed in or out): `providerFor()` returns that provider with `hasKey: true`, the provider’s client and key are used, and no plan reservation is made. Cencori is tried last when resolving providers, so a native provider key wins over the gateway.
- **No linked provider serves the model**: `providerFor()` falls back to `{ providerName: "CENCORI", hasKey: false }`. Signed in on a plan, that call routes through Tensor’s backend and the plan reservation/finish runs; signed out (or in development mode) it routes through the auth session or the development key.

Routing matches model ids exactly against each active provider’s catalogue, mirroring the picker’s merge. Fuzzy name matching is not used for routing, so a Tensor model cannot be sent to a provider key that merely resembles its name.

### 4.6 Headless runs

`src/headless.ts` uses the same auth and billing helpers:

1. Preflight each model with `orchestrator.providerFor()`.
2. If the model has no linked provider key and the user cannot use Tensor models, print a sign-in/provider message and exit `2`.
3. Reserve a billing turn for models served by Tensor.
4. Run the same orchestrator.
5. Finish the lease in `finally`.

Headless has no interactive `/login`; the user must sign in through the TUI first, or configure a provider key.

### 4.7 Vision caveat

Auth-session tokens are **not** used for image description. `describeImagesWithVision()` calls Cencori `/v1/vision/describe` with the user’s own active CENCORI provider key only. A signed-in user without a linked Cencori key gets a per-image failure and falls back to native attachment handling.

---

## 5. Conversation sessions

Primary implementation: `src/providers/ModelProvider.tsx`.

### 5.1 Ownership and lifetime

`ModelProvider` owns:

- `models` and `activeModel`
- `sessionMessages`
- `respLoading`, `interruptedStatusRef`
- `workTime`, `finishedAt`
- token/context estimates
- the last turn for retry

`sessionMessages` starts as `[]` on every process start. There is no persistence layer, database, or backend thread API in this folder.

### 5.2 Routes and commands

| Action | Effect |
| --- | --- |
| `/` (`Home`) | Clears `sessionMessages` on mount, shows input |
| Submit from Home | Navigates to `/new-session` with `{ query, attachments }` in router state |
| `/new-session` | Appends the route-state query as the first user message |
| `/new` | Navigates back to `/`, which clears the session |
| `/clear` | Calls `setSessionMessages([])` directly |
| `/login` | `signIn()`, toast, refresh model list |
| `/signup` | `signIn("signup")`, toast, refresh model list |
| `/logout` | `signOut()`, toast, refresh model list |
| `/usage` | Opens the account usage panel and loads the billing snapshot |

`/resume`, `/compact`, and `/export` are commented out and not implemented.

### 5.3 Message model

```ts
type MessageType = {
  id: number
  type?: "user" | "bot" | "error" | "notice" | null
  msg: string
  model?: string
  attachments?: Attachment[]
}
```

History sent to the model filters out `error` and `notice` messages, maps `bot` to `assistant`, `user` to `user`, strips tool markers, trims content, and drops empty entries.

### 5.4 Turn pipeline

A turn is triggered automatically when the last message is a user message and an active model exists.

```
user message appended
  → getModelResp()
  → append empty bot message
  → runTurn()
      1. start a repo-map snapshot update
      2. resolve provider for model
      3. if Tensor-served: reserveBillingTurn()
      4. orchestrator.runAgent(...) and stream deltas
      5. append/update bot message
      6. empty answer → retryable error message + toast
      7. failure → error message + toast
      8. finally: finish billing lease, settle tool markers, update token stats
```

Important behaviour:

- `runTurn` never throws; failures become error messages and toasts.
- An empty bot answer is treated as a provider failure, not success.
- `retryMessage()` is exposed on the context and reruns the last turn only when the requested bot message id matches the stored last turn. No component currently calls it, so there is no retry affordance in the UI.
- Error messages are written with an extra `retryable: true` field at runtime, but `MessageType` does not declare it and no renderer consumes it.
- Sub-agent reports arrive out of band and are appended as `notice` messages; they do not trigger a new turn.
- When the transcript becomes empty and no turn is running, orchestrator token counters are reset.
- `contextUsed` is `baseline + estimated history`, and is never reported below the last request actually sent while a turn is running.
- While a turn runs, `interruptedStatusRef` can stop the stream; the next turn is prefixed with an instruction to ignore the interrupted task.

### 5.5 Model selection and auth

The model list depends on auth state:

- **Signed in on a Tensor plan** (`usesTensorPlan()`): the plan’s models from `GET {inference}/models?available=true` are the base list, and models from active linked provider keys are merged in. The unlisted gateway seeds are omitted from the plan base (a linked key that serves one still contributes it). Provider models come first and win on duplicate ids, so the picker label matches the route the turn takes (see §4.5).
- **Signed out**: linked, active provider models come first, then Tensor models. Provider models win on duplicate ids. A Tensor catalog failure is stored in `error` but is non-fatal, so provider-key users still get a model list.
- **Development mode** (`TENSOR_DEV=1` + `CENCORI_API_KEY`) is not a plan: it keeps the signed-out merge (including the unlisted seeds) and provider-first routing, with the gateway key as the fallback.

`refresh()` also clears the orchestrator’s short-lived provider-routing cache, so signing in or out takes effect immediately instead of after the 15-second cache TTL. If the list is empty, a retry runs every 5 seconds.

The last selected model is read from `~/.tensor/<ACTIVE_MODEL or ACTIVE_AGENT.json>` on startup. If it is not in the current list — a provider-only model after signing in, or a plan model after signing out — the selection falls back to the first offered model, so a turn cannot target a backend the list no longer shows.

### 5.6 Conversation-session limitations

- No persistence across launches.
- No thread ids, server-side history, or cross-device sync.
- No resume, export, fork, or compact command.
- Attachments live only in the in-memory message list.
- `/clear` is not blocked while a turn is running; the empty-session reset checks `isGeneratingRef`, but message clearing itself is immediate.

---

## 6. Integration contract summary

### 6.1 Endpoints used by the TUI

| Flow | Request |
| --- | --- |
| Sign in | Browser → `{portal}?code_challenge=&state=&redirect_uri=[&mode=signup]` |
| Callback | `GET http://127.0.0.1:<port>/auth/callback?code=&state=` |
| Exchange | `POST {auth API}/exchange` `{ code, code_verifier }` |
| Refresh | `POST {auth API}/refresh` `{ refresh_token }` |
| Logout | `POST {auth API}/logout` `{ access_token, refresh_token }` |
| Chat | `POST {inference}/chat/completions` |
| Suggestions | `POST {inference}/helpers` |
| Catalog | `GET {inference}/models?available=true` |
| Billing reserve | `POST {billing turn}` `{ action: "reserve", clientTurnKey, model }` |
| Billing finish | `POST {billing turn}` `{ action: "finish", clientTurnKey }` |
| Usage snapshot | `GET {billing}` with `Authorization: Bearer <access_token>` |

### 6.2 Defaults in one line

```
auth API   https://cencori.com/api/basecode/auth
portal     https://cencori.com/basecode/sign-in
inference  https://cencori.com/api/tensor/inference/v1
billing    https://cencori.com/api/tensor/billing
turn       https://cencori.com/api/tensor/billing/turn
redirect   http://127.0.0.1:<ephemeral>/auth/callback
```

The auth API, portal, inference, billing snapshot, and billing turn URLs are overridable independently. Override them together when pointing at staging or self-hosted deployments; mixing origins produces tokens that the inference bridge rejects.---

## 7. Failure modes and troubleshooting

| Symptom | Likely cause | Handling |
| --- | --- | --- |
| Browser opens but never returns | Firewall/VPN blocks loopback, or callback port unreachable | Self-test fails before browser opens with “This machine refused the sign-in callback” |
| Sign-in hangs for 10 minutes | User abandoned the flow, or portal never redirected | Flow times out; run `/login` again |
| “Sign-in request expired or could not be verified” | Missing/old `auth-pending.json`, state mismatch, or flow older than 10 minutes | Restart `/login` |
| Exchange fails with HTTP 4xx | Portal/server contract mismatch, expired code, or wrong auth API host | Check `CENCORI_AUTH_API_URL` and the `/exchange` contract |
| Signed in, but model list is empty | Inference catalog failed | Linked provider models still load; check `error` and bridge host |
| `401` from chat with a stored session | Access token rejected before the 60-second refresh window | No reactive refresh exists; `/logout` then `/login`, or wait for proactive refresh |
| “You're signed out” flashes briefly | Transient refresh failure; `getSession()` returned `null` without deleting the session | Next 3-second poll retries |
| Turn refused with “Another task is still running” | Account-wide billing lease (`409`) still held by another turn, or a stale lease from a killed TUI run | Wait for the active run, or restart the TUI so startup `release-stale` clears the orphaned lease |
| Turn refused with task limit | Plan quota exhausted | Message includes plan and reset date |
| Turn refused with “Could not reach Tensor to check your plan” | Billing route unreachable | Check `CENCORI_TENSOR_BILLING_TURN_URL` / network |
| Signed-out user with a persisted active model can still open a session | Active model loads from `~/.tensor` regardless of auth | The turn fails at billing; sign in or pick a provider model |
| Images fail to describe while signed in | Vision uses a linked Cencori key, not the auth session | Link Cencori under `/providers` |

---

## 8. Security and reliability findings

These are review findings from the current implementation, ordered by impact. They are documentation findings, not changes made by this document.

### 8.1 Critical/High — build can bake `CENCORI_API_KEY` into the bundle

`build.ts` still reads `process.env.CENCORI_API_KEY` from `.env.local` and passes it to `Bun.build`’s `define` block. That statically replaces `process.env.CENCORI_API_KEY` in the compiled output. If a developer builds with a real Tensor/platform key in `.env.local`, the key ships inside `dist`.

This directly contradicts the design comment in `server/inference.ts` (“Tensor's key must never ship inside the TUI”) and the release note claiming this was removed.

**Recommendation:** remove `CENCORI_API_KEY` from `define` and resolve it at runtime, as development mode already does.

### 8.2 High — refresh tokens and PKCE verifier are stored in plaintext files

The TUI stores `accessToken`, `refreshToken`, and optional `api_key` in `~/.basecode/auth-session.json`, and the PKCE `codeVerifier` in `~/.basecode/auth-pending.json`. Files are mode `0600` and the directory is `0700`, so this is not world-readable, but it is not the OS keychain expected by the repository-level auth document.

**Recommendation:** use the OS keychain/secret service for tokens, or document the plaintext-on-disk tradeoff explicitly. Delete `auth-pending.json` on every failure and timeout path, not only on success or sign-out.

### 8.3 Medium — no reactive `401` refresh-and-retry

`getSession()` refreshes only inside the 60-second expiry window. If the server rejects an access token early (revocation, clock skew, deploy invalidation), inference returns `401` and the user is told to sign in again even though a valid refresh token is stored.

**Recommendation:** on `401`, force a single-flight refresh, retry exactly once, and treat a second `401` as terminal (clear the session and prompt sign-in).

### 8.4 Medium — auth and billing route families are split

Defaults are:

- auth: `/api/basecode/auth`
- billing: `/api/tensor/billing/turn`
- inference: `/api/tensor/inference/v1`

This is internally consistent with the current code but conflicts with the older repository documentation and makes partial deployment easy to get wrong. A deployment that only serves `/api/tensor/*` will break sign-in; one that only serves `/api/basecode/*` will break billing.

**Recommendation:** confirm both route families are live, or normalize the defaults and document the migration.

### 8.5 Medium — sign-in cannot be cancelled

There is no abort path other than callback, error, or the 10-minute timeout. `auth-pending.json` remains after bind failures, self-test failures, browser-open failures, callback errors, and timeouts.

**Recommendation:** add an abort signal / cancellation hook, always clean up the pending file, and stop the loopback server in a `finally` block.

### 8.6 Low — transient refresh failure looks like sign-out

`getSession()` returns `null` for any refresh failure, including network errors and `5xx`, while keeping the stored session. `useAuthStatus()` therefore reports `signed-out` for one or more polling intervals. The next poll may recover, but the UI can flash a warning and a turn started in that window fails with a signed-out message.

**Recommendation:** distinguish “temporarily unable to refresh” from “session expired”, and keep the last known signed-in state during transient failures.

### 8.7 Low — auth state lives under `~/.basecode`, other state under `~/.tensor`

Provider keys, repo maps, memory, and the active model use `~/.tensor`; auth and known-user files use `~/.basecode`. Migration and cleanup instructions need to mention both.

**Recommendation:** either move auth state to `~/.tensor` for consistency or document `~/.basecode` as the auth-only home.

### 8.8 Low — `apiKey` is stored but unused

The exchange/refresh response may include `api_key`, and it is persisted and carried across refreshes, but nothing in `basecodeTUI` reads it. It increases the blast radius of the session file without providing a feature.

**Recommendation:** remove it from the stored shape until a consumer exists, or document which future path depends on it.

### 8.9 Observation — test coverage

There are no tests for sign-in, refresh, sign-out, billing, or conversation-session transitions. `src/server/Models.test.ts`, `src/tools/harness-core.test.ts`, and `src/tools/completion-guard.test.ts` cover unrelated logic.

---

## 9. Testing checklist

Manual, against a staging deployment:

- [ ] `/login` opens the portal and completes at `127.0.0.1:<port>/auth/callback`.
- [ ] `/signup` adds `mode=signup` and completes.
- [ ] Browser cancel or a 10-minute wait returns a clear timeout/error.
- [ ] Invalid `state` is rejected before `/exchange`.
- [ ] `/exchange` receives exactly `{ code, code_verifier }`.
- [ ] `auth-session.json` is created with mode `0600`; `auth-pending.json` is removed on success.
- [ ] `/logout` removes both local files and attempts server revocation.
- [ ] Restarting the app restores the session from `auth-session.json`.
- [ ] Signing in while the TUI was already running clears the signed-out banner and makes `/usage` show the account email, without a restart.
- [ ] Within 60 seconds of expiry, `/refresh` is called once even with concurrent consumers.
- [ ] A forced `400`/`401` on refresh deletes the session and shows signed-out.
- [ ] A forced transient refresh failure does not delete the session.
- [ ] Signed-in `/models` loads Tensor models.
- [ ] Signed in, `/model` lists the plan's models plus models from active linked provider keys.
- [ ] Signed in with an active provider key serving the selected model, the turn routes through that key and does not reserve on the plan.
- [ ] Signed in with no active key serving the selected model, the turn routes through Tensor and reserves/finishes on the plan.
- [ ] Signed out with a linked provider key, `/models` still loads provider models.
- [ ] A Tensor-model turn calls billing reserve then finish.
- [ ] A linked-provider-model turn does not call billing.
- [ ] `TENSOR_DEV=1` + `CENCORI_API_KEY` skips sign-in and billing.
- [ ] A quota refusal shows plan and reset date.
- [ ] A concurrency refusal shows the “another task is still running” message.
- [ ] Headless `tensor -p …` exits `2` when signed out and no provider key exists.
- [ ] `/usage` shows the signed-in email, plan name, percentage used, tasks, and reset date.
- [ ] `/usage` shows the account token total only when the billing response includes `tokens`.
- [ ] Signed out, `/usage` shows the sign-in message and still shows current-session stats.
- [ ] `ctrl+r` refreshes the usage panel and `ctrl+x` closes it.
- [ ] `/clear` resets transcript and token counters.
- [ ] `/new` returns to Home and clears the transcript.
- [ ] A process restart loses the conversation session, as designed.

---

## 10. Source map

| Concern | File |
| --- | --- |
| Sign-in, tokens, refresh, logout, known users | `src/auth/session.ts` |
| Per-turn plan billing and account usage snapshot | `src/auth/billing.ts` |
| `/usage` panel and snapshot loading | `src/providers/UsageProvider.tsx` |
| Tensor inference bridge and dev client | `src/server/inference.ts` |
| Model catalog fetch and merge | `src/server/Models.ts` |
| Auth status polling | `src/hooks/useAuthStatus.ts` |
| Greeting / first-time user | `src/hooks/useGreeting.ts` |
| `/login`, `/signup`, `/logout` commands | `src/components/Menu/commands.tsx` |
| Signed-out warning and input | `src/components/InputBar/index.tsx` |
| Home routing and session clearing | `src/layouts/screens/Home.tsx` |
| Conversation transcript screen | `src/layouts/screens/NewSession.tsx` |
| Conversation state, turn pipeline, billing lease | `src/providers/ModelProvider.tsx` |
| Headless preflight and billing | `src/headless.ts` |
| Provider resolution and auth fallback | `src/tools/harness-orchestrator.ts` |
| Provider-key store and local state paths | `src/tools/harness-utils.ts` |
| Build-time environment substitution | `build.ts` |

---

## 11. Relationship to repository-level docs

`docs/auth-integration.md` and `docs/integration.md` at the repository root describe a different, older contract: `/v1/auth/desktop/*`, OS keychain storage, memory-only verifier, `/tensor/sign-in`, and a server-issued authorize URL.

For `basecodeTUI`, the implementation in this folder is authoritative:

- It builds the authorize URL locally.
- It uses `/api/basecode/auth/{exchange,refresh,logout}`.
- It stores auth state under `~/.basecode` in JSON files.
- It does not use the keychain.
- It does not use a custom scheme fallback.
- It does not send `client_id`, `scope`, `response_type`, or `redirect_uri` to the exchange endpoint.

Anyone integrating the TUI against a new deployment should verify the actual endpoint contract in §6 before following the root-level documents.
