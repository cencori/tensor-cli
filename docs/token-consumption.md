# Token consumption

Tensor sends a fresh model request for every step of the agent loop, plus one
synthesis request at the end of a turn. The fixed part of those requests is
resent on every step, so a prompt that is cheap in isolation can dominate a
long turn.

This document explains what is counted, where the tokens go, and which levers
reduce them without losing safety or correctness.

## What counts

| Counter | Where | What it measures |
| --- | --- | --- |
| `baseline` | `orchestrator.getEstimatedTokens()` | Decision prompt + project memory — the part resent on every step |
| `context` | same | Size of the most recent request (closest to "context window used") |
| `sessionInput` | same / `/usage` | Cumulative estimated input across every model request this session |
| `sessionOutput` | same / `/usage` | Cumulative estimated output, from streamed character counts |
| `requests` | same | Number of model requests made this session |
| `totalUsedContext` | same | Context accounting shown by the provider layer |

The TUI footer shows `baseline + chat history` as `~Nk`; `/usage` shows
`sessionInput / sessionOutput / requests`.

Estimates use `gpt-tokenizer` for inputs under `TOKENIZE_EXACT_MAX_CHARS`
(100k chars) and `chars / 3.5` above that. Output is always estimated from
characters, so it is the roughest number.

**JEV is separate.** When JEV classification is enabled and not bypassed, it
adds roughly 5k tokens per step and calls a different endpoint. Those tokens are
**not** included in `sessionInput` / `sessionOutput`.

## Where the tokens go

A turn is not one request. It is:

```
conversational check?
  └─ investigation phase (0..N requests, read-only)
       └─ tool loop (1 request per step)
            └─ final synthesis (1 request)
```

Every tool-loop step resends the decision prompt, memory, process notes, the
persisted plan, the investigation brief, and the live transcript.

Interleaved reflection (on by default) adds a short system instruction per
decision and bounds the model's `reasoning` at 80 / 300 / 2000 tokens for
`skip` / `brief` / `deep`, with an 8000-token cap per turn. Direct Anthropic
deep steps may also request 2000 tokens of native thinking, which counts as
output. See [interleaved-reflection.md](./interleaved-reflection.md) for the
budgets and the opt-out switch.

### Measured baseline in this workspace

Before the compaction described below:

| Component | Tokens |
| --- | --- |
| Decision system prompt | 17,896 |
| Project memory | 944 |
| Background-tool rules | 426 |
| **Baseline** | **19,266** |

Of the 16,453-token fixed prompt (without the repo map), the largest sections
were redundant:

| Section | Tokens |
| --- | --- |
| `workedExamples` | 3,128 |
| `workflow` | 1,617 |
| `criticalRules` | 1,587 |
| `taskDecisionTree` | 1,419 |
| `outputSchema` | 1,212 |
| `backgroundProcessPolicy` | 859 |
| `commandRiskTiers` | 825 |
| `subAgentPolicy` | 785 |

After compaction:

| Metric | Before | After | Change |
| --- | --- | --- | --- |
| Baseline | 19,266 | 8,372 | −56.5% |
| Decision prompt | 17,896 | 7,002 | −60.9% |
| Decision prompt (git task) | 17,649 | 7,651 | −56.6% |
| Fixed prompt text | 16,453 | 5,554 | −66.2% |
| `workedExamples` | 3,128 | 192 | −94% |

A typical 4-step turn drops from roughly **120k → ~60k** cumulative input.

### Second pass: per-step payloads

The next reduction targeted the multipliers rather than the prompt text: the
execution prompt is resent on every step, the investigation phase reused that
same prompt on every recon step, and the context window kept more raw output
than the loop needed.

