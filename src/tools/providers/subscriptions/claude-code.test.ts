import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CLAUDE_CODE_API_KEY_SENTINEL,
  CLAUDE_CODE_MODEL_PREFIX,
  CLAUDE_CODE_PROVIDER_KEY,
  claudeCodeAcpCommand,
  claudeCodeAcpConfig,
  claudeCodeAcpEnabled,
  claudeCodeAvailable,
  claudeCodeLoginArgv,
  claudeCodeLoginStatus,
  claudeCodeStatusArgv,
  parseClaudeAuthStatus,
} from "./claude-code";

const envNames = [
  "TENSOR_CLAUDE_CODE_ACP_COMMAND",
  "TENSOR_CLAUDE_CODE_LOGIN_COMMAND",
  "TENSOR_CLAUDE_CODE_STATUS_COMMAND",
] as const;

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of envNames) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of envNames) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const json = (argv: string[]): string => JSON.stringify(argv);
const runNode = (script: string): string => json([process.execPath, "-e", script]);

describe("Claude Code constants", () => {
  test("uses a distinct provider key, model prefix and sentinel", () => {
    expect(CLAUDE_CODE_PROVIDER_KEY).toBe("CLAUDE_CODE");
    expect(CLAUDE_CODE_MODEL_PREFIX).toBe("claude-code-");
    expect(CLAUDE_CODE_API_KEY_SENTINEL).toBe("claude-code-oauth");
  });
});

describe("Claude Code ACP command", () => {
  test("honours the command override", () => {
    process.env.TENSOR_CLAUDE_CODE_ACP_COMMAND = '"/opt/My Tools/claude-acp"';
    expect(claudeCodeAcpCommand()).toBe('"/opt/My Tools/claude-acp"');
    expect(claudeCodeAcpEnabled()).toBe(false);
    expect(claudeCodeAvailable()).toBe(false);
  });

  test("reports the backend configuration", () => {
    const config = claudeCodeAcpConfig();
    expect(config.key).toBe("CLAUDE_CODE");
    expect(config.label).toBe("Claude Code");
    expect(config.modelPrefix).toBe("claude-code-");
  });

  test("detects a resolvable ACP executable", () => {
    process.env.TENSOR_CLAUDE_CODE_ACP_COMMAND = json([process.execPath, "--version"]);
    expect(claudeCodeAcpEnabled()).toBe(true);
    expect(claudeCodeAvailable()).toBe(true);
  });
});

describe("Claude Code login/status commands", () => {
  test("honours the login override", () => {
    process.env.TENSOR_CLAUDE_CODE_LOGIN_COMMAND = json([
      "/usr/bin/claude",
      "auth",
      "login",
      "--claudeai",
    ]);
    expect(claudeCodeLoginArgv()).toEqual(["/usr/bin/claude", "auth", "login", "--claudeai"]);
  });

  test("honours the status override", () => {
    process.env.TENSOR_CLAUDE_CODE_STATUS_COMMAND = json([
      "/usr/bin/claude",
      "auth",
      "status",
      "--json",
    ]);
    expect(claudeCodeStatusArgv()).toEqual(["/usr/bin/claude", "auth", "status", "--json"]);
  });
});

describe("parseClaudeAuthStatus", () => {
  test("reads a logged-in payload", () => {
    expect(parseClaudeAuthStatus('{"loggedIn":true,"account":"x"}')).toBe(true);
  });

  test("reads a logged-out payload", () => {
    expect(parseClaudeAuthStatus('{"loggedIn":false}')).toBe(false);
  });

  test("returns undefined for malformed or unexpected payloads", () => {
    expect(parseClaudeAuthStatus("not json")).toBeUndefined();
    expect(parseClaudeAuthStatus("[]")).toBeUndefined();
    expect(parseClaudeAuthStatus("null")).toBeUndefined();
    expect(parseClaudeAuthStatus('{"account":"x"}')).toBeUndefined();
    expect(parseClaudeAuthStatus('{"loggedIn":"yes"}')).toBeUndefined();
  });
});

describe("claudeCodeLoginStatus", () => {
  test("trusts the JSON status over the exit code", async () => {
    process.env.TENSOR_CLAUDE_CODE_STATUS_COMMAND = runNode(
      "console.log(JSON.stringify({ loggedIn: false })); process.exit(0)",
    );
    expect(await claudeCodeLoginStatus()).toBe(false);
  });

  test("treats a zero exit without JSON as signed in", async () => {
    process.env.TENSOR_CLAUDE_CODE_STATUS_COMMAND = runNode("process.exit(0)");
    expect(await claudeCodeLoginStatus()).toBe(true);
  });

  test("is signed out on a non-zero exit without a status payload", async () => {
    process.env.TENSOR_CLAUDE_CODE_STATUS_COMMAND = runNode(
      'console.error("not logged in"); process.exit(1)',
    );
    expect(await claudeCodeLoginStatus()).toBe(false);
  });

  test("is unknown when the CLI has no status subcommand", async () => {
    process.env.TENSOR_CLAUDE_CODE_STATUS_COMMAND = runNode(
      'console.error("unrecognized command: auth"); process.exit(1)',
    );
    expect(await claudeCodeLoginStatus()).toBeUndefined();
  });

  test("is unknown when the status command cannot run", async () => {
    process.env.TENSOR_CLAUDE_CODE_STATUS_COMMAND = json(["tensor-definitely-not-a-real-command"]);
    expect(await claudeCodeLoginStatus()).toBeUndefined();
  });
});
