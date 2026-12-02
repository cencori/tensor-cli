/**
 * Change-claim detection.
 *
 * A final answer that says "I removed the line from `hello.ts`" is a factual
 * claim about the workspace. The turn snapshots the files named in the user's
 * message before any tool runs; if the answer claims a change to one of them
 * and its hash is identical to the turn-start hash, the claim is false and the
 * turn runs a read-only verification phase over those files before it continues.
 *
 * Deliberately narrow:
 * - future / plan language ("I will change…", "let me update…") is ignored;
 * - negations ("I did not change…") are ignored;
 * - a bare path mention with no past-tense change verb is ignored;
 * - only files the user actually named are checked at turn level. Other files
 *   are covered by the per-edit hash check when a tool runs.
 */

import { DEBUG_TRACE } from "../../tools/harness-core";
import { filePathsIn } from "./claims";
import type { ChangeCheck } from "./falsification";

/** Corrections allowed per turn before the turn is accepted with a warning. */
export const MAX_CHANGE_CORRECTIONS = 2;

/** Steps allowed in the read-only verification phase. */
export const VERIFICATION_MAX_STEPS = 3;

export type ChangeClaim = { path: string; sentence: string };

const PAST_TENSE_CHANGE =
  /\b(?:removed|deleted|added|inserted|changed|edited|updated|modified|rewrote|rewritten|replaced|fixed|patched|renamed|moved|created|wrote|written|appended|stripped|set|adjusted|refactored|implemented|corrected)\b/i;

const PLAN_OR_FUTURE =
  /\b(?:i\s+will|i'll|i\s+am\s+going\s+to|i'm\s+going\s+to|i\s+plan\s+to|i\s+intend\s+to|next,?\s+i|let\s+me|let's|we\s+will|we'll|going\s+to|need\s+to|have\s+to|should|must|want\s+to|about\s+to|plan\s+to|will\s+(?:remove|delete|add|change|edit|update|modify|rewrite|replace|fix|patch|rename|move|create|write|append|strip|set|adjust|refactor|implement|correct))\b/i;

const NEGATED_CHANGE =
  /\b(?:did\s+not|didn't|have\s+not|haven't|had\s+not|hadn't|never|not|without)\b[^.!?\n]{0,40}\b(?:removed|deleted|added|changed|edited|updated|modified|rewrote|replaced|fixed|patched|renamed|moved|created|wrote|appended|stripped|set|adjusted|refactored|implemented|corrected)\b/i;

function sentences(message: string): string[] {
  return message
    .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9`"'([])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const normalize = (filePath: string): string => filePath.replace(/\\/g, "/").replace(/^\.\//, "");

/** Does an absolute checked path refer to the path named in the sentence? */
function sameFile(checked: string, named: string): boolean {
  const a = normalize(checked);
  const b = normalize(named);
  return a === b || a.endsWith(`/${b}`);
}

/**
 * Return the paths the message claims to have changed but whose turn-start
 * hash did not move. Duplicate paths are reported once.
 */
export function findUnchangedChangeClaims(message: string, checks: ChangeCheck[]): ChangeClaim[] {
  const unchanged = checks.filter((check) => !check.changed);
  if (unchanged.length === 0) return [];

  const claims = new Map<string, ChangeClaim>();
  for (const sentence of sentences(message)) {
    if (sentence.endsWith("?")) continue;
    if (PLAN_OR_FUTURE.test(sentence)) continue;
    if (NEGATED_CHANGE.test(sentence)) continue;
    if (!PAST_TENSE_CHANGE.test(sentence)) continue;
    for (const named of filePathsIn(sentence)) {
      const check = unchanged.find((candidate) => sameFile(candidate.path, named));
      if (!check) continue;
      if (!claims.has(check.path)) claims.set(check.path, { path: named, sentence });
    }
  }
  return [...claims.values()];
}

/**
 * Task context for the read-only verification phase.
 *
 * This is not a tool-loop nudge: it is the input to a real investigation pass,
 * so the model reads the file(s) and compares the actual contents with what it
 * claimed before it writes again.
 */
export function changeVerificationMessage(claims: ChangeClaim[]): string {
  const lines = claims.map((claim) => `- ${claim.path}: you said "${claim.sentence.trim()}"`);
  return (
    `[Verification] Your last answer claimed a change that is not on disk:\n${lines.join("\n")}\n\n` +
    `The SHA-256 hash of each file above is identical to the start of this turn. ` +
    `This is a read-only verification phase: read the file(s), compare the actual contents ` +
    `with your claim, and then either make the change in the execution phase or correct your ` +
    `answer. Do not repeat the claim without checking the file.`
  );
}

/** User-facing warning after the correction budget is exhausted. */
export function changeWarningMessage(claims: ChangeClaim[]): string {
  const paths = claims.map((c) => `"${c.path}"`).join(", ");
  return (
    `[Change-integrity] I still cannot verify that these files were changed: ${paths}. ` +
    `Their contents match the start of the turn. Treat the change claims as unverified.`
  );
}

export function debugChangeCheck(claims: ChangeClaim[], correction: number): void {
  if (!DEBUG_TRACE || claims.length === 0) return;
  console.error(
    `[integrity] change-claim verification (round ${correction}/${MAX_CHANGE_CORRECTIONS}): ${claims
      .map((c) => c.path)
      .join(", ")}`,
  );
}