| Metric | Before | After | Change |
| --- | --- | --- | --- |
| Execution prompt, git-free, 4k path map | 7,690 | 5,669 | −26.3% |
| Execution prompt, git task, 4k path map | 8,340 | 6,255 | −25.0% |
| Investigation prompt | 7,690 (reused execution prompt) | 1,560 | −79.7% |
| Investigation step budget | 10 | 6 | −40% |
| Repo map | 8,000 chars | 4,000 chars | −50% |
| Heavy context kept | 28,000 chars | 14,000 chars | −50% |
| One tool output | 12,000 chars | 8,000 chars | −33% |
| Project memory | 3,500 chars | 2,000 chars | −43% |
| Recent decision window | 20 messages | no fixed cap (watermark-bounded) | — |
| Representative 10-step turn | ~333k | ~141k | −57.7% |

### Third pass: native tool calls

On OpenAI, DeepSeek and Anthropic the tool schemas now travel in the request's
`tools` array instead of being restated in the system prompt. The measured
system prompt drops again:

| Metric | JSON decision prompt | Native prompt | Change |
| --- | --- | --- | --- |
| System prompt, git-free | 3,725 | 1,692 | −54.6% |
| System prompt, git task | 4,288 | 1,859 | −56.6% |

The `tools` array is not free, but it is a schema the provider expects rather
than prose the model has to re-read and imitate, and it is the same array on
every request, so provider prompt caching applies. The loop has a high step
ceiling rather than a small fixed one, so a task does not pay for steps it does
not need; the guards below stop a turn that is not making progress long before
that ceiling.

The "before" prompt numbers are the measured empty prompt plus a path-shaped
repo map of the old size; comparing an 8k path map with a 4k map of repeated
`x` characters flatters the old prompt because the tokenizer compresses the
repetition.

Two changes are structural, not just numeric:

- **Recon has its own prompt.** `buildInvestigationPrompt` contains only the
  read/search tools, the JSON shape, and the read-only rule. It no longer pays
  for git, mutation, background-process, sub-agent, or question policy on every
  investigation step.
- **The brief is bounded.** `INVESTIGATION_BRIEF_CHAR_CAP` (4,000 chars) caps
  the brief restated in every execution decision, and completed actions already
  present in `brief.done` are not repeated under `PROGRESS SO FAR`. Without the
  cap, a 12-file brief could add ~3.7k tokens to every step.

The background-tool rules message was also removed from the per-step array: the
decision prompt's `backgroundProcessPolicy` and `NO_INLINE_CONTENT_RULE` already
cover the same ground, so the extra 426-token system message was pure
duplication.

### Third pass: bound the decision window (superseded)

An earlier pass capped the decision request at 12 messages and then at 28,000
chars, clipping every older message with `clipMiddle`. That reduced the
per-step payload, but it also hid information the model needed: the file it read
three steps ago, the exact error from two steps ago, and any earlier-turn
message longer than 1,200 chars.

That cap is gone. The decision and synthesis requests now receive the live
transcript. It is trimmed only when it reaches the compaction watermark set by
`src/agent/context/budget.ts` (80% of the model window, `MAX_CONTEXT_CHARS` when
the window is unknown), and then whole messages are dropped oldest-first. The
newest message always survives verbatim, so an oversized tool output never
pushes out the file the agent is about to act on.

### Fourth pass: seed the task once

The native loop used to rebuild the enriched task description on every step.
That blob is not small: it carries the worktree summary (or a full 100k-char
diff for git-intent tasks), pasted content, loaded skill bodies, the agent
roster and the semantic excerpt. Rebuilding it per step meant the largest
payload in the turn was also the most repeated one.

The loop now sends it once:

- On the first native or recon step, `ctx.contextMessages` receives memory, the
  initial plan and `TASK: <enriched task>`. `ctx.turnContextSeeded` makes recon
  and execution share the single copy.
- `stableSystemPrompt` (policy, headless note, recon brief, sub-agent rule,
  background note, mode rule) is built once and reused.
- A request is now `[stableSystemPrompt, ...decisionWindow(ctx), ...checks]`.
  No task, plan, memory, reasoning or repo map is repeated.
- Process notes, sub-agent reports, pending questions and a newly created plan
  are appended only when their text changes, as `user` notes. Anthropic hoists
  `system` messages into the cacheable prefix, so dynamic state must not use it.
- The native prompt no longer carries the repo map. The recon brief lists the
  files that matter and `grep`/`glob` cover the rest.
