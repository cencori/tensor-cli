/**
 * Deterministic tool recommendation.
 *
 * Takes a plain-English request and returns the only built-in tools that could
 * get it done, best fit first. No model call, no I/O: the same sentence always
 * yields the same array.
 *
 *   recommendTools("edit this file hello.ts to have a comment") // ["edit", "write"]
 *   recommendTools("create a new file utils.ts")                // ["write"]
 *   recommendTools("run the tests")                             // ["shell", "bg"]
 *   recommendTools("start the dev server")                      // ["bg", "shell"]
 *   recommendTools("edit hello.ts then run the tests")          // ["edit", "write", "shell", "bg"]
 *   recommendTools("what's the weather")                        // []
 *
 * How it works: the sentence is split into clauses ("then", ";"), each clause
 * is matched against an ordered rule table (first match wins), and the matched
 * tool lists are merged in order without duplicates.
 */

import type { ToolName } from "./harness-core";

/** `bg` is recommendable even if it is not part of the built-in ToolName union. */
export type RecommendableTool = ToolName | "bg";

export type RecommendToolsOptions = {
  /** Plan mode may not change files or start a process. */
  planMode?: boolean;
};

/** Tools plan mode must not recommend: the turn may not use them yet. */
const PLAN_MODE_BLOCKED: ReadonlySet<RecommendableTool> = new Set([
  "append",
  "edit",
  "write",
  "shell",
  "bg",
]);

interface Rule {
  name: string;
  test: (s: string) => boolean;
  tools: readonly RecommendableTool[];
}

// A concrete file path: anything ending in a known source/config extension.
const FILE_REF =
  /\b[\w@/-]+(?:\.[\w-]+)*\.(?:tsx?|jsx?|mjs|cjs|json|md|mdx|py|rs|go|java|kt|swift|css|scss|html|ya?ml|toml|sol|clar|sh|txt|env|lock|rb|php|c|cpp|h|sql|vue|svelte)\b/i;

// Words that imply the sentence is about the contents of some file.
const FILE_WORD =
  /\b(file|function|class|component|comment|line|import|variable|interface|method|module|config|readme|test|type)\b/;

const hasFileContext = (s: string): boolean => FILE_REF.test(s) || FILE_WORD.test(s);

/** Keyword match that ignores the keyword when it is just part of a filename (figma.ts). */
const keyword = (re: RegExp) => (s: string) => re.test(s) && !FILE_REF.test(s);

const EDIT_VERBS =
  /\b(edit|change|modify|update|replace|tweak|patch|insert|add|remove|delete|fix|refactor|rename|swap|make|comment out|uncomment|wrap|extract|move)\b/;

const CREATE =
  /\b(create|generate|scaffold)\b|\bnew (file|component|module)\b|\b(make|write)\s+(me\s+)?(a|an|the)?\s*(new\s+)?file\b|\boverwrite\b|\brewrite (the )?(whole|entire)\b/;

const APPEND =
  /\bappend\b|\badd (?:it |this |that )?to the (?:end|bottom)\b|\bat the (?:end|bottom) of\b/;

const SHELL_FILE_OPS =
  /\b(delete|remove|rm|move|copy|rename|mv|cp)\s+(the\s+|this\s+|that\s+)?(file|folder|directory|dir)\b|\bmkdir\b|\btouch\b/;

const SHELL_COMMAND =
  /\b(run|execute|install|uninstall|npm|npx|bun|yarn|pnpm|pip|git|commit|push|pull|checkout|merge|rebase|test|tests|build|lint|compile|typecheck|tsc|deploy|curl|docker|ls|cd|pwd|echo|kill|chmod|forge|cargo)\b|\b(upgrade|update)\s+(the\s+)?(deps|dependencies|packages)\b/;

const LONG_RUNNING =
  /\b(in the background|background|dev server|start (?:the )?(?:server|app|dev)|serve|watch mode|keep running|tail -f)\b|--watch\b|\bwatch\b/;

const URL_RE = /https?:\/\/|\blocalhost(?::\d+)?\b/;

const BROWSER =
  /\b(screenshot|browser|click|navigate to|open (?:the )?(?:url|page|site|website|link))\b/;

