import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPLETION_CHECK_TIMEOUT_MS,
  completionCheckTimeoutMs,
  parseCompletionChecks,
  runCheckCommands,
} from "./completion-checks";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const workspace = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "tensor-completion-"));
  dirs.push(dir);
  return dir;
};

describe("completion checks", () => {
  test("runs checks concurrently and keeps configuration order", async () => {
    const dir = await workspace();
    // Each check waits for the other's start marker. If the runner goes back to
    // a serial loop, the first check times out and exits non-zero.
    const waitFor = (own: string, other: string, label: string) =>
      `touch ${own}; i=0; while [ ! -f ${other} ] && [ $i -lt 250 ]; do sleep 0.01; i=$((i+1)); done; ` +
      `[ -f ${other} ] && echo ${label}`;
    const results = await runCheckCommands(
      [
        { name: "first", command: waitFor("a.start", "b.start", "first") },
        { name: "second", command: waitFor("b.start", "a.start", "second") },
      ],
      dir,
    );

    expect(results.map((r) => r.name)).toEqual(["first", "second"]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results[0]?.output).toBe("first");
    expect(results[1]?.output).toBe("second");
  }, 15_000);

  test("captures a failing command's output and exit status", async () => {
    const dir = await workspace();
    const [bad] = await runCheckCommands([{ name: "bad", command: "echo boom >&2; exit 3" }], dir);
    expect(bad?.ok).toBe(false);
    expect(bad?.output).toContain("boom");
  });

  test("kills a hung check and reports the timeout honestly", async () => {
    const dir = await workspace();
    const started = Date.now();
    const [slow] = await runCheckCommands([{ name: "slow", command: "exec sleep 5" }], dir, 150);
    expect(slow?.ok).toBe(false);
    expect(slow?.output).toContain("timed out after 150ms");
    expect(Date.now() - started).toBeLessThan(3_000);
  }, 10_000);

  test("the timeout can be overridden, with invalid values falling back", () => {
    expect(completionCheckTimeoutMs("")).toBe(COMPLETION_CHECK_TIMEOUT_MS);
    expect(completionCheckTimeoutMs("nope")).toBe(COMPLETION_CHECK_TIMEOUT_MS);
    expect(completionCheckTimeoutMs("0")).toBe(COMPLETION_CHECK_TIMEOUT_MS);
    expect(completionCheckTimeoutMs("-1")).toBe(COMPLETION_CHECK_TIMEOUT_MS);
    expect(completionCheckTimeoutMs("1500")).toBe(1_500);
    expect(COMPLETION_CHECK_TIMEOUT_MS).toBe(120_000);
  });

  test("config parsing", () => {
    expect(parseCompletionChecks("")).toEqual([]);
    expect(parseCompletionChecks("off")).toEqual([]);
    expect(parseCompletionChecks("tests=bun test; typecheck=bun run typecheck")).toEqual([
      { name: "tests", command: "bun test" },
      { name: "typecheck", command: "bun run typecheck" },
    ]);
  });
});
