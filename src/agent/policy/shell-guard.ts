/**
 * Shell-misuse guard.
 *
 * `shell` is for executing programs, but it can also read, write and edit
 * files (`sed -i`, `cat`, `tee`, redirections, `python -c` writing a file).
 * The guard classifies those commands so the model can be pointed at the
 * dedicated tool, and so an `enforce` deployment can refuse the risky form.
 *
 * File-mutating commands are allowed by default: `warn` (the default) adds a
 * hint to the model and runs the command; `off` runs it silently; `enforce`
 * refuses it. Read/search hints follow the same mode.
 *
 * `rm`, `rmdir` and `unlink` are deliberately not mutations here. Deleting a
 * file is always allowed through shell.
 */

import { toolSchemaSummary } from "../../tools/tool-registry";

export type ShellGuardMode = "off" | "warn" | "enforce";

export const parseShellGuardMode = (raw: string | undefined): ShellGuardMode => {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "off" || value === "warn" || value === "enforce") return value;
  return "warn";
};

export type GuardedTool = "read" | "grep" | "glob" | "edit" | "write";

export type ShellGuardHit = {
  /** The tool that should have been used. */
  tool: GuardedTool;
  /** Short human explanation of what the command does. */
  reason: string;
  /** The correct call shape, from the same registry the prompt uses. */
  schema: string;
};

/** True when the hit changes file contents rather than reading them. */
export const isShellMutation = (hit: ShellGuardHit): boolean =>
  hit.tool === "edit" || hit.tool === "write";

const READ_PROGRAMS = new Set(["cat", "head", "tail", "less", "more", "bat", "batcat"]);
const SEARCH_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const FIND_PROGRAMS = new Set(["find", "fd", "fdfind"]);
const BUILD_PROGRAMS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "npx",
  "bun",
  "tsc",
  "eslint",
  "biome",
  "prettier",
  "vite",
  "next",
  "webpack",
  "rollup",
  "cargo",
  "go",
  "pytest",
  "vitest",
  "jest",
  "mocha",
  "make",
]);

