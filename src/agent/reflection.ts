/**
 * Interleaved reflection policy.
 *
 * After a tool result the agent gets one short reasoning pass before choosing
 * its next action. This module owns the *policy* for that pass — how deep it
 * should be, how many tokens it may spend, when two reflections are too
 * similar, when exploration should be delegated, and how native thinking
 * blocks are classified — with no provider, filesystem or TUI dependency.
 *
 * Everything here is deterministic and cheap: no extra model call is made to
 * decide how much to think.
 */

import type { ThinkingBlock } from "../server/Models";
import { DECISION_MAX_TOKENS, estimateTextTokens } from "../tools/harness-core";

export type ReflectionDepth = "skip" | "brief" | "deep";
export type ReflectionEffort = "low" | "medium" | "high" | "max" | "ultra";
export type ReflectionCapability = "native" | "fallback";

/**
 * How much deeper the always-on deep pass is than the original 2k/8k limits.
 * Five keeps the same four-deep-pass turn shape while giving each pass room to
 * work through assumptions, alternatives and side effects.
 */
export const DEEP_REFLECTION_SCALE = 5;

/** Starting values. The eval harness is the place to tune these, not vibes. */
export const REFLECTION_LIMITS = {
  /** Per-step reasoning caps (tokens). */
  skipTokens: 80,
  briefTokens: 300,
  deepTokens: 2_000 * DEEP_REFLECTION_SCALE,
  /** Whole-turn cap. When it is gone, every later step is forced to brief. */
  turnTokens: 8_000 * DEEP_REFLECTION_SCALE,
  /** A file count at or above this counts as multi-file work. */
  multiFileThreshold: 2,
  /** Consecutive exploratory (read-only, no plan progress) steps that trigger delegation. */
  exploratoryStepsThreshold: 4,
  /** How many prior reflections the repetition guard compares against. */
  recentWindow: 6,
  /** Jaccard similarity at or above this is a near-duplicate. */
  similarityThreshold: 0.82,
};

export type ReflectionSignals = {
  /** False on the first step, when there is no tool result to reflect on. */
  hasResult: boolean;
  lastTool: string | null;
  lastFailed: boolean;
  /** The last call changed the workspace (write/edit/append/LSP write). */
  lastMutating: boolean;
  /** The persisted plan changed because of the last result. */
  planChanged: boolean;
  /** Distinct files touched or read this turn. */
  filesTouched: number;
  /** Consecutive read-only steps with no mutation. */
  exploratoryStreak: number;
  /** The task or result is ambiguous enough that a wrong guess is costly. */
  ambiguous: boolean;
  /** The next action is destructive or confirmation-tier. */
  destructive: boolean;
  stepsRemaining: number;
  effort?: ReflectionEffort;
};

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "glob",
  "lsp",
  "web_search",
  "tool_help",
]);
const BATCHABLE_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "glob",
  "lsp",
  "mcp",
  "tool_help",
]);

/**
 * MCP operations that only read. Kept local so this policy module stays free of
 * filesystem and SDK imports; `mcp.ts` owns the authoritative list.
 */
const READ_ONLY_MCP_BATCH_OPS: ReadonlySet<string> = new Set([
  "servers",
  "tools",
  "find",
  "describe",
  "result",
  "resources",
  "resource",
  "prompts",
  "prompt",
  "stats",
]);

export const isReadOnlyMcpBatchOp = (operation: string | null | undefined): boolean =>
  READ_ONLY_MCP_BATCH_OPS.has((operation ?? "servers").trim().toLowerCase());

export const isReadOnlyReflectionTool = (tool: string | null): boolean =>
  tool !== null && READ_ONLY_TOOLS.has(tool);

/** `mcp` is batchable only for read-only operations; a call can mutate state. */
export const isBatchableTool = (tool: string | null, operation?: string | null): boolean =>
  tool !== null && BATCHABLE_TOOLS.has(tool) && (tool !== "mcp" || isReadOnlyMcpBatchOp(operation));

/** Cheap ambiguity check for the depth classifier; never an LLM call. */
export const looksAmbiguous = (task: string): boolean =>
  /\b(maybe|perhaps|not sure|unsure|unclear|either|or something|whatever|somehow|guess|figure out)\b/i.test(
    task,
  );

/**
 * Classify the *upcoming* decision from what the last tool actually did.
 *
 * - skip:  read-only call succeeded and the plan did not change.
 * - deep:  something unexpected happened, the task spans files, the result is
 *          ambiguous, or the next action can destroy/overwrite work.
 * - brief: normal progress.
 */
