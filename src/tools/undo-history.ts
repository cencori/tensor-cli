import {
  type FileSnapshot,
  type RestoreResult,
  restoreFileSnapshot,
  takeFileSnapshot,
} from "../components/DiffView";

export type UndoFileIssue = {
  path: string;
  reason: string;
};

export type UndoOutcome = {
  ok: boolean;
  /** Why the operation was refused, when `ok` is false. */
  reason?: string;
  /** Workspace-relative paths that were restored or deleted. */
  restored: string[];
  /** Files that could not be restored, with the reason. */
  skipped: UndoFileIssue[];
};

type UndoGroup = {
  /** Stable per user message, so a retry adds to the same group. */
  key: number;
  /** First snapshot of each file touched by the turn. */
  snapshots: FileSnapshot[];
  bytes: number;
};

type RedoEntry = {
  before: FileSnapshot;
  after: FileSnapshot;
};

type RedoGroup = {
  key: number;
  entries: RedoEntry[];
  bytes: number;
};

/** The two file operations undo needs; injectable so tests stay fast. */
export type SnapshotOps = {
  take: (filePath: string, displayPath: string) => FileSnapshot;
  restore: (snap: FileSnapshot) => RestoreResult;
};

const DEFAULT_OPS: SnapshotOps = {
  take: takeFileSnapshot,
  restore: restoreFileSnapshot,
};

const snapshotBytes = (snap: FileSnapshot): number => snap.text?.length ?? 0;

const snapshotsBytes = (snapshots: FileSnapshot[]): number =>
  snapshots.reduce((total, snap) => total + snapshotBytes(snap), 0);

const emptyOutcome = (reason: string): UndoOutcome => ({
  ok: false,
  reason,
  restored: [],
  skipped: [],
});

/**
 * Bounded in-memory history of the files each user turn changed.
 *
 * The agent already snapshots a file immediately before it mutates it for the
 * inline diff. This keeps the first snapshot per file per turn (the state the
 * turn started from) and restores it on /undo. /redo captures the current
 * state at undo time, so it can put the turn's changes back.
 *
 * History is intentionally in-memory: snapshots do not survive a process
 * restart, and undo reports that honestly instead of pretending it worked.
 */
export class UndoHistory {
  private groups: UndoGroup[] = [];
  private redoGroups: RedoGroup[] = [];
  private currentKey: number | null = null;

  constructor(
    private readonly ops: SnapshotOps = DEFAULT_OPS,
    private readonly maxGroups = 20,
    private readonly maxBytes = 64 * 1024 * 1024,
  ) {}

  /**
   * Start (or resume) the undo group for a user message. A retry of the same
   * message reuses its key, so one /undo reverts every attempt. A genuinely
   * new turn discards redo, which is no longer reachable.
   */
  beginTurn(key: number): void {
    this.redoGroups = [];
    const existing = this.groups.find((group) => group.key === key);
    if (existing) {
      this.currentKey = key;
      return;
    }
    this.groups.push({ key, snapshots: [], bytes: 0 });
    this.currentKey = key;
    this.trim();
  }

  /**
   * Remember the state before a file's first mutation this turn. Later
   * mutations of the same file are already represented by that first snapshot.
   */
  record(snap: FileSnapshot): void {
    if (this.currentKey === null) return;
    const group = this.groups.find((entry) => entry.key === this.currentKey);
    if (!group) return;
    if (group.snapshots.some((entry) => entry.filePath === snap.filePath)) return;
    group.snapshots.push(snap);
    group.bytes += snapshotBytes(snap);
    this.trim();
  }

  hasUndo(): boolean {
    return this.groups.length > 0;
  }

  hasRedo(): boolean {
    return this.redoGroups.length > 0;
  }

  /**
   * Restore the most recent turn's files. When `expectedKey` is given, only
   * undo if the newest group belongs to that user message, so a stale message
   * can never consume a different turn's snapshot.
   */
  undo(expectedKey?: number): UndoOutcome {
    const latest = this.groups[this.groups.length - 1];
    if (!latest) return emptyOutcome("nothing to undo");
    if (expectedKey !== undefined && latest.key !== expectedKey) {
      return emptyOutcome("no snapshot for this message");
    }
    const group = this.groups.pop();
    if (!group) return emptyOutcome("nothing to undo");
    this.currentKey = null;

    const restored: string[] = [];
    const skipped: UndoFileIssue[] = [];
    const entries: RedoEntry[] = [];

    // Each file appears once, so order is not load-bearing; reverse keeps the
    // transcript's newest-first mental model.
    for (const before of [...group.snapshots].reverse()) {
      // Capture the post-turn state before restoring, so /redo can put it back.
      const after = this.ops.take(before.filePath, before.path);
      const result = this.ops.restore(before);
      if (result.status === "skipped") {
        skipped.push({ path: result.path, reason: result.reason });
        continue;
      }
      restored.push(result.path);
      entries.push({ before, after });
    }

    // Keep an empty redo group too: a turn that changed no files still has a
    // conversation half that /redo must be able to restore.
    this.redoGroups.push({
      key: group.key,
      entries,
      bytes: snapshotsBytes(entries.map((entry) => entry.after)),
    });
    this.trimRedo();
    return { ok: true, restored, skipped };
  }

  /** Put the most recently undone turn's files back. */
  redo(): UndoOutcome {
    const group = this.redoGroups.pop();
    if (!group) return emptyOutcome("nothing to redo");

    const restored: string[] = [];
    const skipped: UndoFileIssue[] = [];

    for (const entry of [...group.entries].reverse()) {
      const result = this.ops.restore(entry.after);
      if (result.status === "skipped") {
        skipped.push({ path: result.path, reason: result.reason });
        continue;
      }
      restored.push(result.path);
    }

    // Restore the undo group so another /undo can undo the redo.
    const snapshots = group.entries.map((entry) => entry.before);
    this.groups.push({
      key: group.key,
      snapshots,
      bytes: snapshotsBytes(snapshots),
    });
    this.currentKey = null;
    this.trim();
    return { ok: true, restored, skipped };
  }

  clear(): void {
    this.groups = [];
    this.redoGroups = [];
    this.currentKey = null;
  }

  private trim(): void {
    while (this.groups.length > this.maxGroups) this.groups.shift();

    let total = this.groups.reduce((sum, group) => sum + group.bytes, 0);
    // Never drop the newest group: that is the one /undo will use next.
    while (total > this.maxBytes && this.groups.length > 1) {
      const dropped = this.groups.shift();
      total -= dropped?.bytes ?? 0;
    }
  }

  private trimRedo(): void {
    while (this.redoGroups.length > this.maxGroups) this.redoGroups.shift();

    let total = this.redoGroups.reduce((sum, group) => sum + group.bytes, 0);
    while (total > this.maxBytes && this.redoGroups.length > 1) {
      const dropped = this.redoGroups.shift();
      total -= dropped?.bytes ?? 0;
    }
  }
}
