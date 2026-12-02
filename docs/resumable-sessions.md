# Resumable sessions and context-window detection

Tensor keeps a local transcript store per workspace so a conversation survives a
restart and can be resumed with `/resume`. The same change also made the status
bar's context-window figure accurate for decorated (ACP) model ids.

## Storage

Sessions live beside the other per-repo stores:

```
~/.tensor/<workspace-folder>/
├── SESSIONS.json
├── REPO_MAP.json
└── MEMORY.MD
```

`<workspace-folder>` is `path.basename(process.cwd())`. `SESSIONS.json` is an
array of stored sessions:

```json
[
  {
    "id": "uuid",
    "title": "Fix the CSV parser",
    "createdAt": 1760000000000,
    "updatedAt": 1760000000000,
    "messages": [{ "id": 1, "type": "user", "msg": "…" }],
    "mode": "build",
    "tokenSnapshot": {
      "lastRequest": 2400,
      "lastOutput": 90,
      "peakContext": 2600,
      "transcriptContext": 2100,
      "sessionInput": 12000,
      "sessionOutput": 480,
      "requests": 7,
      "lastCachedInput": 1800,
      "lastCachedReported": true,
      "lastUsageProvider": "ANTHROPIC",
      "sessionCachedInput": 6000,
      "cachedRequests": 4,
      "cachedUnavailableRequests": 3
    }
  }
]
```

### Older files still load

`readStore` passes every payload through `normalizeStoredSessions`, so an
upgrade never hides a conversation that an older Tensor build saved. Accepted
shapes:

| Legacy shape | Normalised to |
| --- | --- |
| `{ "sessions": [...] }`, `{ "history": [...] }` | the inner array |
| a map keyed by session id (`{ "<id>": {...} }`) | one session per value, id taken from the key |
| a single session object | a one-entry store |
| numeric/missing `id`, `sessionId`/`uuid` aliases | a string id (missing ids get a stable `legacy-…` id) |
| `created_at` / `updated_at` / `timestamp` | `createdAt` / `updatedAt` |
| `history` / `transcript` / `chat` | `messages` |
| messages with `role` + `content` instead of `type` + `msg` | `type` + `msg` |
| `human`/`assistant`/`system` roles | `user`/`bot`/`notice` |
| content-block arrays | joined text |
| duplicate or missing message ids | unique numeric ids |

A record is only dropped when it has no id, no title and no readable messages.
Anything that loads is written back in the canonical shape on the next save, so
the legacy form is upgraded in place.

## Session lifecycle

- **Start** — the first non-empty transcript starts a session: id, `createdAt`,
  a fallback title from the first user message, and an immediate save.
- **Save** — transcript writes are debounced (300 ms) and serialized through a
  promise chain, so streaming updates cannot interleave or tear the file.
- **Cap** — every stored session keeps at most **50 messages**. When a new one
  would exceed the cap, the oldest is dropped.
- **Session cap** — a repo keeps at most **15 saved sessions**. Creating a new
  session when 15 already exist deletes the oldest one (by creation time), so
  the store cannot grow without bound.
- **Titles** — after the first save, Tensor asks the active model for a short
  title (3–6 words). A failed or empty title leaves the fallback in place; title
  generation never blocks or breaks a turn.
- **Detach on empty** — `/new`, `/clear`, or returning Home clears the live
  transcript without deleting the saved session. The next message starts a new
  session instead of overwriting the old one.
- **Teardown** — a pending debounced save is flushed on unmount.

## Context and mode preservation

Each session owns its token counters, and every save stores a `tokenSnapshot`
alongside that session's transcript. Saving happens while the session is still
active, so the snapshot contains only that session's usage.

Selecting a session restores the snapshot before the transcript is hydrated.
The status bar therefore resumes at the same context percentage and `/usage`
keeps the session's input/output/request totals instead of starting from zero.
The plan/build mode is stored with the session too, so resuming restores the
mode that session was last in (the global `MODE.json` value remains the default
for new sessions).

Deleting the active session, `/new`, and `/clear` reset the counters so the next
session cannot inherit the previous totals.

Sessions saved by an older Tensor build have no `tokenSnapshot` or `mode`. They
load normally and the context meter falls back to estimating the stored
transcript; the current mode is kept. A missing or malformed snapshot never
drops the session.

## `/resume`

`/resume` opens the session picker (newest first).

| Key | Action |
| --- | --- |
| `↑` / `↓` | Move the cursor |
| `Enter` | Load the selected session |
| `Ctrl+D` | Delete the selected session |
| `Ctrl+X` | Close the picker |

Selecting a session hydrates `ModelProvider` through a `hydrating` guard, so the
`sessionMessages` effect does not mistake the load for a brand-new session and
overwrite it. The route changes to `/new-session`.

## Context-window detection

`getModelContextWindow(model)` in `src/components/utils.ts` resolves a model's
window from its provider table:

1. Prefer the bare name/id with ACP decorations removed:
   `name (Claude Code)` and `codex-…[medium]` suffixes are peeled off.
2. Bias the resolver order by provider hints (`claude`/`anthropic`,
   `codex`/`openai`).
3. Re-add the vendor prefix when an ACP display name dropped it
   (`Sonnet 4.6` → `claude-Sonnet 4.6`).
4. Fall back to the model's own `context_window`, then to the family's default.

This keeps the status bar's `Context Window:` value correct for Google,
Anthropic, OpenAI, Grok, open-source, and ACP-backed models.

## Files

- `src/providers/SessionProvider.tsx` — store, picker, persistence, titles,
  token-snapshot and mode capture/restore.
- `src/providers/session-store.ts` — the 15-session per-repo cap
  (`MAX_STORED_SESSIONS`, `capStoredSessions`) and the legacy normalisers
  (`normalizeStoredSessions`, `normalizeStoredSession`,
  `normalizeStoredMessage`, `capStoredMessages`).
- `src/providers/session-store.test.ts` — cap, eviction, legacy-format and
  token-snapshot/mode coverage (wrappers, maps, numeric ids, `role`/`content`
  messages, duplicate ids, message cap).
- `src/tools/token-snapshot.ts` — the serialisable snapshot shape and its
  defensive normaliser.
- `src/tools/token-snapshot.test.ts` — snapshot normalisation and aliases.
- `src/tools/harness-token-snapshot.test.ts` — orchestrator get/restore/reset.
- `src/layouts/RootLayout.tsx` — mounts `SessionProvider`.
- `src/components/Menu/commands.tsx` — `/new`, `/resume`, `/clear`.
- `src/components/utils.ts` — `getModelContextWindow`.
- `src/components/utils.test.ts` — resolver coverage.

## Verification

- `bun test src/components/utils.test.ts` covers decorated ACP ids, vendor
  prefixes, fallbacks, and the unknown-model case.
- `bun test src/providers/session-store.test.ts` covers the 15-session cap
  (eviction, trimming, the `updatedAt` fallback, input immutability), the
  message cap, legacy loading, and persisted token snapshots and modes.
- `bun test src/tools/token-snapshot.test.ts` covers malformed values, legacy
  aliases, clamping and the zeroed snapshot.
- `bun test src/tools/harness-token-snapshot.test.ts` covers round-trip,
  reset-on-missing, and copy semantics.
- Full suite at the time of this change: **1198 tests passing, 1 skipped**.

## Limitations

- The store is keyed by the workspace folder's basename, so two different
  directories with the same name share one store.
- Only the most recent 50 messages of each session are persisted.
- Titles are best-effort; a model outage simply keeps the fallback title.