export function classifyReflectionDepth(s: ReflectionSignals): ReflectionDepth {
  if (!s.hasResult) return "brief";

  const readOnlySuccess = isReadOnlyReflectionTool(s.lastTool) && !s.lastFailed && !s.planChanged;

  if (s.lastFailed || s.planChanged || s.ambiguous || s.destructive) return "deep";
  if (s.lastMutating) return "deep";
  if (s.filesTouched >= REFLECTION_LIMITS.multiFileThreshold) return "deep";
  if (s.exploratoryStreak >= REFLECTION_LIMITS.exploratoryStepsThreshold) return "deep";
  if (readOnlySuccess) return "skip";
  return "brief";
}

/**
 * The harness now runs the deepest reflection pass at every effort level.
 *
 * This is the behavior `ultra` used to have, promoted to the base behavior:
 * the classifier cannot skip or shorten the reasoning between tool steps,
 * because that pass is what lets the agent react to the tool result before
 * choosing the next action. The whole-turn reflection budget still applies, so
 * a long turn falls back to brief passes once the budget is spent instead of
 * running unbounded.
 *
 * `effort` still controls the provider's own `reasoning_effort`; it no longer
 * changes the local depth. The classifier result is accepted for compatibility
 * but is deliberately not used to lower the pass.
 */
export function applyReflectionEffort(
  _depth: ReflectionDepth,
  _effort: ReflectionEffort = "medium",
): ReflectionDepth {
  return "deep";
}

export const reflectionTokenCap = (depth: ReflectionDepth): number => {
  if (depth === "skip") return REFLECTION_LIMITS.skipTokens;
  if (depth === "deep") return REFLECTION_LIMITS.deepTokens;
  return REFLECTION_LIMITS.briefTokens;
};

/**
 * Output budget for the decision call itself. The JSON package and the
 * reasoning share this cap, so deep gets extra room but never so much that the
 * JSON can be crowded out.
 */
export const reflectionDecisionMaxTokens = (depth: ReflectionDepth): number =>
  depth === "deep" ? DECISION_MAX_TOKENS + REFLECTION_LIMITS.deepTokens : DECISION_MAX_TOKENS;

