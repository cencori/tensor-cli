import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeFileSnapshot } from "../components/DiffView";
import { UndoHistory } from "./undo-history";

const dirs: string[] = [];

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "tensor-undo-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("UndoHistory", () => {
  test("restores a modified file and redo puts the change back", () => {
    const dir = tempDir();
    const file = join(dir, "a.txt");
    writeFileSync(file, "one\n");
    const history = new UndoHistory();

    history.beginTurn(1);
    history.record(takeFileSnapshot(file, "a.txt"));
    writeFileSync(file, "two\n");

    const undo = history.undo();
    expect(undo.ok).toBe(true);
    expect(undo.restored).toEqual(["a.txt"]);
    expect(undo.skipped).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("one\n");

    const redo = history.redo();
    expect(redo.ok).toBe(true);
    expect(redo.restored).toEqual(["a.txt"]);
    expect(readFileSync(file, "utf8")).toBe("two\n");
  });

  test("undo deletes a file the turn created, redo recreates it", () => {
    const dir = tempDir();
    const file = join(dir, "created.txt");
    const history = new UndoHistory();

    history.beginTurn(1);
    history.record(takeFileSnapshot(file, "created.txt"));
    writeFileSync(file, "new\n");

    expect(history.undo().ok).toBe(true);
    expect(existsSync(file)).toBe(false);

    expect(history.redo().ok).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("new\n");
  });

  test("undo recreates a file the turn deleted, redo deletes it again", () => {
    const dir = tempDir();
    const file = join(dir, "gone.txt");
    writeFileSync(file, "original\n");
    const history = new UndoHistory();

    history.beginTurn(1);
    history.record(takeFileSnapshot(file, "gone.txt"));
    rmSync(file);

    expect(history.undo().ok).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("original\n");

    expect(history.redo().ok).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  test("keeps the first snapshot when a file is edited repeatedly in one turn", () => {
    const dir = tempDir();
    const file = join(dir, "repeat.txt");
    writeFileSync(file, "v1\n");
    const history = new UndoHistory();

    history.beginTurn(1);
    history.record(takeFileSnapshot(file, "repeat.txt"));
    writeFileSync(file, "v2\n");
    history.record(takeFileSnapshot(file, "repeat.txt"));
    writeFileSync(file, "v3\n");

    expect(history.undo().ok).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("v1\n");
  });

  test("undoes turns newest first and redoes them oldest first", () => {
    const dir = tempDir();
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    writeFileSync(a, "a1\n");
    writeFileSync(b, "b1\n");
    const history = new UndoHistory();

    history.beginTurn(1);
    history.record(takeFileSnapshot(a, "a.txt"));
    writeFileSync(a, "a2\n");

    history.beginTurn(2);
    history.record(takeFileSnapshot(b, "b.txt"));
    writeFileSync(b, "b2\n");

    expect(history.undo().ok).toBe(true);
    expect(readFileSync(a, "utf8")).toBe("a2\n");
    expect(readFileSync(b, "utf8")).toBe("b1\n");

    expect(history.undo().ok).toBe(true);
    expect(readFileSync(a, "utf8")).toBe("a1\n");
    expect(readFileSync(b, "utf8")).toBe("b1\n");

    expect(history.redo().ok).toBe(true);
    expect(readFileSync(a, "utf8")).toBe("a2\n");
    expect(readFileSync(b, "utf8")).toBe("b1\n");

    expect(history.redo().ok).toBe(true);
    expect(readFileSync(a, "utf8")).toBe("a2\n");
    expect(readFileSync(b, "utf8")).toBe("b2\n");
  });

  test("a retry reuses the turn key so one undo reverts every attempt", () => {
    const dir = tempDir();
    const file = join(dir, "retry.txt");
    writeFileSync(file, "v1\n");
    const history = new UndoHistory();

    history.beginTurn(7);
    history.record(takeFileSnapshot(file, "retry.txt"));
    writeFileSync(file, "v2\n");

    // A retry of the same user message starts another run with the same key.
    history.beginTurn(7);
    writeFileSync(file, "v3\n");

    expect(history.undo().ok).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("v1\n");
  });

  test("a turn that changed no files still supports undo and redo", () => {
    const history = new UndoHistory();
    history.beginTurn(1);

    const undo = history.undo();
    expect(undo.ok).toBe(true);
    expect(undo.restored).toEqual([]);
    expect(history.hasRedo()).toBe(true);

    const redo = history.redo();
    expect(redo.ok).toBe(true);
    expect(redo.restored).toEqual([]);
  });

  test("reports binary files instead of writing a corrupted snapshot", () => {
    const dir = tempDir();
    const file = join(dir, "image.bin");
    writeFileSync(file, Buffer.from([0, 1, 2, 3]));
    const history = new UndoHistory();

    history.beginTurn(1);
    const snap = takeFileSnapshot(file, "image.bin");
    expect(snap.binary).toBe(true);
    history.record(snap);
    writeFileSync(file, "changed\n");

    const undo = history.undo();
    expect(undo.ok).toBe(true);
    expect(undo.restored).toEqual([]);
    expect(undo.skipped).toHaveLength(1);
    expect(undo.skipped[0]?.path).toBe("image.bin");
    // The file is left untouched rather than truncated or replaced.
    expect(readFileSync(file, "utf8")).toBe("changed\n");
  });

  test("a new turn invalidates redo", () => {
    const dir = tempDir();
    const file = join(dir, "redo.txt");
    writeFileSync(file, "one\n");
    const history = new UndoHistory();

    history.beginTurn(1);
    history.record(takeFileSnapshot(file, "redo.txt"));
    writeFileSync(file, "two\n");
    expect(history.undo().ok).toBe(true);
    expect(history.hasRedo()).toBe(true);

    history.beginTurn(2);
    expect(history.hasRedo()).toBe(false);
    expect(history.redo().ok).toBe(false);
  });

  test("nothing to undo or redo is reported, not thrown", () => {
    const history = new UndoHistory();
    expect(history.undo()).toMatchObject({ ok: false, restored: [], skipped: [] });
    expect(history.redo()).toMatchObject({ ok: false, restored: [], skipped: [] });
  });

  test("refuses a mismatched message key without consuming the group", () => {
    const dir = tempDir();
    const file = join(dir, "key.txt");
    writeFileSync(file, "one\n");
    const history = new UndoHistory();

    history.beginTurn(1);
    history.record(takeFileSnapshot(file, "key.txt"));
    writeFileSync(file, "two\n");

    expect(history.undo(2).ok).toBe(false);
    expect(history.hasUndo()).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("two\n");

    expect(history.undo(1).ok).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("one\n");
  });

  test("bounds the number of retained turns", () => {
    const dir = tempDir();
    const history = new UndoHistory(undefined, 2);
    const files = ["a", "b", "c"].map((name) => join(dir, `${name}.txt`));

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i] as string;
      writeFileSync(file, `old-${i}\n`);
      history.beginTurn(i + 1);
      history.record(takeFileSnapshot(file, `f${i}.txt`));
      writeFileSync(file, `new-${i}\n`);
    }

    expect(history.undo().ok).toBe(true);
    expect(readFileSync(files[2] as string, "utf8")).toBe("old-2\n");
    expect(history.undo().ok).toBe(true);
    expect(readFileSync(files[1] as string, "utf8")).toBe("old-1\n");
    // The oldest turn was dropped to keep the history bounded.
    expect(history.undo().ok).toBe(false);
    expect(readFileSync(files[0] as string, "utf8")).toBe("new-0\n");
  });

  test("clear drops both directions", () => {
    const dir = tempDir();
    const file = join(dir, "clear.txt");
    writeFileSync(file, "one\n");
    const history = new UndoHistory();

    history.beginTurn(1);
    history.record(takeFileSnapshot(file, "clear.txt"));
    writeFileSync(file, "two\n");
    history.undo();

    history.clear();
    expect(history.hasUndo()).toBe(false);
    expect(history.hasRedo()).toBe(false);
  });
});
