import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { useState } from "react";

export type Row = {
  kind: "add" | "del" | "ctx" | "gap";
  no?: number;
  text: string;
};

export type FileDiff = {
  path: string;
  status: "modified" | "added" | "deleted";
  binary: boolean;
  rows: Row[];
  added: number;
  removed: number;
};
const COLORS = {
  // line backgrounds (low-saturation tint across the whole row)
  addBg: "#20303b",
  delBg: "#37222c",

  // +/- sign colors
  addSign: "#6fcf97",
  delSign: "#eb5757",

  // your originals
  dim: "#8b8f98",
  dot: "#6fcf97",
};
// ---------- git ----------

// Run git from the repo root so all paths are root-relative
const root = (() => {
  const r = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return r.exitCode === 0 ? r.stdout.toString().trim() : process.cwd();
})();

const git = (args: string[], env?: Record<string, string>, cwd: string = root) => {
  const r = Bun.spawnSync(["git", "-c", "core.quotepath=false", ...args], {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    stdin: "ignore", // OpenTUI owns the terminal; don't let git touch it
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: r.exitCode,
    out: r.stdout.toString().replace(/\r\n/g, "\n"),
    err: r.stderr.toString().trim(),
  };
};

/** Resolve the repo root for a workspace directory, falling back to itself. */
const repoRootFor = (cwd?: string): string => {
  if (!cwd || cwd === root) return root;
  const r = git(["rev-parse", "--show-toplevel"], undefined, cwd);
  return r.code === 0 ? r.out.trim() : cwd;
};

const modifiedAt = (path: string, repoRoot: string = root): number => {
  try {
    return statSync(join(repoRoot, path)).mtimeMs;
  } catch {
    // Deleted file: its parent directory's mtime changes when it's removed
    try {
      return statSync(join(repoRoot, dirname(path))).mtimeMs;
    } catch {
      return 0;
    }
  }
};

// ---------- parsing ----------

const parseDiff = (raw: string): FileDiff[] => {
  const files: FileDiff[] = [];
  let file: FileDiff | null = null;
  let inHunk = false;
  let oldNo = 0;
  let newNo = 0;

  for (const line of raw.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = {
        path: line.match(/ b\/(.+)$/)?.[1] ?? "unknown",
        status: "modified",
        binary: false,
        rows: [],
        added: 0,
        removed: 0,
      };
      files.push(file);
      inHunk = false;
      continue;
    }
    if (!file) continue;

    if (line.startsWith("@@")) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (!m) continue;
      if (inHunk) file.rows.push({ kind: "gap", text: "" });
      oldNo = Number(m[1]);
      newNo = Number(m[2]);
      inHunk = true;
      continue;
    }

    if (!inHunk) {
      if (line.startsWith("new file mode")) file.status = "added";
      else if (line.startsWith("deleted file mode")) file.status = "deleted";
      else if (line.startsWith("Binary files")) file.binary = true;
      continue;
    }

    if (line.startsWith("+")) {
      file.rows.push({ kind: "add", no: newNo++, text: line.slice(1) });
      file.added++;
    } else if (line.startsWith("-")) {
      file.rows.push({ kind: "del", no: oldNo++, text: line.slice(1) });
      file.removed++;
    } else if (line.startsWith(" ")) {
      file.rows.push({ kind: "ctx", no: newNo, text: line.slice(1) });
      oldNo++;
      newNo++;
    }
    // "\ No newline at end of file" and trailing blanks are skipped
  }

  return files;
};

// ---------- snapshots ----------

// A throwaway index lets us snapshot the whole working tree (tracked and
// untracked, respecting .gitignore) without touching the user's real index.
const SNAP_INDEX = join(tmpdir(), `diffview-index-${process.pid}`);

process.on("exit", () => {
  try {
    rmSync(SNAP_INDEX, { force: true });
  } catch {
    // best effort
  }
});

/**
 * Snapshot the current working tree and return its tree hash, or null on failure.
 * Call this right BEFORE an edit happens, then pass the result to getDiffSince().
 */
export const takeSnapshot = (cwd?: string): string | null => {
  try {
    const repoRoot = repoRootFor(cwd);
    const env = { GIT_INDEX_FILE: SNAP_INDEX };
    // Reset the throwaway index for this repo. A repo with no commits has no
    // HEAD, so the index starts empty instead of retaining another repo's tree.
    if (git(["rev-parse", "--verify", "HEAD"], undefined, repoRoot).code === 0) {
      git(["read-tree", "HEAD"], env, repoRoot);
    } else {
      git(["read-tree", "--empty"], env, repoRoot);
    }
    if (git(["add", "-A", "--", "."], env, repoRoot).code !== 0) return null;
    const w = git(["write-tree"], env, repoRoot);
    return w.code === 0 ? w.out.trim() : null;
  } catch {
    return null;
  }
};

