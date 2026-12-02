/**
 * Premature-completion guard — ported from Codex's
 * `core/src/session/completion_guard.rs` (`premature_completion_prompt`).
 *
 * Models sometimes emit a progress update ("Let me fix that", "I'll take a
 * look…") as their final message. Without a tool call the turn looks
 * complete, even though the text itself says the task is not. This narrow
 * detector sends those turns back for one more round instead of ending on a
 * dangling preamble — while letting genuine handoffs (questions, blockers,
 * "done", optional offers) end the turn.
 *
 * Deliberate deviations from Codex:
 * - Only the ordinary guard is ported, not the post-budget variant: our
 *   continuation rounds keep tool access, so there is no stripped-tool
 *   synthesis to check separately.
 * - Cap is 4, not 8: Codex's 8 sits under a 12-tool global budget, while our
 *   continuation rounds each re-enter the tool loop.
 */

export const MAX_PREMATURE_COMPLETION_CONTINUATIONS = 4;

export const PREMATURE_COMPLETION_FOLLOW_UP =
  "Your previous response was a progress update, not a terminal handoff: it explicitly " +
  "described work that is still pending. Continue the same task now and perform that work. " +
  "Stay within the original request and its permissions. For research or review, synthesize " +
  "the requested answer now if the gathered evidence is sufficient; only investigate further " +
  "to resolve a material gap. " +
  "Do not return another progress-only final response. Use commentary for progress, keep " +
  "executing, then review and verify the result before returning a terminal handoff. Do " +
  'not ask the user to type "continue", "do it", or "all done?". If progress is ' +
  "genuinely blocked, state the exact blocker and the specific user input or external " +
  "change required.";

const MAX_TAIL_LINES = 16;

const FUTURE_MARKERS: readonly string[] = [
  "let me ",
  "let me also ",
  "let me first ",
  "let me just ",
  "let me now ",
  "let me still ",
  "i'll ",
  "i will ",
  "i'm going to ",
  "i am going to ",
  "i need to ",
  "i still need to ",
  "i also need to ",
  "i just need to ",
  "i now need to ",
  "i have to ",
  "i still have to ",
  "i've got to ",
  "i have got to ",
  "i'm about to ",
  "i am about to ",
  "i should ",
  "i should also ",
  "i should now ",
  "i must ",
  "i'll need to ",
  "i will need to ",
  "i plan to ",
  "i intend to ",
  "i'm fixing ",
  "i am fixing ",
  "i'm working on ",
  "i am working on ",
  "i'm pulling ",
  "i am pulling ",
  "i'm checking ",
  "i am checking ",
  "i'm reading ",
  "i am reading ",
  "i'm searching ",
  "i am searching ",
  "i'm fetching ",
  "i am fetching ",
  "i'm extracting ",
  "i am extracting ",
  "i'm investigating ",
  "i am investigating ",
  "i'm running ",
  "i am running ",
  "i'm verifying ",
  "i am verifying ",
  "i'm writing ",
  "i am writing ",
  "i'm drafting ",
  "i am drafting ",
  "i'm preparing ",
  "i am preparing ",
  "next i'll ",
  "next, i'll ",
  "next i will ",
  "next, i will ",
  "then i'll ",
  "then, i'll ",
  "then i will ",
  "then, i will ",
  "first i'll ",
  "first, i'll ",
  "first i will ",
  "first, i will ",
  "now i'll ",
  "now, i'll ",
  "now i will ",
  "now, i will ",
  "after that i'll ",
  "after that, i'll ",
  "after that i will ",
  "after that, i will ",
  "let's ",
  "we need to ",
  "we still need to ",
  "we have to ",
  "the next step is to ",
  "before i finish ",
  "before i can finish ",
];

