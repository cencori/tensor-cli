/**
 * Read ledger — per-session proof that the agent actually read a file.
 *
 * The ledger lives on the orchestrator, not in the conversation, so compaction
 * cannot erase it. A `read` records the normalized absolute path, the line
 * range that reached the model, the file's total line count, a content hash,
 * a timestamp and whether the output was truncated.
 *
 * "Fully read" means the recorded ranges cover the whole file *and* the output
 * was not truncated. Editing an existing file requires a full, fresh entry:
 * a missing entry, a changed hash (stale) or an entry invalidated by compaction
 * (out of context) is rejected in enforce mode.
 */

import { createHash } from "node:crypto";
import { resolve } from "node:path";

export type ReadIntegrityMode = "off" | "warn" | "enforce";

export type ReadRange = { start: number; end: number };

export type ReadLedgerEntry = {
  path: string;
  ranges: ReadRange[];
  totalLines: number;
  hash: string;
  timestamp: number;
  truncated: boolean;
  /** Compaction moved this read out of the live context; a re-read clears it. */
  outOfContext: boolean;
};

export type ReadRecord = {
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  hash: string;
  truncated: boolean;
  timestamp?: number;
};

export type MutationStatus =
  | "ok"
  | "new-file"
  | "missing"
  | "partial"
  | "stale"
  | "out-of-context"
  | "off";

export type MutationCheck = {
  /** True when the mutation may proceed. Warn mode allows but sets `warning`. */
  allowed: boolean;
  status: MutationStatus;
  warning: boolean;
  reason: string;
};

export const DEFAULT_READ_INTEGRITY_MODE: ReadIntegrityMode = "enforce";

export function parseReadIntegrityMode(value: string | undefined): ReadIntegrityMode {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "off" || v === "warn" || v === "enforce") return v;
  return DEFAULT_READ_INTEGRITY_MODE;
}

export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Normalize to one canonical key so `./a.ts`, `a.ts` and `/abs/a.ts` agree. */
export function normalizeLedgerPath(filePath: string): string {
  return resolve(filePath);
}

function mergeRanges(ranges: ReadRange[]): ReadRange[] {
  const sorted = ranges
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end >= r.start)
    .sort((a, b) => a.start - b.start);
  const out: ReadRange[] = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last && range.start <= last.end + 1) {
      last.end = Math.max(last.end, range.end);
    } else {
      out.push({ start: range.start, end: range.end });
    }
  }
  return out;
}

function rangesCoverFile(ranges: ReadRange[], totalLines: number): boolean {
  if (totalLines <= 0) return ranges.length > 0;
  const merged = mergeRanges(ranges);
  const only = merged[0];
  return merged.length === 1 && !!only && only.start <= 1 && only.end >= totalLines;
}

/**
 * Header shown above every built-in `read` body. It makes the range explicit
 * instead of leaving the model to infer how much of the file it saw.
 */
export function formatReadRange(
  displayPath: string,
  startLine: number,
  endLine: number,
  totalLines: number,
  truncated: boolean,
): string {
  const total = totalLines <= 0 ? 0 : totalLines;
  return `[${displayPath}: lines ${startLine}-${endLine} of ${total}${truncated ? ", truncated" : ""}]`;
}

export class ReadLedger {
  private readonly entries = new Map<string, ReadLedgerEntry>();

  constructor(public readonly mode: ReadIntegrityMode = DEFAULT_READ_INTEGRITY_MODE) {}

  /** Record one successful read (or one range of a multi-read file). */
  recordRead(input: ReadRecord): ReadLedgerEntry {
    const path = normalizeLedgerPath(input.path);
    const existing = this.entries.get(path);
    const sameContent = existing?.hash === input.hash;
    const ranges = mergeRanges([
      ...(sameContent ? existing.ranges : []),
      { start: input.startLine, end: input.endLine },
    ]);
    const entry: ReadLedgerEntry = {
      path,
      ranges,
      totalLines: input.totalLines,
      hash: input.hash,
      timestamp: input.timestamp ?? Date.now(),
      // Truncation only clears when a later untruncated read covers the file.
      truncated: sameContent ? existing.truncated && input.truncated : input.truncated,
      outOfContext: false,
    };
    if (rangesCoverFile(ranges, entry.totalLines)) entry.truncated = input.truncated;
    this.entries.set(path, entry);
    return entry;
  }

  entry(filePath: string): ReadLedgerEntry | undefined {
    return this.entries.get(normalizeLedgerPath(filePath));
  }

