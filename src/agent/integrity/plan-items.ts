/**
 * Plan-item matching.
 *
 * The investigation brief's steps are plain prose ("edit src/a.ts", "run bun
 * test"), not markdown checkboxes. These helpers tell the tool loop, recon and
 * the continuation stage which steps still look open, and which are safe to run
 * in plan mode. They do not verify anything: the turn ends when the agent stops,
 * with no post-turn check gate.
 */

/** Words too common to tell us whether a plan item was actually done. */
const PLAN_STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "to",
  "of",
  "in",
  "on",
  "for",
  "with",
  "then",
  "this",
  "that",
  "it",
  "is",
  "are",
  "be",
  "as",
  "at",
  "by",
  "from",
  "into",
  "up",
]);

/** Common plan verbs folded to one stem so wording differences still match. */
const PLAN_SYNONYMS: Record<string, string> = {
  read: "read",
  reading: "read",
  review: "read",
  reviewing: "read",
  reviewed: "read",
  inspect: "read",
  inspecting: "read",
  inspected: "read",
  examine: "read",
  examining: "read",
  examined: "read",
  view: "read",
  viewing: "read",
  viewed: "read",
  look: "read",
  looking: "read",
  looked: "read",
  check: "read",
  checking: "read",
  checked: "read",
  write: "write",
  writing: "write",
  wrote: "write",
  written: "write",
  edit: "write",
  editing: "write",
  edited: "write",
  create: "write",
  creating: "write",
  created: "write",
  add: "write",
  adding: "write",
  added: "write",
  implement: "write",
  implementing: "write",
  implemented: "write",
  fix: "write",
  fixing: "write",
  fixed: "write",
  run: "run",
  running: "run",
  ran: "run",
};

function planWords(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9_./-]+/g, " ")
      .split(" ")
      .filter((w) => w.length > 1 && !PLAN_STOP_WORDS.has(w))
      // Simple plural folding, but leave file paths ("src/a.ts") intact.
      .map((w) => (w.length > 4 && w.endsWith("s") && !/[./]/.test(w) ? w.slice(0, -1) : w))
      .map((w) => PLAN_SYNONYMS[w] ?? w)
  );
}

/** True when two words name the same thing, allowing simple inflection. */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  return a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a));
}

/** A completed action covers a plan item when most of its words appear in it. */
function actionCoversItem(action: string, item: string): boolean {
  const wanted = planWords(item);
  if (wanted.length === 0) return false;
  const have = planWords(action);
  let hits = 0;
  for (const word of wanted) {
    if (have.some((candidate) => sameWord(candidate, word))) hits++;
  }
  return hits / wanted.length >= 0.6;
}

/** Plan steps that only tell the user what happened, not change the workspace. */
const REPORT_VERB =
  /^(?:then\s+|finally\s+|and\s+)?(?:report|summari[sz]e|explain|describe|tell|inform|present|state|mention|share|communicate)\b/i;

/** A workspace change named inside a report step. */
const REPORT_MUTATION =
  /\b(?:write|edit|append|create|add|implement|fix|refactor|rename|delete|remove|move|install|commit|push|deploy|apply)\b/i;

const stripPlanMarker = (item: string): string => item.trim().replace(/^(?:[-*]\s*)?/, "");

/**
 * True when a plan step is satisfied by writing the final answer ("report the
 * result to the user", "summarize the change"). Treating these as open work
 * made a completed task re-enter the loop until the step budget ran out.
 */
export function isReportOnlyPlanItem(item: string): boolean {
  const s = stripPlanMarker(item);
  const match = REPORT_VERB.exec(s);
  if (!match) return false;
  // "Tell the user how to run it" is still a report; "report the edit in
  // src/a.ts" names a workspace change and is not.
  return !REPORT_MUTATION.test(s.slice(match[0].length));
}

/**
 * Plan entries that still look unfinished, for the execution loop.
 *
 * `openPlanItems` only sees explicit markdown todos. The investigation brief's
 * steps are plain prose ("edit src/a.ts", "run bun test"), so this wider view
 * treats every non-empty step as open unless it is explicitly marked done or a
 * completed action already covers it. Report-only steps are ignored: the final
 * answer itself is that step. Callers must bound their nudges: a plan is a
 * reason to keep going, not proof that work is outstanding forever.
 */
export function unfinishedPlanItems(plan: string[], completedActions: string[] = []): string[] {
  return plan.filter((item) => {
    const s = item.trim();
    if (!s) return false;
    if (/^(?:[-*]\s*)?\[[xX✓]\]/.test(s)) return false;
    if (/\b(?:DONE|COMPLETE|COMPLETED|FINISHED)\b/i.test(s)) return false;
    if (isReportOnlyPlanItem(s)) return false;
    return !completedActions.some((action) => actionCoversItem(action, s));
  });
}

/** Plan steps that only inspect the workspace, so plan mode may still run them. */
const READ_ONLY_PLAN_ITEM =
  /\b(?:read|review|inspect|check|look|examine|view|search|grep|glob|list|find|scan|trace|locate|summari[sz]e|verify|understand|confirm|analy[sz]e|explore|map|audit|investigate|gather|compare)\b/i;

/** A step that names a workspace change is never safe to auto-run in plan mode. */
const MUTATING_PLAN_ITEM =
  /\b(?:write|edit|append|create|add|implement|fix|refactor|rename|delete|remove|move|install|run|execute|start|stop|commit|push|deploy|apply)\b/i;

/**
 * True when a plan step is pure inspection. Plan mode cannot execute changes,
 * but it can still finish its own read-only reconnaissance before handing the
 * plan to the user.
 */
export function isReadOnlyPlanItem(item: string): boolean {
  const s = item.trim();
  if (!s) return false;
  if (MUTATING_PLAN_ITEM.test(s)) return false;
  return READ_ONLY_PLAN_ITEM.test(s);
}
