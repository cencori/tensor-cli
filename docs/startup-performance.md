# Startup performance

Tensor's TUI renders its first frame without waiting for the workspace scan,
language-server detection, or the semantic index. Those run after paint, and
anything that needs their result awaits a shared promise instead of blocking
module evaluation.

The target is a first frame under 5 seconds. On a loaded machine the bundled
build currently lands around 4.1–4.6 s; the source run lands around 2.9–4.4 s.

## Boot sequence

```
cli.ts
  └─ dynamic import("./index")
       ├─ static imports (UI, orchestrator, providers)
       ├─ createCliRenderer(...)
       ├─ createRoot(...).render(...)      ← first paint
       └─ setTimeout(init, 0)              ← workspace scan starts here
```

The important change is what is **not** awaited before `render()`:

| Work | When it starts | Who waits for it |
| --- | --- | --- |
| Workspace scan / repo map | `setTimeout(..., 0)` after first paint | first `runAgent`, `createBasecodeMdFile`, footer token refresh |
| Semantic index worker | first qualifying semantic search | that search only (bounded wait) |
| LSP server detection | deferred effect in `InputBar` | nobody; count starts at `0` |
| LSP server process | first `lsp` tool call or the edit that touches a file | that tool call / post-edit check |

## Deferred workspace scan

`src/tools/harness-orchestrator.ts` no longer awaits `orchestrator.init(...)` at
module scope. Importing the orchestrator must not block the TUI's first paint.

`init(localDir)` is now idempotent:

```ts
init(localDir: string): Promise<void> {
  if (!this.initPromise) {
    this.localDir = resolve(localDir);
    this.initPromise = this.loadWorkspace(this.localDir).catch((error) => {
      this.initPromise = null; // a later turn may retry a transient failure
      throw error;
    });
  }
  return this.initPromise;
}

ensureInitialized(): Promise<void> {
  return this.initPromise ?? this.init(this.localDir);
}
```

- `src/index.tsx` calls `orchestrator.init(process.cwd())` inside
  `setTimeout(..., 0)` after `createRoot(renderer).render(...)`.
- `runAgent` and `createBasecodeMdFile` call `await this.ensureInitialized()`
  before touching `REPO_MAP`, `MEMORY`, `BASECODEMD` or the permission engine.
- `ModelProvider` calls `ensureInitialized()` in an effect and refreshes token
  stats once the scan completes. Until then the footer shows a baseline derived
  from the smaller, pre-scan prompt.
- A turn that arrives before the scan finishes awaits the same promise, so the
  workspace is never scanned twice.

`loadWorkspace` still does the same work as the old `init`: `loadRepoContext`,
`loadMemory`, `PermissionEngine`, and recording the semantic paths.

## Lazy semantic engine

`src/tools/semantics/bootSemanticEngine.ts` split configuration from execution.

- `configureSemanticEngine(paths, cwd)` only records `{ paths, cwd }`. It does
  not create a `Worker`, so it costs effectively 0 ms at boot.
- `ensureWorker()` creates and starts the worker on the first search that needs
  it.
- `initSemanticEngineBackground` remains as a deprecated alias so older callers
  keep working.
- `isSemanticEngineConfigured()` is the gate used by the orchestrator; the first
  qualifying search is what boots the indexer. Checking `isSemanticEngineReady()`
  there would mean the engine never starts.
- `reindexSemanticFile()` queues paths while the worker is not ready and flushes
  them when it becomes ready, so edits made during warm-up are not lost.

### Search readiness

`searchCodebase` no longer returns instantly-empty just because the index is
still warming up:

| Situation | Behaviour |
| --- | --- |
| Worker not configured yet | returns `[]` |
| Worker failed | returns `[]` (fail soft) |
| First search, index not ready | waits at most `INITIAL_READY_WAIT_MS` (2 s), then returns `[]` |
| Later search, still not ready | returns `[]` immediately |
| Ready | sends the request; `SEARCH_TIMEOUT_MS` (5 s) bounds the reply |

The one-time 2 s wait lets a cached index answer the first turn. A fresh model
download (for example a cold `@huggingface/transformers` cache) cannot hold up
every subsequent turn.

The semantic worker uses `unref()`, so a background indexer never keeps the
process alive.

## Lazy LSP detection

LSP servers were already spawned on demand:

- `runLspTool` starts a server the first time the `lsp` tool is used.
- `warmLspForFile` starts the server for the target's extension just before a
  write/edit/append, in the background, so the edit does not wait for startup.
- `lspDiagnosticsForEdit` reuses that client after the write; if warming was
  skipped or failed, it falls back to starting the server itself.

Nothing starts at boot, and nothing starts for a conversation until a file is
actually inspected or changed.

The remaining boot cost was `detectAvailableLspServers(process.cwd())` running
in the `InputBar` state initializer, i.e. on the render path. It now starts at
`0` and is filled by a deferred effect:

```ts
const [lspCount, setLspCount] = useState(0);

useEffect(() => {
  let cancelled = false;
  const scan = () => {
    const count = detectAvailableLspServers(process.cwd()).length;
    if (!cancelled) setLspCount(count);
  };
  const kickoff = setTimeout(scan, 0);
  const interval = setInterval(scan, 5000);
  return () => {
    cancelled = true;
    clearTimeout(kickoff);
    clearInterval(interval);
  };
}, []);
```

The 5 s interval keeps the footer honest when a language server is installed
while the TUI is open. The footer reads `· N LSPs` and briefly shows `0 LSPs`
before the first scan resolves.

## Verifying startup

Measure the time to first terminal output:

```bash
# source
start=$(date +%s%N)
timeout 15 script -qec 'bun src/cli.ts' /tmp/tui.log >/dev/null 2>&1 &
pid=$!
while [ ! -s /tmp/tui.log ]; do sleep 0.01; done
end=$(date +%s%N)
kill $pid 2>/dev/null
echo "$(( (end-start)/1000000 )) ms"

# bundled
bun run build
# repeat the same loop with `bun dist/cli.js`
```

Check that semantic configuration is immediate and that the first search is the
only one that waits:

```bash
bun -e '
const m = await import("./src/tools/semantics/bootSemanticEngine.ts");
const t0 = performance.now();
m.configureSemanticEngine(["src/index.tsx"], process.cwd());
console.log("configure:", Math.round(performance.now() - t0), "ms");
const t1 = performance.now();
const hits = await m.searchCodebase("how does startup work");
console.log("first search:", Math.round(performance.now() - t1), "ms", hits.length);
process.exit(0);
'
```

Expected: `configure` is ~0 ms, and the first search returns after at most
~2 s with `0` hits when no cached model/index exists.

## Known remaining cost

The dominant boot cost is now eager static imports, mainly
`harness-orchestrator` and its provider modules, `gpt-tokenizer`, `@opentui/core`
and `react-router`. Not LSP detection and not semantic indexing.

A future optimization is to lazily load the heavy provider plugins out of
`harness-orchestrator.ts`. That is a larger refactor and is deliberately not
part of this change.

## Per-turn token cost

Boot speed and per-turn token cost are separate budgets. The fixed decision
prompt, context caps, repo map, memory, synthesis window, and JEV cost are
covered in [token-consumption.md](./token-consumption.md), including the
measured before/after numbers and the regression test that keeps the prompt
from growing back.
