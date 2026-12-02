# Minimal agent loop, git-backed diffs and post-edit LSP

This document records the loop rewrite and the follow-up work on inline diffs and
post-edit diagnostics. It is the current description of how a Tensor turn runs.
Where an older document describes the decision pipeline, investigation phase,
final synthesis or conversational short-circuit, this document supersedes it.

Commits:

| Commit | Message |
| --- | --- |
| `2e2e28ab` | `fix: resolve context windows for ACP-imported models` |
| `dc831038` | `feat: enable interleaved thinking beta and expose provider finish reasons` |
| `ebff68b5` | `refactor: move the read-only shell allowlist into policy` |
| `54dfab64` | `refactor: replace the decision loop with a single tool loop` |
| `265693fa` | `refactor: delete turn and investigation middleware` |
| `80474c00` | `fix: let ACP backends emit harness tool calls` |
| `6edec56b` | `feat: show git diffs for every mutation and run LSP after edits` |

---

## 1. The loop

### 1.1 One cycle

`src/agent/loop.ts` now owns the whole turn:

```text
system prompt -> model -> tool calls -> tool results -> model -> ... -> no tool calls
```

The turn ends when the model returns a reply with no tool calls. There is no
plan field, no intent enum, no `needs_more_steps` flag and no synthesis stage.

`runToolLoop(host, ctx, state, decisionModelId, isPlanMode, native)` is the only
entry point. `HarnessOrchestrator.toolLoop()` resolves the active provider and
passes `native = true` for providers that accept a `tools` array.

### 1.2 Two tool protocols

| Provider | Protocol |
| --- | --- |
| `OPENAI`, `DEEPSEEK`, `ANTHROPIC`, `GOOGLE` | Native tool calling through `routedChatWithTools()` |
| Everything else, including ACP subscriptions (`CODEX`, `CLAUDE_CODE`, `OPENCODE`, `HERMES`) | Compact JSON text protocol through `routedChat()` |

The text protocol is deliberately small:

```json
{"tool":"<name>","args":{...}}
```

A reply with no parseable JSON object is a final answer. The raw reply is kept in
the transcript so the next request sees what the model said.

### 1.3 Interleaved thinking

Thinking blocks are preserved end to end:

- `routedChatWithTools()` returns `thinking` and `finishReason`.
- The assistant message is persisted with `thinking` before its tool results.
- The loop never rewrites, merges or strips thinking blocks or their signatures.
- The text fallback also stores its thinking blocks.

Anthropic additionally sends the beta header required for interleaved thinking:

```text
anthropic-beta: interleaved-thinking-2025-05-14
```

The header is sent only when extended thinking is enabled.

### 1.4 The output-limit continuation

The only message the loop injects on its own is the OpenCode-style continuation
for a reply cut off by the output-token limit:

```ts
const OUTPUT_LIMIT_NUDGE =
  "Your last response hit the output token limit (stop reason: length). " +
  "Do not apologize, recap, or repeat yourself. " +
  "Break the remaining work into smaller pieces.";
```

Rules:

- Only when the provider returned `finishReason === "length"`.
- Only when the reply contained no tool calls.
- At most two continuations (`MAX_OUTPUT_CONTINUATIONS = 2`).
- A normal no-tool reply ends the turn immediately.

### 1.5 Stop conditions

| Condition | Behaviour |
| --- | --- |
| No tool calls | The turn ends and the reply becomes the answer. |
| User interrupt | The loop breaks at the top of the next iteration. |
| `maxSteps` / `MAX_TOOL_ITERATIONS` | The loop stops with a visible “Stopped after N steps” line. |
| Provider failure | The provider error is reported and the turn stops. |
| Policy stop | Remaining calls receive a synthetic tool result so no `tool_use` is left dangling. |

`MAX_TOOL_ITERATIONS` is `100`. A host `maxSteps` value greater than zero replaces
it.

### 1.6 Tool execution

For each call the loop:

1. Rejects plan-mode calls that are not in the read-only surface.
2. Handles `tool_help`, `ask_user_question`, `invoke_agent` and `bg_*` specially.
3. Resolves the target path under the workspace.
4. Asks the permission engine.
5. Captures an undo/diff snapshot before a mutation.
6. Executes the built-in tool.
7. Records the diff.
8. Settles and emits the tool marker.
9. Pushes exactly one result: `role: "tool"` for native providers, or a `user` message for the text protocol.
10. Runs post-edit LSP diagnostics when the call changed a file.