  isFullyRead(filePath: string): boolean {
    return this.isFreshRead(filePath);
  }

  /**
   * True when a full read is recorded *and* still usable for an edit. Passing
   * `currentHash` also rejects an entry whose bytes changed since it was read,
   * so callers can decide whether a re-read is actually necessary instead of
   * blocking the agent on a stale record.
   */
  isFreshRead(filePath: string, currentHash?: string | null): boolean {
    const entry = this.entry(filePath);
    if (
      !entry ||
      entry.outOfContext ||
      entry.truncated ||
      !rangesCoverFile(entry.ranges, entry.totalLines)
    ) {
      return false;
    }
    return !currentHash || entry.hash === currentHash;
  }

  /** Drop a path after a mutation changed its bytes. */
  invalidate(filePath: string): void {
    this.entries.delete(normalizeLedgerPath(filePath));
  }

  /** Compaction: everything currently known left the live context. */
  markAllOutOfContext(): string[] {
    const paths: string[] = [];
    for (const entry of this.entries.values()) {
      entry.outOfContext = true;
      paths.push(entry.path);
    }
    return paths;
  }

  /** Files whose contents are still represented in the live context. */
  inContextPaths(): string[] {
    return [...this.entries.values()].filter((e) => !e.outOfContext).map((e) => e.path);
  }

  /**
   * True when `filePath` has an entry that is still in context. Message claims
   * usually carry workspace-relative paths, so match on the suffix too.
   */
  hasPath(filePath: string): boolean {
    const norm = normalizeLedgerPath(filePath);
    const rel = filePath.replace(/^\.\//, "");
    for (const entry of this.entries.values()) {
      if (entry.path === norm || entry.path === rel || entry.path.endsWith(`/${rel}`)) {
        return !entry.outOfContext;
      }
    }
    return false;
  }

  /**
   * Compaction: invalidate every entry whose contents left the live context.
   * `keep` accepts absolute or workspace-relative paths. Returns how many
   * entries were newly invalidated.
   */
  markOutOfContextExcept(keep: Iterable<string>): number {
    const raw = [...keep];
    const absolute = new Set(raw.map(normalizeLedgerPath));
    let changed = 0;
    for (const entry of this.entries.values()) {
      const kept =
        absolute.has(entry.path) ||
        raw.some((p) => {
          const rel = p.replace(/^\.\//, "");
          return entry.path === rel || entry.path.endsWith(`/${rel}`);
        });
      if (kept) continue;
      if (!entry.outOfContext) changed++;
      entry.outOfContext = true;
    }
    return changed;
  }

  /**
   * Decide whether an edit/write/append to `filePath` may proceed.
   * `currentHash` is the file's hash right now (omit for a new file).
   */
  checkMutation(a: {
    path: string;
    exists: boolean;
    currentHash?: string | null;
    tool?: string;
  }): MutationCheck {
    if (!a.exists) {
      return { allowed: true, status: "new-file", warning: false, reason: "" };
    }
    if (this.mode === "off") {
      return { allowed: true, status: "off", warning: false, reason: "" };
    }

    const entry = this.entry(a.path);
    const label = a.tool ? `${a.tool} on ${a.path}` : a.path;
    let status: MutationStatus = "ok";
    let reason = "";
    if (!entry) {
      status = "missing";
      reason = `${label} is blocked: this file was not read in this session. Read it first.`;
    } else if (entry.outOfContext) {
      status = "out-of-context";
      reason = `${label} is blocked: the previous read is no longer in context (compaction). Read the file again before editing it.`;
    } else if (a.currentHash && entry.hash !== a.currentHash) {
      status = "stale";
      reason = `${label} is blocked: the file changed since it was read. Read it again before editing it.`;
    } else if (entry.truncated || !rangesCoverFile(entry.ranges, entry.totalLines)) {
      status = "partial";
      reason = `${label} is blocked: only part of the file was read (or the output was truncated). Read the whole file before editing it.`;
    }

    if (status === "ok") return { allowed: true, status, warning: false, reason: "" };
    const warning = this.mode === "warn";
    return { allowed: warning, status, warning, reason };
  }

  /** One-line, model-facing summary of files still in context. */
  summary(): string {
    const paths = this.inContextPaths();
    if (paths.length === 0) return "Read ledger: no files are currently in context.";
    return `Read ledger — files currently in context: ${paths.join(", ")}.`;
  }

  reset(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
