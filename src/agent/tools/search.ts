/**
 * First-class workspace search tools.
 *
 * `grep` and `glob` give the agent a way to inspect the tree without shell
 * access (notably in plan mode). Both are bounded: they skip vendored and
 * generated directories by default, cap the number of files and matches, and
 * never read files above a size limit or binary files.
 */

import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { errorMessage } from "../../tools/harness-core";

const DEFAULT_MAX_MATCHES = 200;
const DEFAULT_MAX_FILES = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 300;

/** Directories that almost never contain useful results and can be huge. */
const IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "vendor",
]);

export type SearchLimits = {
  maxMatches?: number;
  /** Maximum number of files inspected by grep. */
  maxFiles?: number;
};

const withinRoot = (root: string, target: string): string | null => {
  const rel = relative(root, target);
  if (rel === "") return ".";
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel;
};

const ignoredPath = (relPath: string): boolean =>
  relPath.split(/[\\/]/).some((segment) => IGNORED_DIRS.has(segment));

type WalkBudget = { remaining: number };

async function* walkFiles(
  root: string,
  relPath: string,
  budget: WalkBudget,
  includeIgnored: boolean,
): AsyncGenerator<string> {
  if (budget.remaining <= 0) return;

  let entries: Dirent[];
  try {
    entries = await readdir(join(root, relPath), { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (budget.remaining <= 0) return;
    const child = relPath === "." ? entry.name : join(relPath, entry.name);
    if (entry.isDirectory()) {
      if (!includeIgnored && IGNORED_DIRS.has(entry.name)) continue;
      yield* walkFiles(root, child, budget, includeIgnored);
      continue;
    }
    if (entry.isFile()) {
      budget.remaining--;
      yield child;
    }
  }
}

const parsePattern = (pattern: string): RegExp => {
  // Accept both `foo` and `/foo/i`, like ripgrep's `--regexp` and common editors.
  const literal = /^\/(.*)\/([a-z]*)$/s.exec(pattern);
  const source = literal?.[1] ?? pattern;
  const flags = (literal?.[2] ?? "").replace(/[gy]/g, "");
  return new RegExp(source, flags);
};

/** Find lines matching a pattern, returning `path:line: text` records. */
export async function grepWorkspace(
  root: string,
  pattern: string,
  scope = ".",
  limits: SearchLimits = {},
): Promise<string> {
  const needle = pattern.trim();
  if (!needle) return "Failed to grep: the pattern is empty.";

  let re: RegExp;
  try {
    re = parsePattern(needle);
  } catch (e: unknown) {
    return `Failed to grep: invalid regular expression "${needle}" (${errorMessage(e)}).`;
  }

  const rootAbs = resolve(root);
  const scopeAbs = resolve(rootAbs, scope || ".");
  const relScope = withinRoot(rootAbs, scopeAbs);
  if (relScope === null) return `Failed to grep: "${scope}" is outside the workspace.`;

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(scopeAbs);
  } catch {
    return `Failed to grep: "${scope}" does not exist.`;
  }

  const maxMatches = limits.maxMatches ?? DEFAULT_MAX_MATCHES;
  const maxFiles = limits.maxFiles ?? DEFAULT_MAX_FILES;
  const includeIgnored = ignoredPath(relScope);
  const files: string[] = [];

  if (info.isFile()) {
    files.push(relScope);
  } else {
    const budget: WalkBudget = { remaining: maxFiles };
    for await (const file of walkFiles(rootAbs, relScope, budget, includeIgnored)) {
      files.push(file);
    }
  }

  const matches: string[] = [];
  let scanned = 0;
  let skippedLarge = 0;
  let truncated = false;

  for (const file of files) {
    let size = 0;
    try {
      size = (await stat(join(rootAbs, file))).size;
    } catch {
      continue;
    }
    if (size > MAX_FILE_BYTES) {
      skippedLarge++;
      continue;
    }

    let body = "";
    try {
      body = await readFile(join(rootAbs, file), "utf8");
    } catch {
      continue;
    }
    if (body.includes("\u0000")) continue; // binary
    scanned++;

    const lines = body.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (!re.test(line)) continue;
      const text = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
      matches.push(`${file}:${i + 1}: ${text}`);
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }

  if (matches.length === 0) {
    const notes = skippedLarge > 0 ? ` (${skippedLarge} large file(s) skipped)` : "";
    return `No matches for ${needle} in ${relScope}${notes}.`;
  }

  const notes: string[] = [];
  if (truncated) notes.push(`stopped at ${maxMatches} matches`);
  if (files.length >= maxFiles) notes.push(`stopped at ${maxFiles} files`);
  if (skippedLarge > 0) notes.push(`${skippedLarge} large file(s) skipped`);
  notes.push(`${scanned} file(s) searched`);
  return `${matches.join("\n")}\n\n[grep: ${notes.join(", ")}]`;
}

/** Find files matching a glob pattern, returning workspace-relative paths. */
export async function globWorkspace(
  root: string,
  pattern: string,
  scope = ".",
  limits: SearchLimits = {},
): Promise<string> {
  const glob = pattern.trim();
  if (!glob) return "Failed to glob: the pattern is empty.";
  if (isAbsolute(glob)) return `Failed to glob: "${glob}" must be relative to the workspace.`;
  if (glob.split(/[\\/]/).includes("..")) {
    return `Failed to glob: "${glob}" must not walk outside the workspace.`;
  }

  const rootAbs = resolve(root);
  const scopeAbs = resolve(rootAbs, scope || ".");
  const relScope = withinRoot(rootAbs, scopeAbs);
  if (relScope === null) return `Failed to glob: "${scope}" is outside the workspace.`;

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(scopeAbs);
  } catch {
    return `Failed to glob: "${scope}" does not exist.`;
  }
  if (!info.isDirectory()) {
    return `Failed to glob: "${scope}" is a file; glob searches directories.`;
  }

  const maxMatches = limits.maxMatches ?? DEFAULT_MAX_MATCHES;
  const includeIgnored = ignoredPath(relScope) || [...IGNORED_DIRS].some((d) => glob.includes(d));

  const found: string[] = [];
  try {
    const matcher = new Bun.Glob(glob);
    for await (const entry of matcher.scan({ cwd: scopeAbs, onlyFiles: true })) {
      const normalized = entry.replace(/\\/g, "/");
      if (!includeIgnored && ignoredPath(normalized)) continue;
      found.push(relScope === "." ? normalized : `${relScope.replace(/\\/g, "/")}/${normalized}`);
      if (found.length >= maxMatches) break;
    }
  } catch (e: unknown) {
    return `Failed to glob: ${errorMessage(e)}.`;
  }

  if (found.length === 0) return `No files match "${glob}" under ${relScope}.`;
  found.sort();

  const capNote = found.length >= maxMatches ? `\n\n[glob: stopped at ${maxMatches} files]` : "";
  return `${found.join("\n")}${capNote}`;
}
