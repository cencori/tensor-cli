/**
 * The check tool's contract is mostly about what it leaves out: a passing run
 * is one line, a failing run is the failures (not the whole log), and an
 * unconfigured project says so instead of guessing a command.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCheckTool } from "./check";

const dirs: string[] = [];

const project = async (files: Record<string, string>): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "tensor-check-"));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(dir, name), body);
  }
  return dir;
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("runCheckTool", () => {
  test("a passing check is one line", async () => {
    const localDir = await project({
      "package.json": JSON.stringify({ scripts: { typecheck: "true" } }),
    });
    const result = await runCheckTool({ localDir, kind: "types" });
    expect(result.ok).toBe(true);
    expect(result.output.split("\n")[0]).toStartWith("check types: PASS");
  });

  test("a failing check keeps the error and drops the noise", async () => {
    const localDir = await project({
      "package.json": JSON.stringify({
        scripts: {
          typecheck:
            "echo 'Resolving dependencies'; echo 'Downloading 400 packages'; echo 'src/a.ts(1,2): error TS2322: bad'; exit 1",
        },
      }),
    });
    const result = await runCheckTool({ localDir, kind: "types" });
    expect(result.ok).toBe(false);
    expect(result.output).toStartWith("check types: FAIL");
    expect(result.output).toContain("error TS2322");
    expect(result.output).not.toContain("Downloading 400 packages");
  });

  test("an unconfigured project is unavailable, not a failure", async () => {
    const localDir = await project({});
    const result = await runCheckTool({ localDir, kind: "types" });
    expect(result.ok).toBe(false);
    expect(result.output).toStartWith("check types: unavailable");
    expect(result.output).toContain("shell");
  });

  test("auto picks a configured check", async () => {
    const localDir = await project({
      "package.json": JSON.stringify({ scripts: { typecheck: "true" } }),
    });
    const result = await runCheckTool({ localDir, kind: "auto" });
    expect(result.ok).toBe(true);
    expect(result.output).toStartWith("check types: PASS");
  });
});