const UNFINISHED_MARKERS: readonly string[] = [
  "not yet",
  "not done",
  "not finished",
  "not complete",
  "not fixed",
  "not implemented",
  "not resolved",
  "not verified",
  "not passing",
  "isn't done",
  "is not done",
  "isn't finished",
  "is not finished",
  "isn't complete",
  "is not complete",
  "isn't fixed",
  "is not fixed",
  "isn't resolved",
  "is not resolved",
  "doesn't pass",
  "does not pass",
  "doesn't compile",
  "does not compile",
  "won't build",
  "will not build",
  "almost done",
  "nearly done",
  "still working",
  "still failing",
  "is failing",
  "are failing",
  "test fails",
  "tests fail",
  "build fails",
  "check fails",
  "checks fail",
  "lint fails",
  "typecheck fails",
  "compilation fails",
  "needs fixing",
  "needs repair",
  "needs work",
  "needs attention",
  "is broken",
  "are broken",
  "is corrupted",
  "was corrupted",
  "work remains",
  "work left",
  "issue remains",
  "issues remain",
  "issue left",
  "issues left",
  "error remains",
  "errors remain",
  "error left",
  "errors left",
  "failure remains",
  "failures remain",
  "failure left",
  "failures left",
  "test remains",
  "tests remain",
  "test left",
  "tests left",
  "step remains",
  "steps remain",
  "step left",
  "steps left",
  "task remains",
  "tasks remain",
  "task left",
  "tasks left",
  "fix remains",
  "fixes remain",
  "fix left",
  "fixes left",
  "remaining work",
  "remaining issue",
  "remaining issues",
  "remaining error",
  "remaining errors",
  "remaining failure",
  "remaining failures",
  "remaining test",
  "remaining tests",
  "remaining step",
  "remaining steps",
  "remaining task",
  "remaining tasks",
  "remaining fix",
  "remaining fixes",
  "one more thing",
  "one more issue",
  "one more error",
  "one more failure",
  "one more test",
  "one more step",
  "one last thing",
  "one last issue",
  "one last error",
  "one last failure",
  "one last test",
  "one last step",
  "what remains",
  "what's left",
  "what is left",
  "still to do",
  "still pending",
  "currently fixing",
  "currently working on",
  "yet to be",
  "has yet to",
  "have yet to",
  "pending verification",
  "pending review",
  "pending tests",
  "pending testing",
  "needs more work",
  "requires more work",
  "there's still",
  "there is still",
];

const PENDING_LIST_MARKERS: readonly string[] = [
  "i need:",
  "i need to:",
  "i still need:",
  "i still need to:",
  "next steps:",
  "next up:",
  "remaining:",
  "remaining work:",
  "remaining tasks:",
  "here's what remains:",
  "here is what remains:",
  "still to do:",
  "to do:",
  "pending:",
  "to finish:",
  "before this is done:",
  "before i finish:",
  "todo:",
];

const USER_CHOICE_MARKERS: readonly string[] = [
  "if you'd like",
  "if you would like",
  "if you want",
  "want me to",
  "i can also",
  "i could also",
  "let me know if",
];

/// Questions that hand the direction of the work back to the user — just as
/// terminal as a blocker. Matched against the whole tail, not just the final
/// statement, because the question is usually asked then followed by a close.
const HANDOFF_QUESTION_MARKERS: readonly string[] = [
  "what would you like",
  "what do you want",
  "what should i",
  "what's calling to you",
  "what is calling to you",
  "where would you like",
  "which would you like",
  "which one would you",
  "over to you",
  "up to you",
  "your call",
  "let me know which",
  "let me know what",
  "tell me which",
  "tell me what",
  "shall i",
  "would you like me to",
  "want me to start",
  "some options:",
];

/// Openings that hand the next move to the user *before* any promise the
/// sentence makes. An invitation ahead of the promise makes it conditional on
/// the user's next move — a finished answer, not work left running. Order
/// matters: a promise before any invitation still stands.
const INVITATION_MARKERS: readonly string[] = [
  "ask me ",
  "send me ",
  "show me ",
  "give me ",
  "point me ",
  "throw me ",
  "tell me ",
  "say the word",
  "let me know",
  "when you",
  "whenever you",
];

const BLOCKER_MARKERS: readonly string[] = [
  "blocked",
  "can't continue",
  "cannot continue",
  "need your approval",
  "need your input",
  "need you to",
  "please choose",
  "please provide",
  "requires your approval",
  "requires your input",
  "unable to continue",
  "waiting for you",
];

const COMPLETION_MARKERS: readonly string[] = [
  "done",
  "complete",
  "completed",
  "finished",
  "fixed",
  "implemented",
  "resolved",
  "verified",
  "shipped",
  "is complete",
  "are complete",
  "is now complete",
  "are now complete",
  "tests pass",
  "test passes",
  "checks pass",
  "check passes",
  "build passes",
  "build succeeds",
  "no remaining",
  "nothing left",
  "none remain",
  "zero remaining",
];

const SAFE_TERMINAL_PREFIXES: readonly string[] = [
  "no remaining",
  "nothing left",
  "none remain",
  "zero remaining",
];

/** Last 16 prose lines, sans fences/quotes/HTML, lowercased. */
function proseTail(message: string): string {
  let inFence = false;
  const lines: string[] = [];
  for (const rawLine of message.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed.startsWith(">")) continue;
    lines.push(stripHtmlTags(stripQuotedFragments(trimmed)));
  }
  return lines.slice(-MAX_TAIL_LINES).join("\n").trim().replace(/[’‘]/g, "'").toLowerCase();
}

