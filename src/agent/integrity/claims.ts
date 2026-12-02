/**
 * Read-claim detection.
 *
 * A final answer that says "I read `src/auth.ts`" is a factual claim, not a
 * plan. If the session ledger has no in-context read for that path, the turn is
 * not accepted: the pipeline injects a correction and re-enters the tool loop.
 *
 * Deliberately narrow:
 * - future / plan language ("I will read…", "let me check…", "next I'll…") is
 *   ignored — that is the Continuation stage's job;
 * - a bare path mention with no read/review verb is ignored;
 * - questions and negations ("I did not read…") are ignored.
 */

import { DEBUG_TRACE } from "../../tools/harness-core";
import type { ReadLedger } from "./read-ledger";

/** Corrections allowed per turn before the turn is accepted with a warning. */
export const MAX_CLAIM_CORRECTIONS = 2;

export type ReadClaim = { path: string; sentence: string };

const PAST_TENSE_READ =
  /\b(?:read|re-?read|reviewed|checked|examined|inspected|looked\s+(?:at|through)|opened|viewed|scanned|analy[sz]ed|went\s+through|walked\s+through|verified|confirmed|audited|studied|parsed|digested)\b/i;

const PLAN_OR_FUTURE =
  /\b(?:i\s+will|i'll|i\s+am\s+going\s+to|i'm\s+going\s+to|i\s+plan\s+to|i\s+intend\s+to|next,?\s+i|let\s+me|let's|we\s+will|we'll|going\s+to|need\s+to|have\s+to|should|must|want\s+to|about\s+to|plan\s+to|will\s+(?:read|check|review|inspect|examine))\b/i;

const NEGATED_READ =
  /\b(?:did\s+not|didn't|have\s+not|haven't|had\s+not|hadn't|never|not|without)\s+(?:yet\s+)?(?:read|reviewed|checked|examined|inspected|opened|viewed)\b/i;

const PATH =
  /`([^`\n]+)`|\b((?:[\w.@-]+\/)+[\w.@-]+|[\w.@-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|mdx|rs|py|go|java|kt|c|h|cc|cpp|hpp|cs|rb|php|sh|bash|zsh|yml|yaml|toml|ini|css|scss|sass|less|html|htm|sql|txt|env|lock|xml|proto|graphql))\b/g;

function sentences(message: string): string[] {
  return message
    .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9`"'([])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** File-looking paths mentioned in one sentence (shared with target-file detection). */
export function filePathsIn(sentence: string): string[] {
  const found: string[] = [];
  PATH.lastIndex = 0;
  for (let match = PATH.exec(sentence); match !== null; match = PATH.exec(sentence)) {
    const candidate = (match[1] ?? match[2] ?? "").trim();
    if (!candidate) continue;
    if (candidate.includes("://") || candidate.startsWith("http")) continue;
    // A URL's path is not a workspace file: `https://example.com/hello.ts`
    // matches the path shape starting at the host name.
    const start = match.index;
    if (start > 0 && sentence.slice(Math.max(0, start - 3), start) === "://") continue;
    // Backticked tokens can be commands/identifiers; require a path or extension.
    if (match[1] && !candidate.includes("/") && !/\.[a-z0-9]{1,8}$/i.test(candidate)) continue;
    found.push(candidate);
  }
  return found;
}

/**
 * Return the file paths the message claims to have read/reviewed but that have
 * no live ledger entry. Duplicate paths are reported once.
 */
export function findUnreadReadClaims(message: string, ledger: ReadLedger): ReadClaim[] {
  const claims = new Map<string, ReadClaim>();
  for (const sentence of sentences(message)) {
    if (sentence.endsWith("?")) continue;
    if (PLAN_OR_FUTURE.test(sentence)) continue;
    if (NEGATED_READ.test(sentence)) continue;
    if (!PAST_TENSE_READ.test(sentence)) continue;
    for (const path of filePathsIn(sentence)) {
      if (ledger.hasPath(path)) continue;
      if (!claims.has(path)) claims.set(path, { path, sentence });
    }
  }
  return [...claims.values()];
}

/** System correction fed back into the tool loop. */
export function claimCorrectionMessage(claims: ReadClaim[]): string {
  const paths = claims.map((c) => `"${c.path}"`).join(", ");
  return (
    `[System] Your last message claimed to have read ${paths}, but the session ledger has no ` +
    `in-context read for ${claims.length === 1 ? "that path" : "those paths"}. ` +
    `Either read the file(s) now with the read tool, or remove the claim from your answer. ` +
    `Do not describe a file's contents you have not read.`
  );
}

/** User-facing warning after the correction budget is exhausted. */
export function claimWarningMessage(claims: ReadClaim[]): string {
  const paths = claims.map((c) => `"${c.path}"`).join(", ");
  return (
    `[Read-integrity] I still cannot verify that these files were read: ${paths}. ` +
    `Treat the claims about them as unverified.`
  );
}

export function debugClaimCheck(claims: ReadClaim[], correction: number): void {
  if (!DEBUG_TRACE || claims.length === 0) return;
  console.error(
    `[integrity] read-claim check (correction ${correction}/${MAX_CLAIM_CORRECTIONS}): ${claims
      .map((c) => c.path)
      .join(", ")}`,
  );
}