- `buildInvestigationBrief` also reuses the seeded copy instead of appending a
  second `TASK:` line to its request.

| Metric | Before | After | Change |
| --- | --- | --- | --- |
| Native prompt, git-free | 1,692 | 628 | −62.9% |
| Native prompt, git task | 1,859 | 795 | −57.2% |
| Native tool schemas, build mode (17 tools) | — | 1,879 | — |
| Native tool schemas, plan mode (12 tools) | — | 1,272 | — |
| Task blob, modeled 10-step turn | 26,300 | 1,315 | −95.0% |
| Representative 10-step turn | ~360k | ~142k | −60.4% |

A git-intent task is the extreme case: the 100k-char diff would have cost
roughly 598k input tokens across the modeled turn and now costs about 30k once.

### Fifth pass: full transcript

`decisionWindow` is now `withSummary(contextMessages, boundedHistory(...))`:

- below the watermark it returns every message unchanged;
- above it, `boundedHistory` keeps the newest whole messages that fit and drops
  the rest, never splitting a message;
- the condensed-context summary at index 0 is re-attached when the tail trim
  would otherwise cut it off.

This is the same shape Pi and opencode use: a stable, complete history with a
single compaction boundary, instead of a per-request window that changes on
every step. A stable prefix also gives provider prompt caching something to
reuse.

The cost is real: a long turn resends more input per step than the old 28k-char
slice did. The watermark ladder is what bounds it — stale heavy output is elided
at 70% of the budget, and the transcript is summarized at 80%. In exchange the
model stops reasoning from a summary of its own work.

## Levers, in impact order

### 1. Keep the decision prompt compact

`buildNextStepPrompt` in `src/tools/harness-prompts.ts` is the single biggest
lever because it is resent on every step.

Rules for editing it:

- State each rule **once**. Do not repeat a rule in `outputSchema`,
  `toolRules`, `criticalRules`, `workflow`, and `finalReminder`.
- Keep one or two canonical worked examples, not one per tool. The schema
  already describes every field.
- Compress prose, not semantics. A shorter sentence is fine; a missing safety
  rule is not.
- Keep the full schema: every tool and every field the model must emit.
- Keep git safety, command tiers, edit/write semantics, background cleanup, and
  the untrusted-data rules.

`src/tools/harness-prompts.test.ts` enforces budgets:

- non-git prompt < 4,800 tokens (empty map)
- git prompt < 5,400 tokens (empty map)
- recon prompt < 600 tokens and smaller than the execution prompt
- the prompt is valid JSON and still contains the edit/invoke tools, the git
  identity prohibition, the BLOCKED tier, tier matching, and the loop limit.

If a new rule is genuinely necessary, add it and raise the budget deliberately
in the same change. Do not let the prompt grow back one paragraph at a time.

### 2. Cap what is resent each step

The constants live in `src/tools/harness-core.ts`.

| Constant | Current | Controls |
| --- | --- | --- |
| `CONTEXT_WINDOW_SIZE` | 20 | Messages retained before `condenseContext` summarizes old history |
| `HEAVY_KEEP_CHARS` | 14,000 | File reads / verified contents / large shell output kept verbatim |
| `TOOL_OUTPUT_CHAR_CAP` | 8,000 | Maximum size of one tool output |
| `REPO_MAP_CHAR_CAP` | 4,000 | Compact repo map for the JSON fallback prompt; the native loop omits it |
| `MEMORY_CHAR_CAP` | 2,000 | Project memory body injected into prompts |
| `INVESTIGATION_BRIEF_CHAR_CAP` | 4,000 | Brief restated in every execution decision |
| `SYNTHESIS_OVERVIEW_CHARS` | 3,000 | Repo guide excerpt in a tool-free final answer |

The condense character limit is no longer fixed. When the host knows the active
model's window, `ctx.contextCompactAtChars` comes from
`src/agent/context/budget.ts`: 80% of the returned window (floored at 20k
tokens, 100k when the window is unknown), converted with `CHARS_PER_TOKEN`.
`MAX_CONTEXT_CHARS` (400k) remains the fallback for callers that do not set a
budget. The message cap scales with the character limit so a long session of
small messages is not condensed before the token watermark is reached.