/** Replace quoted content with spaces so operators inside strings are ignored. */
const unquoted = (text: string): string => {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      out += " ";
      if (ch === quote && text[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
};

/** Words in a shell segment, minus `sudo` and leading `KEY=value` assignments. */
const commandWords = (segment: string): string[] => {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  while (
    words.length > 0 &&
    (words[0] === "sudo" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? ""))
  ) {
    words.shift();
  }
  return words;
};

const programOf = (segment: string): string => {
  const words = commandWords(segment);
  const first = words[0] ?? "";
  // `command sed -i ...` / `env sed ...`
  if (first === "env" || first === "command" || first === "exec") return words[1] ?? "";
  return first;
};

const hasFileOperand = (words: string[]): boolean =>
  words.slice(1).some((w) => !w.startsWith("-") && w !== "\\");

const writesFileInCode = (segment: string): boolean =>
  /(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|writeTextFile|open\s*\([^)]*['"][wa]\+?['"]|fs\.write|Deno\.write)/.test(
    segment,
  );

/**
 * Inspect one shell command. Returns the first file-mutating hit, otherwise a
 * read/search hit. Harmless forms (`2>&1`, `>/dev/null`, pipes into programs,
 * build/test artifacts) are deliberately not flagged.
 */
export const detectShellMisuse = (command: string): ShellGuardHit | null => {
  if (!command.trim()) return null;

  const segments = command.split(/(\|\||&&|[;|])/);
  let readHit: ShellGuardHit | null = null;
  let previousSeparator = "";

  for (const rawSegment of segments) {
    if (rawSegment === "|" || rawSegment === "||" || rawSegment === "&&" || rawSegment === ";") {
      previousSeparator = rawSegment;
      continue;
    }
    const segment = rawSegment.trim();
    if (!segment) continue;
    const pipedInto = previousSeparator === "|";
    previousSeparator = "";

    const words = commandWords(segment);
    const program = programOf(segment);
    if (!program) continue;

    // `python -c` / `node -e` / `bun -e` that writes files is a file edit.
    if (/(?:^|\s)(?:python3?|node|bun|deno)\s+(?:-c|-e|--eval)\b/.test(segment)) {
      if (writesFileInCode(segment)) {
        return {
          tool: "write",
          reason: "an inline script writes a file",
          schema: toolSchemaSummary("write"),
        };
      }
      continue;
    }

    // Redirections into a real file. /dev/null and fd duplications are fine.
    const withoutFdDup = segment.replace(/\d?>&\d/g, "");
    const scan = unquoted(withoutFdDup);
    const redirect = scan.match(/(?:\d*)>>?\s*([^\s;|&]+)/);
    if (redirect) {
      const target = redirect[1] ?? "";
      const harmless = /^\/dev\/(?:null|stdout|stderr)$/.test(target) || target.startsWith("&");
      if (!harmless && !BUILD_PROGRAMS.has(program)) {
        return {
          tool: "write",
          reason: `redirects output into ${target}`,
          schema: toolSchemaSummary("write"),
        };
      }
    }
    if (/(?:^|[^<])<<-?\s*[A-Za-z_]/i.test(unquoted(segment)) && !BUILD_PROGRAMS.has(program)) {
      return {
        tool: "write",
        reason: "uses a heredoc to feed content",
        schema: toolSchemaSummary("write"),
      };
    }

    if (program === "sed") {
      const manipulates = /\s(?:-[a-zA-Z]*i[a-zA-Z]*|--in-place)\b/.test(segment);
      if (manipulates) {
        return {
          tool: "edit",
          reason: "sed -i edits the file in place",
          schema: toolSchemaSummary("edit"),
        };
      }
      if (/\s-[a-zA-Z]*n[a-zA-Z]*\b/.test(segment) && hasFileOperand(words)) {
        readHit ??= {
          tool: "read",
          reason: "sed -n prints file lines",
          schema: toolSchemaSummary("read"),
        };
      }
      continue;
    }

    if (program === "perl" && /\s-[a-zA-Z]*i[a-zA-Z]*\b/.test(segment)) {
      return {
        tool: "edit",
        reason: "perl -i edits the file in place",
        schema: toolSchemaSummary("edit"),
      };
    }

    if (program === "tee") {
      const targets = words.slice(1).filter((w) => !w.startsWith("-"));
      if (targets.length > 0 && !targets.every((t) => t === "/dev/null")) {
        return {
          tool: "write",
          reason: "tee writes command output into a file",
          schema: toolSchemaSummary("write"),
        };
      }
      continue;
    }

    if (program === "truncate" || (program === "dd" && words.some((w) => w.startsWith("of=")))) {
      return {
        tool: "write",
        reason: `${program} truncates or writes a file`,
        schema: toolSchemaSummary("write"),
      };
    }

    if (READ_PROGRAMS.has(program) && !pipedInto && hasFileOperand(words)) {
      readHit ??= {
        tool: "read",
        reason: `${program} reads a file`,
        schema: toolSchemaSummary("read"),
      };
      continue;
    }

    if (SEARCH_PROGRAMS.has(program) && !pipedInto) {
      readHit ??= {
        tool: "grep",
        reason: `${program} searches files`,
        schema: toolSchemaSummary("grep"),
      };
      continue;
    }

    if (FIND_PROGRAMS.has(program) && !pipedInto) {
      readHit ??= {
        tool: "glob",
        reason: `${program} locates files`,
        schema: toolSchemaSummary("glob"),
      };
    }
  }

  return readHit;
};

/**
 * File-mutating hit only. Used by read-only recon, where shell must not change
 * the workspace; the execution loop allows these commands according to
 * `BASECODE_SHELL_GUARD`.
 */
export const detectShellMutation = (command: string): ShellGuardHit | null => {
  const hit = detectShellMisuse(command);
  return hit && isShellMutation(hit) ? hit : null;
};

export type ShellMutationTarget = {
  /** Path as written in the command; resolve it against the workspace. */
  path: string;
  /** True when the command can create the file, so a missing baseline is valid. */
  mayCreate: boolean;
};

/** Options that introduce an inline expression rather than a file operand. */
const INLINE_EXPRESSION = new Set(["-e", "-E", "--eval", "--expression"]);

/** Drop `-e <script>` pairs so the script is not mistaken for a file. */
const withoutInlineScripts = (words: string[]): string[] => {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    if (INLINE_EXPRESSION.has(word)) {
      i++;
      continue;
    }
    out.push(word);
  }
  return out;
};

const stripWrappingQuotes = (token: string): string => {
  const match = token.match(/^(["'])(.*)\1$/);
  return match ? (match[2] ?? "") : token;
};

/**
 * The files a detected shell mutation is expected to write. This is only used
 * to take per-file diff snapshots (and to notice that a command reported
 * success without changing anything); it never changes what may run.
 *
 * Commands whose targets cannot be known statically (an inline Python/Node
 * script) return an empty list, and the caller falls back to a whole-tree diff.
 */
export const shellMutationTargets = (command: string): ShellMutationTarget[] => {
  const targets = new Map<string, ShellMutationTarget>();
  const add = (raw: string, mayCreate: boolean): void => {
    const path = stripWrappingQuotes(raw.trim());
    if (!path || path.startsWith("&")) return;
    if (/^\/dev\/(?:null|stdout|stderr)$/.test(path)) return;
    // A glob or variable expansion is not one file.
    if (/[$*?[\]{}]/.test(path)) return;
    const existing = targets.get(path);
    if (existing) existing.mayCreate ||= mayCreate;
    else targets.set(path, { path, mayCreate });
  };

  const segments = command.split(/(\|\||&&|[;|])/);
  for (const rawSegment of segments) {
    if (rawSegment === "|" || rawSegment === "||" || rawSegment === "&&" || rawSegment === ";") {
      continue;
    }
    const segment = rawSegment.trim();
    if (!segment) continue;
    const words = commandWords(segment);
    const program = programOf(segment);
    if (!program) continue;

    // Redirection target. Quoted paths keep their spaces; fd dups are skipped.
    const redirect = segment.match(/(?:\d*)>>?\s*("[^"]+"|'[^']+'|[^\s;|&]+)/);
    if (redirect?.[1]) add(redirect[1], true);

    if (program === "sed") {
      if (!/\s(?:-[a-zA-Z]*i[a-zA-Z]*|--in-place)\b/.test(segment)) continue;
      const operands = withoutInlineScripts(words.slice(1)).filter((w) => !w.startsWith("-"));
      // Without -e/-f the first operand is the sed script, not a file.
      const files = words.some((w) => INLINE_EXPRESSION.has(w)) ? operands : operands.slice(1);
      for (const file of files) add(file, false);
      continue;
    }

    if (program === "perl" && /\s-[a-zA-Z]*i[a-zA-Z]*\b/.test(segment)) {
      const operands = withoutInlineScripts(words.slice(1)).filter((w) => !w.startsWith("-"));
      const files = words.some((w) => INLINE_EXPRESSION.has(w)) ? operands : operands.slice(1);
      for (const file of files) add(file, false);
      continue;
    }

    if (program === "tee") {
      for (const target of words.slice(1).filter((w) => !w.startsWith("-"))) add(target, true);
      continue;
    }

    if (program === "truncate") {
      for (const target of words.slice(1).filter((w) => !w.startsWith("-"))) add(target, false);
      continue;
    }

    if (program === "dd") {
      for (const word of words) {
        if (word.startsWith("of=")) add(word.slice(3), true);
      }
    }
  }

  return [...targets.values()];
};

/** Message shown when the guard warns or refuses a shell call. */
export const shellGuardMessage = (hit: ShellGuardHit, mode: "warn" | "enforce"): string => {
  if (mode === "enforce") {
    return (
      `[System] Shell guard: the command was NOT run because ${hit.reason}. ` +
      `Use the ${hit.tool} tool instead: ${hit.schema}. ` +
      `shell is only for running programs, reading files, and deleting files in enforce mode; ` +
      `use the ${hit.tool} tool for writing and editing. ` +
      `Do not retry with redirection, tee, sed -i, a heredoc, or an inline script.`
    );
  }
  return (
    `[System] Shell guard warning: ${hit.reason}. The command will run. ` +
    `Prefer the ${hit.tool} tool for tracked edits: ${hit.schema}.`
  );
};
