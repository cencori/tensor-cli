/**
 * Per-session token accounting.
 *
 * The counters are owned by one agent session, not by the process: two sessions
 * running at the same time must not bill each other's calls. The ledger is the
 * only place that mutates them, and every model call goes through it.
 */

import {
  CHARS_PER_TOKEN,
  DEBUG_TRACE,
  estimateTextTokens,
  hasText,
  MEDIA_PART_TOKENS,
  MESSAGE_OVERHEAD_TOKENS,
} from "../harness-core";
import { formatUsageLine, type ModelUsage } from "../model-usage";
import { emptyTokenSnapshot, type TokenSnapshot } from "../token-snapshot";

/** A session's counters. The serialisable shape lives in `token-snapshot.ts`. */
export type TokenStats = TokenSnapshot;

/** Backwards-compatible name for the zeroed snapshot factory. */
export const emptyTokenStats = emptyTokenSnapshot;

export type EstimatedTokens = {
  /** Input of the most recent request. */
  context: number;
  /** Input + output of the most recent request. */
  lastCall: number;
  /**
   * Largest single request (input + output) seen this session. This is the
   * closest estimate of how much of the context window was actually used;
   * unlike `sessionInput` it does not accumulate across steps.
   */
  peakContext: number;
  /** Live transcript size in tokens, including any condensed summary. */
  transcriptContext: number;
  /** Fixed overhead resent on every step. */
  baseline: number;
  /** Cumulative input across all requests this session (closer to what you're billed for). */
  sessionInput: number;
  /** Cumulative generated output this session. */
  sessionOutput: number;
  /** Number of model requests made this session. */
  requests: number;
  /** Provider-reported input tokens for the most recent request. */
  lastInput: number;
  /** Provider-reported cached prompt tokens for the most recent request. */
  lastCachedInput: number;
  /** False when the provider did not report a cached-token field. */
  lastCachedReported: boolean;
  /** Cached share of the last prompt, or null when unreported. */
  lastCacheHitRatio: number | null;
  /** Provider that answered the most recent request. */
  lastUsageProvider: string;
  /** Cumulative cached prompt tokens this session. */
  sessionCachedInput: number;
  /** Requests whose provider reported cached tokens. */
  cachedRequests: number;
  /** Requests whose provider did not report cached tokens. */
  cachedUnavailableRequests: number;
  /** True when session totals include at least some provider-reported usage. */
  hasProviderUsage: boolean;
  /** True when all requests in session had provider-reported usage. */
  allProviderUsage: boolean;
  totalUsedContext: number;
};

export interface TokenLedgerHost {
  /** Fixed per-step cost: decision prompt + project memory. */
  baselineTokens(): number;
  /** Initial context size measured when the session was created. */
  totalUsedContext(): number;
}

export type TokenCountableMessage = {
  content?: unknown;
  mediaParts?: unknown[];
  tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
  thinking?: Array<{ thinking?: string; text?: string; signature?: string; data?: string; type?: string }>;
  name?: string;
  tool_call_id?: string;
};

export function estimateMessagesTokens(
  messages: readonly TokenCountableMessage[],
): number {
  let textTokens = 0;
  let media = 0;
  for (const m of messages) {
    if (!m) continue;
    if (typeof m.content === "string") {
      textTokens += estimateTextTokens(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (hasText(part)) textTokens += estimateTextTokens(part.text);
        else media++;
      }
    }
    if (Array.isArray(m.mediaParts)) media += m.mediaParts.length;
    if (Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        textTokens += estimateTextTokens(call?.function?.name ?? "");
        textTokens += estimateTextTokens(call?.function?.arguments ?? "");
        textTokens += 6; // per-tool-call structural overhead
      }
    }
    if (Array.isArray(m.thinking)) {
      for (const block of m.thinking) {
        textTokens += estimateTextTokens(block?.thinking ?? block?.text ?? block?.data ?? "");
        textTokens += estimateTextTokens(block?.signature ?? "");
      }
    }
    if (typeof m.name === "string") textTokens += estimateTextTokens(m.name);
    if (typeof m.tool_call_id === "string") textTokens += estimateTextTokens(m.tool_call_id);
  }
  // Slightly conservative overhead for role/formatting/wrappers.
  return textTokens + media * MEDIA_PART_TOKENS + messages.length * MESSAGE_OVERHEAD_TOKENS;
}

export class TokenLedger {
  private stats: TokenStats = emptyTokenStats();

  /**
   * Provider usage of the most recent non-tool call, so `routedChat` can hand
   * it to the loop's per-step telemetry without changing its string return.
   * Set synchronously right after the call resolves; the event loop cannot
   * interleave another call between those two lines.
   */
  lastModelUsage: ModelUsage | undefined;

  constructor(private readonly host: TokenLedgerHost) {}

