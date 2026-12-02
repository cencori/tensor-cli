import { describe, expect, test } from "bun:test";
import {
  commandExists,
  firstCommandToken,
  packageRunnerCommand,
  parseCommand,
  runCommandCapture,
  runCommandInherit,
} from "./command";

describe("parseCommand", () => {
  test("splits a plain command", () => {
    expect(parseCommand("npx -y @agentclientprotocol/codex-acp")).toEqual([
      "npx",
      "-y",
      "@agentclientprotocol/codex-acp",
    ]);
  });

  test("keeps quoted arguments together", () => {
    expect(parseCommand('"/opt/My Tools/codex" login --profile "work account"')).toEqual([
      "/opt/My Tools/codex",
      "login",
      "--profile",
      "work account",
    ]);
  });

  test("accepts a JSON argv array", () => {
    expect(parseCommand('["/opt/My Tools/codex", "login"]')).toEqual([
      "/opt/My Tools/codex",
      "login",
    ]);
  });

  test("returns an empty argv for blank input", () => {
    expect(parseCommand("   ")).toEqual([]);
  });
});

describe("firstCommandToken", () => {
  test("returns the executable of a configured command", () => {
    expect(firstCommandToken("bunx @agentclientprotocol/claude-agent-acp")).toBe("bunx");
  });

  test("returns an empty string when there is no command", () => {
    expect(firstCommandToken("")).toBe("");
  });
});

describe("commandExists", () => {
  test("finds the running runtime", () => {
    expect(commandExists(process.execPath)).toBe(true);
  });

  test("rejects an unknown command", () => {
    expect(commandExists("tensor-definitely-not-a-real-command")).toBe(false);
    expect(commandExists("")).toBe(false);
  });
});

describe("runCommandCapture", () => {
  test("captures stdout and a zero exit code", async () => {
    const result = await runCommandCapture(
      [process.execPath, "-e", 'console.log("hello"); process.exit(0)'],
      process.cwd(),
    );
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("hello");
    expect(result.spawnError).toBeUndefined();
  });

  test("reports a non-zero exit code and stderr", async () => {
    const result = await runCommandCapture(
      [process.execPath, "-e", 'console.error("nope"); process.exit(2)'],
      process.cwd(),
    );
    expect(result.code).toBe(2);
    expect(result.stderr.trim()).toBe("nope");
  });

  test("reports a spawn error for a missing executable", async () => {
    const result = await runCommandCapture(["tensor-definitely-not-a-real-command"], process.cwd());
    expect(result.code).toBeNull();
    expect(result.spawnError).toBeTruthy();
  });

  test("times out a wedged command", async () => {
    const result = await runCommandCapture(
      [process.execPath, "-e", "setTimeout(() => {}, 60_000)"],
      process.cwd(),
      150,
    );
    expect(result.code).toBeNull();
    expect(result.spawnError).toContain("Timed out");
  });
});

describe("runCommandInherit", () => {
  test("returns the child exit code", async () => {
    const result = await runCommandInherit(
      [process.execPath, "-e", "process.exit(0)"],
      process.cwd(),
    );
    expect(result.code).toBe(0);
    expect(result.error).toBeUndefined();
  });

  test("reports a spawn error for a missing executable", async () => {
    const result = await runCommandInherit(["tensor-definitely-not-a-real-command"], process.cwd());
    expect(result.code).toBeNull();
    expect(result.error).toBeTruthy();
  });
});

describe("packageRunnerCommand", () => {
  test("mentions the package it will run", () => {
    expect(packageRunnerCommand("@agentclientprotocol/codex-acp")).toContain(
      "@agentclientprotocol/codex-acp",
    );
  });
});
