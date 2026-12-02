# Agent behaviour, context and session changes — full record

> **Status: historical.** This is the engineering record from before the agent
> loop was reduced to the single cycle described in
> [minimal-agent-loop-and-inline-diffs.md](./minimal-agent-loop-and-inline-diffs.md).
> Several subsystems it describes (investigation/recon, turn phases, synthesis)
> have since been deleted; file paths and flags below may no longer exist.

This document records every change made in this working session, why it was
made, and where it lives. It complements `PR.md`, which is the short
"what/why/where" summary; this is the detailed engineering record.

Nothing in this document changes runtime behaviour by itself.

---

## 0. Starting point and constraints

- Work was confined to `basecodeTUI`.
- Existing tests were never weakened or deleted to make a change pass. Where a
  test asserted an old raw status line, the assertion was updated to the new
  marker because that line was intentionally removed.
- No new runtime dependencies were added.
- `TENSOR.md` and `eval/src/bug-02-date-format/src/date.js` were already modified
  in the working tree and were left untouched.

---

## 1. Context budget, watermarks and a live context meter

### Problem

The footer divided the largest request by the model's raw context window. On a
1M-token model a 7k-token request showed `0.7%`, which looked broken even though
it was arithmetically correct. Compaction used a fixed `400_000`-character
limit, so the trigger meant different things on 128k, 200k and 1M models. The
first fix clamped the budget to 20k–100k tokens, which then compacted far too
early on a large model and still gave the percentage no relationship to the
compaction point.

### Change

`src/agent/context/budget.ts` now derives every limit from the window the
selected model actually reports:

- `CONTEXT_BUDGET_RATIO = 1` — the budget is the returned window, not half of
  it. `MIN_CONTEXT_BUDGET_TOKENS = 20_000` floors a tiny window and
  `DEFAULT_CONTEXT_BUDGET_TOKENS = 100_000` covers an unknown one.
- `MAX_CONTEXT_BUDGET_TOKENS = 1_000_000` is an optional explicit cap
  (`contextBudget(window, { maxTokens })`) and a test anchor. The default does
  not apply it, so a 2M-token model gets a 2M-token budget.
- `CONTEXT_PRUNE_AT_RATIO = 0.7` — stale heavy messages are elided at 70%.
- `CONTEXT_COMPACT_AT_RATIO = 0.8` — the transcript is summarized at 80%.
- `CONTEXT_PRUNE_KEEP_RATIO = 0.5` — a prune keeps about half the budget, so
  context does not collapse to the post-compaction tail after every trim.
- `CONTEXT_KEEP_RATIO = 0.15`, floored at 4k and capped at 150k — the verbatim
  tail kept after a compaction.
- Character counts are derived with `CHARS_PER_TOKEN`, so the prune/compact
  triggers and the footer meter share one denominator.
- `contextPercent(used, budget)` clamps the result to 0–100. With the budget
  equal to the window, 80% in the footer is the compaction point.

Wiring:

- `HarnessOrchestrator` derives one `turnBudget` per turn and passes
  `contextBudgetChars`, `contextCompactAtChars`, `contextPruneAtChars`,
  `contextPruneKeepChars` and `contextKeepChars` into `AgentCtx`.
- `contextLimits(ctx)` in `src/agent/context/window.ts` uses the compact
  watermark and scales the message cap with it, so a long session of small
  messages is not condensed before the token watermark is reached.
- `decisionWindow(ctx)` sends the live transcript, not a fixed-size window. It
  trims only at the compact watermark, and then `boundedHistory` drops whole
  messages oldest-first while always keeping the newest message intact.
- `compactHeavyContext` does nothing below `contextPruneAtChars`, then elides
  the oldest heavy messages down to `contextPruneKeepChars`, always keeping the
  newest heavy message verbatim.
- `condenseContext` accepts `keepChars`, so the post-compaction tail follows
  `contextKeepChars` instead of a fixed fraction.
- After every prune/condense pass, `runToolLoop` calls
  `host.noteContextTokens(ctx.contextMessages)`. `HarnessOrchestrator` stores
  the estimate as `tokenStats.transcriptContext`; `ModelProvider` prefers it
  over `peakContext`, so the meter grows as the agent reads and drops
  immediately after a prune or compaction.
- `docs/token-consumption.md` documents the watermarks and the live meter.

### Files

- `src/agent/context/budget.ts`, `budget.test.ts`
- `src/agent/context/window.ts`, `window.test.ts`, `compaction.test.ts` (new)
- `src/tools/harness-condense.ts`, `harness-condense.test.ts` (new)
- `src/agent/loop.ts`
- `src/agent/turn/synthesis.ts`
- `src/tools/harness-core.ts`
- `src/tools/harness-orchestrator.ts`
- `src/providers/ModelProvider.tsx`
- `src/components/InputBar/index.tsx` (yellow at 70%, red at 80%)
- `docs/token-consumption.md`

### Window resolution

- `src/server/Models.ts` no longer invents a 32k fallback; a missing
  `context_window` stays missing.
- `getModelContextWindow` in `src/components/utils.ts` prefers the catalog's
  `context_window` and only falls back to the static family tables when the
  catalog has no usable number. ACP decorations are still stripped first.

### Old messages are hidden, not deleted

`src/layouts/screens/NewSession.tsx` renders the newest ten messages and shows
`… N earlier messages hidden` above them. Every message remains in the session
and in the store; this is a viewport, not a retention limit.

---

## 2. Fifteen saved sessions per repo

### Problem

The saved-session store could grow without bound.

### Change

New module `src/providers/session-store.ts`:

- `MAX_STORED_SESSIONS = 15`
- `capStoredSessions(sessions)` keeps the most recent 15.
- Eviction is by `createdAt`, falling back to `updatedAt` for legacy entries.
- Input order is preserved and the input array is not mutated.

Wired into `src/providers/SessionProvider.tsx` both when a new session is
written and when the in-memory list is updated. `docs/resumable-sessions.md`
documents the cap.

The same module now normalises legacy payloads before the picker sees them:
`normalizeStoredSessions` accepts the current array, a single session object,
`{ sessions: [...] }` / `{ history: [...] }` wrappers and a map keyed by id;
`normalizeStoredSession` accepts numeric / `sessionId` / `uuid` ids, snake_case
timestamps and `history` / `transcript` / `chat` messages; and
`normalizeStoredMessage` maps `role`/`content` messages, content blocks and
`human` / `assistant` / `system` roles onto the current message shape. Missing
ids get a stable `legacy-…` id, duplicate message ids are renumbered, and a
record is skipped only when it has no id, title and readable messages. Anything
that loads is rewritten canonically on the next save.

### Files

- `src/providers/session-store.ts` (new)
- `src/providers/session-store.test.ts` (new)
- `src/providers/SessionProvider.tsx`
- `docs/resumable-sessions.md`

---

## 3. A quieter "change approach" note

### Problem

