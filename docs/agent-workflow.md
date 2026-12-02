# Agent turn workflow

`HarnessOrchestrator.runAgent` runs every turn through one loop:

```text
system prompt -> model -> tool calls -> tool results -> model -> ... -> no tool calls
```

The turn ends when the model returns a reply with no tool calls. There is no
pipeline, no investigation phase, no final-synthesis stage and no conversational
short-circuit. The full engineering record for the rewrite is in
[minimal-agent-loop-and-inline-diffs.md](./minimal-agent-loop-and-inline-diffs.md);
this page describes what happens at runtime now.

## The loop

`src/agent/loop.ts` owns the turn. `HarnessOrchestrator.toolLoop()` resolves the
active provider and calls `runToolLoop(host, ctx, state, decisionModelId, isPlanMode, native)`.

| Step | Behaviour |
| --- | --- |
| Seed context | Memory messages plus one `TASK: …` user message. Pasted content, the saved-skill catalog, the agent roster, user answers and attachments are added by `runAgent`. |
| Ask the model | Native providers receive a `tools` array; text-only backends receive the same tool list in a short prompt. |
| Run calls | Each call passes plan-mode filtering, path resolution, permissions, a pre-mutation snapshot, the built-in tool, diff recording, marker emission and post-edit diagnostics. |
| Push results | Native providers get exactly one `role: "tool"` result per call. Text-only providers get a plain `user` message labelled with the call it answers. Tool errors are returned as results, not thrown. |
| Repeat | Continue until the reply has no tool calls. |

### Stop conditions

| Condition | Behaviour |
| --- | --- |
| No tool calls | The reply becomes the user-facing answer and the turn ends. |
| User interrupt | The loop breaks at the top of the next iteration. |
| `maxSteps` / `MAX_TOOL_ITERATIONS` | Stops with a visible “Stopped after N steps” line. `MAX_TOOL_ITERATIONS` is 100; a host `maxSteps` above zero replaces it. |
| Repeated failed call | A third identical failed call is skipped without executing it. Five consecutive unsuccessful calls stop the turn with the failure reason. |
| No workspace change | In build mode, 12 read-only calls produce a “write the edit you already have context for” nudge; 20 stop the turn. Plan mode is exempt because it is read-only by design. |
| Sub-agent not requested | `invoke_agent` is absent from the tool list and refused at execution time unless the user explicitly asked for a sub-agent (`@name`, a named agent next to an invoke verb, or “use a sub-agent”). |
| Provider failure | The error is reported and the turn stops. |
| Policy stop | Remaining calls receive a synthetic “not run” result so no `tool_use` is left dangling. |

### Output-limit continuation

The only message the loop injects on its own is the OpenCode-style continuation
for a reply cut off by the output-token limit:

```ts
const OUTPUT_LIMIT_NUDGE =
  "Your last response hit the output token limit (stop reason: length). " +
  "Do not apologize, recap, or repeat yourself. " +
  "Break the remaining work into smaller pieces.";
```

It fires only when the provider returned `finishReason === "length"`, only when
the reply contained no tool calls, and at most twice. A normal no-tool reply
ends the turn immediately.

### Thinking

Thinking blocks are preserved end to end. The assistant message is stored with
its thinking before its tool results, and the loop never rewrites, merges or
strips a block or its signature. Anthropic additionally sends
`anthropic-beta: interleaved-thinking-2025-05-14` when thinking is enabled.

### Transcript repair

`repairToolCycle()` runs before the transcript is saved. Any assistant
`tool_use` that was interrupted before it produced a result gets a synthetic
result, so the request never contains a dangling call.

## Tool protocols

| Provider | Protocol |
| --- | --- |
| `OPENAI`, `DEEPSEEK`, `ANTHROPIC`, `GOOGLE` | Native tool calling through `routedChatWithTools()` |
| Everything else, including ACP subscriptions | Compact JSON text protocol through `routedChat()` |

The text protocol is one object per step:

```json
{"tool":"<name>","args":{...}}
```

A reply with no parseable JSON object is a final answer. The raw reply stays in
the transcript. ACP backends are told that the calling agent executes tools and
that a tool call should be described only in the format the request asks for.

The text protocol never carries the native wire shape. Its assistant message is
ordinary text (the raw JSON call) and its tool result is a `user` message
labelled `[Tool Output — <call>]`. An assistant `tool_calls` entry and a
`role: "tool"` result are an OpenAI/DeepSeek/Anthropic contract that requires a
declared `tools` array; a gateway model that receives them without one cannot
pair the result with its call. That is how a `read` turns into repeated reads
until the step ceiling: the turn looks stuck, and new input is queued as
steering instead of starting a new task.

