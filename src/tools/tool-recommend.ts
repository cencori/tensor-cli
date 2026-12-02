/**
 * Deterministic tool recommendation.
 *
 * Tool choice is the highest-variance decision the model makes. The prompt can
 * describe every tool, but that still leaves the model to weigh them all on
 * every step. This module narrows the choice without a model call: it scores
 * the task text against a fixed set of intent signals and emits a small,
 * ordered shortlist for the decision prompt to show first.
 *
 * Determinism is the point:
 * - no randomness, embeddings or provider calls;
 * - signals are matched in a fixed order and ties break by tool order;
 * - the same task and options always produce the same recommendation.
 *
 * The recommendation is advisory. It never blocks a tool; the loop and the
 * safety policy still decide what may run.
 */

export type ToolRecommendation = {
  /** The single most likely next tool. */
  first: string;
  /** Ordered shortlist, `first` included, at most `MAX_RECOMMENDED`. */
  likely: string[];
  /** Tools that do not fit this task; never reach for them first. */
  avoid: string[];
  /** One short line explaining the shortlist. */
  because: string;
};

export type RecommendOptions = {
  /** Plan mode may not change files or start processes. */
  planMode?: boolean;
  /** The turn already looks like UI work (Figma link, rendered interface). */
  uiIntent?: boolean;
  /** Formatted MCP inventory, used to spot a tool that already fits. */
  mcpInventory?: string;
};

/** Shortlist cap. More than a handful stops being a recommendation. */
export const MAX_RECOMMENDED = 4;

/** Cap on the "do not reach for these" list. */
export const MAX_AVOID = 3;

/** Fixed tool order; also the deterministic tie-break. */
const TOOL_ORDER = [
  "grep",
  "glob",
  "read",
  "lsp",
  "check",
  "edit",
  "delete",
  "write",
  "shell",
  "mcp",
  "web_search",
  "bg",
  "ui",
  "load_skill",
  "ask_user_question",
  "tool_help",
  "invoke_agent",
] as const;

type ToolName = (typeof TOOL_ORDER)[number];

/**
 * Baseline pull toward the search/read trunk. A task with no signal at all
 * still starts by locating the code instead of guessing a file.
 */
const BASE_SCORE: Partial<Record<ToolName, number>> = {
  grep: 2,
  glob: 1,
  read: 2,
  lsp: 1,
  edit: 1,
  write: 1,
  shell: 1,
};

type Signal = {
  id: string;
  /** Higher wins when several signals match; ties keep declaration order. */
  weight: number;
  re: RegExp;
  because: string;
  scores: Partial<Record<ToolName, number>>;
};

/**
 * Signals are ordered by weight, then by declaration order. A task usually
 * matches two or three; the highest-weight one supplies `because`, while every
 * match contributes to the score.
 */
const SIGNALS: readonly Signal[] = [
  {
    id: "git",
    weight: 100,
    re: /\b(commit|push|merge|rebase|cherry-pick|stash|tag|branch|pull request|pr)\b/i,
    because: "the task names a git action; run only that command with shell",
    scores: { shell: 6 },
  },
  {
    id: "symbol",
    weight: 95,
    re: /\b(rename|renaming|references|usages|callers?|call sites?|definition|go to definition|symbols?|signature|diagnostics|type ?errors?|compile errors?|cannot find name|is not assignable|does not exist on type)\b/i,
    because: "language-server navigation is exact for symbols and references",
    scores: { lsp: 6 },
  },
  {
    id: "test",
    weight: 90,
    re: /\b(test|tests|testing|spec|specs|coverage|failing|failure|typecheck|type-check|lint|build|compile)\b/i,
    because: "verify with the project's own check command",
    scores: { check: 7, shell: 1, read: 2 },
  },
  {
    id: "newFile",
    weight: 85,
    re: /\b(new file|new component|new module|new test|scaffold|boilerplate|from scratch|create .* file)\b/i,
    because: "a new file is written directly, not read first",
    scores: { write: 6, glob: 1 },
  },
  {
    id: "ui",
    weight: 80,
    re: /\b(ui|css|layout|style|styles|styling|figma|screenshot|browser|responsive|design|tailwind|render|page|screen)\b/i,
    because: "inspect the rendered interface before changing it",
    scores: { ui: 6, read: 1 },
  },
  {
    id: "background",
    weight: 75,
    re: /\b(dev server|watch|watcher|background|port \d+|localhost:\d+|serve|run the server)\b/i,
    because: "a process that does not exit belongs to bg",
    scores: { bg: 6, shell: 1 },
  },
  {
    id: "web",
    weight: 70,
    re: /\b(latest|current|release notes|changelog|documentation|docs for|version|deprecated|search the web|look up|up-to-date)\b/i,
    because: "current external information needs a web search",
    scores: { web_search: 6 },
  },
  {
    id: "deleteFile",
    weight: 65,
    re: /\b(delete|remove)\s+(?:the\s+)?(?:\w+\s+){0,2}(?:file|directory|dir|folder)\b/i,
    because: "deleting a file should use the delete tool so references are checked",
    scores: { delete: 7, shell: 1 },
  },
  {
    id: "change",
    weight: 60,
    re: /\b(add|create|implement|build|fix|update|change|modify|refactor|remove|delete|replace|move|rename|tweak|adjust|improve)\b/i,
    because: "locate the current code, then make the smallest edit",
    scores: { read: 4, edit: 4, grep: 2, lsp: 1 },
  },
  {
    id: "search",
    weight: 55,
    re: /\b(where|find|locate|search|which file|look for|grep|usage|used)\b/i,
    because: "find the definition before reading it",
    scores: { grep: 5, glob: 2 },
  },
  {
    id: "explain",
    weight: 50,
    re: /\b(explain|how does|how do|understand|walk me through|what does|overview|architecture|describe)\b/i,
    because: "read the relevant code, then explain it",
    scores: { read: 4, grep: 3 },
  },
  {
    id: "delegate",
    weight: 40,
    re: /\b(delegate|sub-?agent|explore the codebase|review the code|investigate)\b/i,
    because: "a known sub-agent can take this self-contained job",
    scores: { invoke_agent: 4 },
  },
  {
    id: "ask",
    weight: 30,
    re: /\b(which|choose|prefer|option|decide|approve|permission|should i)\b/i,
    because: "a user-only decision may be blocking",
    scores: { ask_user_question: 2 },
  },
];