  recordRequest(messages: readonly TokenCountableMessage[]): void {
    const tokens = estimateMessagesTokens(messages);
    this.stats.lastRequest = tokens;
    this.stats.lastOutput = 0;
    this.stats.peakContext = Math.max(this.stats.peakContext, tokens);
    this.stats.sessionInput += tokens;
    this.stats.requests++;
  }

  /**
   * Record the live transcript size. The status meter reads this so it grows as
   * the agent reads and drops when a prune or compaction removes context.
   */
  noteTranscriptTokens(tokens: number): void {
    this.stats.transcriptContext = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
  }

  /** Output arrives as a stream of chunks, so estimate from length rather than re-tokenizing it. */
  recordOutput(chars: number): void {
    const tokens = Math.ceil(chars / CHARS_PER_TOKEN);
    this.stats.sessionOutput += tokens;
    this.stats.lastOutput += tokens;
    this.refreshPeakContext();
  }

  /**
   * Replace this request's estimates with the provider's own counters and keep
   * the cached-token telemetry. Call immediately after `recordOutput`.
   */
  applyModelUsage(usage: ModelUsage | undefined): void {
    if (!usage) return;
    const s = this.stats;
    if (usage.inputTokens !== undefined) {
      s.sessionInput = Math.max(0, s.sessionInput - s.lastRequest + usage.inputTokens);
      s.lastRequest = usage.inputTokens;
    }
    if (usage.outputTokens !== undefined) {
      s.sessionOutput = Math.max(0, s.sessionOutput - s.lastOutput + usage.outputTokens);
      s.lastOutput = usage.outputTokens;
    }
    s.lastUsageProvider = usage.provider;
    s.lastCachedReported = usage.cachedTokensReported;
    s.lastCachedInput = usage.cachedTokensReported ? (usage.cachedInputTokens ?? 0) : 0;
    if (usage.cachedTokensReported) {
      s.sessionCachedInput += usage.cachedInputTokens ?? 0;
      s.cachedRequests++;
    } else {
      s.cachedUnavailableRequests++;
    }
    this.refreshPeakContext();
  }

  /**
   * Per-step provider usage. The counters were already folded into the stats by
   * the call wrapper (doing it again here would double-count cached tokens), so
   * this hook only emits the debug line and exposes the last usage.
   */
  noteStepUsage(step: number, usage: ModelUsage | undefined): void {
    this.lastModelUsage = usage;
    if (DEBUG_TRACE) console.error(formatUsageLine(step, usage));
  }

  /**
   * Record output that is still streaming. `chars` is the running total for the
   * stream and `reported` is what has already been added, so only the difference
   * is counted — rounding up chunk by chunk would otherwise inflate the estimate.
   */
  recordStreamedOutput(chars: number, reported: number): number {
    const total = Math.ceil(chars / CHARS_PER_TOKEN);
    if (total > reported) {
      const delta = total - reported;
      this.stats.sessionOutput += delta;
      this.stats.lastOutput += delta;
      this.refreshPeakContext();
      return total;
    }
    return reported;
  }

  getEstimatedTokens(): EstimatedTokens {
    const s = this.stats;
    return {
      context: s.lastRequest,
      lastCall: s.lastRequest + s.lastOutput,
      peakContext: s.peakContext,
      transcriptContext: s.transcriptContext,
      baseline: this.host.baselineTokens(),
      sessionInput: s.sessionInput,
      sessionOutput: s.sessionOutput,
      requests: s.requests,
      lastInput: s.lastRequest,
      lastCachedInput: s.lastCachedInput,
      lastCachedReported: s.lastCachedReported,
      lastCacheHitRatio:
        s.lastCachedReported && s.lastRequest > 0 ? s.lastCachedInput / s.lastRequest : null,
      lastUsageProvider: s.lastUsageProvider,
      sessionCachedInput: s.sessionCachedInput,
      cachedRequests: s.cachedRequests,
      cachedUnavailableRequests: s.cachedUnavailableRequests,
      hasProviderUsage: s.requests > 0 && s.cachedUnavailableRequests < s.requests,
      allProviderUsage: s.requests > 0 && s.cachedUnavailableRequests === 0 && (s.cachedRequests > 0 || s.lastUsageProvider !== ""),
      totalUsedContext: this.host.totalUsedContext(),
    };
  }

  /** A copy that can be persisted with a saved session. */
  snapshot(): TokenStats {
    return { ...this.stats };
  }

  /** Replace the counters with a saved session's snapshot, or reset to zero. */
  restore(snapshot: TokenStats | null | undefined): void {
    this.stats = snapshot ? { ...snapshot } : emptyTokenStats();
  }

  reset(): void {
    this.stats = emptyTokenStats();
  }

  /** The current request's input plus generated output is the context it actually occupied. */
  private refreshPeakContext(): void {
    this.stats.peakContext = Math.max(
      this.stats.peakContext,
      this.stats.lastRequest + this.stats.lastOutput,
    );
  }
}