The text path also recovers native markup that gateway models emit instead of
JSON — DSML (`<| | DSML | | invoke …>`), `<function_calls>`, and `<tool_call>`
dialects. The call runs normally and the markup is never rendered; see
[native-tool-calls.md](./native-tool-calls.md#xml-and-dsml-fallback).

See [native-tool-calls.md](./native-tool-calls.md) for the surface, aliases and
plan-mode rules.

## Tools

The native surface is:

```text
read, grep, glob, lsp, check, edit, write, shell, web_search, browser, figma,
design_compare, mcp, load_skill, tool_help, bg, ask_user_question, invoke_agent
```

`check` runs the project's own typecheck, tests, lint or build and returns only
the failures, so diagnosis costs one compact result instead of a full log.
`write` takes a mode, and `mode: "append"` maps onto the internal append tool.
`lsp`, `mcp`, the UI tools, `load_skill`, background processes, questions and
sub-agents are unchanged from before the loop rewrite.

### Plan mode

Plan mode is a hard boundary. The schemas offered to the model omit `edit`,
`write`, `shell`, `bg` and `invoke_agent`, and the loop independently rejects a
cached or gateway call to any of them. `mcp` is limited to read-only operations,
`browser` to read-only operations, and `lsp` refuses `format`,
`organizeImports` and `rename`. See [plan-mode.md](./plan-mode.md).

## Project guide discovery

When the workspace is initialized, `loadWorkspace()` calls `loadRepoContext()`
and looks for a project guide:

1. `BASECODE_README_ID`, if set
2. `TENSOR.md`
3. `AGENTS.md`

Matching is case-insensitive, a root-level guide wins over a nested one, and
`TENSOR.md` wins a tie with `AGENTS.md`. The first match is stored as the repo
guide (`BASECODEMD` / `REPO_CONTEXT`).

The loop does not inline the guide. The system prompt carries a one-line pointer
naming the file that was actually loaded; the agent reads it with the `read`
tool when the task needs project background. If neither file exists, the pointer
says so and suggests `/init`. `/init` writes `BASECODE_FILE` (`TENSOR.md` by
default) and updates the pointer.

See [repo-guide.md](./repo-guide.md) for the discovery order, precedence rules,
override, tests and limitations.

## Inline diffs

Every mutation is shown inline, whatever tool produced it.

- `write` / `edit` / `append` and mutating `lsp` operations snapshot their target
  with `takeFileSnapshot()`.
- Shell commands are snapshotted unless `isReadOnlyShellCommand()` proves them
  read-only. The snapshot is a git working-tree tree, so `rm`, `mv`,
  redirects, inline scripts and `git checkout` are all seen.
- `recordShellDiff()` returns `FileDiff[]`; per-file snapshots are merged in for
  ignored files that git does not report.
- `ToolCall` in `src/components/Message/index.tsx` renders every diff attached to
  a call, so one command that changes several files shows all of them.

The snapshot uses a throwaway `GIT_INDEX_FILE`, so the user's real index is
never touched. See [minimal-agent-loop-and-inline-diffs.md](./minimal-agent-loop-and-inline-diffs.md)
for the repo-root handling and rendering details.

## Language server diagnostics

`lsp` is a read-only tool with five query operations (`diagnostics`, `symbols`,
`definition`, `references`, `hover`) and three write operations (`format`,
`organizeImports`, `rename`). Write operations are treated as mutations and
refused in plan mode.

After a successful `write`, `edit`, `append` or mutating `lsp` operation, the
loop calls `lspDiagnosticsForEdit()`. It also diagnoses each file a shell command
changed, skipping deleted and binary files and capping the batch at eight. Each
check is raced against a 1.2-second deadline so a slow server cannot stall the
turn.

Diagnostics are appended after the tool result, so every `tool_use` stays
adjacent to its `tool_result`:

```text
[System] LSP diagnostics for <path> after the edit:
<diagnostics>
Fix these before claiming the change is complete.
```

Before an edit, `warmLspForFile()` starts the server for that file's extension in
the background, so the diagnostic request usually runs against an initialized
client. Nothing starts at boot.

For detection, the server lifecycle, document sync and the diagnostics protocol,
see [lsp.md](./lsp.md).

## Undo and redo

`/undo` restores the per-file snapshots taken before each mutation for the
current user turn. It removes the last user message and every response after it,
puts the prompt back in the composer, and deletes files the turn created.
`/redo` reverses that. Undo is refused while a turn is running and for a session
loaded from disk (messages persist, snapshots do not).

A command whose targets the parser cannot name (`rm`, `mv`, inline scripts) now
shows a diff from the git tree, but those files are not added to the undo
history. Extending undo to tree-only changes needs the pre-command blobs.

## Token budget

Each iteration resends the system prompt, memory, the task and the live
transcript. The loop prunes and condenses old tool output against the compiled
context budget; see [token-consumption.md](./token-consumption.md) for the
watermarks, the pruner and the measured per-turn numbers.

## What was removed

| Removed | Replacement |
| --- | --- |
| Investigation phase (`src/agent/investigation/*`) | `read`, `grep`, `glob` and `lsp` inside the loop. |
| Final synthesis (`src/agent/turn/*`) | The loop's final no-tool reply. |
| Conversational short-circuit and vague-reply redirect | The same model loop, with tools available, for every message. |
| Jev continuation guard and `need_more_steps` override | A no-tool reply ends the turn. |
| Progress / stall guard | The tool-iteration cap and the user interrupt. |
| Repo-map and diff preloading | The model asks for what it needs. |
| Tool recommendations and preload groups | Static tool schemas (`tool_help` loads deferred ones). |
| Harness-owned plan and reasoning scaffolding | None; the model manages its own work. |

The classifier helpers in `src/tools/harness-core.ts` (`classifyConversational`,
`allowsConversationalShortCircuit`, `hasConcreteAntecedent`) still exist and are
covered by tests, but no runtime path calls them. See
[vague-replies.md](./vague-replies.md).

## Related documents

- [minimal-agent-loop-and-inline-diffs.md](./minimal-agent-loop-and-inline-diffs.md)
  — the rewrite, commits and diff/LSP pipeline in detail
- [native-tool-calls.md](./native-tool-calls.md) — native and text tool protocols
- [integrity.md](./integrity.md) — read ledger, falsification and change tracking
- [plan-mode.md](./plan-mode.md) — the read-only tool surface
- [lsp.md](./lsp.md) — the LSP client and operations
- [subagents.md](./subagents.md) — `invoke_agent`
- [resumable-sessions.md](./resumable-sessions.md) — session persistence
