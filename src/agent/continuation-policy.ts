/**
 * Continuation policy.
 *
 * The deterministic phrase regex in the orchestrator catches an ending like
 * "let me read X" cheaply. A model classifier used to run as a fallback on
 * every other ending, but it regularly reported "more work" on a finished
 * answer, so a completed turn re-entered the loop and re-verified until the
 * gate cap. That fallback is now opt-in.
 */

/**
 * `BASECODE_CONTINUATION_JEV=1` restores the model-judged continuation
 * fallback. Unset (or any other value) keeps continuation regex-only.
 */
export function continuationJevEnabled(
  value: string | undefined = process.env.BASECODE_CONTINUATION_JEV,
): boolean {
  return /^(?:1|true|on|yes)$/i.test((value ?? "").trim());
}