Tool errors are returned as tool results. They do not throw out of the loop.

A final pass, `repairToolCycle()`, guarantees that every assistant `tool_use`
has a matching tool result before the transcript is saved. This matters when an
interrupt lands between the assistant message and its results.

### 1.7 Steering while the turn runs

Typing during a running turn does not start a second turn. `NewSession` routes a
plain-text submission to `HarnessOrchestrator.steer()`, which appends it to a
`SteeringQueue` (`src/agent/steering.ts`). The loop drains that queue at the top
of every iteration and pushes one `user` message:

```
The user corrected you while you were working.
- <correction>
```

The model therefore sees the correction before its next decision, without a new
turn. The transcript also receives a `- Steering: <correction>` line, and the
input area lists queued corrections until they are picked up.

Anything left when the turn ends — a correction typed while the final model call
was already in flight — is re-submitted as a normal user message by the
turn-settle path, so the auto-turn effect applies it immediately. An interrupted
turn keeps its queue instead, because the user stopped the turn on purpose.
Submissions with attachments still use the queued-turn path: the steering
channel is text-only.

### 1.8 Project-context order

Both system prompts (native and text protocol) tell the model to read
`TENSOR.md` or `AGENTS.md` for project background **before** `README.md`, and to
use `README.md` only when neither guide exists. `findRepoGuide()` already
resolves the guide (`TENSOR.md` wins over `AGENTS.md`; root wins over nested),
so the prompt rule and the resolver agree.

---

## 2. What was removed

### 2.1 Deleted files

| Path | What it did |
| --- | --- |
| `src/agent/native/loop.ts` | The old native-tool decision loop. |
| `src/agent/turn/*` | Turn pipeline, final synthesis and conversational stage. |
| `src/agent/investigation/*` | Read-only investigation phase and brief parsing. |
| `src/agent/native/progress.ts` | Stall/no-progress guard. |
| `src/agent/native/plan-policy.ts` | Harness-owned plan derivation. |
| `src/agent/native/reasoning.ts` | Structured reasoning note rendering. |

### 2.2 Removed middleware

- Nudge and reminder injection, except the output-limit continuation.
- Investigation phase, final synthesis and conversational short-circuit.
- Jev continuation guard and the `need_more_steps` override.
- Progress/stall guard.
- Repo-map and diff preloading in `runAgent`.
- Semantic-search pre-pass.
- Tool recommendations and preload groups.
- MCP inventory and Figma auto-note injection.
- Harness-owned plan/reasoning scaffolding.

### 2.3 Removed from `runAgent`

The turn now seeds only data the model cannot discover cheaply:

- pasted content
- the saved-skill catalog
- the agent roster
- user answers
- attachments

Everything else is a tool call away.

### 2.4 Behaviour changes to know about

- **Casual chat no longer short-circuits.** A message like “hi” or “thanks” goes
  through the same model loop with tools available. It ends normally when the
  model replies without a tool call. The separate conversational classifier and
  vague-reply redirect are gone.
- **No investigation phase.** The model investigates with `read`, `grep`, `glob`
  and `lsp` inside the loop.
- **No synthesis stage.** The loop’s final no-tool reply is the user-facing
  answer.
- **No progress guard.** The only length limit is the host’s `maxSteps` /
  `MAX_TOOL_ITERATIONS`, plus the user interrupt.

---

## 3. What was kept

The rewrite removed loop middleware, not tool capabilities.

Kept:

- `read`, `grep`, `glob`, `edit`, `write`, `append`, `shell`
- `lsp` and `lsp_install`
- `mcp`
- `load_skill`
- `web_search`, `browser`, `figma`, `design_compare`
- `bg` background processes
- `ask_user_question`
- `invoke_agent` sub-agents
- session persistence and session resumption
- permission authorization
- plan-mode read-only tool filtering and operation checks
- diff snapshots and `/undo`
- interleaved thinking

---

## 4. Provider work

### 4.1 Interleaved thinking beta

`src/tools/providers/anthropic/plugin.ts` sends
`anthropic-beta: interleaved-thinking-2025-05-14` when thinking is enabled.

### 4.2 Finish reasons

Native tool calls now return the provider’s `finishReason`:

- `src/tools/providers/openai/plugin.ts`
- `src/tools/providers/deepseek/plugin.ts`
- `src/tools/providers/anthropic/plugin.ts`

