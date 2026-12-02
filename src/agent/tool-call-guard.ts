/**
 * Per-turn tool-call guard.
 *
 * The loop used to rely on the model noticing its own mistakes. A model that
 * retries the same failing call, or keeps reading files without ever writing,
 * could spend a whole turn doing it: every retry re-sends the full transcript.
 * This guard is the local, model-independent backstop.
 *
 * It is deliberately pure: the loop feeds it a signature and the outcome of
 * the call, and gets back one of three instructions. That keeps the thresholds
 * testable without a provider, a workspace or a TUI.
 */

const envInt = (name: string, fallback: number, min = 1): number => {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.floor(n));
};

/** The same call may run this many times before further copies are skipped. */
export const DUPLICATE_SKIP_AT = envInt("TENSOR_GUARD_DUPLICATE_SKIP_AT", 3);

/** Consecutive unsuccessful calls before the model is told to change approach. */
export const FAILURE_NUDGE_AT = envInt("TENSOR_GUARD_FAILURE_NUDGE_AT", 3);

/** Consecutive unsuccessful calls before the turn is stopped. */
export const FAILURE_STOP_AT = envInt("TENSOR_GUARD_FAILURE_STOP_AT", 5);

/** Build-mode steps without a workspace change before the model is nudged. */
export const READ_ONLY_NUDGE_AT = envInt("TENSOR_GUARD_READ_ONLY_NUDGE_AT", 12);

/** Build-mode steps without a workspace change before the turn is stopped. */
export const READ_ONLY_STOP_AT = envInt("TENSOR_GUARD_READ_ONLY_STOP_AT", 20);

export type GuardBefore = { action: "run" } | { action: "skip"; reason: string; failed: boolean };

export type GuardAfter =
  | { action: "ok" }
  | { action: "nudge"; reason: string }
  | { action: "stop"; reason: string };

export type CallOutcome = {
  /** The call did not achieve what it was asked to do. */
  failed: boolean;
  /** The call changed workspace bytes. */
  mutated: boolean;
};

/**
 * Stable signature for a tool call.
 *
 * Models reorder JSON keys and add whitespace between attempts. Without
 * canonicalising, the same call looks new every time and the duplicate check
 * never fires. Invalid JSON falls back to a whitespace-normalised string.
 */
export const callSignature = (tool: string, args: string): string => {
  const raw = (args ?? "").trim();
  if (raw === "") return tool;
  try {
    return `${tool}:${JSON.stringify(sortValue(JSON.parse(raw)))}`;
  } catch {
    return `${tool}:${raw.replace(/\s+/g, " ")}`;
  }
};

const sortValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = sortValue(record[key]);
    return sorted;
  }
  return value;
};

export class ToolCallGuard {
  private readonly attempts = new Map<string, { count: number; failed: boolean }>();
  private consecutiveFailures = 0;
  private readOnlySteps = 0;
  private failureNudged = false;
  private readOnlyNudged = false;
  private planMode = false;

  /** Plan mode is read-only by design, so it must not trip the no-write guard. */
  notePlanMode(planMode: boolean): void {
    if (planMode === this.planMode) return;
    this.planMode = planMode;
    this.readOnlySteps = 0;
    this.readOnlyNudged = false;
  }

  /** Decide whether the call should run at all. */
  before(signature: string): GuardBefore {
    const prior = this.attempts.get(signature);
    if (!prior) return { action: "run" };

    const tool = signature.split(":")[0] || "tool";
    if (prior.failed && prior.count >= 2) {
      return {
        action: "skip",
        failed: true,
        reason:
          `This exact ${tool} call already failed ${prior.count} times. Do not resend it. ` +
          `Read the last error, change arguments/path/mode, or switch tools (e.g. lsp symbols, read mode=range, check).`,
      };
    }

    if (prior.count >= DUPLICATE_SKIP_AT) {
      return {
        action: "skip",
        failed: prior.failed,
        reason:
          `This exact ${tool} call already ran ${prior.count} times. Reuse the result in context ` +
          `or make a concrete next edit/check instead of repeating it.`,
      };
    }

    return { action: "run" };
  }

  /** Record the outcome of a call (or of a skipped duplicate) and decide what to do next. */
  after(signature: string, outcome: CallOutcome): GuardAfter {
    const prior = this.attempts.get(signature) ?? { count: 0, failed: false };
    prior.count++;
    prior.failed = outcome.failed;
    this.attempts.set(signature, prior);

    if (outcome.failed) {
      this.consecutiveFailures++;
      if (this.consecutiveFailures >= FAILURE_STOP_AT) {
        return {
          action: "stop",
          reason:
            `Stopped after ${this.consecutiveFailures} consecutive tool failures. ` +
            `Inspect the last error in the transcript, then try a different concrete action (smaller edit, different path/mode, lsp symbols/diagnostics, or check).`,
        };
      }
      if (this.consecutiveFailures >= FAILURE_NUDGE_AT && !this.failureNudged) {
        this.failureNudged = true;
        return {
          action: "nudge",
          reason:
            `The last ${this.consecutiveFailures} tool calls failed. Do not repeat the same call shape. ` +
            `Change arguments/mode, read the exact error/range, or switch to lsp/check before retrying.`,
        };
      }
    } else {
      this.consecutiveFailures = 0;
      this.failureNudged = false;
    }

    if (outcome.mutated) {
      // A workspace change makes every earlier result stale. Re-reading a file
      // or re-running a check after an edit is legitimate, so the duplicate
      // counts start over instead of blocking the next attempt.
      this.attempts.clear();
      this.readOnlySteps = 0;
      this.readOnlyNudged = false;
    } else if (!this.planMode) {
      this.readOnlySteps++;
      if (this.readOnlySteps >= READ_ONLY_STOP_AT) {
        return {
          action: "stop",
          reason:
            `Stopped after ${this.readOnlySteps} tool calls without changing a file. Make the ` +
            `smallest concrete edit you already have enough context for, or ask the user what to do.`,
        };
      }
      if (this.readOnlySteps >= READ_ONLY_NUDGE_AT && !this.readOnlyNudged) {
        this.readOnlyNudged = true;
        return {
          action: "nudge",
          reason:
            `${this.readOnlySteps} tool calls have not changed a file. Stop investigating and ` +
            `write the edit you already have enough context for; re-read only the exact range you need.`,
        };
      }
    }

    return { action: "ok" };
  }
}
