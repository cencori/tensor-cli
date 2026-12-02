# Steerable turns, quieter transcripts, clean answers, guide-first context

**Branch:** `feat/ui-improvements` → `main`
**Scope:** `basecodeTUI/` — agent loop, orchestrator, providers, TUI components, docs

## Summary

Four user-facing fixes to how Tensor runs a turn and renders it:

| Commit | Change | Why it matters |
| --- | --- | --- |
| `c73734da` | Never render tool-call markup in a final answer | A gateway or unknown dialect can no longer print `DSML`/XML/JSON call packages as the assistant's answer, and XML calls embedded in native replies still execute. |
| `44e40cab` | Collapse consecutive shell commands into one row | A turn that runs several commands no longer floods the transcript with one `Bash(...)` block per command. |
| `d56d5075` | Queue corrections while the agent is working | Typing during a turn steers the running turn at its next step instead of waiting for a second turn. |
| `59a17d66` | Prefer `TENSOR.md` / `AGENTS.md` over `README.md` | The agent reads the repo's real guide first and only falls back to `README.md` when no guide exists. |

Each commit is independently revertible and has its own tests where the logic is testable outside the renderer/React layer.

---

## 1. `c73734da` — Never render tool-call markup in a final answer

### What changed

- Added `stripToolCallMarkup()` to the harness. It cuts a completed reply at the
  first XML call block or at the first unambiguous JSON package key (`tool`,
  `tool_name`, `tool_calls`, `function_call`, `action`, `action_input`) and
  keeps the prose before it. Ordinary JSON in an answer is left untouched.
- The text-only path and the native no-call path both display the sanitised
  answer and store it as `lastSynthesis`.
- The native path now checks for a recoverable XML call when the provider
  returned no native tool calls, so a gateway that ignores the `tools` array
  still runs the call instead of ending the turn with markup.
- Removed a duplicate assistant-message push on the text path: the raw reply
  was appended once before the call and again with the `tool_calls` message.

### Why it changed

A reply the parser did not recognise was yielded verbatim. That meant an
unknown dialect — or a gateway answering a native request in XML — printed its
call markup as the assistant's final answer. The same gateway behaviour also
ended turns early because the call never reached the executor. The duplicate
assistant push polluted both the transcript and the context sent back to the
model.

### Where it changed

- `src/tools/harness-core.ts` — `stripToolCallMarkup()`
- `src/agent/loop.ts` — final-answer sanitisation, native XML recovery, duplicate-push removal
- `src/tools/harness-core.test.ts` — sanitizer coverage (prose kept, call packages cut, ordinary JSON preserved)

---

## 2. `44e40cab` — Collapse consecutive shell commands into one row

### What changed

- Added pure `groupShellRuns()`: a run of **two or more adjacent** `shell` tool
  segments becomes one render unit. A single shell call keeps its row, and a
  text block or any other tool breaks the run, preserving transcript order.
- Added `ShellCommands`, which renders:

  ```
  ● Ran 3 shell commands                       ▸ click to show
    ⎿ 2 files changed
  ```

  Clicking expands the individual shell rows (command, result summary and any
  inline diffs); clicking again hides them. A failed/refused command turns the
  dot red.
- The collapsed row still reports how many files changed, using diffs already
  attached to the grouped calls — no diff bodies are printed while collapsed.
- The bot render loop now walks grouped units while keeping each text segment's
  original index, so the streaming block is still the right one.

### Why it changed

A multi-step turn often runs several shell commands in a row. Rendering one
`Bash(...)` block per command made the transcript noisy and pushed the actual
answer off screen. The request was specifically to collapse **only** shell
runs; other tools and prose keep their existing rendering.

### Where it changed

- `src/components/Message/shell-groups.ts` — pure grouping logic
- `src/components/Message/shell-groups.test.ts` — runs, single calls and boundaries
- `src/components/Message/index.tsx` — `ShellCommands` and the grouped render loop
- `docs/minimal-agent-loop-and-inline-diffs.md` — §5.6 "Collapsed shell runs"

---

## 3. `d56d5075` — Queue corrections while the agent is working

### What changed

- Added a pure `SteeringQueue` (`enqueue`, `drain`, `pending`, `size`, `clear`)
  plus `STEERING_LABEL` and `steeringNotice()`.
- `HarnessOrchestrator` now owns the queue and exposes `steer()`,
  `takeSteering()`, `clearSteering()` and `onSteeringChange()`.
- The loop host exposes `takeSteering()`. At the top of every iteration the loop
  drains the queue and pushes one labelled user message:

  ```
  The user corrected you while you were working.
  - <correction>
  ```

  It also yields a visible `- Steering: <correction>` line, so the user can see
  the correction was applied.
