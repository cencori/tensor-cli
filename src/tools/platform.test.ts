import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findExecutable,
  isExecutableFile,
  isTermux,
  TERMUX_DEFAULT_PREFIX,
  termuxPrefix,
  termuxSearchDirs,
} from "./platform";

const dirs: string[] = [];

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "tensor-platform-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("isTermux", () => {
  test("accepts Android as the runtime platform", () => {
    expect(isTermux({}, "android")).toBe(true);
  });

  test("detects Termux from its environment markers", () => {
    expect(isTermux({ TERMUX_VERSION: "0.118" }, "linux")).toBe(true);
    expect(isTermux({ TERMUX_APP_PID: "1234" }, "linux")).toBe(true);
    expect(isTermux({ PREFIX: "/data/data/com.termux/files/usr" }, "linux")).toBe(true);
  });

  test("does not mistake a plain Linux prefix for Termux", () => {
    // Some build shells export PREFIX=/usr; that must not switch Termux mode.
    expect(isTermux({ PREFIX: "/usr" }, "linux")).toBe(false);
    expect(isTermux({ PREFIX: "/opt/not-termux" }, "linux")).toBe(false);
    expect(isTermux({}, "linux")).toBe(false);
  });

  test("accepts the Termux Android app-data layout", () => {
    expect(isTermux({ PREFIX: "/data/data/com.termux/files/usr" }, "linux")).toBe(true);
    expect(isTermux({ PREFIX: "/data/data/com.example.term/files/usr" }, "linux")).toBe(true);
    expect(isTermux({ TERMUX__PREFIX: "/data/data/com.termux/files/usr" }, "linux")).toBe(true);
  });
});

describe("termuxPrefix", () => {
  test("uses $PREFIX when present", () => {
    expect(termuxPrefix({ PREFIX: "/data/data/com.termux/files/usr" })).toBe(
      "/data/data/com.termux/files/usr",
    );
  });

  test("falls back to the standard Termux prefix", () => {
    expect(termuxPrefix({})).toBe(TERMUX_DEFAULT_PREFIX);
  });
});

describe("termuxSearchDirs", () => {
  test("puts the Termux bin first and includes per-user bins", () => {
    const dirs = termuxSearchDirs({ PREFIX: "/data/data/com.termux/files/usr" });
    expect(dirs[0]).toBe("/data/data/com.termux/files/usr/bin");
    expect(dirs.some((dir) => dir.endsWith(".opencode/bin"))).toBe(true);
  });
});

describe("executable discovery", () => {
  test("finds a Termux-port command that is absent from PATH", () => {
    const dir = tempDir();
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, "opencode2");
    writeFileSync(exe, "#!/bin/sh\nexit 0\n");
    chmodSync(exe, 0o755);

    expect(isExecutableFile(exe)).toBe(true);
    expect(findExecutable(["opencode", "opencode2"], [bin])).toBe(exe);
  });

  test("ignores non-executable files and directories", () => {
    const dir = tempDir();
    const file = join(dir, "opencode");
    writeFileSync(file, "not executable", { mode: 0o644 });
    expect(isExecutableFile(file)).toBe(false);
    expect(isExecutableFile(dir)).toBe(false);
    expect(findExecutable(["opencode"], [dir])).toBeNull();
  });
});
