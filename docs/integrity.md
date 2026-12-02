# Integrity checks

Four mechanisms stop the agent claiming reads it did not do and marking work
done without proof. Each is configurable and logs at debug level when
`BASECODE_DEBUG=1`.

There is no post-turn completion gate and no adversarial critic. The turn ends
when the agent stops calling tools; no tests, typecheck or extra model review
run after the answer. The agent runs its own checks when it needs them.

## Read ledger and edit gate

`src/agent/integrity/read-ledger.ts` records every successful `read` outside
the conversation: normalized absolute path, line range, total lines, content
hash, timestamp and whether the output was truncated. The ledger lives on the
orchestrator, so compaction cannot erase it.

- A read is **full** only when the recorded ranges cover the whole file and the
  output was not truncated. Every read output states its range, e.g.
  `[src/a.ts: lines 1-200 of 900]`.
- An entry is **stale** when the file hash changes.
- Compaction marks entries whose contents left the live context
  **out-of-context**; a re-read clears the flag and re-adds the file to the
  injected summary.
- `write` (including `mode: append`) and `edit` to an existing file are
  rejected when the entry is missing, stale, partial/truncated or
  out-of-context. The internal `append` path keeps the same check. New files
  are always allowed. The error tells the agent to read the whole file first.

Config:

```
BASECODE_READ_INTEGRITY=off|warn|enforce   # default enforce
```

`warn` allows the mutation but injects a warning into the turn. `off` disables
the gate.

## Read-claim check

`src/agent/integrity/claims.ts` scans the final answer for past-tense claims
("I read `src/auth.ts`", "I reviewed the router"). A claim whose path has no
live ledger entry is rejected: the pipeline injects a correction, re-enters the
tool loop and synthesizes again. After two corrections the turn is accepted
with a visible warning.

Plans and future tense ("I will read…", "let me check…"), bare path mentions,
questions and negations do not trigger a correction.

## Popperian falsification

`src/agent/integrity/falsification.ts` adds two checks:

1. **Test-first** — acceptance tests must exist and fail for the right reason
   before implementation. The loop nudges once per turn by default and can
   hard-block product edits with `BASECODE_TEST_FIRST=enforce`.
2. **Test protection** — when a test file is written, its hash is recorded.
   Later edits/deletes are blocked unless explicitly approved. Approval is
   logged; `BASECODE_APPROVE_TEST_EDITS=1` approves all protected tests.

It also provides **change evidence**. Before a `write`, `edit` or `append`, the
execution path snapshots the file's SHA-256 hash through
`src/tools/harness-hash.ts`; after the tool runs it compares the hash again.
Only `changed` or `created` counts as a mutation. When the bytes are identical
the tool output says `No change detected …`, the action is not added to
`completedActions`, and the loop records the fact as an observation for the next
reflection pass. A real change passes silently. `ChangeTracker` records the
verdict per file, so a later claim can ask `didChange(path)` instead of trusting
the model's summary.

The turn also takes a baseline of the files named in the user's message
(`src/agent/integrity/target-files.ts`) before any tool runs. After synthesis,
`src/agent/integrity/change-claims.ts` compares those hashes again: a
past-tense claim that a named file was changed when its hash still matches the
turn start is false. The turn runs a bounded read-only verification phase over
the claimed files (the investigation machinery, capped at 3 steps), so the model
reads the real contents and re-evaluates, then re-enters the tool loop. After two
rounds it accepts the answer with a visible `[Change-integrity]` warning. Plans,
questions and negations do not trigger. `turnChanges()` compares against the
turn baseline; `changedSinceTurnStart(path)` answers the direct question.

Config:

```
BASECODE_TEST_FIRST=off|warn|enforce   # default warn
```

Debug output includes ledger events, claim corrections and change verdicts.

## Where it is wired

| Concern | File |
| --- | --- |
| Ledger, ranges, staleness, mode | `src/agent/integrity/read-ledger.ts` |
| Read range header, hash-verified write/edit/append | `src/agent/tools/execute.ts` |
| Read recording, edit/write (append mode) gate, test-first nudge | `src/agent/loop.ts` |
| Per-session ledger and change tracker | `src/tools/harness-orchestrator.ts` |
| Claim check stage | `src/agent/turn/pipeline.ts` |
| Compaction invalidation + in-context summary | `src/agent/context/window.ts` |
| Claim detector | `src/agent/integrity/claims.ts` |
| Test-first, test protection, change evidence | `src/agent/integrity/falsification.ts` |
| File hashing (`snapshot` / `current` / `compare`) | `src/tools/harness-hash.ts` |
| Turn-start target files | `src/agent/integrity/target-files.ts` |
| Change-claim detection and verification | `src/agent/integrity/change-claims.ts` |
| Verification phase (bounded investigation) | `src/agent/investigation/phase.ts` |
| Plan-item matching | `src/agent/integrity/plan-items.ts` |

## Data flow

1. Turn start → files named in the user's message are hashed before any tool
   runs (`target-files.ts` + `ChangeTracker.beginTurn`).
2. `read` succeeds → the loop records the range/hash/truncation in the
   orchestrator's `ReadLedger` and prepends the range header to the tool output.
3. `write` (including `mode: append`) / `edit` → the loop checks protected
   tests, test-first policy, then the read ledger
   (missing/stale/partial/out-of-context) before executing. The executor
   snapshots the file hash, runs the change and compares: an unchanged file is
   reported as `No change detected`, is not counted as a mutation, and becomes
   an observation for the next reflection pass.
4. Final synthesis → the change-verification stage compares the answer with the
   turn-start hashes; a false change claim runs a read-only verification phase
   over the claimed files, then re-enters the tool loop. The read-claim check
   then scans the answer; unread claims push a correction and re-enter the tool
   loop.
5. Compaction → elided reads are marked out-of-context and a summary of the
   files still in context is injected.

## Tests

```bash
bun test src/agent/integrity src/agent/turn src/agent/context src/agent/tools/execute.test.ts src/tools/harness-hash.test.ts
```

The suite covers the required cases: edit without read, partial/truncated read,
stale entry, unread claim correction, unverified change verification phase, plans
and negations not triggering, target-file extraction, compaction invalidation,
protected-test modification, hash-verified no-op edits, and Ralph stop
conditions.