Stale heavy output is elided earlier, at 70% of the budget, and pruning keeps
about half the budget verbatim. Only a transcript that still reaches 80% is
summarized; that pass keeps a 15% tail (4k floor, 150k ceiling).

The decision request is no longer smaller than the condense limit. It carries
the live transcript; the plan, brief and completed-action list remain the
durable state, but the model can also see the raw tool output it produced.
`src/agent/turn/synthesis.ts` uses the same full-history builder for the final
answer, so synthesis and the decision loop see the same conversation.

Guidance:

- **`HEAVY_KEEP_CHARS`** is the accuracy dial after a prune. The newest heavy
  message is always kept, so the file being edited stays visible. 14k chars
  covers the newest read plus a small working set. Going much lower causes
  re-reads, which cost more steps than they save.
- **`TOOL_OUTPUT_CHAR_CAP`** should be large enough for one real file. Prefer
  reading a range (`sed -n`) or using `grep`/`glob` over raising this cap.
- **`CONTEXT_PRUNE_AT_RATIO` / `CONTEXT_COMPACT_AT_RATIO`** (0.7 / 0.8 in
  `src/agent/context/budget.ts`) are the real per-step caps now. Lower them to
  trade history for tokens; raise them only when the provider window is large
  and turns regularly need more than the current working set.
- **`REPO_MAP_CHAR_CAP`** is now 4k and applies to the JSON fallback prompt;
  the native loop sends no map because the recon brief names the relevant
  files. Raise it only for a repo where the model repeatedly fails to find
  files.
- **`INVESTIGATION_BRIEF_CHAR_CAP`** keeps the brief from growing with the
  number of files read. Sections are kept in priority order and middle-clipped
  when the cap is reached.

Elision is safe by design: a stubbed read can be read again, and `heavyMeta`
survives so the investigation brief still lists the file.

Anything derived from the task (worktree diff, pastes, skills, roster) belongs
in the one-time seed, not in a per-step prompt. Dynamic state (process notes,
sub-agent reports, pending questions, a newly created plan) is appended only
when it changes. Rebuilding either one per step is the most common way this
budget grows back.

### 3. Reduce the number of steps

Each step pays the full baseline again. Two turns with ten steps cost far more
than one turn with five.

**Trivial messages never reach investigation.** `classifyConversational` in
`src/tools/harness-core.ts` runs locally before any model call:

| Kind | Examples | Behaviour |
| --- | --- | --- |
| `social` | "hi", "thanks", "bye", "who are you" | conversational reply, no investigation |
| `ack` | "ok", "yes", "sounds good" | conversational reply unless a question is pending |
| `task` | code smells, file paths, work verbs | normal agent loop |
| `ambiguous` | "continue", "do it", short neutral phrases | JEV decides; if JEV is unavailable, keep the agent loop |

The local pass is what stops "hi" from costing an investigation sweep. Only
genuinely ambiguous one-liners call JEV, and clear social/task messages skip
that call entirely. The decision is centralized in
`allowsConversationalShortCircuit` so the mid-conversation case (a greeting
after earlier turns) is covered by tests.

For the full classifier, gate, and tuning guide, see
[conversational-short-circuit.md](./conversational-short-circuit.md).

**Direct external actions skip recon.** A request that only drives an MCP
server, browser or Figma (`isDirectExternalAction` in `harness-core.ts`) changes
no workspace files. Semantic search and the investigation phase are skipped, so
the turn goes straight to the tool call. Besides saving the recon steps, this is
more reliable: an embedding search for "use the playwright mcp to navigate"
surfaces `mcp.ts`, and the model would sometimes read the implementation instead
of calling the server.

- Investigate before editing: `read` the files you will change, and use
  `grep`/`glob`/`lsp` instead of broad shell output.
- Prefer one targeted `edit` over rewriting a whole file. If an edit fails
  twice, switch to `write` rather than retrying the same target.
- Do not re-read a file whose contents are still shown. The prompt tells the
  model this; keep that rule.