When the completion gate saw the same failure twice, the transcript printed a
raw `+ Completion gate (n/m) — change approach...` line. The useful part — why
the agent had to change direction — was buried in a system message.

### Change

- Added an `⟦approach:{json}⟧` marker in `src/tools/toolMarkers.ts` and
  `src/tools/marker-decode.ts`.
- The completion-gate repeat path emits that marker with the gate's full
  reasoning instead of the raw line (`src/agent/turn/pipeline.ts`). The marker
  is now buffered with the rest of the gate progress and is only shown when the
  gate stops; an accepted pass leaves no trace.
- `src/components/Message/index.tsx` renders it as a collapsed
  `▸ Simmering…` line, using the same word pool as the computing line.
  Clicking expands the gate's reasoning.
- Only the latest approach change in a turn is shown; earlier ones are
  superseded.
- The marker is stripped at every model boundary, so it never reaches the model
  or headless output.

### Files

- `src/tools/toolMarkers.ts`, `toolMarkers.test.ts`
- `src/tools/marker-decode.ts`
- `src/agent/turn/pipeline.ts`
- `src/components/Message/index.tsx`

---

## 4. No repeated announcement after "more work"

### Problem

When a final answer promised more work, the continuation round could restate
the same promise instead of reporting the new result.

### Change

- The continuation system note now explicitly forbids repeating or rephrasing
  anything already told to the user.
- `AgentCtx.previousSynthesis` carries the triggering answer into the next
  synthesis. The synthesis prompt adds a short guard: do not repeat that text;
  start with what is new, or say nothing changed.
- `src/agent/turn/synthesis.ts` clears the guard after use.

### Files

- `src/agent/turn/pipeline.ts`
- `src/agent/turn/synthesis.ts`, `synthesis.test.ts`
- `src/tools/harness-core.ts`

---

## 5. A stated plan must be followed

### Problem

