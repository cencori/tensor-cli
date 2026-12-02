# Provider retries and jitter

Every model call goes through a shared retry layer,
`src/tools/providers/retry.ts`. It exists for two reasons:

1. **Transient failures should not fail a turn.** A timeout, a dropped
   connection, a 5xx, or a per-minute 429 is retried with randomised
   exponential backoff.
2. **Exhausted usage should fail immediately.** When the account has no quota
   left, waiting cannot help. The call stops on the first response and reports
   the real cause.

The jitter matters when several turns (or several sub-agents) hit the same
provider at once: without it, every client wakes at the same millisecond and
re-creates the burst that caused the failure.

## What is retried

| Condition | Retried? | Why |
|---|---|---|
| `408`, `425`, `429`, `500`, `502`, `503`, `504` | Yes | Transient by definition |
| Network errors (`ECONNRESET`, `ETIMEDOUT`, `fetch failed`, …) | Yes | The connection failed, not the request |
| Provider "overloaded" / "try again" responses | Yes | Same class as 503 |
| `402 Payment Required` | **No** | No amount of waiting restores a plan |
| `429` with `insufficient_quota` / billing / credit text | **No** | The quota is gone, not busy |
| `400`, `401`, `403`, `404`, `422` | **No** | The request or key is wrong |
| Aborts (`AbortError`, `TimeoutError`) | **No** | The caller asked to stop |

`classifyError()` handles both `fetch` responses (via `ProviderHttpError`) and
SDK-shaped errors, so Google/Groq/Cencori failures are classified the same way
as raw HTTP.

## Backoff shape

```
delay(attempt) = min(maxDelayMs, baseDelayMs * 2^attempt)
delay          = floor + random * (delay - floor)
```

`floor` is 25% of the exponential step (minimum 50 ms), so a retry never fires
instantly. A provider `Retry-After` header wins, capped at 30 seconds and
sprinkled with up to 250 ms of jitter.

Defaults: **2 retries** (3 attempts), base **500 ms**, cap **8 s**.

## Coverage

| Path | Where | Notes |
|---|---|---|
| OpenAI | `providers/openai/plugin.ts` | Already had retry + jitter + `Retry-After`; unchanged |
| Anthropic | `providers/anthropic/plugin.ts` | Chat, streaming initial request, model catalogue |
| Google Gemini | `providers/google/plugin.ts` | `generateContent`, `generateContentStream`, catalogue |
| Google file upload | `providers/google/file-plugin.ts` | Already had jittered backoff; unchanged |
| DeepSeek | `providers/deepseek/plugin.ts` | Chat (stream + non-stream) and catalogue |
| Venice | `providers/venice/plugin.ts` | Chat (stream + non-stream) and catalogue |
| Groq | `providers/groq/plugin.ts` | SDK retries disabled (`maxRetries: 0`) so one ladder owns it |
| Groq files | `providers/groq/file-plugin.ts` | Chat and transcription |
| Antigravity | `providers/antigravity/plugin.ts` | Direct `generateContent` / `streamGenerateContent` |
| Cencori vision | `providers/cencori/describe-image.ts` | HTTP status retries only; transport is the connection watcher's job |
| Tensor plan / bridge | `server/inference.ts` | `chat/completions`, `helpers`, model catalogue |
| Auth, billing, leases | `auth/*` | **Intentionally not retried** — state-changing calls |

## Streaming

Only the **initial** request is wrapped. Once a stream has yielded a token, a
retry would duplicate output the consumer already has. `routedChatStream` keeps
its existing reconnect handling for a mid-stream network drop.

### Antigravity quota notices

Antigravity's ACP backend reports an exhausted subscription as ordinary message
text (`Individual quota reached … Resets in …`) and then leaves the turn
unsettled. The ACP stream detects that notice before yielding it and raises a
terminal `usage exhausted` error, so the turn reports the reset time instead of
waiting for the 300-second prompt timeout. The notice is never returned as the
assistant's answer.

## Interaction with the connection watcher

`harness-connection.ts` already waits for the network to return and retries
transport failures. The provider retry layer sits underneath it:

- Provider layer: 3 attempts, short waits, handles 5xx/429 as well as transport.
- Connection watcher: last resort, only for transport, and only before the first
  chunk.

If the provider layer exhausts its budget on a network error, the watcher still
gets its chance after the connection comes back.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `TENSOR_API_RETRIES` | `2` | Extra attempts after the first. `0` disables retrying. |
| `TENSOR_API_RETRY_BASE_MS` | `500` | Base backoff step. |
| `TENSOR_API_RETRY_MAX_MS` | `8000` | Cap on a single wait. |

```bash
# Fail fast on a metered link
TENSOR_API_RETRIES=0 tensor

# More patient on a flaky connection
TENSOR_API_RETRIES=4 TENSOR_API_RETRY_BASE_MS=1000 TENSOR_API_RETRY_MAX_MS=15000 tensor
```

## What the user sees

The retry itself is silent. Only the final outcome is reported:

- **Transient, recovered:** nothing; the turn continues.
- **Rate limited, still failing:** `rate limited (429) — retried with backoff; retry shortly or switch model`
- **Usage exhausted:** `your usage is exhausted — top up, switch provider, or wait for the reset (retrying will not help)`

The distinction is deliberate: the second message invites a retry, the third
does not.

## Code map

| Path | Responsibility |
|---|---|
| `src/tools/providers/retry.ts` | Classification, jitter, `withJitteredRetry`, `ensureOk` |
| `src/tools/providers/retry.test.ts` | Status classes, jitter bounds, abort, Retry-After, env knobs |
| `src/tools/harness-orchestrator.ts` | `describeProviderFailure` wording for quota vs rate limit |

## Tests

```text
$ bun test src/tools/providers/retry.test.ts
 24 pass, 0 fail

$ bun test
 381 pass, 0 fail
```

`tsc --noEmit` reports only the pre-existing `eval/adapters.ts(290,70)` error.

## Limitations

- Retrying cannot fix a wrong model name, a rejected key, or an empty balance.
  Those are classified terminal on purpose.
- A retry multiplies wall-clock time. On a strict per-task deadline, prefer
  `TENSOR_API_RETRIES=1` or a shorter base delay.
- A stream that fails after the first token is not replayed.
- Auth and billing calls are not retried, because a duplicate request there can
  create a second lease or charge.
