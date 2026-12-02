/**
 * Per-file snapshots for shell commands that write to disk.
 *
 * `write` / `edit` / `append` know their target file, so the loop snapshots
 * exactly that file. A shell mutation (`sed -i`, `tee`, a redirect, …) does not
 * name a single target in the tool call, so this module parses the command
 * (see `shellMutationTargets`) and snapshots each file it can identify.
 *
 * When the command's targets cannot be known statically (an inline script),
 * it falls back to the whole-tree snapshot. That path is slower, so it is only
 * taken for the rare command that is already classified as a mutation but has
 * no parseable target.
 */

import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { shellMutationTargets } from "../agent/policy/shell-guard";
import {
  diffFileSince,
  type FileDiff,
  type FileSnapshot,
  getDiffSince,
  takeFileSnapshot,
  takeSnapshot,
} from "../components/DiffView";

export type ShellSnapshot = {
  /** One pre-write snapshot per file the command is expected to touch. */
  files: FileSnapshot[];
  /** Git tree baseline, so renames, deletions and inline scripts are seen. */
  tree: string | null;
  /** Workspace the command runs in; the tree baseline is diffed from here. */
  cwd: string;
};

/** Workspace-relative when the path is inside it, absolute otherwise. */
const displayPath = (cwd: string, path: string): string => {
  const abs = resolve(cwd, path);
  const rel = relative(cwd, abs);
  return rel.startsWith("..") ? abs : rel || path;
};

/**
 * Capture the files a mutating shell command may write, before it runs.
 * Never throws: a missing file is a valid "created by this command" baseline.
 */
export const takeShellSnapshot = (command: string, cwd: string): ShellSnapshot => {
  // Git sees every form of mutation: rm, mv, redirects, inline scripts, git
  // checkout, and files the parser below cannot name.
  const tree = takeSnapshot(cwd);
  const targets = shellMutationTargets(command);
  const files: FileSnapshot[] = [];
  for (const target of targets) {
    const abs = resolve(cwd, target.path);
    // sed/perl/truncate cannot create their operand. A missing one is a parse
    // artifact (usually the sed/perl script), not a file this command edits.
    if (!target.mayCreate && !existsSync(abs)) continue;
    files.push(takeFileSnapshot(abs, displayPath(cwd, target.path)));
  }
  return { files, tree, cwd };
};

/**
 * Diffs for every file the shell command actually changed. The git tree is the
 * source of truth; per-file snapshots cover ignored files that git does not
 * track. Never throws.
 */
export const diffShellSince = (snap: ShellSnapshot): FileDiff[] => {
  const fromTree = snap.tree ? getDiffSince(snap.tree, Infinity, snap.cwd) : [];
  const seen = new Set(fromTree.map((diff) => diff.path));
  const fromFiles = snap.files
    .map((file) => diffFileSince(file))
    .filter((diff): diff is FileDiff => diff !== null && !seen.has(diff.path));
  return [...fromTree, ...fromFiles];
};