// ---------- data ----------

/**
 * Returns every file that changed since `before` (a hash from takeSnapshot()),
 * so repeated edits to the same file, or to other files earlier, never leak in.
 * Files are ordered most recently modified first.
 * Never throws.
 *
 * @param before snapshot taken right before the edit
 * @param limit  optional cap on how many files to return (default: all of them)
 */
export const getDiffSince = (before: string | null, limit = Infinity, cwd?: string): FileDiff[] => {
  const repoRoot = repoRootFor(cwd);
  return diffTrees(before, takeSnapshot(cwd), limit, repoRoot);
};

const diffTrees = (
  before: string | null,
  after: string | null,
  limit: number,
  repoRoot: string = root,
): FileDiff[] => {
  try {
    if (!before || !after || after === before) return [];

    const r = git(
      ["diff", "--no-color", "--no-renames", "--unified=3", before, after],
      undefined,
      repoRoot,
    );
    if (r.code !== 0) return [];

    return parseDiff(r.out)
      .map((file) => ({ file, at: modifiedAt(file.path, repoRoot) }))
      .sort((a, b) => b.at - a.at)
      .slice(0, limit) // slice(0, Infinity) keeps everything
      .map((x) => x.file);
  } catch {
    return [];
  }
};

// ---------- per-file snapshots ----------
//
// The inline transcript only ever needs the diff for the one file a write/edit/
// append touched. Snapshotting the whole working tree with `git add -A` twice
// per mutation was both slow (seconds to minutes on a large repo) and fragile:
// it returned nothing outside a git repo, for ignored files, or when the index
// was unavailable. A single-file in-memory snapshot is O(file) and always works.

/** Hard caps so a huge or generated file cannot stall a turn. */
const MAX_DIFF_BYTES = 1_000_000;
const MAX_DIFF_LINES = 5_000;
/** Above this many LCS cells, fall back to a coarse (delete-all/add-all) diff. */
const MAX_LCS_CELLS = 4_000_000;
/** Unified-diff context lines kept around each change. */
const DIFF_CONTEXT = 3;

export type FileSnapshot = {
  /** Workspace-relative path shown in the transcript. */
  path: string;
  /** Absolute path re-read after the mutation. */
  filePath: string;
  /** Contents before the mutation, or null when the file did not exist. */
  text: string | null;
  /** The file existed but was too large or not valid UTF-8. */
  binary: boolean;
};

type SnapshotRead = { text: string | null; binary: boolean; exists: boolean };

const readSnapshot = (filePath: string): SnapshotRead => {
  try {
    const buf = readFileSync(filePath);
    if (buf.length > MAX_DIFF_BYTES || buf.includes(0)) {
      return { text: null, binary: true, exists: true };
    }
    const text = buf.toString("utf8");
    // A replacement character means the bytes were not valid UTF-8.
    if (text.includes("\uFFFD")) return { text: null, binary: true, exists: true };
    return { text, binary: false, exists: true };
  } catch {
    // A missing file is an empty baseline, not a binary one.
    return { text: null, binary: false, exists: false };
  }
};

/** Capture a file's contents right before a mutating tool runs. Never throws. */
export const takeFileSnapshot = (filePath: string, displayPath: string): FileSnapshot => {
  const read = readSnapshot(filePath);
  return { path: displayPath, filePath, text: read.text, binary: read.binary };
};

export type RestoreResult =
  | { status: "restored"; path: string }
  | { status: "deleted"; path: string }
  | { status: "skipped"; path: string; reason: string };

/**
 * Put a file back to the state captured by takeFileSnapshot().
 *
 * A snapshot with `text: null` means the file did not exist before the
 * mutation, so restoring it removes the file again. Binary or oversized files
 * have no text baseline and are reported as skipped rather than silently
 * mangled. Never throws.
 */
export const restoreFileSnapshot = (snap: FileSnapshot): RestoreResult => {
  if (snap.binary) {
    return {
      status: "skipped",
      path: snap.path,
      reason: "binary or oversized file has no text snapshot",
    };
  }
  try {
    if (snap.text === null) {
      rmSync(snap.filePath, { force: true });
      return { status: "deleted", path: snap.path };
    }
    mkdirSync(dirname(snap.filePath), { recursive: true });
    writeFileSync(snap.filePath, snap.text, "utf8");
    return { status: "restored", path: snap.path };
  } catch (e) {
    return {
      status: "skipped",
      path: snap.path,
      reason: e instanceof Error ? e.message : String(e),
    };
  }
};

