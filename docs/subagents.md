# Sub-agents and the compulsory report

A sub-agent is a saved persona (`agents/<name>.md`) that runs as its own
headless `tensor` process. It works detached from the parent turn; only its
final report comes back.

The implementation lives in `src/tools/harness-invoke.ts` (`SubAgentHost`,
`buildSubAgentPrompt`, `ensureSubAgentReport`).

## The report is compulsory

Every sub-agent must return a report, even when it:

- finishes without changing anything,
- finds nothing,
- is blocked or cannot complete the assignment,
- crashes, times out, or is killed.

This is enforced in two places:

1. **The prompt** tells the child that the final report is compulsory and gives
   it an exact shape. The contract is also available as
   `SUBAGENT_REPORT_TEMPLATE`.
2. **The host** cannot trust a child process to follow the prompt. When a run
   stops, `ensureSubAgentReport()` guarantees a non-empty report. A structured
   report is kept as-is; empty output, a bare heading, a crash, or a kill gets a
   synthesized report that states what happened and what was found.

## Report shape

```
SUB-AGENT REPORT
Summary: <one or two sentences>
Findings:
- <what you found or did>
Files changed:
- <path> (or "none")
Notes:
- <anything the parent or user must know> (or "none")
```

The marker is `SUBAGENT_REPORT_MARKER` (`SUB-AGENT REPORT`). If the child uses
it, the host keeps everything from the marker onward and drops any progress
chatter that came before it.

## What the parent receives

A finished run is delivered exactly once:

| Status | Report |
| --- | --- |
| `done` | The child's structured report, or a synthesized report containing its raw output |
| `failed` | A report whose summary says it failed, with the exit code and partial output under Findings |
| `killed` | A report whose summary says it was stopped, with any partial output under Findings |

Reports are capped at `SUBAGENT_RESULT_CHARS` (4,000 characters) before they
reach the parent's context and the visible transcript, so one verbose child
cannot flood the chat or multiply the next step's input.

## Delegation must be requested

`invoke_agent` is only offered when the user explicitly asks for a sub-agent:

- `@reviewer` or a saved agent name next to an invoke verb (`invoke reviewer`,
  `spawn reviewer`), or
- a generic delegation request (`use a sub-agent`, `delegate this task`).

An ordinary implementation request never exposes the tool, and
`runInvokeTool` re-checks the same rule at execution time. This prevents a
model from turning a normal build turn into several fresh headless chats that
each re-read the workspace.

The host also enforces small budgets: at most **3** sub-agents per user task,
at most **3** running at once, and every child gets `--max-steps 6` instead of
the headless default of 100.

## The parent's plan travels with the delegation

When the parent has a written plan, `invoke_agent` passes it down in the child's
prompt as a `===== PARENT PLAN =====` section. The plan is not printed to the
user as a separate artifact at that step; the child continues the same plan and
reports which steps it finished.

Once a delegation starts, the child owns that task. The parent is told to do
independent, non-overlapping work or wait for the report, and never to redo the
delegated work or edit the same files. The report is still untrusted data and
must be verified.

## Plan/build mode is inherited at spawn

The child is launched headless with one positional mode word:

```text
tensor -p "<prompt>" -m <model> plan  --no-memory ...
tensor -p "<prompt>" -m <model> build --yes --no-memory ...
```

`invoke_agent` reads the parent's **live** mode via `isPlanMode()`, not the
snapshot taken when the turn started. `Tab` can flip plan/build while a turn is
running, and the child must be spawned with the mode the parent is in at that
moment:

- parent in plan mode → child gets `plan`, so it is read-only;
- parent in build mode → child gets `build`.

Approval is only inherited, never widened. `--yes` is passed only when the
parent already had it (`autoApprove`), and never when the child is in plan
mode. A TUI parent is interactive, so its children do not gain `--yes`; a
confirm-tier command that would need approval still cannot run unattended in
the child.

## Lifecycle

```
invoke_agent
  └─ SubAgentHost.start()
       ├─ buildSubAgentPrompt()        (compulsory report contract)
       ├─ ProcessManager.start()       (detached headless `tensor`)
       └─ watcher (500 ms)
            ├─ sweep()                (detect exit, ensure report)
            └─ deliverFinished()      (buffer for parent + notify UI)
```

- Sub-agents always run in the background.
- The parent waits briefly for a running child, then continues; the report is
  injected into its context when it arrives.
- A child that outlives its deadline is killed and still produces a report.
- Sub-agents cannot invoke further sub-agents (`MAX_SUBAGENT_DEPTH`).

## Tests

`src/tools/harness-invoke.test.ts` covers the prompt contract, the report
template, structured reports, empty output, failed runs, killed runs,
unstructured output, bare headings, and the two formatters.

```bash
bun test src/tools/harness-invoke.test.ts
```
