# Request prefix-cache audit

Scope: the TUI harness (`basecodeTUI`). Read-only findings before any change.

The request order providers see is `tools` → system prompt → `contextMessages`
(prior turn text, then this turn's memory/task/notices/tool results) → the next
generated reply. Only the in-turn steps matter for prefix caching because the
harness does not persist the tool transcript across turns (see item 8).

| # | Location | What varies | How often | Impact |
|---|---|---|---|---|
| 1 | `src/agent/loop.ts` `toolsFor()` (line ~297) | Rebuilds the tools array on every step; plan mode swaps the whole list | Every step / on a mid-turn mode change | Normally byte-identical, so the serialized prefix is stable. A mid-turn plan-mode flip changes the tools block and invalidates the cache from position 0. |
| 2 | `src/agent/native/tool-schemas.ts` `nativeToolDefinitions()` | Returns a fresh array each call; order is the literal order of the definitions | Every step | Deterministic bytes, but needless allocation and no single session-owned array. |
| 3 | `src/agent/loop.ts` `systemPrompt` (line ~304) | Built once per turn: constant native prompt, or the text protocol prompt derived from the tools | Once per turn | Stable for every step of a turn. Changes only when the turn's plan/web/agent flags differ. |
| 4 | `src/tools/harness-prompts.ts` `buildNativeToolPrompt()` | Nothing: the function ignores every option and returns a fixed four-line string | Constant | No drift. `gitDetail`, `uiDetail`, `mcpInventory`, `repoContext` and `repoMap` are accepted but never rendered in native mode. |
| 5 | `src/tools/harness-orchestrator.ts` `buildNativePrompt()` | Passes `repoMap: ""` deliberately; `buildDecisionPrompt()` is only used for token estimates | Constant | `REPO_MAP` and the `BASECODE.md` body never reach a native request. The decision prompt's repo map is not sent by the tool loop. |
| 6 | `src/tools/harness-orchestrator.ts` `memoryMessages()` | Rebuilt per turn; background memory updates can change `MEMORY` after a turn | Per turn | Inserted at the turn boundary after prior history, so earlier steps stay stable. A changed memory string only affects the new turn, not its own later steps. |
| 7 | `src/agent/context/window.ts` `decisionWindow()` + `boundedHistory()` | Drops the oldest whole messages on **every step** while the transcript is over `contextCompactAtChars` | Every step after the first breach | Sliding single-message eviction: the first dropped index moves forward each step, so the prefix changes every step and no cache can survive. |
| 8 | `src/providers/ModelProvider.tsx` `mapMessagesToSession()` | Rebuilds prior turns from the display transcript with `stripToolMarkers()` / `stripToolCallProse()`; tool results are not stored there | Once per user turn | Across turns the request is re-encoded and prior tool results are absent. Cross-turn cache is therefore best-effort; changing this would change *what* is injected. |
| 9 | `src/agent/context/window.ts` `compactHeavyContext()` / `supersedeHeavyContext()` | Mutate earlier message content in place | Only when called | **Currently unreachable**: `compactContext()` has no caller and `pushVerifiedContext()` is only used by tests. No runtime drift, but the helpers would violate append-only if wired in later. |
| 10 | `src/tools/harness-condense.ts` `condenseContext()` | Implements batch summarisation with 50% hysteresis | Never: no caller | The intended batch compaction exists and is tested, but the loop still uses sliding eviction instead (item 7). |
| 11 | `src/agent/loop.ts` per-step notices (mode, finished sub-agents, steering, diagnostics, connection/ignore notices) | New tail messages | Per step, when present | Appended after history and stored exactly as sent, so earlier messages are untouched. Correct shape already. |
| 12 | `src/tools/harness-invoke.ts` sub-agents | Spawn a separate headless `tensor` process with its own prompt, tools and `--no-memory` | Per invocation | They cannot share the parent prefix; a separate process builds its own session. No change without replacing the sub-agent runtime. |
| 13 | `src/tools/tool-registry.ts` deferred schemas | `registerToolSchemas()` fills a set; `toolSchemaMessages()` is unused. Full help arrives as a `tool_help` **tool result** | On demand | The tools array never changes; the schema text is appended to history. Good for the prefix. |
| 14 | Git diff stats / polling | `getWorkingTreeSummary()` / `getDetailedDiff()` are imported but unused. `gitDetail` toggles prompt policy text only | Constant | No diff stat or 30-second poll reaches a request. |
| 15 | `src/tools/providers/google/plugin.ts`, `deepseek`, `openai`, `anthropic`, `src/server/inference.ts` | Provider usage objects are parsed for text only or not at all; cached-token fields are discarded | Every response | No cached-token telemetry exists today. |

## Changes made for this task

- Tools are built once per turn and memoised per options; the same array is used
  for every step of that turn.
- `decisionWindow()` no longer trims. History is append-only between
  compactions.
- `condenseContext()` is now wired into the step boundary, so a cap breach is
  resolved by one batch summary (with hysteresis) instead of one message per
  step.
- `PromptBuilder` assembles the request and a prefix-drift tracker hashes each
  message, logging the first changed index only under `BASECODE_DEBUG`.
- Provider usage is normalised into input / cached / output counters; cached
  tokens are reported per step and shown in `/usage` when the provider reports
  them.

## Deliberately not changed

- `BASECODE.md` stays a one-line pointer, and `REPO_MAP` stays out of the native
  prompt. Moving either into the stable prefix would add permanent tokens; the
  current choice is already stable.
- `MEMORY.MD` stays at the turn boundary rather than in the session-wide static
  prefix, because it can change after background memory updates. Hoisting it
  would make those updates invalidate the prefix mid-session.
- Cross-turn history is still rebuilt from the display transcript. Persisting
  prior tool results would change what context is injected and can change task
  accuracy, so it is reported rather than changed.
- Sub-agents remain separate processes with their own prefixes.
- Plan mode still removes mutating tools between turns; within a turn the tool
  list is frozen so a live mode toggle cannot invalidate the prefix. The loop
  already refuses mutating calls by name.
- `compactHeavyContext()` remains unwired. Wiring it per step would reintroduce
  in-place early-message edits; batch condensation covers the same need.
