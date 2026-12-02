# Per-workspace token accounting

Tensor records every model request into a per-workspace `tokens.json`. The file
tracks lifetime, monthly, weekly, and daily usage, and `/usage` displays all four
buckets alongside the account and session information.

## Location

Following the other per-repo stores:

```
~/.tensor/<workspace-folder>/tokens.json
```

`<workspace-folder>` is the basename of the current working directory (the CLI
`--cwd` is applied before the orchestrator loads). `TENSOR_TOKEN_HOME` relocates
the root, which is also how the tests isolate the store.

## Schema

```json
{
  "lifetime": { "input": 0, "output": 0, "total": 0, "requests": 0 },
  "monthly":  { "input": 0, "output": 0, "total": 0, "requests": 0, "period": "2026-11" },
  "weekly":   { "input": 0, "output": 0, "total": 0, "requests": 0, "period": "2026-W45" },
  "daily":    { "input": 0, "output": 0, "total": 0, "requests": 0, "period": "2026-11-09" },
  "updatedAt": "2026-11-09T12:00:00.000Z"
}
```

- `lifetime` never resets.
- `monthly` carries a `YYYY-MM` marker and resets when the month changes.
- `weekly` carries an ISO-8601 `YYYY-Www` marker and resets when the week
  changes (weeks start Monday; year boundaries use the ISO week-year).
- `daily` carries a `YYYY-MM-DD` local-date marker and resets when the day
  changes.

## Rollover

Rollover is lazy. `readTokenUsage()` and `recordTokenUsage()` compare the stored
markers with the current local time, reset any stale bucket to zero, and keep
`lifetime`. This means the file is correct even if Tensor was not running when a
boundary passed. A read also writes the rolled store back when the file is
missing or a period expired, so opening `/usage` repairs the file.

## Collection

`src/providers/ModelProvider.tsx` samples the orchestrator's monotonic counters
(`sessionInput`, `sessionOutput`, `requests`) and persists the difference:

- every **5 seconds**,
- at the **end of every turn**,
- **before** `/clear`/session reset zeroes the counters.

Because it tracks the global counters rather than a single turn, it also counts
background sub-agent calls and generated session titles. Deltas are clamped at
zero so a counter reset cannot produce negative usage.

## Concurrency and safety

- Writes are serialized through a module-level promise chain, so overlapping
  flushes cannot lose each other's delta.
- Writes go through `writeToFile`, which writes a temp file and renames it, so a
  crash cannot leave half a JSON document.
- A missing or corrupt file normalizes to an empty store instead of failing.
- A partial or hand-written file is normalized on read (`total` is derived from
  input + output when absent).

## `/usage`

The token section shows four rows:

```
Your token usage

Lifetime       1.2M tokens · 900K in · 300K out · 42 requests
This month     240K tokens · 200K in · 40K out · 9 requests
This week      58K tokens · 50K in · 8K out · 3 requests
Today          12K tokens · 10K in · 2K out · 1 request

Saved to /home/you/.tensor/basecodeTUI/tokens.json
```

- `Ctrl+R` refreshes both the account snapshot and the local token store.
- Opening the panel always re-reads the local file (and performs rollover); the
  remote billing snapshot is cached for 30 seconds.
- The bucket markers are stored but not printed.

## Files

- `src/tools/token-usage.ts` — schema, period keys, rollover, read/record,
  formatting.
- `src/tools/token-usage.test.ts` — 11 tests for path, ISO weeks, rollover,
  accumulation, concurrency, corruption, normalization, and formatting.
- `src/providers/ModelProvider.tsx` — counter sampling and flush queue.
- `src/providers/UsageProvider.tsx` — loading and `/usage` rendering.

## Verification

- `bun test src/tools/token-usage.test.ts` — **11 passing**.
- Full suite: **489 passing, 0 failing** across 36 files.

## Limitations

- Counts are **estimates** derived from the orchestrator's token estimation, not
  provider-billed usage. Requests made through linked provider keys are included
  because they go through the same orchestrator.
- The store is per workspace-folder and keyed by basename; same-named folders
  share it.
- Two Tensor processes writing the same file are atomic but last-writer-wins
  across processes (within one process the queue serializes writes).
