/**
 * In-memory MCP call statistics.
 *
 * The decision loop needs to answer one question: is the agent actually using
 * MCP, or is it silently falling back to builtins after one opaque failure?
 * This module keeps a small, process-local ledger of every tool call so
 * `/mcp-stats` and the `mcp stats` operation can show calls, success rate,
 * p50 latency and the last error without touching the network or disk.
 *
 * It is deliberately tiny and dependency-free. Stats are not durable: a
 * restart starts a fresh ledger, which is the right default for a debugging
 * aid that must never grow without bound.
 */

export type McpCallStat = {
  server: string;
  tool: string;
  calls: number;
  ok: number;
  failed: number;
  totalMs: number;
  lastMs: number;
  lastAt: number;
  /** Total text bytes returned, a rough proxy for context pressure. */
  bytes: number;
  lastError?: string;
  /** Recent latencies, capped so p50 stays cheap to compute. */
  durations: number[];
};

export type McpCallRecord = {
  server: string;
  tool: string;
  ok: boolean;
  ms: number;
  bytes?: number;
  error?: string;
};

const MAX_ENTRIES = 200;
const MAX_DURATIONS = 50;
const stats = new Map<string, McpCallStat>();

const keyFor = (server: string, tool: string): string => `${server}\u0000${tool}`;

/** Record one completed call. Errors are clipped so one huge traceback cannot bloat the ledger. */
export function recordMcpCall(record: McpCallRecord): void {
  const key = keyFor(record.server, record.tool);
  let entry = stats.get(key);
  if (!entry) {
    entry = {
      server: record.server,
      tool: record.tool,
      calls: 0,
      ok: 0,
      failed: 0,
      totalMs: 0,
      lastMs: 0,
      lastAt: 0,
      bytes: 0,
      durations: [],
    };
    stats.set(key, entry);
    if (stats.size > MAX_ENTRIES) {
      // Evict the least recently used entry; insertion order is not enough once
      // an old key is called again.
      let oldestKey = "";
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [candidate, value] of stats) {
        if (value.lastAt < oldestAt) {
          oldestAt = value.lastAt;
          oldestKey = candidate;
        }
      }
      if (oldestKey) stats.delete(oldestKey);
    }
  }

  const ms = Math.max(0, Math.round(record.ms));
  entry.calls += 1;
  if (record.ok) entry.ok += 1;
  else {
    entry.failed += 1;
    if (record.error) entry.lastError = record.error.replace(/\s+/g, " ").trim().slice(0, 300);
  }
  entry.totalMs += ms;
  entry.lastMs = ms;
  entry.lastAt = Date.now();
  entry.bytes += Math.max(0, record.bytes ?? 0);
  entry.durations.push(ms);
  if (entry.durations.length > MAX_DURATIONS) entry.durations.shift();
}

/** A stable, copy-safe snapshot for the command layer and tests. */
export function mcpStatsSnapshot(): McpCallStat[] {
  return [...stats.values()]
    .sort(
      (a, b) =>
        b.calls - a.calls || a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool),
    )
    .map((entry) => ({ ...entry, durations: [...entry.durations] }));
}

export function clearMcpStats(): void {
  stats.clear();
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function ago(at: number): string {
  if (!at) return "never";
  const ms = Date.now() - at;
  if (ms < 1_000) return "just now";
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Human-readable ledger for `mcp stats` and `/mcp-stats`. */
export function formatMcpStats(): string {
  const snapshot = mcpStatsSnapshot();
  if (snapshot.length === 0) return "No MCP calls recorded yet.";

  const calls = snapshot.reduce((sum, entry) => sum + entry.calls, 0);
  const ok = snapshot.reduce((sum, entry) => sum + entry.ok, 0);
  const rate = calls > 0 ? Math.round((ok / calls) * 100) : 0;
  const lines = [`MCP stats (${calls} call${calls === 1 ? "" : "s"}, ${rate}% ok)`];

  for (const entry of snapshot) {
    const success = entry.calls > 0 ? Math.round((entry.ok / entry.calls) * 100) : 0;
    const p50 = percentile(entry.durations, 50);
    lines.push(
      `${entry.server}/${entry.tool} · ${entry.calls} call${entry.calls === 1 ? "" : "s"} · ` +
        `${success}% ok · p50 ${p50}ms · last ${ago(entry.lastAt)}`,
    );
    if (entry.lastError) lines.push(`  last error: ${entry.lastError}`);
  }
  return lines.join("\n");
}