const WEB_SEARCH =
  /\b(search|look up|lookup|find)\b[^.]*\b(on the web|the web|online|the internet|on google)\b|\bgoogle\b|\blatest (version|docs|release|news)\b|\bweb search\b/;

const GREP =
  /\b(grep|search (?:for|the (?:code|repo|codebase|project))|find (?:all )?(?:usages|occurrences|references|where|every)|where is .* (?:used|defined|called)|look for)\b/;

const GLOB =
  /\bglob\b|\blist (?:all )?(?:the )?files\b|\bfind (?:all )?(?:the )?files?\b|\bfiles? (?:named|matching|called|ending)\b|\bwhich files\b|\*\*\/|\*\.\w+/;

const LSP =
  /\blsp\b|\b(diagnostics|type[- ]?errors?|compile errors?|go to definition|find references|references|usages|callers?|signature|hover|organi[sz]e imports|format (?:this |the )?file|rename (?:the )?(?:symbol|variable|function|class))\b/;

const LSP_INSTALL = /\binstall\b.*\b(language server|lsp|pyright|rust-analyzer|gopls|tsserver)\b/;

const READ =
  /\b(read|show|open|view|cat|display|print|look at)\b|\bwhat(?:'s| is) in\b|\bcontents? of\b/;

/** Ordered: the first matching rule wins within a clause. */
const RULES: readonly Rule[] = [
  { name: "lsp_install", test: (s) => LSP_INSTALL.test(s), tools: ["lsp_install"] },
  { name: "lsp", test: (s) => LSP.test(s), tools: ["lsp"] },
  {
    name: "design_compare",
    test: keyword(/\bcompare\b.*\b(figma|design)\b|\bdesign[- ]compare\b/),
    tools: ["design_compare"],
  },
  { name: "figma", test: keyword(/\bfigma\b/), tools: ["figma"] },
  { name: "mcp", test: keyword(/\bmcp\b/), tools: ["mcp"] },
  { name: "load_skill", test: keyword(/\bskills?\b/), tools: ["load_skill"] },
  { name: "web_search", test: (s) => WEB_SEARCH.test(s), tools: ["web_search"] },
  {
    name: "browser",
    test: (s) => URL_RE.test(s) || (BROWSER.test(s) && !FILE_REF.test(s)),
    tools: ["browser"],
  },
  { name: "background", test: (s) => LONG_RUNNING.test(s), tools: ["bg", "shell"] },
  { name: "shell_file_ops", test: (s) => SHELL_FILE_OPS.test(s), tools: ["shell", "bg"] },
  {
    name: "append",
    test: (s) => APPEND.test(s) && hasFileContext(s),
    tools: ["append", "edit", "write"],
  },
  { name: "create", test: (s) => CREATE.test(s), tools: ["write"] },
  { name: "edit", test: (s) => EDIT_VERBS.test(s) && hasFileContext(s), tools: ["edit", "write"] },
  { name: "grep", test: (s) => GREP.test(s), tools: ["grep"] },
  { name: "glob", test: (s) => GLOB.test(s), tools: ["glob"] },
  { name: "read", test: (s) => READ.test(s) && hasFileContext(s), tools: ["read"] },
  { name: "shell", test: (s) => SHELL_COMMAND.test(s), tools: ["shell", "bg"] },
];

const CLAUSE_SPLIT = /\s*(?:;|\band then\b|\bthen\b|\bafter that\b|\bafterwards\b)\s*/;

const normalize = (sentence: string): string => sentence.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Recommend the tools that could accomplish `sentence`, best fit first.
 * Returns an empty array when nothing in the sentence maps to a tool.
 * In plan mode, tools that would change the workspace or start a process are
 * left out, so the recommendation never asks for something policy will refuse.
 */
export function recommendTools(
  sentence: string,
  { planMode = false }: RecommendToolsOptions = {},
): RecommendableTool[] {
  const recommended = new Set<RecommendableTool>();
  for (const clause of normalize(sentence).split(CLAUSE_SPLIT)) {
    if (!clause) continue;
    const rule = RULES.find((r) => r.test(clause));
    if (rule) {
      for (const tool of rule.tools) {
        if (!planMode || !PLAN_MODE_BLOCKED.has(tool)) recommended.add(tool);
      }
    }
  }
  return [...recommended];
}
