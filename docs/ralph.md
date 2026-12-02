# Ralph loop

`--ralph` runs an outer loop over fresh sessions. State lives only in files, so
each iteration starts with an empty context.

```
tensor --ralph -m <model> [-p "<spec seed>"]
tensor --ralph -m <model> --ralph-max-iterations 5 --ralph-no-progress 2
```

## Files

Created under `.ralph/` in the working directory:

| file | purpose |
| --- | --- |
| `plan.md` | checklist of tasks (`- [ ]` / `- [x]`) |
| `progress.md` | one line per iteration |
| `guardrails.md` | standing rules learned across iterations |
| `iterations.log` | machine-readable iteration log |

The plan is seeded from the first line of `-p` when it does not exist.

## Each iteration

1. Reset the read ledger and protected-test registry (fresh context).
2. Pick the first unfinished plan item.
3. Start a headless session with the plan, progress and guardrails paths plus
   the one-task instruction. The session runs the test-first flow; it does not
   run a post-turn gate.
4. Re-read the plan and re-run the configured checks. A task counts as complete
   only when the checklist was updated **and** the harness checks pass. A `DONE`
   marker is advisory.
5. Append to the progress log; append a guardrail when the same check fails the
   same way twice; commit only accepted work.

## Stop conditions

The loop reports which condition fired:

- `all-tasks-done` — every plan item is checked and the checks pass;
- `max-iterations` — `--ralph-max-iterations` reached (default 10);
- `no-progress` — N iterations without a newly accepted task (default 3);
- `token-budget` / `cost-budget` — when configured by the embedding host;
- `consecutive-crashes` — N crashed iterations in a row (default 3).

## Safety

`--ralph` refuses to run directly on `main` or `master`. Run it in a linked git
worktree or on a dedicated branch. `BASECODE_RALPH_ALLOW_SANDBOX=1` bypasses the
branch check when you understand the risk. The loop never pushes and never
merges; it only creates local commits for accepted iterations.

## Configuration

Ralph is the one place that still runs configured checks between iterations.
`BASECODE_COMPLETION_CHECKS` controls what "checks passing" means for task
acceptance (default `bun test` and `bun run typecheck`); set it to `off` to skip
checks. The interactive turn no longer runs a completion gate or critic — see
`docs/integrity.md`.

## Implementation map

| Concern | File |
| --- | --- |
| Pure loop state machine, plan parsing, stop reasons | `src/agent/integrity/ralph.ts` |
| CLI runner, git safety, file updates, commits | `src/ralph.ts` |
| CLI flags | `src/cli.ts` |
| Headless session used per iteration | `src/headless.ts` |

`runRalphLoop` is deliberately free of filesystem and model calls: a
`RalphHost` supplies `readTasks`, `gatesPassing`, `runIteration` and an optional
`onIteration`. That makes the stop conditions testable without a model.

## Tests

```bash
bun test src/agent/integrity/ralph.test.ts
```

Covered: plan parsing/marking, max-iterations stop, no-progress stop,
all-tasks-done stop, token budget, consecutive crashes, guardrail append on a
repeated failure, `DONE` rejection when checks fail, and the main-branch safety
refusal.
