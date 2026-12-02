export type SemanticHit = {
  file: string;
  startLine: number;
  endLine: number;
  text: string;
  score: number;
};

type IndexConfig = { paths: string[]; cwd: string };

const SEARCH_TIMEOUT_MS = 5_000;
/** Wait this long for the very first search only; indexing continues in the background. */
const INITIAL_READY_WAIT_MS = 2_000;

let worker: Worker | null = null;
let ready = false;
let failed = false;
let config: IndexConfig | null = null;
let nextId = 0;
let waitedForReady = false;
const pending = new Map<number, (hits: SemanticHit[]) => void>();
const readyWaiters = new Set<(ok: boolean) => void>();
const pendingReindexes = new Set<string>();

const settleReady = (): void => {
  ready = true;
  for (const waiter of [...readyWaiters]) waiter(true);
  readyWaiters.clear();

  if (worker && pendingReindexes.size > 0) {
    for (const path of pendingReindexes) worker.postMessage({ type: "reindex", path });
    pendingReindexes.clear();
  }
};

const waitForReady = (timeoutMs: number): Promise<boolean> => {
  if (ready) return Promise.resolve(true);
  if (failed) return Promise.resolve(false);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      readyWaiters.delete(finish);
      resolve(ok);
    };
    // This wait is on the critical path of an awaited search, so the timer must
    // keep the event loop alive. The worker is unref'd; without a ref'd timer a
    // headless run (or a sub-agent child) empties the loop and exits 0 before
    // the model is ever called, which looks like "the sub-agent returned no
    // output". Bounded to `timeoutMs`, so it cannot hang the process.
    const timer = setTimeout(() => finish(false), timeoutMs);
    readyWaiters.add(finish);
  });
};

/** Start the worker on first use instead of at boot, then let it index in the background. */
const ensureWorker = (): Worker | null => {
  if (worker) return worker;
  if (failed || !config) return null;

  const w = new Worker(new URL("./search-worker.ts", import.meta.url));
  w.unref(); // a background indexer must not keep the process alive
  w.onmessage = (e: MessageEvent) => {
    const m = e.data;
    if (m.type === "ready") {
      settleReady();
      return;
    }
    pending.get(m.reqId)?.(m.result);
    pending.delete(m.reqId);
  };
  w.onerror = () => {
    failed = true;
    ready = false;
    worker = null;
    pendingReindexes.clear();
    // Fail soft: the agent just runs without semantic hits.
    for (const resolve of pending.values()) resolve([]);
    pending.clear();
    for (const waiter of [...readyWaiters]) waiter(false);
    readyWaiters.clear();
  };
  worker = w;
  w.postMessage({ type: "index", cwd: config.cwd, paths: config.paths });
  return w;
};

/**
 * Remember what to index; do not start the worker. The semantic engine is only
 * booted by the first search that needs it.
 */
export function configureSemanticEngine(paths: string[], cwd = process.cwd()): void {
  if (config || worker) return;
  config = { paths, cwd };
}

/** @deprecated Use configureSemanticEngine. Kept so existing callers keep working. */
export const initSemanticEngineBackground = configureSemanticEngine;

export const isSemanticEngineConfigured = (): boolean => config !== null || worker !== null;

export const isSemanticEngineReady = (): boolean => ready;

export async function searchCodebase(query: string, k = 5): Promise<SemanticHit[]> {
  const w = ensureWorker();
  if (!w) return [];

  if (!ready) {
    // Wait a little on the first search so a cached index can answer immediately.
    // If the index is still warming up, answer without semantic hits rather than
    // delaying every turn; later searches use it once it is ready.
    if (waitedForReady) return [];
    waitedForReady = true;
    if (!(await waitForReady(INITIAL_READY_WAIT_MS))) return [];
  }

  const active = worker;
  if (!active || !ready) return [];

  return new Promise((resolve) => {
    const reqId = nextId++;
    // Same reason as waitForReady: this timer is the only ref'd handle while a
    // headless process waits for a search reply, so it must not be unref'd.
    // It is cleared as soon as the worker answers and capped by SEARCH_TIMEOUT_MS.
    const timer = setTimeout(() => {
      pending.delete(reqId);
      resolve([]);
    }, SEARCH_TIMEOUT_MS);
    pending.set(reqId, (hits) => {
      clearTimeout(timer);
      resolve(hits);
    });
    active.postMessage({ reqId, type: "search", query, k });
  });
}

/** Call after the agent mutates a file so the index doesn't go stale. */
export function reindexSemanticFile(path: string): void {
  if (!worker) return;
  if (!ready) {
    pendingReindexes.add(path);
    return;
  }
  worker.postMessage({ type: "reindex", path });
}
