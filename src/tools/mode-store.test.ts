import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MODE,
  MODE_FILE,
  modeStoragePath,
  readSavedMode,
  readSavedPlanMode,
  saveMode,
} from "./mode-store";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tensor-mode-"));
  process.env.TENSOR_MODE_FILE = join(dir, MODE_FILE);
});

afterEach(() => {
  delete process.env.TENSOR_MODE_FILE;
  rmSync(dir, { recursive: true, force: true });
});

describe("mode store", () => {
  test("defaults to plan when no file exists", () => {
    expect(DEFAULT_MODE).toBe("plan");
    expect(readSavedMode()).toBe("plan");
    expect(readSavedPlanMode()).toBe(true);
  });

  test("round-trips build mode", () => {
    saveMode("build");
    expect(existsSync(modeStoragePath())).toBe(true);
    expect(readSavedMode()).toBe("build");
    expect(readSavedPlanMode()).toBe(false);
  });

  test("round-trips plan mode", () => {
    saveMode("build");
    saveMode("plan");
    expect(readSavedMode()).toBe("plan");
  });

  test("accepts a bare string value", () => {
    writeFileSync(modeStoragePath(), JSON.stringify("build"), "utf-8");
    expect(readSavedMode()).toBe("build");
  });

  test("falls back to plan for unknown values", () => {
    writeFileSync(modeStoragePath(), JSON.stringify({ mode: "sideways" }), "utf-8");
    expect(readSavedMode()).toBe("plan");
  });

  test("falls back to plan for corrupt JSON", () => {
    writeFileSync(modeStoragePath(), "{ not json", "utf-8");
    expect(readSavedMode()).toBe("plan");
  });

  test("writes the documented shape", () => {
    saveMode("build");
    expect(JSON.parse(readFileSync(modeStoragePath(), "utf-8"))).toEqual({ mode: "build" });
  });

  test("is case-insensitive", () => {
    writeFileSync(modeStoragePath(), JSON.stringify({ mode: "BUILD" }), "utf-8");
    expect(readSavedMode()).toBe("build");
  });
});
