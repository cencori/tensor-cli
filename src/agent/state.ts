/**
 * Per-turn loop state.
 *
 * Everything that used to be a cluster of `let` variables at the top of
 * `HarnessOrchestrator.toolLoop()` lives here. Keeping it in one small,
 * side-effect-free class makes the loop's control rules testable without a
 * model, a workspace or a TUI.
 *
 * This module deliberately has no imports from the orchestrator, React or the
 * provider layer.
 */

import { CONTEXT_WINDOW_SIZE, DECISION_MAX_TOKENS, MAX_JSON_RETRIES } from "../tools/harness-core";
import { isBatchableTool, ReflectionBudget, RepetitionGuard } from "./reflection";

/** Step budget when the host did not set `--max-steps`. */
export const DEFAULT_MAX_STEPS = 7;

/** Extra steps the loop may grant itself when the model says work remains. */
export const MAX_EXTRA_STEPS = 100;

/** Absolute ceiling for one turn, including granted extras. */
export const HARD_MAX_STEPS = 100;

/** Secondary guard against pathological churn of tiny system notes. */
export const MAX_CONTEXT_MESSAGES = CONTEXT_WINDOW_SIZE * 6;

/** Primary context cap: total characters, not message count. */
export const MAX_CONTEXT_CHARS = 400_000;

/** Largest inline `content` the decision model may hand back for write/append. */
export const INLINE_CONTENT_CHAR_BUDGET = Math.max(500, DECISION_MAX_TOKENS * 3 - 300);

/** How many times the loop re-sends a stopping agent back to its own plan. */
export const MAX_PLAN_FOLLOW_NUDGES = 2;

/** Shell commands that can change the tree, so REPO_MAP must be refreshed. */
export const TREE_MUTATING_SHELL =
  /\b(mkdir|touch|mv|cp|rm|rmdir|tee|git\s+(?:checkout|switch|pull|merge|rebase|stash|reset|clone))\b|>>?\s*\S/;

/** A git task-branch creation command. */
export const BRANCH_CREATE_PATTERN = /git\s+(?:checkout\s+-b|switch\s+-c)\s+agent\//i;

export type LoopShellRiskTier = "auto" | "confirm" | "blocked";

export interface LoopStateOptions {
  /** Host-configured step cap. `0` (or negative) means `DEFAULT_MAX_STEPS`. */
  maxSteps: number;
  /** Whether the session is already on a task branch when the loop starts. */
  onTaskBranch: boolean;
}

/**
 * Mutable control state for one tool loop.
 *
 * Lifecycle: created once per `toolLoop()` call, advanced once per step. It is
 * intentionally not shared across turns: `ToolLoopState` (in `harness-core`)
 * holds the cross-round facts (reads, writes, search budget), while this holds
 * only the loop's own bookkeeping.
 */
export class LoopState {
  readonly maxSteps: number;
  onTaskBranch: boolean;

  extraSteps = 0;
  jsonFailureCount = 0;
  lastAgentProse = "";
  planNudges = 0;
  /** Times the loop was sent back to an unfinished plan this pass. */
  planFollowNudges = 0;
  shellRiskTier: LoopShellRiskTier | null = null;

  /** One-line takeaway from the last reasoning pass. */
  lastConclusion = "";
  /** Consecutive read-only steps with no workspace change. */
  exploratoryStreak = 0;
  /** Distinct files touched or read this turn, for multi-file/delegation checks. */
  readonly filesTouched = new Set<string>();
  /** The broad-exploration nudge has already been issued. */
  escalated = false;

  /** Directories already created for write/append this loop. */
  readonly knownDirs = new Set<string>();

  private lastActionSignature = "";
  private repeatCount = 0;

  constructor(opts: LoopStateOptions) {
    this.maxSteps = opts.maxSteps > 0 ? opts.maxSteps : DEFAULT_MAX_STEPS;
    this.onTaskBranch = opts.onTaskBranch;
  }

  /** Current step ceiling, including granted extras, never above the hard cap. */
  get budget(): number {
    return Math.min(this.maxSteps + this.extraSteps, HARD_MAX_STEPS);
  }

  /** Steps left after `step` (inclusive). */
  stepsRemaining(step: number): number {
    return this.budget - step + 1;
  }

  /** Grant extra steps, capped so "the agent says it has more to do" terminates. */
  grantSteps(n = 1): void {
    this.extraSteps = Math.min(this.extraSteps + n, MAX_EXTRA_STEPS);
  }

  /**
   * Record an attempted action signature and report whether it is the third
   * identical call in a row (the loop stops on a repeat).
   */
  isRepeat(signature: string): boolean {
    if (signature === this.lastActionSignature) this.repeatCount++;
    else this.repeatCount = 0;
    this.lastActionSignature = signature;
    return this.repeatCount >= 2;
  }

  /** Count a malformed/failed decision and report whether retries are exhausted. */
  noteJsonFailure(): boolean {
    this.jsonFailureCount++;
    return this.jsonFailureCount > MAX_JSON_RETRIES;
  }

  /** A parseable decision resets the malformed-output retry counter. */
  resetJsonFailures(): void {
    this.jsonFailureCount = 0;
  }

  /** Bound reasoning kept for the Jev classifier; never shown to the user. */
  noteProse(reasoning: string | null | undefined): void {
    this.lastAgentProse = (reasoning ?? "").slice(0, 1_000);
  }

  /** Track how long the agent has been exploring without changing the workspace. */
  noteOutcome(tool: string | null, mutating: boolean): void {
    if (mutating) {
      this.exploratoryStreak = 0;
      return;
    }
    // MCP discovery is not workspace exploration, and an MCP `call` can mutate
    // an external system; neither should push the agent toward delegation.
    if (tool !== "mcp" && isBatchableTool(tool)) this.exploratoryStreak++;
  }

  /** A plan nudge was issued; returns false once the two nudges are spent. */
  notePlanNudge(): boolean {
    if (this.planNudges >= 2) return false;
    this.planNudges++;
    return true;
  }

  /**
   * The agent tried to stop while its plan still had open items (or its own
   * prose promised more work). Returns false once the small budget is spent, so
   * a plan that genuinely cannot be finished still ends the turn.
   */
  notePlanFollowNudge(): boolean {
    if (this.planFollowNudges >= MAX_PLAN_FOLLOW_NUDGES) return false;
    this.planFollowNudges++;
    return true;
  }

  /**
   * A tool call is progress on the plan. Refresh the follow-up budget so a long
   * plan can be worked through; only consecutive no-tool refusals exhaust it.
   */
  notePlanProgress(): void {
    this.planFollowNudges = 0;
  }
}