const splitLines = (text: string): string[] => {
  const normalized = text.replace(/\r\n/g, "\n");
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (body === "") return [];
  const lines = body.split("\n");
  return lines.length > MAX_DIFF_LINES ? lines.slice(0, MAX_DIFF_LINES) : lines;
};

type LineOp = { kind: "ctx" | "add" | "del"; text: string };

/**
 * Line-level LCS diff. Small edits (the common case) are exact; a rewrite too
 * large to diff in memory degrades to "everything removed, everything added".
 */
const lineOps = (before: string[], after: string[]): LineOp[] => {
  const n = before.length;
  const m = after.length;
  if (n === 0) return after.map((text) => ({ kind: "add" as const, text }));
  if (m === 0) return before.map((text) => ({ kind: "del" as const, text }));

  if (n * m > MAX_LCS_CELLS) {
    return [
      ...before.map((text) => ({ kind: "del" as const, text })),
      ...after.map((text) => ({ kind: "add" as const, text })),
    ];
  }

  // Trim the common prefix/suffix first; typical edits leave a tiny middle.
  let start = 0;
  while (start < n && start < m && before[start] === after[start]) start++;
  let endB = n;
  let endA = m;
  while (endB > start && endA > start && before[endB - 1] === after[endA - 1]) {
    endB--;
    endA--;
  }

  const ops: LineOp[] = [];
  for (let i = 0; i < start; i++) ops.push({ kind: "ctx", text: before[i] as string });

  const a = before.slice(start, endB);
  const b = after.slice(start, endA);
  const width = b.length + 1;
  const dp = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * width + j] =
        a[i] === b[j]
          ? (dp[(i + 1) * width + j + 1] as number) + 1
          : Math.max(dp[(i + 1) * width + j] as number, dp[i * width + j + 1] as number);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: "ctx", text: a[i] as string });
      i++;
      j++;
    } else if ((dp[(i + 1) * width + j] as number) >= (dp[i * width + j + 1] as number)) {
      ops.push({ kind: "del", text: a[i] as string });
      i++;
    } else {
      ops.push({ kind: "add", text: b[j] as string });
      j++;
    }
  }
  while (i < a.length) ops.push({ kind: "del", text: a[i++] as string });
  while (j < b.length) ops.push({ kind: "add", text: b[j++] as string });

  for (let k = endB; k < n; k++) ops.push({ kind: "ctx", text: before[k] as string });
  return ops;
};

const rowsFromOps = (ops: LineOp[]): Row[] => {
  const rows: Row[] = [];
  let oldNo = 1;
  let newNo = 1;
  for (const op of ops) {
    if (op.kind === "ctx") {
      rows.push({ kind: "ctx", no: newNo, text: op.text });
      oldNo++;
      newNo++;
    } else if (op.kind === "add") {
      rows.push({ kind: "add", no: newNo, text: op.text });
      newNo++;
    } else {
      rows.push({ kind: "del", no: oldNo, text: op.text });
      oldNo++;
    }
  }
  return rows;
};

/** Keep a few context lines around each change; collapse the rest into a gap. */
const collapseContext = (rows: Row[]): Row[] => {
  const keep = new Uint8Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]?.kind === "ctx") continue;
    const from = Math.max(0, i - DIFF_CONTEXT);
    const to = Math.min(rows.length - 1, i + DIFF_CONTEXT);
    for (let k = from; k <= to; k++) keep[k] = 1;
  }

  const out: Row[] = [];
  let inGap = false;
  for (let i = 0; i < rows.length; i++) {
    if (keep[i]) {
      out.push(rows[i] as Row);
      inGap = false;
    } else if (!inGap) {
      out.push({ kind: "gap", text: "" });
      inGap = true;
    }
  }
  return out;
};

/** Build a FileDiff from two text blobs. Returns null when nothing changed. */
export const diffTexts = (
  path: string,
  before: string | null | undefined,
  after: string | null | undefined,
): FileDiff | null => {
  const oldText = before ?? "";
  const newText = after ?? "";
  if (oldText === newText && before != null && after != null) return null;
  if (before == null && after == null) return null;

  const status: FileDiff["status"] =
    before == null ? "added" : after == null ? "deleted" : "modified";
  if (before == null && newText === "") return null;
  if (after == null && oldText === "") return null;

  const rows = collapseContext(rowsFromOps(lineOps(splitLines(oldText), splitLines(newText))));
  const added = rows.reduce((count, row) => (row.kind === "add" ? count + 1 : count), 0);
  const removed = rows.reduce((count, row) => (row.kind === "del" ? count + 1 : count), 0);
  if (added === 0 && removed === 0) return null;

  return { path, status, binary: false, rows, added, removed };
};

