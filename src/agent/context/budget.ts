/**
 * Working context budget.
 *
 * The model's window is the denominator the user sees in the status meter. The
 * agent is allowed to fill it up to {@link CONTEXT_COMPACT_AT_RATIO}; above the
 * prune watermark stale heavy messages are elided first, and only if the
 * transcript still reaches the compact watermark is it summarized.
 *
 * The budget follows the window the model actually reports. There is no fixed
 * working-set ceiling: a 2M-token model gets a 2M-token budget (minus the
 * compact watermark). Callers that want a cap can pass `maxTokens`.
 */

import { CHARS_PER_TOKEN } from "../../tools/harness-core";

/** Never compact before this, even on a tiny model. */
export const MIN_CONTEXT_BUDGET_TOKENS = 20_000;

/**
 * Recommended explicit ceiling for callers that want one. The default budget
 * does not apply it: it honours the window the model reports.
 */
export const MAX_CONTEXT_BUDGET_TOKENS = 1_000_000;

/** Used when the model window is unknown. */
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 100_000;

/**
 * Fraction of the model window that forms the working budget. Kept at 1 so the
 * meter reads against the real window; the compaction watermark is separate.
 */
export const CONTEXT_BUDGET_RATIO = 1;

/** Compact when this share of the working budget is used. */
export const CONTEXT_COMPACT_AT_RATIO = 0.8;

/** Elide stale heavy messages when this share of the working budget is used. */
export const CONTEXT_PRUNE_AT_RATIO = 0.7;

/** Share of the budget kept verbatim after a prune or compaction. */
export const CONTEXT_KEEP_RATIO = 0.15;

/** Share of the budget kept verbatim after a prune (before compaction). */
export const CONTEXT_PRUNE_KEEP_RATIO = 0.5;

/** Floor and ceiling for the verbatim tail kept after compaction. */
export const CONTEXT_KEEP_MIN_TOKENS = 4_000;
export const CONTEXT_KEEP_MAX_TOKENS = 150_000;

export type ContextBudget = {
  /** The model's advertised window, or null when unknown. */
  modelWindow: number | null;
  /** Tokens the agent may fill before compacting (the meter denominator). */
  budgetTokens: number;
  /** The same budget in estimator characters. */
  budgetChars: number;
  /** Tokens in use when the transcript is summarized. */
  compactAtTokens: number;
  compactAtChars: number;
  /** Tokens in use when stale heavy messages are first elided. */
  pruneAtTokens: number;
  pruneAtChars: number;
  /** Recent tokens kept verbatim after a prune (the working set). */
  pruneKeepTokens: number;
  pruneKeepChars: number;
  /** Recent tokens kept verbatim after a compaction. */
  keepTokens: number;
  keepChars: number;
};

export type ContextBudgetOptions = {
  /**
   * Optional ceiling. Omit (or pass `null`) to use the model's reported window
   * unchanged; pass a positive number to cap it (for example
   * {@link MAX_CONTEXT_BUDGET_TOKENS}).
   */
  maxTokens?: number | null;
};

const normaliseWindow = (value?: number | null): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;

/**
 * Derive the working budget from the model window. Unknown windows fall back to
 * a conservative default, and a tiny reported window is floored so compaction
 * still has room to work with.
 */
export function contextBudget(
  modelWindow?: number | null,
  opts: ContextBudgetOptions = {},
): ContextBudget {
  const window = normaliseWindow(modelWindow);
  const reported = window ?? DEFAULT_CONTEXT_BUDGET_TOKENS;
  const cap = opts.maxTokens;
  const capped =
    typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? Math.min(reported, cap) : reported;
  const budgetTokens = Math.max(
    MIN_CONTEXT_BUDGET_TOKENS,
    Math.floor(capped * CONTEXT_BUDGET_RATIO),
  );

  const compactAtTokens = Math.floor(budgetTokens * CONTEXT_COMPACT_AT_RATIO);
  const pruneAtTokens = Math.floor(budgetTokens * CONTEXT_PRUNE_AT_RATIO);
  const pruneKeepTokens = Math.floor(budgetTokens * CONTEXT_PRUNE_KEEP_RATIO);
  const keepTokens = Math.min(
    CONTEXT_KEEP_MAX_TOKENS,
    Math.max(CONTEXT_KEEP_MIN_TOKENS, Math.floor(budgetTokens * CONTEXT_KEEP_RATIO)),
  );

  return {
    modelWindow: window,
    budgetTokens,
    budgetChars: Math.floor(budgetTokens * CHARS_PER_TOKEN),
    compactAtTokens,
    compactAtChars: Math.floor(compactAtTokens * CHARS_PER_TOKEN),
    pruneAtTokens,
    pruneAtChars: Math.floor(pruneAtTokens * CHARS_PER_TOKEN),
    pruneKeepTokens,
    pruneKeepChars: Math.floor(pruneKeepTokens * CHARS_PER_TOKEN),
    keepTokens,
    keepChars: Math.floor(keepTokens * CHARS_PER_TOKEN),
  };
}

/**
 * Usage as a percentage of the working budget. With the budget equal to the
 * model window, 80% is the compaction point.
 */
export function contextPercent(
  usedTokens: number,
  budgetTokens: number = DEFAULT_CONTEXT_BUDGET_TOKENS,
): number | null {
  if (!Number.isFinite(usedTokens) || !Number.isFinite(budgetTokens) || budgetTokens <= 0) {
    return null;
  }
  return Math.min(100, Math.max(0, (usedTokens / budgetTokens) * 100));
}