/** Cut text to roughly `maxTokens` without splitting a word. */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return "";
  if (estimateTextTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTextTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  const cut = text.slice(0, lo);
  const lastSpace = cut.lastIndexOf(" ");
  const body = lastSpace > cut.length * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${body.trimEnd()}…`;
}

export type ReflectionMetrics = {
  steps: number;
  reasoningTokens: number;
  skip: number;
  brief: number;
  deep: number;
  guardTriggers: number;
  forcedBrief: number;
  /** Filled in by the host from its token counters at the end of the turn. */
  totalTokens: number;
};

export const emptyReflectionMetrics = (): ReflectionMetrics => ({
  steps: 0,
  reasoningTokens: 0,
  skip: 0,
  brief: 0,
  deep: 0,
  guardTriggers: 0,
  forcedBrief: 0,
  totalTokens: 0,
});

export type ReflectionPlan = {
  depth: ReflectionDepth;
  maxTokens: number;
  /** The turn budget was exhausted, so the requested depth was lowered. */
  forcedBrief: boolean;
};

/**
 * Per-turn reasoning budget.
 *
 * The cap is enforced on the stored/displayed reasoning and on the metrics;
 * the decision call's own `maxTokens` is set from {@link reflectionDecisionMaxTokens}
 * so a deep pass has room without letting the JSON be truncated.
 */
export class ReflectionBudget {
  readonly metrics: ReflectionMetrics = emptyReflectionMetrics();
  private spent = 0;

  constructor(private readonly limits = REFLECTION_LIMITS) {}

  get remaining(): number {
    return Math.max(0, this.limits.turnTokens - this.spent);
  }

  plan(depth: ReflectionDepth): ReflectionPlan {
    let resolved = depth;
    let forcedBrief = false;
    if (resolved !== "skip" && this.remaining <= 0) {
      resolved = "brief";
      forcedBrief = true;
      this.metrics.forcedBrief++;
    }
    return {
      depth: resolved,
      maxTokens: Math.min(reflectionTokenCap(resolved), this.remaining),
      forcedBrief,
    };
  }

  /** Record one reflection and return the text that may be kept/displayed. */
  note(
    depth: ReflectionDepth,
    reasoning: string,
  ): { text: string; tokens: number; truncated: boolean } {
    const cap = Math.min(reflectionTokenCap(depth), this.remaining);
    const text = truncateToTokens(reasoning, cap);
    const tokens = estimateTextTokens(text);
    this.spent += tokens;
    this.metrics.steps++;
    this.metrics.reasoningTokens += tokens;
    if (depth === "skip") this.metrics.skip++;
    else if (depth === "deep") this.metrics.deep++;
    else this.metrics.brief++;
    return { text, tokens, truncated: text !== reasoning };
  }
}

/** One-line takeaway used as the "previous conclusion" for the next step. */
export function oneLineConclusion(reasoning: string, maxChars = 180): string {
  const flat = reasoning.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const sentence = flat.match(/^.{0,240}?[.!?](?=\s|$)/)?.[0] ?? flat;
  return sentence.length > maxChars ? `${sentence.slice(0, maxChars - 1).trimEnd()}…` : sentence;
}

const STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "because",
  "but",
  "by",
  "for",
  "from",
  "has",
  "have",
  "i",
  "if",
  "in",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "so",
  "that",
  "the",
  "then",
  "this",
  "to",
  "was",
  "we",
  "will",
  "with",
  "now",
  "need",
  "should",
  "next",
]);

const reflectionTokens = (text: string): Set<string> => {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
    if (raw.length <= 1 || STOPWORDS.has(raw)) continue;
    out.add(raw);
  }
  return out;
};

/** Jaccard similarity over content words. Deterministic and cheap. */
export function reasoningSimilarity(a: string, b: string): number {
  const left = reflectionTokens(a);
  const right = reflectionTokens(b);
  if (left.size === 0 || right.size === 0) {
    return a.trim().toLowerCase() === b.trim().toLowerCase() ? 1 : 0;
  }
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  return shared / (left.size + right.size - shared);
}

/** Normalise a tool call's arguments so cosmetic differences do not hide a repeat. */
export function normalizeToolArgs(tool: string | null, args: string | null | undefined): string {
  const raw = (args ?? "").replace(/\s+/g, " ").trim();
  if (tool === "shell") {
    return raw
      .replace(/\s+/g, " ")
      .replace(/^['"]|['"]$/g, "")
      .toLowerCase();
  }
  if (tool === "read" || tool === "edit" || tool === "write" || tool === "append") {
    return raw.replace(/^\.\//, "").replace(/\\/g, "/").toLowerCase();
  }
  return raw.toLowerCase();
}

export type ReflectionAttempt = {
  tool: string | null;
  args: string;
  reasoning: string;
};

export type GuardVerdict = "ok" | "nudge" | "stop";

/**
 * Repetition guard.
 *
 * Identical-call detection alone is not enough: a model can repeat the same
 * reasoning while changing a filename or a regex. A new attempt is a repeat
 * when either the (tool, normalised args) pair matches a recent step *or* its
 * reasoning is a near-duplicate of a recent reflection. First repeat gets a
 * corrective nudge; the second stops the line of action.
 */
export class RepetitionGuard {
  private readonly recent: ReflectionAttempt[] = [];
  private consecutiveRepeats = 0;
  triggers = 0;

  constructor(
    private readonly window = REFLECTION_LIMITS.recentWindow,
    private readonly threshold = REFLECTION_LIMITS.similarityThreshold,
  ) {}

  note(attempt: ReflectionAttempt): GuardVerdict {
    const repeated = this.recent.some(
      (prior) =>
        (prior.tool === attempt.tool && prior.args === attempt.args) ||
        reasoningSimilarity(prior.reasoning, attempt.reasoning) >= this.threshold,
    );

    this.recent.push(attempt);
    while (this.recent.length > this.window) this.recent.shift();

    if (!repeated) {
      this.consecutiveRepeats = 0;
      return "ok";
    }

    this.consecutiveRepeats++;
    this.triggers++;
    return this.consecutiveRepeats >= 2 ? "stop" : "nudge";
  }
}

/**
 * Delegation trigger for broad exploration.
 *
 * The harness does not auto-spawn: it nudges the model to use `invoke_agent`
 * with a read-only brief, so the decision to delegate stays with the model and
 * the user's agent roster.
 */
export type EscalationSignals = {
  filesTouched: number;
  exploratoryStreak: number;
  /** Semantic search found nothing relevant for a task that named a target. */
  semanticMiss: boolean;
  agentsAvailable: boolean;
  alreadyEscalated: boolean;
};

export function shouldEscalateInvestigation(s: EscalationSignals): boolean {
  if (!s.agentsAvailable || s.alreadyEscalated) return false;
  if (s.filesTouched >= 6) return true;
  if (s.exploratoryStreak >= REFLECTION_LIMITS.exploratoryStepsThreshold) return true;
  return s.semanticMiss && s.exploratoryStreak >= 2;
}

export const escalationNudge =
  "EXPLORATION IS BROAD. Delegate the remaining read-only survey to a background " +
  'sub-agent now: {"tool":"invoke_agent","agent":"<available name>","task":"read-only: ' +
  'map the relevant files and report the exact paths and interfaces; change nothing",' +
  '"reasoning":"..."}. Only its conclusion returns to this context.';

/** Compact instruction appended to the decision prompt for this step. */
export function reflectionInstruction(
  depth: ReflectionDepth,
  previousConclusion: string,
  budget: ReflectionPlan,
  observations: readonly string[] = [],
): string {
  const prior = previousConclusion
    ? ` Previous conclusion: "${previousConclusion}". State only what changed since then.`
    : "";
  const cap =
    budget.maxTokens > 0
      ? ` Keep "reasoning" under ~${budget.maxTokens} tokens.`
      : " The reasoning budget is exhausted: give one short clause only.";
  // A nudge is not a canned correction: the harness supplies the observation,
  // and the model explains what it means for its own last action.
  const evidence =
    observations.length > 0
      ? ` The harness checked your last action. Evidence:\n` +
        observations.map((item) => `- ${item}`).join("\n") +
        `\nRe-evaluate in "reasoning": what you intended, what this evidence shows actually happened, ` +
        `why they differ or not, and the corrected next action. Treat the evidence as authoritative over your last message.`
      : "";
  if (depth === "skip") {
    return (
      `REFLECTION (skip): one short clause on whether the result changed anything; ` +
      `do not restate the plan.${prior}${evidence}${cap}`
    );
  }
  if (depth === "deep") {
    if (evidence) {
      return `REFLECTION (deep): re-evaluate before acting.${evidence}${prior}${cap}`;
    }
    return (
      `REFLECTION (deep): think this through before acting. In "reasoning", state concretely: ` +
      `what happened, whether it matched the plan, which assumptions were confirmed or falsified, ` +
      `the realistic options and their trade-offs, any side effects or risks, and the revised next action. ` +
      `No restating of earlier reasoning.${prior}${cap}`
    );
  }
  return (
    `REFLECTION (brief): in at most two sentences, say whether the result matched ` +
    `expectations and what, if anything, changes in the plan.${prior}${evidence}${cap}`
  );
}

/**
 * Native thinking is only usable where the provider returns signed blocks.
 * ACP backends are text-only, so they always take the fallback path.
 */
export function detectReflectionCapability(
  providerName: string,
  transport: "acp" | "direct" = "direct",
): ReflectionCapability {
  if (transport === "acp") return "fallback";
  // Only a direct Anthropic transport can return signed thinking blocks. A
  // gateway (CENCORI), an ACP backend, or a vendor CLI is text-only even when
  // the model id looks like Claude.
  return providerName.toUpperCase() === "ANTHROPIC" ? "native" : "fallback";
}

/** Signed thinking blocks may be replayed; unsigned text may not. */
export const replayableThinking = (blocks: ThinkingBlock[] | undefined): ThinkingBlock[] =>
  (blocks ?? []).filter((block) =>
    block.type === "redacted_thinking"
      ? block.data.length > 0
      : block.thinking.length > 0 && !!block.signature,
  );

/**
 * Replay a pending native-thinking message only into a request that also asks
 * for thinking. Anthropic rejects signed blocks sent with thinking disabled,
 * so a deep→brief transition drops them instead of replaying them.
 */
export const shouldReplayThinking = (
  hasPending: boolean,
  thinkingBudget: number | undefined,
): boolean => hasPending && thinkingBudget !== undefined;

export function formatReflectionMetrics(m: ReflectionMetrics): string {
  return (
    `[reflection] steps=${m.steps} reasoning_tokens=${m.reasoningTokens} ` +
    `skip=${m.skip} brief=${m.brief} deep=${m.deep} guard=${m.guardTriggers} ` +
    `forced_brief=${m.forcedBrief} total_tokens=${m.totalTokens}`
  );
}