/**
 * Diff the file against the snapshot taken before the mutation. Returns null
 * when nothing changed, so the caller stays quiet.
 */
export const diffFileSince = (snap: FileSnapshot): FileDiff | null => {
  const now = readSnapshot(snap.filePath);

  if (snap.binary || now.binary) {
    const status = !now.exists
      ? "deleted"
      : snap.text === null && !snap.binary
        ? "added"
        : "modified";
    return { path: snap.path, status, binary: true, rows: [], added: 0, removed: 0 };
  }

  const before = snap.text ?? "";
  const after = now.text ?? "";
  if (before === after) return null;

  const status = snap.text === null ? "added" : now.text === null ? "deleted" : "modified";
  const rows = collapseContext(rowsFromOps(lineOps(splitLines(before), splitLines(after))));
  const added = rows.reduce((count, row) => (row.kind === "add" ? count + 1 : count), 0);
  const removed = rows.reduce((count, row) => (row.kind === "del" ? count + 1 : count), 0);

  return { path: snap.path, status, binary: false, rows, added, removed };
};

// ---------- backward-compatible wrapper ----------

// Baseline is lazy: taking a whole-tree snapshot at module load added a `git
// add -A` to every TUI start for an API nothing in the app calls.
let baseline: string | null | undefined;

/**
 * Drop-in replacement for the old API: returns every file changed since the PREVIOUS
 * call (or since startup, for the first call). Call it once per tool completion.
 * If you call it from a render or a poll, the second call returns [] because the
 * baseline has already moved. For that case, use takeSnapshot()/getDiffSince().
 *
 * `limit` is optional and defaults to all files. The second argument is accepted
 * and ignored so old call sites still compile.
 */
export const getUncommittedDiff = (limit = Infinity, _since?: number): FileDiff[] => {
  if (baseline === undefined) baseline = takeSnapshot();
  const after = takeSnapshot();
  const files = diffTrees(baseline ?? null, after, limit);
  if (after) baseline = after;
  return files;
};

// ---------- view ----------

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export const describe = (f: FileDiff) => {
  const verb = { added: "Created", deleted: "Deleted", modified: "Updated" }[f.status];
  if (f.binary) return `${verb} ${f.path} (binary file)`;
  const parts: string[] = [];
  if (f.added) parts.push(plural(f.added, "addition"));
  if (f.removed) parts.push(plural(f.removed, "removal"));
  return `${verb} ${f.path} with ${parts.join(" and ")}`;
};

export const InlineDiff = ({ file, maxRows = 12 }: { file: FileDiff; maxRows?: number }) => {
  const [expanded, setExpanded] = useState(false);
  const numWidth = file.rows.reduce((w, r) => Math.max(w, String(r.no ?? "").length), 2);
  const shown = expanded ? file.rows : file.rows.slice(0, maxRows);
  const hidden = file.rows.length - shown.length;
  // The whole diff is a click target: click the body to expand, click again
  // (body or footer) to collapse.
  const toggle = () => setExpanded((value) => !value);
  const canToggle = hidden > 0 || expanded;

  return (
    <box flexDirection="column" paddingLeft={4}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithMouseEvents: OpenTUI renderables expose terminal mouse events, not DOM roles. */}
      <box flexDirection="column" onMouseUp={toggle}>
        {shown.map((r, i) => {
          if (r.kind === "gap") {
            return (
              <text key={i} fg={COLORS.dim}>
                {"…".padStart(numWidth)}
              </text>
            );
          }
          const sign = r.kind === "add" ? "+" : r.kind === "del" ? "-" : " ";
          const signFg =
            r.kind === "add" ? COLORS.addSign : r.kind === "del" ? COLORS.delSign : COLORS.dim;
          return (
            <box
              key={i}
              backgroundColor={
                r.kind === "add" ? COLORS.addBg : r.kind === "del" ? COLORS.delBg : undefined
              }
            >
              <text fg={r.kind === "ctx" ? COLORS.dim : undefined}>
                {`${String(r.no).padStart(numWidth)} `}
                <span fg={signFg}>{sign}</span>
                {` ${r.text.replace(/\t/g, "  ")}`}
              </text>
            </box>
          );
        })}
      </box>
      {canToggle && (
        // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithMouseEvents: OpenTUI renderables expose terminal mouse events, not DOM roles.
        <box flexDirection="row" gap={1} onMouseUp={toggle}>
          <text fg={COLORS.dim}>{expanded ? "▾" : "▸"}</text>
          <text fg={COLORS.dim}>
            {expanded ? "click to collapse" : `${hidden} more lines — click to expand`}
          </text>
        </box>
      )}
    </box>
  );
};