- The investigation phase is bounded by `INVESTIGATION_MAX_STEPS` (6),
  `INVESTIGATION_MAX_FILES`, and `INVESTIGATION_MAX_PLAN_STEPS`. It uses the
  compact recon prompt, not the execution prompt, and its brief is capped at
  4,000 chars. Lower those bounds if investigation routinely spends more tokens
  than the change itself.
- JEV adds ~5k tokens per step on top of the request. Bypass it for simple
  turns if latency and token cost matter more than routing precision.

**The loop stops itself.** `src/agent/tool-call-guard.ts` is a model-independent
backstop, so a confused model cannot re-send the same request until the step
cap. Each step resends the whole transcript, so one prevented retry saves far
more than one call's output.

| Trigger | Threshold | Action |
| --- | --- | --- |
| Identical call that already failed twice | 2 failures | Third copy is skipped without executing; the error is already in the transcript |
| Identical successful call | 3 runs | Fourth copy is skipped (cleared by any real workspace change, so a re-read after an edit is allowed) |
| Consecutive unsuccessful calls | 3 | Nudge to change approach |
| Consecutive unsuccessful calls | 5 | Turn stops with the failure reason |
| Build-mode calls without a file change | 12 | Nudge to write the edit already understood |
| Build-mode calls without a file change | 20 | Turn stops; plan mode is exempt |

`invoke_agent` is only exposed and executed when the user explicitly asks for
delegation. An ordinary implementation turn therefore cannot fan out into
several fresh headless chats that each re-read the workspace.

### 4. Keep context clean

- Read the smallest useful range. A full file is capped, but a range is
  cheaper.
- Prefer `grep`/`glob` over `cat`/`find` in shell. They return structured,
  bounded results and skip vendored directories.
- Avoid dumping generated files, lockfiles, minified bundles, or logs into
  context.
- The agent should not restate file contents in `reasoning`; reasoning is one
  short sentence.

### 5. Trim memory and repo context

- `MEMORY.MD` is injected into every decision and synthesis call. Keep it to
  durable preferences and repeated fixes, not a session log. `MEMORY_CHAR_CAP`
  is the hard limit; `MEMORY_MAX_ENTRY_CHARS` (250) keeps individual entries
  short.
- `projectBrief()` is only ~48 tokens in this repo. If the repo guide
  (`TENSOR.md` / `AGENTS.md`) grows, keep the brief a summary; the full file is
  not inlined on every call.
- The repo map is path-oriented. Do not let it grow into a file-content dump.

### 6. Consider provider prompt caching

The decision prompt, memory, and early context are stable across steps. If the
provider supports prompt caching, order messages so the stable prefix comes
first and the volatile tail last. This does not change the token counters, but
it can reduce billed input. Check the provider's cache-reporting fields before
assuming a saving.

## Measuring a change

Always measure before and after in the same workspace.

```bash
cd basecodeTUI
bun -e '
import { orchestrator } from "./src/tools/harness-orchestrator.ts";
import { estimateTextTokens } from "./src/tools/harness-core.ts";
(async () => {
  await orchestrator.init(process.cwd());
  const o = orchestrator as any;
  console.log(JSON.stringify({
    baseline: orchestrator.getEstimatedTokens().baseline,
    decisionPrompt: estimateTextTokens(o.buildDecisionPrompt(false)),
    decisionPromptGit: estimateTextTokens(o.buildDecisionPrompt(true)),
  }, null, 2));
  process.exit(0);
})();
'
```

To see the fixed prompt without any repo map:

```bash
bun -e '
import { buildNextStepPrompt } from "./src/tools/harness-prompts.ts";
import { estimateTextTokens } from "./src/tools/harness-core.ts";
for (const gitDetail of [false, true]) {
  console.log(gitDetail, estimateTextTokens(buildNextStepPrompt("", "", { gitDetail })));
}
'
```

For the full per-turn comparison used above:

```bash
bun run scripts/token-budget.ts
```

It prints the live prompt sizes, the context caps, and a modeled total for a
10-step turn against the previous constants. Update the `BEFORE` values only
when you have a fresh same-workspace measurement.