/**
 * Read all sentences in the closing paragraph, keeping filenames intact.
 * An explanatory sentence after a promise does not cancel unfinished work.
 */
function closingProseStatements(tail: string): string[] {
  const paragraph = tail.split("\n\n").at(-1) ?? tail;
  const statements: string[] = [];
  let start = 0;
  for (let i = 0; i < paragraph.length; i++) {
    const ch = paragraph[i];
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    const next = paragraph[i + 1];
    if (next === undefined || /\s/.test(next)) {
      statements.push(paragraph.slice(start, i + 1).trim());
      start = i + 1;
    }
  }
  const remaining = paragraph.slice(start).trim();
  if (remaining) statements.push(remaining);
  return statements;
}

function stripQuotedFragments(text: string): string {
  let output = "";
  let quote: string | null = null;
  for (const character of text) {
    if (quote === null && (character === "`" || character === '"' || character === "“")) {
      quote = character;
    } else if (
      (quote === "`" && character === "`") ||
      (quote === '"' && character === '"') ||
      (quote === "“" && character === "”")
    ) {
      quote = null;
    } else if (quote === null) {
      output += character;
    }
  }
  return output;
}

function stripHtmlTags(text: string): string {
  let output = "";
  let inTag = false;
  for (const character of text) {
    if (character === "<") inTag = true;
    else if (character === ">" && inTag) inTag = false;
    else if (!inTag) output += character;
  }
  return output;
}

/** A real handoff question needs a question mark plus a direction marker. */
function handsDirectionToUser(tail: string): boolean {
  return tail.includes("?") && HANDOFF_QUESTION_MARKERS.some((m) => tail.includes(m));
}

function waitsOnTheUserToStart(text: string, promiseAt: number): boolean {
  return INVITATION_MARKERS.some((marker) => {
    const at = text.indexOf(marker);
    return at !== -1 && at < promiseAt;
  });
}

function firstPromiseIndex(text: string): number | null {
  let best: number | null = null;
  for (const marker of FUTURE_MARKERS) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(marker, from);
      if (at === -1) break;
      const after = text.slice(at + marker.length);
      if (/[a-z0-9]/i.test(after)) {
        if (best === null || at < best) best = at;
        break;
      }
      from = at + marker.length;
    }
  }
  return best;
}

function isOptionalUserChoice(text: string): boolean {
  return USER_CHOICE_MARKERS.some((marker) => text.includes(marker));
}

function isTerminalHandoff(text: string): boolean {
  if (["will ", "would ", "should ", "could ", "to complete", "to finish", "to verify"].some((marker) => text.includes(marker))) return false;
  return COMPLETION_MARKERS.some(
    (marker) =>
      text.startsWith(marker) || text.includes(` ${marker}`) || text.includes(`${marker}.`),
  );
}

/**
 * Returns the follow-up prompt that sends the turn back for its announced
 * work, or null when the message is a legitimate terminal handoff.
 */
export function prematureCompletionFollowUp(message: string | null | undefined): string | null {
  const source = (message ?? "").trim();
  if (!source) return null;

  const tail = proseTail(source);
  if (!tail) return null;

  if (handsDirectionToUser(tail)) return null;

  const statements = closingProseStatements(tail);
  for (let index = statements.length - 1; index >= 0; index--) {
    const statement = statements[index]!;
    if (
      BLOCKER_MARKERS.some((marker) => statement.includes(marker)) ||
      isOptionalUserChoice(statement) ||
      SAFE_TERMINAL_PREFIXES.some((marker) => statement.startsWith(marker))
    ) return null;
    if (
      index + 1 < statements.length &&
      ["i'll explain ", "i will explain ", "let me explain "].some((marker) => statement.startsWith(marker))
    ) continue;
    const promiseAt = firstPromiseIndex(statement);
    if (promiseAt !== null && waitsOnTheUserToStart(statement, promiseAt)) return null;
    const promisesAction = promiseAt !== null;
    const reportsUnfinishedWork = UNFINISHED_MARKERS.some((marker) => statement.includes(marker));
    if (promisesAction || reportsUnfinishedWork) return PREMATURE_COMPLETION_FOLLOW_UP;
    if (isTerminalHandoff(statement)) return null;
  }
  return PENDING_LIST_MARKERS.some((marker) => tail.includes(marker))
    ? PREMATURE_COMPLETION_FOLLOW_UP
    : null;
}