/** Tools that are never worth recommending when they score zero. */
const AVOIDABLE: readonly ToolName[] = [
  "ui",
  "web_search",
  "bg",
  "invoke_agent",
  "ask_user_question",
  "mcp",
];

/** Plan mode may not edit, write, delete, execute or start a process. */
const PLAN_MODE_BLOCKED = new Set<string>(["edit", "write", "delete", "shell", "bg"]);

/** A path that already names a file, so read can go straight there. */
const FILE_PATH_RE =
  /\b[\w.-]+\/[\w./-]+\.\w{1,5}\b|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|go|rs|css|html|yml|yaml|toml)\b/;

/** Identifiers that look like MCP tool or server names. */
const MCP_IDENTIFIER_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((word) => word.length >= 3);

/**
 * True when the formatted MCP inventory names something the task also names.
 * Kept deliberately narrow: only snake_case tool names and the server name
 * before the first separator count, so "file" or "read" cannot fake a match.
 */
const mcpFits = (task: string, inventory: string): boolean => {
  if (/\bmcp\b/i.test(task)) return true;
  if (!inventory.trim()) return false;
  const taskWords = new Set(wordsOf(task));
  if (taskWords.size === 0) return false;
  const identifiers = new Set<string>();
  for (const match of inventory.matchAll(MCP_IDENTIFIER_RE))
    identifiers.add(match[0].toLowerCase());
  for (const line of inventory.split("\n")) {
    const server = line.split(" · ")[0]?.trim().toLowerCase();
    if (server) identifiers.add(server);
  }
  for (const identifier of identifiers) {
    if (taskWords.has(identifier)) return true;
  }
  return false;
};

const rank = (name: string): number => {
  const index = TOOL_ORDER.indexOf(name as ToolName);
  return index === -1 ? TOOL_ORDER.length : index;
};

/**
 * Score the task, pick the shortlist, and choose the first tool.
 *
 * The result is stable for a given task and options. Callers should treat it
 * as a hint for the prompt, not as permission to skip policy checks.
 */
export const recommendTools = (
  task: string,
  { planMode = false, uiIntent = false, mcpInventory = "" }: RecommendOptions = {},
): ToolRecommendation => {
  const text = task.trim();
  const scores = new Map<ToolName, number>();
  for (const name of TOOL_ORDER) scores.set(name, BASE_SCORE[name] ?? 0);

  let bestWeight = -1;
  let bestBecause = "";
  const consider = (weight: number, because: string): void => {
    if (weight > bestWeight) {
      bestWeight = weight;
      bestBecause = because;
    }
  };

  let newFile = false;
  for (const signal of SIGNALS) {
    if (!signal.re.test(text)) continue;
    if (signal.id === "newFile") newFile = true;
    consider(signal.weight, signal.because);
    for (const [name, value] of Object.entries(signal.scores) as [ToolName, number][]) {
      scores.set(name, (scores.get(name) ?? 0) + value);
    }
  }

  // UI intent is decided by the turn, not only by the words.
  if (uiIntent) {
    scores.set("ui", (scores.get("ui") ?? 0) + 6);
    consider(80, "inspect the rendered interface before changing it");
  }

  // A connected MCP tool that names the task beats a builtin equivalent.
  if (mcpFits(text, mcpInventory)) {
    scores.set("mcp", (scores.get("mcp") ?? 0) + 7);
    consider(90, "a connected MCP server already exposes this");
  }

  // A named file lets read skip the search step. A brand-new file is the one
  // case where reading first is wrong: write it directly.
  if (FILE_PATH_RE.test(text) && !newFile) {
    scores.set("read", (scores.get("read") ?? 0) + 3);
  }

  const ranked = TOOL_ORDER.filter((name) => !planMode || !PLAN_MODE_BLOCKED.has(name))
    .map((name) => ({ name, score: scores.get(name) ?? 0 }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || rank(a.name) - rank(b.name))
    .slice(0, MAX_RECOMMENDED)
    .map((entry) => entry.name);

  // Plan mode can empty the list when every signal pointed at a blocked tool.
  const likely =
    ranked.length > 0
      ? ranked
      : TOOL_ORDER.filter((name) => !planMode || !PLAN_MODE_BLOCKED.has(name)).slice(0, 3);

  const avoid = AVOIDABLE.filter(
    (name) =>
      !likely.includes(name) &&
      (scores.get(name) ?? 0) === 0 &&
      (!planMode || !PLAN_MODE_BLOCKED.has(name)),
  ).slice(0, MAX_AVOID);

  return {
    first: likely[0] ?? "grep",
    likely,
    avoid,
    because: bestBecause || "start by locating the code, then read it",
  };
};