For a real turn, use `/usage`:

- `sessionInput` is the closest number to what you are billed for.
- `requests` tells you how many times the baseline was paid.
- `context` is the size of the last request, not the turn total.

### Context percentage

The footer's `N tokens · X% context` is deliberately **not** the turn total.
Turn tokens accumulate across every request, so a busy turn can consume tens of
thousands of tokens while each individual request still fits comfortably in the
window. The percentage answers a different question: how full is the live
transcript right now?

`contextUsed` in `ModelProvider` is:

```
transcriptContext > 0
  ? baseline + transcriptContext
  : max(peakContext, baseline + chat history)
```

- `transcriptContext` is the estimated size of `ctx.contextMessages`, recorded
  after every prune/condense pass (`getEstimatedTokens().transcriptContext`).
  It grows as the agent reads and drops when stale output is elided or the
  transcript is summarized.
- `baseline + chat history` covers the period before the first request and any
  growth in the visible conversation.
- `peakContext` is the fallback for a session that has not recorded a live
  transcript yet.

The token count and the percentage in the footer now use the same
`contextUsed` value, so they always agree. `contextLimit` is the **working
context budget**, not the model's raw window:

```
budget = max(20k, returnedWindow)   // 100k when the window is unknown
```

`src/agent/context/budget.ts` owns that calculation. There is no fixed
working-set ceiling: a 200k model gets a 200k budget and a 2M model gets 2M
(`MAX_CONTEXT_BUDGET_TOKENS` is an optional explicit cap, not a default). The
percentage therefore reads against the window the provider actually gave the
model, and 80% is the compaction point.

The meter follows the **live transcript**, not the largest request: the
orchestrator records the estimated size of `ctx.contextMessages` after every
prune/condense pass, and `ModelProvider` prefers that value over `peakContext`.
It grows as the agent reads and drops immediately after stale output is elided
or the transcript is summarized.

The percentage is clamped to 0–100 and is normalized against the budget, not
against the raw window. This is a display decision: it answers "how full is the
working context?" rather than "what fraction of the provider's maximum did this
request use?".

The status line also reports the last turn in the same units:

- While a turn runs, the computing line shows its elapsed wall-clock time and
  the tokens spent so far: `Thinking… · 12s · 1.2k tokens`.
- When it finishes, the line becomes `Thought for 12s · 1.2k tokens`.

Output is counted as each streamed chunk arrives (via
`recordStreamedOutput`), so the number moves during generation instead of only
when a call returns. The component also eases the displayed value toward the
measured total, because input tokens are still added in one lump when a request
starts.

Per-turn tokens are the delta between the session counters at turn start and
the live counters, so they include investigation, tool-loop steps, and
synthesis for that turn only. They reset when the chat is cleared. The exact
pairing is `turnTokens` in `ModelProvider`; the formatting helpers live in
`src/components/utils.ts`.

Run the budget test after any prompt or context-cap change:

```bash
bun test src/tools/harness-prompts.test.ts
```

## Safe-tuning rules

Keep these regardless of token pressure:

- the full output schema (tool names and field semantics)
- git read-only default, exact-scope rules, and the git-identity prohibition
- command tiers and `requires_confirmation` matching
- write/append full-content and edit target/replacement rules
- background process lifecycle and cleanup
- untrusted-data rules for logs, sub-agent reports, and web results
- the DESIGN → CODE → REVIEW → TEST workflow and loop limit
- the rule against claiming an unchecked success

Cut these first:

- duplicate restatements of the same rule
- worked examples beyond the one or two canonical shapes
- verbose prose that can be a table row or a short sentence
- oversized context caps that keep content the model can re-read
- extra investigation steps
- JEV on turns that do not need routing

## Checklist

1. Change one lever at a time.
2. Measure with the snippet above and `/usage`.
3. Run `bun test src/tools/harness-prompts.test.ts`.
4. Run the relevant agent/tool tests.
5. Confirm the change did not remove a safety rule or increase step count.
6. If the prompt budget increased, justify it in the same change.
