/**
 * Tool-call frequency counters.
 *
 * The model-facing surface was folded on the assumption that some tools are
 * rare. These counters make that assumption checkable against real sessions:
 * every attempted call is counted by its internal tool name, so the share for
 * `append`, `lsp_install`, each `bg_*` and each UI tool is visible after the
 * fact.
 *
 * Process-local and bounded by the number of distinct tool names (a few
 * dozen), so it is safe to leave on. The loop prints the table under
 * `TENSOR_TOOL_METRICS=1` (or the normal debug trace), which is enough to
 * confirm or reject a future fold without adding a dependency.
 */

export type ToolCallMetric = {
  /** Internal tool name, e.g. `bg_start` or `design_compare`. */
  tool: string;
  calls: number;
  /** Fraction of all recorded calls, 0..1. */
  share: number;
};

const counts = new Map<string, number>();
let total = 0;

/** Count one attempted call. Blank names are ignored. */
export const recordToolMetric = (tool: string): void => {
  if (!tool) return;
  counts.set(tool, (counts.get(tool) ?? 0) + 1);
  total += 1;
};

/** Counts sorted by frequency, most-used first. */
export const toolCallMetrics = (): ToolCallMetric[] =>
  [...counts.entries()]
    .map(([tool, calls]) => ({ tool, calls, share: total === 0 ? 0 : calls / total }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));

/** Total number of calls recorded since process start. */
export const toolCallTotal = (): number => total;

/** Human-readable table for a debug trace. */
export const formatToolCallMetrics = (): string => {
  if (total === 0) return "tool metrics: no calls recorded";
  const rows = toolCallMetrics().map(
    (m) => `  ${m.tool.padEnd(18)} ${String(m.calls).padStart(5)}  ${(m.share * 100).toFixed(1)}%`,
  );
  return `tool metrics (${total} calls):\n${rows.join("\n")}`;
};

/** Test helper: forget everything recorded so far. */
export const resetToolMetrics = (): void => {
  counts.clear();
  total = 0;
};
