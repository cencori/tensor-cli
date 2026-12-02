import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_EFFORT } from "../agent/effort";
import { effortStoragePath, readSavedEffort, saveEffort } from "./effort-store";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tensor-effort-"));
  process.env.TENSOR_EFFORT_FILE = join(dir, "EFFORT.json");
});

afterEach(() => {
  delete process.env.TENSOR_EFFORT_FILE;
  rmSync(dir, { recursive: true, force: true });
});

describe("effort store", () => {
  test("uses ~/.tensor/EFFORT.json when no override is set", () => {
    delete process.env.TENSOR_EFFORT_FILE;
    expect(effortStoragePath()).toEndWith(join(".tensor", "EFFORT.json"));
  });

  test("a missing file means the default", () => {
    expect(readSavedEffort()).toBe(DEFAULT_EFFORT);
  });

  test("saves and reads a level back", () => {
    saveEffort("high");
    expect(readSavedEffort()).toBe("high");
    expect(JSON.parse(readFileSync(effortStoragePath(), "utf-8"))).toEqual({ effort: "high" });
  });

  test("accepts the legacy bare-string form", () => {
    writeFileSync(effortStoragePath(), JSON.stringify("low"));
    expect(readSavedEffort()).toBe("low");
  });

  test("an unknown or corrupt value falls back to the default", () => {
    writeFileSync(effortStoragePath(), JSON.stringify({ effort: "xhigh" }));
    expect(readSavedEffort()).toBe(DEFAULT_EFFORT);
    writeFileSync(effortStoragePath(), "{not json");
    expect(readSavedEffort()).toBe(DEFAULT_EFFORT);
  });

  test("creates the parent directory on save", () => {
    process.env.TENSOR_EFFORT_FILE = join(dir, "nested", "deeper", "EFFORT.json");
    saveEffort("low");
    expect(readSavedEffort()).toBe("low");
  });
});
