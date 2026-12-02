# Antigravity over ACP

Tensor uses the Antigravity CLI's Agent Client Protocol server (`agy acp`) as a
text-completion backend. The CLI owns the Google sign-in and token refresh, so
Tensor does not have to mint OAuth tokens for inference. The older Cloud Code
transport is still available as a fallback.

Codex CLI and Claude Code subscriptions use the same ACP text backend; see
[`cli-subscriptions-acp.md`](./cli-subscriptions-acp.md).

The integration lives in:

| File | Responsibility |
| --- | --- |
| `src/tools/providers/antigravity/acp.ts` | ACP client, prompt flattening, streaming, model catalogue, login probe, pacing, timeouts, shutdown |
| `src/tools/providers/subscriptions/antigravity.ts` | Backend selection, command parsing, PATH probe, OAuth store and credential resolution |
| `src/tools/providers/antigravity/plugin.ts` | ACP-first model catalogue; legacy direct Cloud Code transport |
| `src/tools/providers/antigravity/oauth.ts` | PKCE browser sign-in used by the direct fallback |
| `src/tools/harness-orchestrator.ts` | Routing `ANTIGRAVITY` calls to ACP or direct |
| `src/cli.ts`, `src/headless.ts` | Sign-in flow, catalogue resolution, model-id normalization, shutdown |
| `src/tools/providers/index.ts`, `src/tools/provider-cli.ts` | Provider availability and listing |

## Where it sits in a turn

```
TUI / headless
  └─ orchestrator.runAgent
       └─ dispatchStreamCall(provider = "ANTIGRAVITY")
            ├─ antigravityAcpEnabled() ── yes ──► streamAntigravityAcp
            │                                      └─ AcpHost ── stdio ──► `agy acp`
            └─ no ──► resolveAntigravityAuth ──► streamAntigravityDirect
                                                      └─ HTTPS ──► Cloud Code Assist
```

`dispatchDirectCall` mirrors the same choice for non-streaming calls with
`callAntigravityAcp` / `callAntigravityDirect`.

Model discovery uses the same preference: `fetchAntigravityModels` asks ACP for
the signed-in account's catalogue first and falls back to Cloud Code discovery
when ACP is disabled, empty, or throws. The ACP catalogue is authoritative
because it includes models that vary by account tier.

## Backend selection

`TENSOR_ANTIGRAVITY_BACKEND` selects the transport:

| Value | Behaviour |
| --- | --- |
| `acp` (default) | Delegate inference to the Antigravity CLI over ACP |
| `direct` / `cloud-code` | Call the Cloud Code Assist host with Tensor's own OAuth store |
| anything else | Treated as `acp` |

The ACP command is `TENSOR_ANTIGRAVITY_ACP_COMMAND`, default `agy acp`. It
accepts either a plain command that is split shell-like (quotes honoured) or a
JSON argv array for commands with awkward arguments:

```bash
TENSOR_ANTIGRAVITY_ACP_COMMAND='["npx", "antigravity-acp"]'
```

`antigravityAcpEnabled()` is a cheap check: the backend must be `acp` and the
first command token must resolve on `PATH`. It does **not** start the CLI or
verify the sign-in. Authentication is confirmed later by
`probeAntigravityAcp()`, which opens a real session.

`antigravityAvailable()` is true when ACP is enabled **or** the user asked for
the direct path (`TENSOR_ANTIGRAVITY_AUTH=1`, an `ANTIGRAVITY_*` credential, or
a saved account). That is what makes the provider appear in the model picker.
For an OAuth-backed provider Tensor passes the sentinel `antigravity-oauth` as
the provider "API key"; the real credential is resolved at call time.

## Signing in

### ACP mode (default)

`tensor --antigravity-auth` runs `<command> --login` with inherited stdio, i.e.
`agy acp --login`, then probes the new session:

```bash
tensor --antigravity-auth
```

The CLI owns the browser/code-paste flow, including sign-in over SSH. Tensor
does not handle the OAuth exchange in this mode.

Inside the TUI, run `/config`, select **GOOGLE ANTIGRAVITY**, and press Enter.
The TUI probes the Antigravity CLI over ACP first: if it already has a usable
session, that session is reused; otherwise the TUI runs `agy acp --login` (the
same flow as `tensor --antigravity-auth`). It never starts Tensor's PKCE browser
flow for this provider. After a successful check/sign-in the provider is written
to the provider store, so it appears in `/providers` where it can be enabled or
disabled.

With a prompt, the flag also activates Antigravity for that run and signs in
first if needed:

```bash
tensor --antigravity-auth -p "summarize this repo" -m antigravity-gemini-3-pro
```

JSON mode (`--json`) never starts an interactive CLI login, because its prompts
would corrupt the JSON event stream. It probes first and, if no session exists,
returns an `antigravity_auth` result telling the caller to run
`agy acp --login` in a terminal.

### PKCE fallback

`TENSOR_ANTIGRAVITY_AUTH_MODE=pkce` (or `oauth`) forces the legacy browser flow
even when ACP is the selected backend:

- Google OAuth 2.0 authorization-code flow with PKCE.
- Localhost callback on `http://localhost:51121/oauth-callback`.
- The refresh token is written to `~/.tensor/antigravity-auth.json` (or
  `TENSOR_ANTIGRAVITY_AUTH_FILE`), never to another tool's store.
- Tensor may also read an existing account from
  `~/.config/opencode/antigravity-accounts.json` (or
  `ANTIGRAVITY_ACCOUNTS_FILE`).

The direct backend resolves credentials in this order:

1. `ANTIGRAVITY_ACCESS_TOKEN` / `ANTIGRAVITY_API_KEY`
2. `ANTIGRAVITY_REFRESH_TOKEN`
3. Tensor's account store
4. the Antigravity/opencode account store

Only the refresh token and non-secret metadata are persisted. Refreshed access
tokens stay in memory.

### Headless model resolution

Before a headless run, `runHeadless` resolves the subscription catalogue and
normalizes `-m` so a bare id can be used:

1. exact catalogue id;
2. the same id with the `antigravity-` prefix;
3. the direct-provider tier defaults applied, then matched again.

If the id looks like an Antigravity model but is not in the account catalogue,
the run fails with the first eight available ids instead of falling back to a
different provider. A missing or revoked credential is reported as an
`antigravity_auth` error, not as "no provider serves this model".

## One ACP session per Tensor session

ACP is an agent protocol, not a chat-completions API. Tensor uses it strictly as
a text backend, but it keeps one ACP chat for the whole Tensor session instead
of opening a new vendor chat for every model call. Later calls append only the
new transcript tail; the session resets when the transcript is not an
append-only extension of what the adapter already saw.

```
AcpHost.connectionOrThrow()
  ├─ spawn(command, args)                      stdio: pipe/pipe/pipe
  ├─ ndJsonStream(stdin, stdout)
  └─ initialize({
       protocolVersion: PROTOCOL_VERSION,
       clientCapabilities: {
         fs: { readTextFile: false, writeTextFile: false },
         terminal: false
       }
     })

preparePrompt(cwd, modelId, messages)
  ├─ first call / divergent transcript ──► createSession(cwd, modelId)
  │    ├─ session/new { cwd, mcpServers: [] }
  │    ├─ session/set_config_option { configId: "model", value }
  │    └─ session/set_config_option { configId: "thought_level", value }   (when tiered)
  └─ otherwise ──► append only the new tail to the open session

streamPrompt(sessionId, flattenedPrompt)
  └─ session/update agent_message_chunk → text deltas

deleteSession(sessionId)                       session/delete, else session/close
```

`AcpHost` instances are cached by `cwd + command`. A reused chat keeps its
process alive until the Tensor session ends. When the session ends, Tensor
deletes the vendor chat it created: `session/delete` when the adapter advertises
`agentCapabilities.sessionCapabilities.delete`, otherwise `session/close`.
One-shot auxiliary calls create a session per call and delete it immediately
afterwards. Tensor only deletes session ids it opened itself.

## Prompt flattening

`flattenAntigravityMessages` collapses the provider-neutral message array into a
single prompt:

- Every non-empty message becomes a labelled block: `[system]`, `[user]`,
  `[assistant]`.
- Content arrays are flattened to their text parts. Images are replaced with
  `[image omitted]`, because this backend is text-only.
- A preamble tells the remote agent it is a completion backend: do not call
  tools, do not modify files, do not ask the user questions, and follow the
  requested output format.
- Transcripts over `TRANSCRIPT_CHAR_CAP` (160,000 chars) keep the head and tail
  and drop the middle with an `…[older context omitted: N chars]…` marker,
  matching the harness's "recent context wins" policy.

There is no system role in `session/prompt`, so role labels are how system
instructions survive the flattening.

## Permissions

The client advertises no filesystem or terminal capabilities, so the CLI cannot
read or write the workspace through Tensor. If the remote agent still asks for
permission:

| Tool kind | Response |
| --- | --- |
| `read`, `search`, `think` | Allow once (or allow always if that is the only option) |
| anything else (`edit`, `command`, mode switches, …) | Reject once (or reject always) |
| no matching option | `cancelled` |

Read-only tools are allowed so the backend can still answer questions about the
workspace. Anything that can mutate the workspace or run code is refused. The
preamble also tells the remote agent not to call tools at all.

## Models and thinking tiers

Tensor-facing ids carry an `antigravity-` prefix so they never collide with the
same Gemini/Claude ids on native providers:

```
gemini-3.8-flash      →  antigravity-gemini-3.8-flash
```

A suffix `-(minimal|low|medium|high)` is treated as a thinking tier on the ACP
path. `splitAcpModelId("antigravity-gemini-3.8-flash-high")` yields
`{ base: "gemini-3.8-flash", tier: "high" }`; Tensor sets the `model` config
option to the base id and `thought_level` to the tier. Both calls are
best-effort: a server that exposes the model as a read-only catalogue entry
simply keeps its session default.

The legacy direct path uses `resolveAntigravityModelId` instead:

- ids the account advertises are sent verbatim;
- Gemini 3 Pro without a tier defaults to `-low`;
- Gemini 3 Flash drops a tier suffix (its tier is not encoded in the id);
- other ids pass through unchanged.

## Reliability

| Concern | Behaviour |
| --- | --- |
| Request bursts | Random jitter up to 150 ms plus a 75 ms minimum gap; the next slot is scheduled from the previous *scheduled* time so concurrent callers queue |
| Connect / session setup | 20 s timeout (`TENSOR_ANTIGRAVITY_ACP_CONNECT_TIMEOUT_MS`) |
| Prompt | 300 s timeout (`TENSOR_ANTIGRAVITY_ACP_TIMEOUT_MS`) |
| Idle process | 300 s (`TENSOR_ANTIGRAVITY_ACP_IDLE_MS`) |
| Cancellation | `session/cancel` notification and stream close; the generator throws `AbortError` |
| Process crash | The prompt races the child's `exit`, so a dead CLI cannot hang the turn |
| Refusal | `stopReason: "refusal"` becomes `Antigravity refused the request` |
| Shutdown | The chat is deleted (`session/delete`, else `session/close`), then the process gets `SIGTERM`, then `SIGKILL` after 2 s; timers are `unref()`ed |
| Errors | ACP setup failures include the last 4 KB of the CLI's stderr |

An `exit` hook disposes every ACP process when Tensor exits. Normal exits call
`orchestrator.shutdown()`, which deletes the vendor chats first; headless runs
use the same path so the child process is released promptly.

## Usage

```bash
# Sign in and exit.
tensor --antigravity-auth

# Sign in (if needed) and run one headless turn.
tensor --antigravity-auth -p "fix the failing test" -m antigravity-gemini-3-pro

# Plan mode.
tensor --antigravity-auth -p "outline the refactor" -m antigravity-gemini-3-pro plan

# Force the legacy Cloud Code + OAuth transport.
TENSOR_ANTIGRAVITY_BACKEND=direct tensor --antigravity-auth
```

Inside the TUI, sign in once and then pick any model tagged `(Antigravity)` —
the listing is the account's real catalogue fetched through ACP.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `TENSOR_ANTIGRAVITY_BACKEND` | `acp` | `acp` or `direct` / `cloud-code` |
| `TENSOR_ANTIGRAVITY_ACP_COMMAND` | `agy acp` | Command Tensor launches; plain string or JSON argv array |
| `TENSOR_ANTIGRAVITY_ACP_CONNECT_TIMEOUT_MS` | `20000` | `initialize`, `session/new`, config changes |
| `TENSOR_ANTIGRAVITY_ACP_TIMEOUT_MS` | `300000` | One prompt turn |
| `TENSOR_ANTIGRAVITY_ACP_IDLE_MS` | `300000` | Idle process shutdown |
| `TENSOR_ANTIGRAVITY_ACP_JITTER_MS` | `150` | Maximum random delay before a request |
| `TENSOR_ANTIGRAVITY_ACP_MIN_REQUEST_GAP_MS` | `75` | Minimum spacing between requests |
| `TENSOR_ANTIGRAVITY_AUTH_MODE` | `acp` | `acp` or `pkce` / `oauth` for the browser flow |
| `TENSOR_ANTIGRAVITY_AUTH` | unset | `1` / `true` / `yes` opts the run into Antigravity and makes the provider available |
| `TENSOR_ANTIGRAVITY_AUTH_FILE` | `~/.tensor/antigravity-auth.json` | Tensor's own account store |
| `ANTIGRAVITY_ACCESS_TOKEN` | unset | Pre-minted access token |
| `ANTIGRAVITY_API_KEY` | unset | Alias for `ANTIGRAVITY_ACCESS_TOKEN` |
| `ANTIGRAVITY_REFRESH_TOKEN` | unset | Refresh token for the direct path |
| `ANTIGRAVITY_PROJECT_ID` | discovered | Managed Cloud Code project override |
| `ANTIGRAVITY_ACCOUNTS_FILE` | `~/.config/opencode/antigravity-accounts.json` | Shared account store |

## Tests

Protocol-level tests use a fake ACP server that implements `initialize`,
`session/new`, config selection, a permission request, streamed message chunks,
`session/close` and `session/delete`:

```bash
bun test src/tools/providers/antigravity/acp.test.ts
bun test src/tools/providers/antigravity/oauth.test.ts
bun test src/tools/providers/antigravity/plugin.test.ts
bun test src/tools/providers/subscriptions/antigravity.test.ts
```

The fixture lives at
`src/tools/providers/antigravity/__fixtures__/fake-acp-server.ts`.

## Known limitations

- ACP is used only as a text backend. It does not delegate Tensor's full agent
  loop, tool calls, or file edits to the Antigravity CLI. Anything that needs
  the Antigravity agent loop would need a separate delegation surface.
- The backend is text-only: images in the conversation become
  `[image omitted]`.
- The remote agent may still attempt tool calls; Tensor rejects every mutating
  permission request and advertises no filesystem/terminal capabilities.
- The direct Cloud Code transport is retained for compatibility, but it still
  depends on Tensor's own OAuth store and refresh logic.