- `ModelProvider` mirrors the queue through `steering`/`steer` and re-submits a
  correction that arrives after the loop's last step as a normal user message,
  so late corrections are not stranded. Interrupted turns keep their queue;
  clearing or switching sessions drops it.
- `NewSession` routes a busy plain-text submission to steering. Submissions with
  attachments keep the existing queued-turn path because steering is text-only.
- `InputBar` lists queued corrections above the textarea and clears them when the
  loop picks them up.

### Why it changed

Previously, typing while the agent was working created a normal user message
that could only run after the current turn finished. By then the agent had often
already taken the wrong path. Steering lets the user correct the running turn at
its next step boundary without starting a second turn or losing the correction.

### Where it changed

- `src/agent/steering.ts` — queue and notice helpers
- `src/agent/steering.test.ts` — drain order, trimming, clear, notice
- `src/agent/loop.ts` — per-step drain and context injection
- `src/tools/harness-orchestrator.ts` — queue ownership, listeners, loop-host bridge
- `src/providers/ModelProvider.tsx` — mirrored state, late-correction fallback, session clearing
- `src/layouts/screens/NewSession.tsx` — busy submissions route to steering
- `src/components/InputBar/index.tsx` — queued-correction indicator
- `docs/minimal-agent-loop-and-inline-diffs.md` — §1.7 "Steering while the turn runs"

---

## 4. `59a17d66` — Prefer `TENSOR.md` / `AGENTS.md` over `README.md`

### What changed

- `buildNativeToolPrompt` (native providers) and `buildTextToolPrompt` (ACP /
  gateway text protocol) now say: read `TENSOR.md` or `AGENTS.md` for project
  background **before** `README.md`, and use `README.md` only when neither
  exists.
- The decision prompt's guide pointer and the no-guide note say the same, with
  `README.md` named as the fallback.
- Tests assert the rule in both prompts. The native prompt remains under 500
  characters.

### Why it changed

The agent used to fall back to `README.md` even when the repository had a
project guide. `findRepoGuide()` already ranks `TENSOR.md` over `AGENTS.md` and
root over nested guides, so the resolver and the prompt now agree. This keeps
the agent on the file that contains the project's actual architecture,
conventions and commands.

### Where it changed

- `src/tools/harness-prompts.ts` — native prompt
- `src/agent/loop.ts` — text-protocol prompt
- `src/tools/harness-core.ts` — guide pointer, no-guide note, per-step reminder
- `src/agent/native/native.test.ts` — native prompt ordering test
- `src/agent/text-tool-call.test.ts` — text prompt ordering test
- `docs/minimal-agent-loop-and-inline-diffs.md` — §1.8 "Project-context order"

---

## Verification

- `bun test` — **1085 pass, 1 skip, 0 fail** (2,984 assertions, 83 files)
- `bun run typecheck` — clean except the pre-existing `tictactoe.ts` parse
  errors (JSX in a `.ts` file; that file is user work and was not touched)
- New coverage:
  - markup sanitiser (prose kept, call packages cut, ordinary JSON preserved)
  - shell grouping (2/3-command runs, single call, tool/prose boundaries, index preservation)
  - steering queue (order, trimming, clear, notice)
  - guide ordering in both prompts

## Manual test plan

1. **Shell grouping** — run a task that issues several shell commands. Expect one
   `Ran N shell commands` row; click to expand/collapse. A single command stays a
   normal row, and prose between commands splits the groups.
2. **Steering** — start a long turn, type a correction while it is running.
   Expect it to appear under the input as queued, then a `- Steering: ...` line
   in the transcript at the next step, with no second turn. The agent should
   follow the correction.
3. **Late steering** — type a correction while the final model call is in flight.
   Expect it to be re-submitted as a normal user message and answered
   immediately.
4. **Attachments while busy** — submit an attachment during a turn. Expect the
   existing queued-turn behaviour, not steering.
5. **Guide order** — in a repo with `TENSOR.md` or `AGENTS.md`, ask a project
   question. Expect the agent to read the guide first and not `README.md`.
6. **Markup recovery** — use a gateway/model that emits XML/JSON call markup.
   Expect no markup in the transcript; a valid embedded call should still run.

## Risks and notes

- Steering is intentionally text-only. Attachments still wait for the next turn.
- An interrupted turn keeps its queue; clearing the transcript or switching
  sessions clears it.
- Shell grouping is render-only: tool execution, diffs, undo and LSP behaviour
  are unchanged.
- The sanitiser cuts only on unambiguous call keys, so JSON quoted in normal
  prose is preserved.
- The native prompt grew by one line and stays within its 500-character budget.