`HarnessOrchestrator.routedChatWithTools()` propagates it, and the loop uses it
for the output-limit continuation.

### 4.3 ACP-imported model context windows

Previously an ACP-imported model could report a missing or wrong context window,
which made the footer meter and compaction watermarks wrong.

The fix:

- Extracted the pure resolver to `src/constants/model-context-window.ts`.
- Normalizes ACP ids from `provider:model` to `provider/model`.
- Re-exports `getModelContextWindow` from `src/components/utils.ts`.
- Attaches `context_window` to ACP catalogues in `modelsFromSession`.
- Enriches catalogues in `fetchAllProviderModels`.

### 4.4 ACP text preamble

ACP is a text-only backend. The old preamble said “Do not call tools”, which made
the text tool protocol impossible: the model refused to emit the JSON call.

The preamble now says the calling agent executes tools and that a tool call
should be described only in the format the request asks for. This keeps the
text fallback agentic without letting the ACP server run tools on its own.

---

## 5. Git-backed inline diffs

### 5.1 The problem

Inline diffs were reliable for `write` / `edit` / `append` and for a small set of
shell mutations the regex in `detectShellMutation()` recognised. They were
missing for:

- `rm`
- `mv`
- `cp`
- `touch`
- `mkdir`
- inline Python/Node scripts
- `git checkout`, `git apply`, and similar commands
- redirects that the parser did not name

The tool call still succeeded, but the transcript showed no diff.

### 5.2 The fix

Shell mutations now use a git working-tree snapshot as the source of truth.

Before a shell command:

```ts
const tree = takeSnapshot(cwd);
```

After the command:

```ts
const diffs = getDiffSince(tree, Infinity, cwd);
```

`takeSnapshot()` uses a throwaway `GIT_INDEX_FILE`, so the user’s real index is
never touched. It respects `.gitignore`, includes untracked files, and records
deletions and renames.

Per-file snapshots are still taken for parsed targets. They are merged with the
git diffs and fill the gap for ignored files that git does not report.

### 5.3 When a snapshot is taken

The loop snapshots a shell command unless `isReadOnlyShellCommand()` proves it
read-only:

```ts
if (shellCommand && !isReadOnlyShellCommand(shellCommand)) {
  shellSnap = host.captureShellSnapshot?.(shellCommand) ?? null;
}
```

This is intentionally conservative. A command such as `python script.py`,
`bun run build` or `git checkout .` gets a snapshot even though the shell-guard
regex would not classify it as a mutation.

### 5.4 Repo-root handling

`takeSnapshot(cwd?)`, `getDiffSince(before, limit?, cwd?)` and the internal `git`
helper now accept a workspace directory. The repo root is resolved with
`git rev-parse --show-toplevel`, so a snapshot taken in a worktree or a temp repo
is diffed in the correct repository.

Repos with no commits are handled with `git read-tree --empty` instead of a
stale shared index.

### 5.5 Rendering

`HarnessOrchestrator.recordShellDiff()` now returns `FileDiff[]` instead of a
count. The loop uses those diffs for two things:

1. storing them for the inline transcript
2. running post-edit LSP diagnostics on the changed files

`ToolCall` in `src/components/Message/index.tsx` renders **every** diff attached
to a call. A shell command that changes several files now shows each one,
labelled with its path. The summary becomes `N files changed`.

`InlineDiff` already supports added, deleted and modified rows, so a deletion
renders as removal lines and a creation renders as addition lines.

### 5.6 Collapsed shell runs

A turn that runs several shell commands used to print one `Bash(...)` block per
command. Runs of **two or more consecutive shell calls** now collapse into one
row:

```
● Ran 3 shell commands                       ▸ click to show
  ⎿ 2 files changed
```

Clicking the row expands it into the individual `ToolCall` blocks (`Bash(cmd)`,
the result summary and any inline diffs); clicking again hides them. A single
shell call is still rendered as its own row, and non-shell tools are never
grouped.

The grouping is a render concern only: `groupShellRuns()` in
`src/components/Message/shell-groups.ts` walks the parsed segments and combines
adjacent `tool` segments whose name is `shell`. A text block or another tool
breaks the run, so the transcript order is preserved. Because segments are the
same objects the marker parser produces, expansion state survives streaming
updates: the group keeps the key `shells<index of first call>`.