The agent could restate a plan — in recon or in the tool loop — and then return
`{"tool": null}` as if the work were done. The plan the user was shown was
treated as advisory. Plain-prose plan steps (the investigation brief's `steps`)
were invisible to the completion gate, which only understood markdown todos.

### Change

`src/agent/integrity/completion-gate.ts`:

- `unfinishedPlanItems(plan, completedActions)` treats every non-empty prose
  step as open unless:
  - it is explicitly marked done (`[x]`, `DONE`, `COMPLETE`, `FINISHED`), or
  - a completed action already covers it via word overlap.
- Word matching uses `PLAN_STOP_WORDS`, simple plural folding, and
  `PLAN_SYNONYMS` so differently-worded actions still match:
  - `read`/`review`/`inspect`/`examine`/`view`/`look`/`check` → `read`
  - `write`/`edit`/`create`/`add`/`implement`/`fix` → `write`
  - `run`/`running`/`ran` → `run`
- `openPlanItems` remains the narrow markdown-todo view.
- `isReadOnlyPlanItem(item)` classifies pure-inspection steps (`review`,
  `summarize`, `verify`, `list`, …) and rejects anything naming a change
  (`edit`, `run`, `create`, `fix`, …).

`src/agent/state.ts`:

- `MAX_PLAN_FOLLOW_NUDGES = 2`.
- `LoopState.planFollowNudges`.
- `notePlanFollowNudge()` grants a nudge until the consecutive cap.
- `notePlanProgress()` resets the budget after any real tool call, so a long
  plan can still be completed.

`src/agent/loop.ts`:

- In the no-tool branch, before accepting termination, the loop checks:
  - open plan items (`unfinishedPlanItems`), and
  - `prematureCompletionFollowUp(lastAgentProse)`.
- If either says work remains, it grants a step and sends the agent back with
  the open items.
- Plan mode is no longer exempt: it follows only read-only plan steps
  (`isReadOnlyPlanItem`); execution steps wait for build mode.

`src/agent/investigation/phase.ts`:

- Follows a promised read-only action ("I'll read the caller next") instead of
  breaking immediately on `{"tool": null}`.
- Follows the read-only steps of a plan it just wrote.
- Execution promises are left to the tool loop, which owns the plan.
- The follow-up counter resets after each real recon action.

`src/agent/turn/pipeline.ts`:

- The Continuation stage now fires on `prematureCompletionFollowUp` as well as
  the host classifier, and in plan mode when read-only plan items are open.
- Both completion-gate call sites use `unfinishedPlanItems`, so a prose plan is
  enforced after workspace changes too.

### Files

- `src/agent/integrity/completion-gate.ts`, `completion-gate.test.ts`
- `src/agent/state.ts`, `state.test.ts`
- `src/agent/loop.ts`
- `src/agent/investigation/phase.ts`, `phase.test.ts`
- `src/agent/turn/pipeline.ts`, `pipeline.test.ts`

### Behavioural note

Plan mode still ends with "press Tab" once its read-only steps are done; it
cannot edit files by design. Auto-switching to build mode after presenting a
plan was explicitly left as a separate, larger behavioural change.

---

## 6. Read-claim checks and continuations are quiet notes too

### Problem

Two more harness asides still printed as raw lines:

- `+ Read claim check (n/m): reading before claiming...`
- `+ Agent announced more work, continuing (n/m)...`

They broke transcript flow and repeated information the model already had.

### Change

- Added a general `⟦note:{kind,text}⟧` marker alongside `⟦approach:{json}⟧`
  in `src/tools/toolMarkers.ts` and `src/tools/marker-decode.ts`.
  - `kind` is `read-claim` or `continuation`.
  - `text` is the full reason.
- `src/agent/turn/pipeline.ts`:
  - Read Claim Check emits `note("read-claim", …)` with the `[System]` prefix
    removed.
  - Continuation emits `note("continuation", …)` with the reason (promised
    work, open read-only plan steps, or the detected promise).
  - No raw `Read claim check` / `Agent announced more work` lines remain.
- `src/components/Message/index.tsx`:
  - The approach note was factored into a reusable `ThinkingNote`.
  - Notes render collapsed behind a thinking word:
    - `▸ Rummaging…`
    - expands to `Rummaging on a read claim` or `Rummaging on more work`, plus
      the full reason.
  - Notes appear in order; only the latest approach change is still collapsed
    to one.
- Notes are stripped at every model boundary and dropped by the headless
  decoder, like every other marker.

### Files

- `src/tools/toolMarkers.ts`, `toolMarkers.test.ts`
- `src/tools/marker-decode.ts`
- `src/agent/turn/pipeline.ts`, `pipeline.test.ts`
- `src/components/Message/index.tsx`

---

## 7. The model always knows whether it is in plan or build mode

### Problem

Toggling Tab mid-turn only changed the footer and a one-line delta. The next
decision could still ask the user to restate a task that build mode was already
allowed to do, or reach for a disabled tool in plan mode.

### Change

New module `src/agent/mode.ts`:

- `modeReminder(isPlanMode)` — the per-decision contract.
  - **PLAN**: read-only tools only; shell and write/edit/append disabled; do not
    claim a change was made; finish read-only steps and present the plan.
  - **BUILD**: full tool access; change files and run commands now; do not ask
    the user to restate the task or confirm the mode.
- `modeChangeNote(isPlanMode)` — a one-off `[System] MODE CHANGED TO …` note
  for mid-turn flips.

Wiring:

- `src/agent/loop.ts` inserts `CURRENT MODE: PLAN/BUILD` as a system message
  immediately before the decision window on every step.
- When the live mode changes mid-turn, the loop pushes `MODE CHANGED TO …` into
  `ctx.contextMessages` in addition to the visible delta.
- `src/tools/harness-orchestrator.ts` states the mode explicitly in the initial
  task description (previously it only added a build-mode line).

### Files

- `src/agent/mode.ts` (new)
- `src/agent/mode.test.ts` (new)
- `src/agent/loop.ts`
- `src/tools/harness-orchestrator.ts`

---

## 8. Copy text by selecting it

### Problem

The transcript is selectable at the renderer level, but a finished selection was
only highlighted. There was no copy step and no feedback.

### Change

New module `src/tools/clipboard.ts`:

- `copyText(text, { renderer, fallback })` prefers OSC 52 (works over SSH and
  tmux), falls back to `clipboardy.write`, and retries OSC 52 if the platform
  helper fails. Throws when neither works.
- `selectionCopyText(selection)` returns the text to copy, or `null` for a
  zero-distance click or a whitespace-only selection.
- `copyOnSelectDisabled(env)` reads `TENSOR_DISABLE_COPY_ON_SELECT=1`.

New provider `src/providers/ClipboardProvider.tsx`:

- Subscribes to OpenTUI's `selection` event with `useSelectionHandler`.
- Copies on mouse-up and toasts `Copied to clipboard`, or
  `Could not copy selection` on failure.
- `ctrl+shift+c` re-copies the current selection; with nothing selected it
  toasts `Select text first`.
- Wired into `RootLayout` inside `ToastProvider`.

### Files

- `src/tools/clipboard.ts` (new)
- `src/tools/clipboard.test.ts` (new)
- `src/providers/ClipboardProvider.tsx` (new)
- `src/layouts/RootLayout.tsx`
- `docs/copy-selection.md` (feature guide)

---

## 9. Named skill stashes (`/stash`)

### Problem

Instructions the user repeats had to be retyped or pasted every time. `/skills`
existed as a commented-out command with an empty action and no skill system
behind it.

### Change

New module `src/tools/stash.ts`:

- A per-repo store at `~/.tensor/<repo-folder>/STASHES.json`, the same layout as
  `SESSIONS.json`. `TENSOR_STASH_HOME` overrides the home for tests.
- `createStash`, `addSkillToStash`, `removeSkillFromStash`, `deleteStash`,
  `findStash`; all pure and non-mutating.
- `listSkillFiles` scans `skills/*.md` (regular files only, 64 KB cap);
  `parseSkillText` reads frontmatter name/description; `skillFromDraft` reads a
  typed draft whose first line is the name.
- Caps: 50 stashes, 50 skills per stash, 20k chars per skill, oldest evicted.
  Corrupt JSON becomes an empty store.
- `parseStashArgs` backs the non-interactive commands.

New dialog `src/components/StashPicker/index.tsx`:

- Built on the same `DialogProvider` + list pattern as `/config`; `/config` is
  untouched.
- Stashes view: Enter opens, `n` creates, `d` twice deletes.
- Skills view: **Enter loads the selected skill into the agent context**, `a`
  adds, `x` removes.
- Add view: Enter adds a `skills/*.md` file, `p` pastes the clipboard, `n` opens
  a typed draft (`ctrl+s` saves).

`src/tools/harness-orchestrator.ts`:

- `addLoadedSkill`, `clearLoadedSkills`, `loadedSkillNames`.
- Loaded skills persist for the session and are appended to every turn as a
  `LOADED SKILLS` block, unlike pasted content which drains after one turn.
- `formatSkillCatalog` advertises saved skill names, descriptions and triggers
  every turn without inlining instruction bodies. The catalog is capped at 40
  skills / 4,000 characters.
- `loadSkill` resolves `Skill` or `Stash/Skill` and pulls the body into context
  through the read-only `load_skill` tool, only when the agent asks for it.
- `/stash auto on|off` persists `autoLoad` in `STASHES.json`; off removes the
  catalog from future turns.

`src/components/Menu/commands.tsx`:

- `/stash` opens the dialog; `new`, `add`, `load`, `auto`, `list`, `clear` and
  `help` work from the prompt. `/config`'s action is unchanged.
- `/stash-info` prints the full guide: every subcommand, the picker keys, and
  the rule that saved skills are not auto-loaded unless the agent decides one is
  important for the task.

### Files

- `src/tools/stash.ts` (new)
- `src/tools/stash.test.ts` (new)
- `src/components/StashPicker/index.tsx` (new)
- `src/components/Menu/commands.tsx`
- `src/components/Menu/stash-command.test.ts` (new)
- `src/tools/harness-orchestrator.ts`
- `docs/stash.md` (feature guide)

---

## 10. Tests added

| Area | File | Coverage |
| --- | --- | --- |
| Context budget | `src/agent/context/budget.test.ts` | clamping, default, percentage |
| Context watermarks | `src/agent/context/compaction.test.ts` | returned-window budget, 70/80 watermarks, prune gating, keep targets, window scaling |
| Condense tail | `src/tools/harness-condense.test.ts` | `keepChars` tail selection, summary replacement |
| Context limits | `src/agent/context/window.test.ts` | budget-driven condense limit |
| Session cap | `src/providers/session-store.test.ts` | 15-session eviction, order, immutability |
| Approach marker | `src/tools/toolMarkers.test.ts` | parse, strip, headless drop |
| Note marker | `src/tools/toolMarkers.test.ts` | parse with kind, ordering, strip, headless drop |
| Plan view | `src/agent/integrity/completion-gate.test.ts` | prose steps, read-only classification |
| Plan-follow counters | `src/agent/state.test.ts` | bounded nudges, reset on progress |
| Recon follow-through | `src/agent/investigation/phase.test.ts` | promised read, read-only plan steps |
| Continuation | `src/agent/turn/pipeline.test.ts` | marker emission, plan-mode read-only continuation |
| Repeat guard | `src/agent/turn/synthesis.test.ts` | previous-synthesis guard |
| Mode awareness | `src/agent/mode.test.ts` | plan/build reminders and change notes |
| Clipboard | `src/tools/clipboard.test.ts` | OSC 52 preference, fallback, click/empty guards |
| Stash core | `src/tools/stash.test.ts` | names, caps, add/replace/remove/delete, parsing, files, persistence, args |
| Stash command | `src/components/Menu/stash-command.test.ts` | new/add/load/list/clear/help/error paths |

---

## 11. Verification

Final run after all changes:

```text
bun test
 802 pass
 1 skip
 0 fail
 2128 expect() calls
 Ran 803 tests across 57 files
```

`bun run typecheck` is clean (`tsc --noEmit`).

`bunx biome check` on the touched files is clean apart from pre-existing
warnings (`useExhaustiveDependencies`, unused suppression comments, an unused
catch variable, and a useless catch in `harness-orchestrator.ts`).

---

## 12. File index (all touched files)

Modified:

- `PR.md`
- `docs/resumable-sessions.md`
- `docs/token-consumption.md`
- `src/agent/context/window.ts`, `window.test.ts`
- `src/agent/context/budget.ts`, `budget.test.ts`
- `src/tools/harness-condense.ts`
- `src/agent/integrity/completion-gate.ts`, `completion-gate.test.ts`
- `src/agent/investigation/phase.ts`, `phase.test.ts`
- `src/agent/loop.ts`
- `src/agent/state.ts`, `state.test.ts`
- `src/agent/turn/pipeline.ts`, `pipeline.test.ts`
- `src/agent/turn/synthesis.ts`, `synthesis.test.ts`
- `src/components/Message/index.tsx`
- `src/layouts/RootLayout.tsx`
- `src/providers/ModelProvider.tsx`
- `src/providers/SessionProvider.tsx`
- `src/tools/harness-core.ts`
- `src/tools/harness-orchestrator.ts`
- `src/tools/marker-decode.ts`
- `src/tools/toolMarkers.ts`, `toolMarkers.test.ts`
- `src/components/Menu/commands.tsx`
- `src/components/InputBar/index.tsx`
- `src/layouts/screens/NewSession.tsx`
- `src/server/Models.ts`
- `src/components/utils.ts`

Added:

- `src/agent/context/budget.ts`, `budget.test.ts`
- `src/agent/context/compaction.test.ts`
- `src/tools/harness-condense.test.ts`
- `src/agent/mode.ts`, `mode.test.ts`
- `src/components/StashPicker/index.tsx`
- `src/components/Menu/stash-command.test.ts`
- `src/providers/ClipboardProvider.tsx`
- `src/providers/session-store.ts`, `session-store.test.ts`
- `src/tools/clipboard.ts`, `clipboard.test.ts`
- `src/tools/stash.ts`, `stash.test.ts`
- `docs/copy-selection.md`
- `docs/stash.md`
- `docs/agent-behavior-and-context-changes.md` (this file)

---

## 13. How to verify manually

1. Run `bun test` in `basecodeTUI`; expect 802 pass, 1 skip, 0 fail.
2. Start the TUI on a repo and ask for a multi-file change.
   - In build mode the agent should start editing without asking you to restate
     the task.
   - Press Tab to switch to plan mode mid-turn; the next step should switch to
     read-only and present a plan.
   - Press Tab again; the next step should resume writing without being told the
     task again.
3. Trigger a plan (plan mode). The agent should finish the plan's read-only
   steps before presenting it, then tell you to press Tab.
4. Cause a read-claim correction or a continuation. The transcript should show
   a collapsed `▸ <Word>…` aside instead of a raw `+ ...` line; clicking expands
   the reason.
5. Drag across any transcript text. On release the selection should copy and a
   `Copied to clipboard` toast should appear. Press `ctrl+shift+c` to re-copy the
   current selection. Set `TENSOR_DISABLE_COPY_ON_SELECT=1` to turn auto-copy
   off while keeping the shortcut.
6. Run `/stash`, press `n`, name a stash, and press Enter. Press `a`, then `n`,
   type a skill name on the first line and instructions below it, and press
   `ctrl+s`. Press Enter on the skill; the toast should confirm it loaded.
   Ask a question and check that the instruction applies. Run `/stash list` to
   see the stored skill and `/stash clear` to unload it.
7. Select a 200k model and read several large files in one turn. The footer
   should climb without compacting until 70%, then older reads become stubs and
   the footer drops toward ~50% while the newest read stays verbatim. Past 80%
   the transcript is summarized and the footer drops toward ~15%.
8. Send more than ten messages. The transcript shows the newest ten with
   `… N earlier messages hidden`; the older messages are still in the saved
   session.

---

## 14. Investigation skips short, explicit tasks

### Problem

The read-only recon pass costs up to six decision calls plus one brief call.
For a request that already names the one file and the change, the execution
loop's first `read` does the same work and the recon calls are pure overhead.

### Change

`src/agent/investigation/skip.ts` decides when recon is redundant:

- the request is one line, at most 280 characters and 45 words;
- it names exactly one concrete file path (`src/config.js`, `./a.ts`,
  `README.md`, ...);
- it contains no discovery or ambiguity wording (`find`, `search`, `review`,
  `refactor`, `across`, `plan`, `maybe`, ...) and no question mark;
- the turn is not plan mode, where the plan is the deliverable.

`TENSOR_INVESTIGATION=auto|always|off` (default `auto`) and
`--investigation auto|always|off` control it. `always` restores the old
behaviour; `off` disables recon for every task as an ablation. When recon is
skipped, `ctx.investigationSkipped` is set and a file mutation does not wait
for a written plan. Risky shell commands, background processes and mutating
LSP operations keep the plan requirement, and the completion gate still runs.

### Files

Added:

- `src/agent/investigation/skip.ts`, `skip.test.ts`

Modified:

- `src/agent/investigation/phase.ts`, `phase.test.ts`, `index.ts`
- `src/agent/loop.ts` (plan bypass for skipped recon)
- `src/tools/harness-core.ts` (`investigationSkipped` on `AgentCtx`)
- `src/tools/harness-orchestrator.ts` (passes the parsed mode)
- `src/cli.ts`, `src/headless.ts` (`--investigation`)
- `README.md`, `docs/agent-workflow.md`, `PR.md` (this file)

### Verification

```text
bun test src/agent/investigation src/agent/turn src/agent/integrity
  154 pass, 0 fail
bun test
  887 pass, 1 skip, 0 fail
bun run typecheck
  clean
```

---

## 15. A finished turn stops, and tool-call JSON stays out of the answer

### Problem

Two failures appeared in the same run:

- After the final answer ("The file hello.ts is located at … I have verified its
  existence and content, and it executes correctly.") the turn kept going.
  `prematureCompletionFollowUp` correctly returned `null`, but the continuation
  stage then asked the `jev-latest` classifier, which said more work remained.
  The completion gate re-entered the loop until the 5-interception cap, so the
  run reached 12m49s and 229.7k tokens after the task was done.
- The final answer contained
  `{"action":"dts_run_command","action_input":{"cmd":"ls -l hello.ts && node hello.ts"}}`.
  The stream guard only recognised Tensor's `{"tool": ...}` shape, so another
  protocol's tool-call object streamed through as text.

### Change

**Continuation is regex-only by default.**
`src/agent/continuation-policy.ts` adds `continuationJevEnabled()`, and
`askJev` returns `false` after the deterministic regex unless
`BASECODE_CONTINUATION_JEV=1` is set. The regex still catches "let me read X",
"I'll check Y" and "next I will run Z", so a real promised action continues.
The classifier call is removed from the normal ending path, not just
short-circuited after it answers. The same switch gates the tool loop's
`jevChoice.needMoreSteps` override, which could otherwise grant an extra step
after `{"tool": null}` on a finished answer.

**The gate stops when nothing changed.**
`CompletionGate.evaluate` takes a `progressKey` (the pipeline passes the number
of mutating actions plus the write count; reads do not count). If the same
failure signature
or the same open plan items return with an unchanged key, the gate returns
`stop` with a "no new completed action" message instead of asking for another
identical round. Callers that omit the key keep the old behaviour.

**Report and verification steps do not block forever.**
`unfinishedPlanItems` ignores report-only steps ("report the result to the
user", "summarize the change"), because the final answer is that step. When all
checks pass, `CompletionGate` also ignores verification-only steps ("run bun
test", "verify the fix"). A step that names a concrete file is still real work.

**Read-only shell does not trigger checks.**
`shouldRunCompletionGate` now skips `Ran:` actions whose command is in the
read-only allowlist (`ls`, `cat`, `git status`, ...). A write, a mutating
command or an LSP mutation still runs the gate.

**The stream guard knows other dialects.**
`src/tools/harness-core.ts` recognises `action`/`action_input`,
`tool_name`/`tool_input`, `tool_calls`, `function_call` and `recipient_name`.
Those objects are hidden from conversational and synthesis streams, with
`reasoning` shown in their place when present. Ordinary JSON is still emitted.

**A foreign decision becomes a real tool call.**
`withStepDefaults` in `src/agent/step.ts` maps known `action` values to Tensor
tools (`dts_run_command` / `run_command` / `bash` → `shell`, `read_file` →
`read`, ...) and copies `action_input` fields into `cmd`, `targetFile`,
`content`, `target`, `replacement` and `operation`. Unknown actions still become
`{"tool": null}`.

### Files

Added:

- `src/agent/continuation-policy.ts`, `continuation-policy.test.ts`

Modified:

- `src/tools/harness-orchestrator.ts` (`askJev` fallback gate)
- `src/agent/integrity/completion-gate.ts`, `completion-gate.test.ts`
- `src/agent/turn/pipeline.ts` (progress key)
- `src/tools/harness-core.ts`, `harness-core.test.ts`
- `src/agent/step.ts`, `step.test.ts`
- `README.md`, `docs/agent-workflow.md`, `docs/integrity.md`, `PR.md`

### Verification

```text
bun test src/agent/continuation-policy.test.ts src/agent/step.test.ts \
  src/agent/integrity/completion-gate.test.ts src/agent/turn/pipeline.test.ts \
  src/tools/harness-core.test.ts
  123 pass, 0 fail
bun run typecheck
  clean
```

No end-to-end timing run was possible: provider quota was exhausted. The stop
behaviour is asserted by the gate/continuation tests and the leaked JSON by the
stream-guard tests.

## 16. One entry per action: a folded tool surface

The decision schema used to advertise one tool for every internal runner. Four
of those were background-process actions, three were UI surfaces, and two were
single-purpose variants of another tool. The model had to choose between
near-synonyms before it had committed to an action, and every entry cost prompt
tokens on every step.

The advertised surface is now 14 entries: 11 core tools with full schemas
(`read`, `grep`, `glob`, `lsp`, `edit`, `write`, `shell`, `mcp`,
`ask_user_question`, `load_skill`, `tool_help`) and 3 deferred index lines
(`web_search`, `bg`, `ui`). The internal names are unchanged; only the
model-facing surface is folded.

**Normalisation, not deletion.** `normalizeToolSurface()` in
`src/agent/step.ts` runs before the intent check, authorization and execution:

- `write` + `mode: append` → `append`; `mode: overwrite` (default) stays `write`.
- `bg` + `action` → `bg_start` / `bg_list` / `bg_logs` / `bg_kill`.
- `ui` + `action` → `browser` / `figma` / `design_compare` (`compare` maps to
  `design_compare`).

An unknown action is left unnormalised, so the deferred schema is returned
instead of guessing. Plan mode, permissions, `MUTATING_TOOLS`,
`PENDING_BLOCKED_TOOLS`, the read ledger, completion checks and the TUI labels
keep their existing internal-name logic.

**No separate install tool.** `lsp` now installs the curated server for a
missing server's extension in build mode and retries once. `ExecuteDeps.isPlanMode`
passes `allowInstall: false` in plan mode, so plan mode still refuses to install.
`TENSOR_LSP_INSTALL_DISABLE=1` keeps the manual instructions.

**The fold is measured, not assumed.** `src/tools/tool-metrics.ts` counts every
attempted call by internal name. `TENSOR_TOOL_METRICS=1` (or the debug trace)
prints the table at the end of a turn, so a future fold can start from tools
under roughly 2% of calls rather than from intuition.

**Honest result.** The fold does not reduce prompt tokens: the `mode` and
`action` field descriptions cost about 20 tokens more than the two index lines
they replace. Its value is a smaller surface and less wrong-action routing. The
lazy-schema win is unchanged.

### Files

Added:

- `src/tools/tool-metrics.ts`, `tool-metrics.test.ts`

Modified:

- `src/tools/tool-registry.ts`, `tool-registry.test.ts`
- `src/tools/harness-schemas.ts` (`bg`/`ui` enums, `mode`/`action`)
- `src/tools/harness-prompts.ts`, `harness-prompts.test.ts`
- `src/tools/harness-core.ts` (`VALID_TOOLS`)
- `src/tools/harness-orchestrator.ts` (call metrics)
- `src/agent/step.ts`, `step.test.ts` (`normalizeToolSurface`)
- `src/agent/loop.ts` (normalisation, prompt text, plan-mode install gate)
- `src/agent/tools/lsp.ts`, `lsp.test.ts` (auto-install candidate and gate)
- `src/agent/tools/execute.ts` (`ExecuteDeps.isPlanMode`)
- `src/agent/tools/registry.ts`, `src/agent/mode.ts`,
  `src/agent/policy/permissions.ts`, `src/agent/policy/tool-routing.ts`,
  `src/agent/policy/tool-routing.test.ts`
- `src/components/Message/index.tsx` (`bg`/`ui` labels)
- `src/tools/browser.ts`, `src/tools/figma.ts`, `src/tools/design-compare.ts`
  (model-facing guidance names the `ui` action)
- `README.md`, `docs/tool-routing-and-lazy-schemas.md`,
  `docs/agent-workflow.md`, `docs/integrity.md`, `PR.md`

### Verification

```text
bun test                  904 pass, 1 skip, 0 fail
                          2,437 expect() calls, 905 tests across 69 files
bun run typecheck         clean
```

No end-to-end latency or pass-rate claim is made for the fold: provider quota
in this session could not run the 3× eval matrix. The prompt-token change was
measured with `bun run token-budget` and is reported as a small increase, not a
win.

## 17. Completion checks finish in about a minute (superseded by section 18)

### What changed

The completion gate used to take 5–6 minutes on a finished task. The checks
already ran in parallel, so the wall time was one `bun run typecheck`; the
problem was that the typecheck program included the bundled `dist/` output and
ran again after every gate interception.

- `tsconfig.json` now excludes `dist/`. With `allowJs: true` and no `exclude`,
  the default `**/*` program picked up `dist/cli.js` and `dist/index.js` — two
  build artifacts totalling ~925k lines of JavaScript. No source file imports
  them.
- `tsconfig.json` enables `incremental` and writes
  `node_modules/.cache/tensor/tsconfig.tsbuildinfo`, so repeated gate passes
  re-check only files affected by the latest edits.
- `ToolLoopState.mutationCount` tracks actual workspace changes. The
  completion-check cache is cleared only when it changes, not at the start of
  every tool loop. `toolMayMutateWorkspace()` classifies a call:
  successful write/edit/append/LSP mutation, a shell command outside the
  read-only allowlist, `mcp call`, a background start/kill, or a finished
  sub-agent.
- `CompletionCheckCache` keeps a generation counter. If a mutation lands while
  checks are running, the in-flight result set is discarded instead of cached.
- The per-check timeout dropped from 300s to 120s and is overridable with
  `BASECODE_COMPLETION_TIMEOUT_MS`. A killed check reports
  `[timed out after Nms]` and is failed, never accepted.

### Why

The gate's guarantee is "do not accept a failing workspace". It does not need
to re-typecheck build output, and it does not need to repeat identical work
when the last round only read files. The old cache was cleared at the start of
every tool loop even when the loop made no changes, so a no-op gate retry paid
the full cost again.

### Measurements

Measured in this checkout:

| Check / pass | Before | After (cold) | After (warm) |
| --- | ---: | ---: | ---: |
| `bun test` | 15.9s | 11–12s | 11–12s |
| `bun run typecheck` | 142.7s | 21–23s | 7.5s (no edit), 15–17s (central edit) |
| One parallel gate pass | ~143s | 21–23s | 12–14s (no edit), 17–19s (after edit) |

`bun test` is unchanged by this work; the difference is run-to-run variance.
The read-only retry case now costs no check time because the cache survives it.

### Files

Modified:

- `tsconfig.json` (`exclude: ["dist"]`, `incremental`, `tsBuildInfoFile`)
- `src/agent/integrity/completion-checks.ts`, `completion-checks.test.ts`
  (120s timeout, env override, timeout note, generation guard)
- `src/tools/harness-core.ts` (`ToolLoopState.mutationCount`)
- `src/agent/loop.ts` (`toolMayMutateWorkspace`, mutation counting)
- `src/tools/harness-orchestrator.ts` (mutation-aware cache clear, sub-agent
  finish invalidation, generation capture)
- `src/agent/turn/synthesis.test.ts`, `src/agent/turn/pipeline.test.ts`,
  `src/agent/investigation/read-ledger.test.ts`,
  `src/agent/investigation/phase.test.ts`,
  `src/agent/investigation/brief.test.ts`,
  `src/agent/context/window.test.ts`, `src/agent/context/compaction.test.ts`
  (state fixtures include `mutationCount`)
- `README.md`, `docs/integrity.md`, `PR.md`

Added:

- `src/agent/mutation-tracking.test.ts`

### Verification

```text
bun test                  911 pass, 1 skip, 0 fail
                          2,472 expect() calls, 912 tests across 70 files
bun run typecheck         clean
```

The measurements above are local wall times, not an end-to-end model run.
Provider quota in this session could not run the eval matrix, so no pass-rate
claim is made.

---

## 18. The post-turn completion gate and critic are removed

**Supersedes section 17.** Section 17 made the gate cheaper; this change deletes
it. The gate and the adversarial critic were still a post-answer tail: after the
agent stopped, the harness ran `bun test` and `bun run typecheck`, could re-enter
the loop up to five times, and then ran a separate critic model call. A finished
26-second task could spend over a minute in verification the user did not ask
for.

### What changed

- `src/agent/turn/pipeline.ts` no longer has `Completion Gate` or
  `Adversarial Critic` stages, nor the buffered re-entry they used. The stages
  are Conversational → Investigation → Tool Loop → Final Synthesis →
  Continuation → Read Claim Check. The turn ends when the agent stops calling
  tools.
- `src/tools/harness-orchestrator.ts` no longer wires `runCompletionChecks`,
  `maxCompletionInterceptions`, `runCriticReview` or `criticEnabled`. The
  completion-check cache, its generation guard, the sub-agent cache
  invalidation, the mutation-aware clear and the critic diff/model call are
  gone.
- `src/agent/integrity/completion-gate.ts` and its test are deleted.
- Plan matching (`unfinishedPlanItems`, `isReadOnlyPlanItem`,
  `isReportOnlyPlanItem`) moved to `src/agent/integrity/plan-items.ts` with its
  own tests. The tool loop, recon and continuation still use it to bound their
  nudges; it is no longer a completion verdict.
- `src/agent/integrity/completion-checks.ts` keeps the check types,
  `parseCompletionChecks`, `failureSignature`, the 120s timeout and
  `runCheckCommands`. `CompletionCheckCache` is removed. `src/ralph.ts` now calls
  `runCheckCommands` instead of its own spawn loop.
- `src/agent/integrity/falsification.ts` keeps test-first and test protection;
  the critic parser, prompt, loop and configuration were removed.
- `encodeApproachMarker` and the transcript's approach rendering remain so older
  transcripts still decode. Nothing emits the marker now.
- `BASECODE_COMPLETION_CHECKS`, `BASECODE_COMPLETION_MAX`, `BASECODE_CRITIC` and
  `BASECODE_CRITIC_MODEL` no longer affect the interactive turn.
  `BASECODE_COMPLETION_CHECKS` still configures Ralph.

### Why

The agent already runs the checks it decides it needs while it works. A second,
automatic pass after the answer duplicates that work, and a failing result
re-enters the loop whether or not the agent considers the task done. Removing
the gate makes "finished" mean the agent stopped, not that a separate verifier
eventually agreed.

### Files

Modified:

- `src/agent/turn/pipeline.ts`, `src/agent/turn/pipeline.test.ts`
- `src/tools/harness-orchestrator.ts`
- `src/agent/loop.ts`, `src/agent/investigation/phase.ts` (import path only)
- `src/agent/integrity/falsification.ts`, `falsification.test.ts`
- `src/agent/integrity/completion-checks.ts`, `completion-checks.test.ts`
- `src/ralph.ts`, `src/tools/toolMarkers.ts`
- `README.md`, `PR.md`, `docs/integrity.md`, `docs/agent-workflow.md`,
  `docs/ralph.md`

Added:

- `src/agent/integrity/plan-items.ts`, `src/agent/integrity/plan-items.test.ts`

Deleted:

- `src/agent/integrity/completion-gate.ts`,
  `src/agent/integrity/completion-gate.test.ts`

### Verification

`bun run typecheck` is clean and the full suite passes; see `PR.md` for the
current counts. No latency claim is made: the change removes work, it does not
re-time a model run.

---

## 19. `tool_call:` prose, recon `echo`, and hash-verified changes

Three related failures let the transcript or the workspace drift from what the
model said.

### 19.1 `tool_call:` lines rendered as chat

A model sometimes writes a call as prose:

```text
tool_call: write_file(path="hello.ts", content="…")
```

`src/tools/toolMarkers.ts` only recognised `tool call:` (with a space), so the
line survived the transcript stripper and rendered as text. The marker regexes
now accept `[\s_-]*call`, so `tool_call:` and `function_call:` are stripped and
`hasPseudoToolCall` detects them. `src/agent/step.ts` recovers the same labelled
`write_file` / `read_file` line into a real decision, so it executes instead of
sitting in the answer.

### 19.2 Recon told the model it could `echo`

The recon prompt offered `echo` while `src/agent/investigation/readOnly.ts`
rejected it. The model retried a command that could never work. The prompt and
the refusal message now say that `echo` and every bash edit command are disabled
during read-only investigation, and `echo` is removed from the allowlist so the
prompt and the policy agree. `echo hi > out.txt` remains refused as a
redirection/mutation, and a bare `echo hi` is now refused too.

### 19.3 A claimed change is checked against the file hash

The executor now snapshots a file's SHA-256 before `write` / `edit` / `append`
and compares it afterwards through `ChangeTracker`
(`src/agent/integrity/falsification.ts`), which wraps the existing
`src/tools/harness-hash.ts`. Only `changed` / `created` counts as a mutation.
An identical hash produces `No change detected …`, keeps the action out of
`completedActions`, and queues the fact as evidence for the next reflection
pass instead of scripting a correction.

Per-edit checking cannot see an answer that claims a change the agent never
attempted. The turn therefore takes its own baseline:

- `src/agent/integrity/target-files.ts` extracts the file paths named in the
  user's message (`hello.ts`, `src/agent/loop.ts`, …). URLs are ignored.
- The pipeline's new **Change Baseline** stage hashes those files before the
  conversational/investigation/tool stages run.
- The new **Change Verification** stage runs after synthesis and continuation.
  `src/agent/integrity/change-claims.ts` finds past-tense change claims about a
  named file whose hash still equals the turn-start hash. Plans, questions and
  negations are ignored.
- A false claim pushes a `[Verification]` task into the context and runs a
  bounded read-only investigation pass over the claimed files (the same phase as
  recon, capped at `VERIFICATION_MAX_STEPS = 3`). The model reads the actual
  bytes, re-evaluates its answer, and then the tool loop and synthesis run
  again. After `MAX_CHANGE_CORRECTIONS = 2` rounds the answer is accepted with a
  visible `[Change-integrity]` warning.
- `ChangeTracker.turnChanges()` compares against the turn baseline, while
  `didChange(path)` keeps the last verdict. `changedSinceTurnStart(path)` is the
  direct "did this turn change the file?" query.

The user-facing effect is the reported repro: an agent that says it removed a
line from `hello.ts` without an edit landing now gets corrected and has to do
the edit instead of ending the turn on a false claim.

### Files

Modified:

- `src/tools/harness-hash.ts`, `src/agent/integrity/falsification.ts`
- `src/agent/integrity/claims.ts` (shared `filePathsIn`, URL guard)
- `src/agent/tools/execute.ts`, `src/agent/loop.ts`
- `src/tools/harness-orchestrator.ts`
- `src/agent/turn/pipeline.ts`, `src/agent/turn/pipeline.test.ts`
- `src/tools/toolMarkers.ts`, `src/agent/step.ts`
- `src/tools/harness-prompts.ts`, `src/agent/investigation/readOnly.ts`,
  `src/agent/investigation/phase.ts`
- `README.md`, `PR.md`, `docs/integrity.md`, `docs/agent-workflow.md`

Added:

- `src/agent/integrity/target-files.ts`, `target-files.test.ts`
- `src/agent/integrity/change-claims.ts`, `change-claims.test.ts`
- `src/tools/harness-hash.test.ts`

### Verification

`bun run typecheck` is clean and the full suite passes; see `PR.md` for the
current counts. Coverage includes created/changed/unchanged/deleted/absent
hashes, the no-op write and edit paths, turn-baseline stability across per-edit
snapshots, target extraction, claim detection (past tense vs plan/question/
negation), the pipeline verification-phase path, `tool_call:` stripping and
recovery, and the recon `echo` refusal.

## 20. Word-for-word repeated answers are not shown twice

The model can end two answers with the same text, especially after a
continuation round or a retry. The second copy adds nothing and makes the turn
look stuck.

- `src/agent/integrity/response-history.ts` keeps the most recent
  `RESPONSE_HISTORY_SIZE = 5` final answers, whitespace-normalised and
  fingerprinted with `hashText` (SHA-256 from `harness-hash.ts`).
- `suppressRepeatedResponse` wraps the final-answer stream. It holds back only
  the prefix that could still become a repeat: a fresh answer diverges almost
  immediately and streams normally; an exact repeat is never yielded and is not
  recorded again.
- The orchestrator wires it around `synthesisHost().routedChatStream`, so the
  suppression happens before `appendResult`, `ctx.lastSynthesis` or the TUI sees
  the text. Only final answers are fingerprinted; conversational replies, tool
  output and investigation briefs are not.

### Files

Added:

- `src/agent/integrity/response-history.ts`, `response-history.test.ts`

Modified:

- `src/tools/harness-hash.ts` (exported `hashText`)
- `src/tools/harness-orchestrator.ts`

### Verification

`bun test src/agent/integrity/response-history.test.ts` covers whitespace
matching, the bounded window, duplicate recording, an exact repeat yielding
nothing, a fresh answer being recorded, a shared prefix that diverges, and a
different first chunk streaming immediately.

## 21. A shorter decision prompt with a deterministic tool shortlist

The decision prompt is resent on every step. It had grown into a full policy
document — nine decision-tree branches, a worked example, and separate
question/sub-agent policy blocks — all competing with the one decision the model
makes. Tool choice was the highest-variance part and had no per-task help.

### What changed

- `src/tools/tool-recommend.ts` scores the task text against fixed intent
  signals: git, test, symbol, new file, UI, background, web, change, search,
  explain, delegate and ask, plus a named-file and MCP-inventory check.
- It returns `first`, a `MAX_RECOMMENDED = 4` `likely` shortlist, up to
  `MAX_AVOID = 3` `avoid` tools and a one-line `because`. Ties break by a fixed
  tool order, so the same task always gets the same shortlist. Plan mode removes
  `edit`, `write`, `shell` and `bg`.
- `buildNextStepPrompt` leads with `recommendedTools`, so the model starts from
  the tools that fit instead of weighing the whole list. The recommendation is
  part of the decision-prompt memo key and is recomputed per turn.
- A second clause-based pass, `src/tools/harness-tools-recommendation.ts`, adds
  `taskTools.sequence`: it splits the request on `then`, `;`, `after that` and
  `afterwards`, matches each clause against an ordered rule table, and merges
  the matched families in order without duplicates. It answers "what will this
  task need across steps" while the scored shortlist answers "what next". Plan
  mode filters `edit`, `write`, `append`, `shell` and `bg` per tool, so a
  read-only clause survives beside mutating siblings.
- Recommended deferred tools from either list are preloaded, so a UI,
  background, web or MCP task does not spend a step on `tool_help`.
- The prompt was cut from ~5,150 to ~3,250 tokens with the full git policy
  (~2,700 without it). The decision tree, worked example and duplicated
  question/sub-agent policy blocks are gone; their rules live once in
  `turnState`, `toolRules`, `workflow` and `criticalRules`.

### Why

Listing every tool equally asks the model to re-derive the same shortlist on
every step. Scoring the task once, deterministically, and showing the result
first is cheaper than another policy paragraph and easier to trust: the same
task always gets the same recommendation. The recommendation is advisory; the
loop and safety policy still decide what may run.

### Files

Added:

- `src/tools/tool-recommend.ts`, `tool-recommend.test.ts`
- `src/tools/harness-tools-recommendation.ts`, `harness-tools-recommendation.test.ts`

Modified:

- `src/tools/harness-prompts.ts`, `harness-prompts.test.ts`
- `src/tools/harness-orchestrator.ts`
- `README.md`, `PR.md`

### Verification

`bun test src/tools/tool-recommend.test.ts src/tools/harness-prompts.test.ts
src/tools/harness-tools-recommendation.test.ts` covers determinism, the bounded
shortlist, each signal's first tool, the MCP false-positive guard, `avoid`,
plan-mode filtering, and the prompt's `recommendedTools` and `taskTools`
blocks. The clause-based tests cover the documented example mappings, ordered
dedupe across clauses, case/whitespace stability, and plan-mode filtering per
tool (a read clause survives beside a blocked append clause).
`bun run token-budget` reports 3,725 tokens for the git-free execution prompt
(from 5,570) and 4,288 with the full git policy; the `taskTools` block costs
nothing when the task has no tool signal.

## 22. `/effort` sets provider reasoning effort

`ReflectionEffort` existed but was hardcoded to `"medium"` in the tool loop, so
the setting could never change. The header also showed only the model name,
leaving the active effort invisible.

### What changed

- `src/agent/effort.ts` defines `Effort` (an alias of `ReflectionEffort`) with
  five levels — `low`, `medium`, `high`, `max`, `ultra` — plus `DEFAULT_EFFORT`,
  `EFFORT_LEVELS`, a strict `parseEffort` (a typo returns `null` instead of
  silently falling back), `describeEffort` and `effortHelp`.
- `HarnessOrchestrator.reflectionEffort` (and `setEffort`) is mirrored from
  `ModelProvider`, exactly like `isPlanMode`. The tool loop re-reads it every
  step, so `/effort` affects a turn that is already running.
- `applyReflectionEffort` now returns `deep` at every level, including `low`.
  The old `ultra` local behavior is the base behavior; the whole-turn
  reflection budget still bounds the turn. Effort only changes the provider
  request.
- `DEEP_REFLECTION_SCALE = 5` raises the base deep pass from 2,000 to 10,000
  tokens per step and from 8,000 to 40,000 per turn. `reflectionDecisionMaxTokens`
  follows the reasoning cap, so the deep decision request gets 12,500 tokens
  instead of 3,500. The deep instruction now also asks for the plan match,
  confirmed/falsified assumptions, options with trade-offs, and side effects.
- The same level is threaded through the model calls as `reasoning_effort`:
  `callOpenAiDirect` / `streamOpenAiDirect`, `callDeepSeekDirect` /
  `streamDeepSeekDirect`, and the Tensor/Cencori `ChatParams` request body.
  OpenAI has no `max`, so `max` and `ultra` map to `high`; DeepSeek's `medium`
  maps to its default `high`, and `max`/`ultra` use `max`. Each OpenAI and
  DeepSeek path retries once without the field if the model returns a 400 that
  names `reasoning_effort`.
- The `/effort` command sets a valid level, confirms it with a toast, and with
  no argument opens a dialog with the current level and the accepted values
  (falling back to a transcript post when no dialog provider is present). An
  unknown level is rejected with an error toast and does not change the setting.
- `formatModelTitle(model, effort)` appends `· <level>` to the header model
  title, after any `(via Provider)` suffix.
- `src/tools/effort-store.ts` reads and writes `~/.tensor/EFFORT.json`
  (`TENSOR_EFFORT_FILE` overrides the path). `ModelProvider` initialises from it
  and saves on every change, so a restart keeps the last level.

### Why

The always-deep pass was the behavior that made the agent react well, so it
should be the base behavior rather than a mode the user has to remember to
enable. `/effort` now only chooses how hard the provider itself should think,
and the header shows that level so the setting is not invisible. Making it a
strict, explicit setting avoids a silent fallback that would make the header lie
about what the agent is doing. Persisting it removes the per-launch reset.

### Files

Added:

- `src/agent/effort.ts`, `effort.test.ts`
- `src/tools/effort-store.ts`, `effort-store.test.ts`

Modified:

- `src/agent/loop.ts` (reads `host.reflectionEffort`)
- `src/agent/reflection.ts` (`applyReflectionEffort` always returns `deep`)
- `src/tools/harness-orchestrator.ts` (`reflectionEffort`, `setEffort`, loop-host getter; threads `reasoningEffort` through direct/stream dispatch)
- `src/tools/providers/openai/plugin.ts` (reasoning_effort + safe retry)
- `src/tools/providers/deepseek/plugin.ts` (reasoning_effort + safe retry)
- `src/server/inference.ts` (Tensor/Cencori request body)
- `src/providers/ModelProvider.tsx` (saved state, mirrored to the orchestrator)
- `src/components/Menu/commands.tsx`, `Menu/index.tsx` (`/effort`)
- `src/components/Header.tsx`, `StatusBar/index.tsx`, `utils.ts` (`formatModelTitle`)
- `README.md`, `PR.md`, `docs/agent-workflow.md`, `docs/interleaved-reflection.md`

### Verification

`bun test src/agent/effort.test.ts` covers the default, every accepted value
(including `max` and `ultra`), case/whitespace handling, rejection of unknown
values, the descriptions and the help text. `reflection.test.ts` asserts that
every effort level, including `low`, returns `deep` for every classifier
result. `effort-store.test.ts`
covers the default path, save/read, the legacy bare-string form, corrupt values
and directory creation. `commands.test.ts` covers setting a level, rejecting a
typo without changing the setting, and the no-argument help. `utils.test.ts`
covers the header title with and without the provider suffix and effort.
`deepseek/plugin.test.ts` and `openai/plugin.test.ts` assert the mapped
`reasoning_effort` value (including `ultra`) and the retry without the field
when a provider rejects it.
