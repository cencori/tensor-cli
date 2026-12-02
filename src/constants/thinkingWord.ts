export const THINKING_WORDS = [
  "Marinating",
  "Percolating",
  "Noodling",
  "Vibing",
  "Ruminating",
  "Spelunking",
  "Untangling",
  "Wrangling",
  "Divining",
  "Conjuring",
  "Puzzling",
  "Simmering",
  "Rummaging",
  "Excavating",
  "Bikeshedding",
  "Overthinking",
  "Channeling",
  "Summoning",
  "Fermenting",
  "Coalescing",
  "Vibrating",
  "Brewing",
  "Loitering",
  "Deliberating",
  "Cogitating",
  "Scheming",
] as const;

/** Shown while deciding whether a tool call is needed. */
export const TOOL_THINKING_WORDS = [
  "Checking if a tool's needed",
  "Weighing whether to read a file",
  "Deciding if a peek is needed",
  "Scanning for the right file",
  "Considering a file read",
  "Sizing up what's needed",
  "Checking the repo map",
  "Working out if context is missing",
  "Sussing out what to read",
  "Reconsidering whether to look closer",
] as const;
/** Shown once a tool has actually been picked and is being used. */
export const TOOL_LEVERAGING_WORDS = [
  "Activating",
  "Leveraging",
  "Engaging",
  "Spinning up",
  "Invoking",
  "Firing up",
  "Tapping into",
  "Reaching for",
  "Booting",
  "Pulling in",
] as const;

/** Shown while the agent reflects on the tool result it just received. */
export const REFLECTING_WORDS = [
  "Reflecting",
  "Considering the result",
  "Checking what changed",
  "Reassessing",
  "Weighing the findings",
  "Re-reading the outcome",
  "Rethinking the next move",
  "Sizing up the delta",
] as const;

/**
 * Past-tense forms for the note labels. The computing line uses the present
 * participle while work is in flight; a note in the transcript describes work
 * that already happened, so it reads "Conjured", not "Conjuring".
 */
const PAST_TENSE: Record<string, string> = {
  marinating: "marinated",
  percolating: "percolated",
  noodling: "noodled",
  vibing: "vibed",
  ruminating: "ruminated",
  spelunking: "spelunked",
  untangling: "untangled",
  wrangling: "wrangled",
  divining: "divined",
  conjuring: "conjured",
  puzzling: "puzzled",
  simmering: "simmered",
  rummaging: "rummaged",
  excavating: "excavated",
  bikeshedding: "bikeshedded",
  overthinking: "overthought",
  channeling: "channeled",
  summoning: "summoned",
  fermenting: "fermented",
  coalescing: "coalesced",
  vibrating: "vibrated",
  brewing: "brewed",
  loitering: "loitered",
  deliberating: "deliberated",
  cogitating: "cogitated",
  scheming: "schemed",
};

const matchCase = (source: string, word: string): string =>
  source[0] && source[0] === source[0].toUpperCase()
    ? `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`
    : word;

/** Convert one thinking word to its past-tense form ("Conjuring" → "Conjured"). */
export const toPastTense = (word: string): string => {
  const exact = PAST_TENSE[word.toLowerCase()];
  if (exact) return matchCase(word, exact);
  if (/ing$/i.test(word)) return matchCase(word, `${word.slice(0, -3)}ed`);
  return word;
};

/** Leading verbs that cannot be derived by the generic `-ing` rule. */
const PAST_VERBS: Record<string, string> = {
  running: "ran",
  reading: "read",
  writing: "wrote",
  making: "made",
  taking: "took",
  getting: "got",
  setting: "set",
  putting: "put",
  building: "built",
  finding: "found",
  trying: "tried",
  using: "used",
  calling: "called",
  executing: "executed",
  testing: "tested",
  checking: "checked",
  verifying: "verified",
  looking: "looked",
  searching: "searched",
  scanning: "scanned",
  editing: "edited",
  updating: "updated",
  creating: "created",
  deleting: "deleted",
  removing: "removed",
  adding: "added",
  fixing: "fixed",
  installing: "installed",
  starting: "started",
  stopping: "stopped",
  waiting: "waited",
  attempting: "attempted",
  applying: "applied",
  loading: "loaded",
  saving: "saved",
  opening: "opened",
  closing: "closed",
  generating: "generated",
  investigating: "investigated",
  inspecting: "inspected",
  reviewing: "reviewed",
  considering: "considered",
  refactoring: "refactored",
  renaming: "renamed",
  moving: "moved",
  copying: "copied",
  merging: "merged",
  reverting: "reverted",
  committing: "committed",
  pushing: "pushed",
  pulling: "pulled",
  fetching: "fetched",
  parsing: "parsed",
  rendering: "rendered",
  handling: "handled",
  improving: "improved",
  planning: "planned",
};

/**
 * Convert the leading verb of each note line to past tense. Only the first
 * word of a line (optionally after a list bullet) is touched, so paths, code
 * and ordinary prose inside the note keep their spelling.
 */
export const toPastTenseText = (text: string): string =>
  text
    .split("\n")
    .map((line) => {
      const match = line.match(/^(\s*(?:[-*]\s+)?)([A-Za-z][A-Za-z'-]*)([\s\S]*)$/);
      if (!match) return line;
      const [, prefix = "", word = "", rest = ""] = match;
      const lower = word.toLowerCase();
      const past = PAST_VERBS[lower] ?? (lower.endsWith("ing") ? toPastTense(word) : undefined);
      if (!past) return line;
      return `${prefix}${matchCase(word, past)}${rest}`;
    })
    .join("\n");