`ShellCommands` lives in `src/components/Message/index.tsx`. It reads the diffs
attached to the grouped calls so the collapsed row can still report
`N files changed` without printing the diff bodies.

### 5.7 Undo limitation

`/undo` records the per-file snapshots produced by the parser. A command whose
targets the parser cannot name (`rm`, `mv`, inline scripts) now shows an inline
diff from the git tree, but those files are not added to the undo history.
Extending undo to tree-only changes would require reading the blobs from the
pre-command tree.

---

## 6. Post-edit LSP diagnostics

The old native loop ran diagnostics after a successful mutation. The loop
rewrite dropped that behaviour; it has been restored.

### 6.1 Before an edit

For `write`, `edit` and `append`, the loop warms the language server asynchronously:

```ts
void warmLspForFile(localDir, filePath);
```

This starts the server while the edit is being prepared, so the diagnostic
request does not pay the spawn cost.

### 6.2 After an edit

After a successful `write`, `edit`, `append` or mutating `lsp` operation:

```ts
await notePostEditDiagnostics(ctx, localDir, filePath, displayPath);
```

`notePostEditDiagnostics()` calls `lspDiagnosticsForEdit()` with a 1.2-second
race. When diagnostics exist, it appends:

```text
[System] LSP diagnostics for <path> after the edit:
<diagnostics>
Fix these before claiming the change is complete.
```

The message is appended **after** the tool result, so every `tool_use` stays
adjacent to its `tool_result`.

### 6.3 After a shell mutation

Every changed file from the shell diff is diagnosed, except deleted and binary
files. The loop caps this at eight files so a large `git checkout` cannot stall
the turn.

If no language server is installed for a file, `lspDiagnosticsForEdit()` returns
`null` and nothing is injected.

---

## 7. Read-only shell allowlist

The old allowlist lived in `src/agent/investigation/readOnly.ts`. Deleting the
investigation phase would have removed the predicate used by mutation tracking,
so it moved to:

```text
src/agent/policy/read-only-shell.ts
src/agent/policy/read-only-shell.test.ts
```

`isReadOnlyShellCommand()` is deliberately conservative:

- Allowed: `cat`, `head`, `tail`, `rg`, `grep`, `find`, `ls`, `git status`,
  `git diff`, `git log`, `pwd`, `which`, `bun --version`, `cd … && ls`, pipes
  between allowed commands.
- Rejected: redirects, command substitution, backgrounding, `rm`, `mv`, `cp`,
  `touch`, `npm install`, `git commit`, `git checkout`, `sudo`, and anything
  not in the allowlist.

The loop uses it for two decisions:

- whether a shell call may have mutated the workspace (`toolMayMutateWorkspace`)
- whether a shell call needs a git snapshot before it runs

---

## 8. Token-budget benchmark

`scripts/token-budget.ts` used to model the investigation phase and the old
decision prompt. It imported `INVESTIGATION_MAX_STEPS` from a deleted module and
no longer described the runtime.

It now measures:

- native system prompt tokens
- text fallback prompt tokens
- native tool schema tokens in build and plan mode
- the heavy-context, tool-output and memory character caps
- a representative ten-step turn

It no longer imports any deleted middleware.

---

## 9. Verification

### 9.1 Static checks

```bash
bun run typecheck
```

Clean.

### 9.2 Test suite

```bash
bun test
```

Result after the loop rewrite:

```text
1050 pass
1 skip
0 fail
```

Result after the diff and LSP changes:

```text
1052 pass
1 skip
0 fail
```

The increase is the two new shell-diff tests for deletion and rename.

### 9.3 Real multi-step task

Task, run headless on the active ACP model:

```text
Create note.txt containing exactly hello-loop. Then read it back with your
read tool and tell me its contents.
```

Observed tool sequence:

```text
write(note.txt) -> successfully wrote 10 characters
read(note.txt)  -> hello-loop
```

Final answer and file contents were correct.

A second run exercised shell mutations in a temp git repo:

```text
rm a.txt && printf 'hello' > b.txt && git status --short
```

Recorded inline diffs:

```text
deleted:a.txt(+0-2), added:b.txt(+1-0)
```

A read-only shell command (`ls -la && git status --short`) recorded no diff.

### 9.4 What broke during implementation

