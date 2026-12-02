import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffShellSince, takeShellSnapshot } from "./shell-diff";

const dirs: string[] = [];

const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "shell-diff-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeRepo = (): string => {
  const dir = makeDir();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "init");
  return dir;
};

describe("shell diff", () => {
  test("snapshots the pre-write content of a sed -i target", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "a.txt"), "one\ntwo\n");

    const snap = takeShellSnapshot("sed -i 's/two/three/' a.txt", dir);

    expect(snap.tree).toBeNull();
    expect(snap.files).toHaveLength(1);
    expect(snap.files[0]?.path).toBe("a.txt");
    expect(snap.files[0]?.text).toBe("one\ntwo\n");
  });

  test("reports the diff after the command changed the file", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
    const snap = takeShellSnapshot("sed -i 's/two/three/' a.txt", dir);

    writeFileSync(join(dir, "a.txt"), "one\nthree\n");
    const diffs = diffShellSince(snap);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.path).toBe("a.txt");
    expect(diffs[0]?.status).toBe("modified");
    expect(diffs[0]?.added).toBe(1);
    expect(diffs[0]?.removed).toBe(1);
  });

  test("returns no diff when the command left the bytes unchanged", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
    const snap = takeShellSnapshot("sed -i 's/missing/three/' a.txt", dir);

    expect(diffShellSince(snap)).toEqual([]);
  });

  test("covers a file created by a redirect", () => {
    const dir = makeDir();
    const snap = takeShellSnapshot("printf hello > new.txt", dir);

    expect(snap.files).toHaveLength(1);
    expect(snap.files[0]?.text).toBeNull();
    expect(snap.files[0]?.path).toBe("new.txt");

    writeFileSync(join(dir, "new.txt"), "hello");
    const diffs = diffShellSince(snap);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.status).toBe("added");
    expect(diffs[0]?.added).toBe(1);
  });

  test("sees a deletion made by any shell command", () => {
    const dir = makeRepo();
    const snap = takeShellSnapshot("rm a.txt", dir);

    rmSync(join(dir, "a.txt"));
    const diffs = diffShellSince(snap);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.path).toBe("a.txt");
    expect(diffs[0]?.status).toBe("deleted");
    expect(diffs[0]?.removed).toBe(2);
  });

  test("sees both sides of a rename that a regex cannot parse", () => {
    const dir = makeRepo();
    const snap = takeShellSnapshot("mv a.txt b.txt", dir);

    renameSync(join(dir, "a.txt"), join(dir, "b.txt"));
    const diffs = diffShellSince(snap);

    expect(diffs.map((diff) => [diff.path, diff.status])).toEqual([
      ["a.txt", "deleted"],
      ["b.txt", "added"],
    ]);
  });

  test("skips a missing target the command cannot create", () => {
    const dir = makeDir();
    const snap = takeShellSnapshot("sed -i 's/a/b/' missing.txt", dir);

    expect(snap.files).toEqual([]);
    expect(snap.tree).toBeNull();
    expect(diffShellSince(snap)).toEqual([]);
  });
});