| Problem | Fix |
| --- | --- |
| `mutation-tracking.test.ts` failed because the first local read-only copy treated `bun install`, `npm install` and `echo` as read-only. | Restored the conservative allowlist as `src/agent/policy/read-only-shell.ts`. |
| The real ACP task initially refused to call tools because the ACP preamble said “Do not call tools”. | Softened the preamble to describe the calling agent executing tools. |
| `scripts/token-budget.ts` imported the deleted investigation module. | Rewrote the benchmark for the new loop. |
| Shell diffs missed deletions and renames because `detectShellMutation()` is regex-based. | Switched shell snapshots to a git working-tree snapshot plus per-file fallback. |

---

## 10. File map

### Loop

| File | Role |
| --- | --- |
| `src/agent/loop.ts` | The single loop, text protocol, output-limit continuation, post-edit diagnostics, steering drain. |
| `src/agent/steering.ts` | Queue for corrections typed while a turn is running. |
| `src/agent/native/tool-schemas.ts` | Native tool definitions and plan-mode filtering. |
| `src/agent/native/map-call.ts` | Provider call to harness decision mapping. |
| `src/agent/native/target.ts` | Workspace path resolution. |
| `src/agent/tools/execute.ts` | Built-in tool execution. |
| `src/tools/harness-orchestrator.ts` | `runAgent`, loop host, tool records, diffs, undo. |

### Diffs

| File | Role |
| --- | --- |
| `src/components/DiffView/index.tsx` | Git tree snapshots, per-file snapshots, diff rendering. |
| `src/components/Message/index.tsx` | Renders every diff attached to a tool call; collapsed shell runs. |
| `src/components/Message/shell-groups.ts` | Groups consecutive shell calls for the collapsible row. |
| `src/tools/shell-diff.ts` | Shell snapshot and diff assembly. |
| `src/tools/shell-diff.test.ts` | Deletion, rename and per-file diff tests. |

### Policy

| File | Role |
| --- | --- |
| `src/agent/policy/read-only-shell.ts` | Conservative read-only shell predicate. |
| `src/agent/policy/shell-guard.ts` | Shell misuse detection and mutation target parsing. |
| `src/agent/policy/permissions.ts` | Permission authorization. |

### Providers

| File | Role |
| --- | --- |
| `src/tools/providers/anthropic/plugin.ts` | Interleaved-thinking beta, native tool calls, finish reason. |
| `src/tools/providers/openai/plugin.ts` | Native tool calls, finish reason. |
| `src/tools/providers/deepseek/plugin.ts` | Native tool calls, finish reason. |
| `src/tools/providers/acp/backend.ts` | Text preamble, ACP model catalogue. |
| `src/tools/providers/index.ts` | Catalogue enrichment with `context_window`. |
| `src/constants/model-context-window.ts` | Pure context-window resolver. |

### TUI

| File | Role |
| --- | --- |
| `src/providers/ModelProvider.tsx` | Turn runner; mirrors the steering queue; re-submits late corrections. |
| `src/layouts/screens/NewSession.tsx` | Routes a busy plain-text submission to steering. |
| `src/components/InputBar/index.tsx` | Lists queued corrections above the textarea. |

---

## 11. Known limitations and future work

- **Snapshot cost.** Every shell command that is not provably read-only now runs
  two whole-tree snapshots (`git add -A`). On a large repository this adds
  visible latency to commands such as `bun test` or `git checkout`. A future
  optimization is to use `git status --porcelain` fingerprints and snapshot only
  the paths that changed.
- **Undo for tree-only shell mutations.** Diffs are complete, but `rm`/`mv` and
  inline scripts are not added to `/undo`. Restoring them needs the pre-command
  blobs.
- **Shell diagnostics assume the workspace is the repo root.** Changed paths from
  the git diff are joined to `localDir`. A workspace that is a nested subdirectory
  of a repo would need the repo root carried alongside the diff.
- **Text-only backends depend on format compliance.** The compact JSON protocol
  works because the system prompt and the ACP preamble agree that the calling
  agent executes tools. A backend that still insists on answering in prose will
  end its turn after one reply.

---

## 12. Related documents

- [native-tool-calls.md](./native-tool-calls.md) — the native surface and the
  compact text fallback
- [lsp.md](./lsp.md) — the LSP client, server detection and operations
- [plan-mode.md](./plan-mode.md) — the read-only tool surface
- [integrity.md](./integrity.md) — read ledger, falsification and change
  tracking
- [subagents.md](./subagents.md) — `invoke_agent` and detached sub-agents
- [resumable-sessions.md](./resumable-sessions.md) — session persistence
