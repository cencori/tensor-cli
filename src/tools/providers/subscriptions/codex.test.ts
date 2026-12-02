import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CODEX_API_KEY_SENTINEL,
  CODEX_MODEL_PREFIX,
  CODEX_PROVIDER_KEY,
  codexAcpCommand,
  codexAcpConfig,
  codexAcpEnabled,
  codexAvailable,
  codexLoginArgv,
  codexLoginStatus,
  codexStatusArgv,
} from "./codex";

const envNames = [
  "TENSOR_CODEX_ACP_COMMAND",
  "TENSOR_CODEX_LOGIN_COMMAND",
  "TENSOR_CODEX_STATUS_COMMAND",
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

describe("Codex constants", () => {
  test("uses a distinct provider key, model prefix and sentinel", () => {
    expect(CODEX_PROVIDER_KEY).toBe("CODEX");
    expect(CODEX_MODEL_PREFIX).toBe("codex-");
    expect(CODEX_API_KEY_SENTINEL).toBe("codex-oauth");
  });
});

describe("Codex ACP command", () => {
  test("honours the command override", () => {
    process.env.TENSOR_CODEX_ACP_COMMAND = '"/opt/My Tools/codex-acp" --stdio';
    expect(codexAcpCommand()).toBe('"/opt/My Tools/codex-acp" --stdio');
    expect(codexAcpEnabled()).toBe(false);
    expect(codexAvailable()).toBe(false);
  });

  test("reports the backend configuration", () => {
    const config = codexAcpConfig();
    expect(config.key).toBe("CODEX");
    expect(config.label).toBe("Codex");
    expect(config.modelPrefix).toBe("codex-");
  });

  test("detects a resolvable ACP executable", () => {
    process.env.TENSOR_CODEX_ACP_COMMAND = json([process.execPath, "--version"]);
    expect(codexAcpEnabled()).toBe(true);
    expect(codexAvailable()).toBe(true);
  });
});

describe("Codex login/status commands", () => {
  test("honours the login override", () => {
    process.env.TENSOR_CODEX_LOGIN_COMMAND = json(["/usr/bin/codex", "login"]);
    expect(codexLoginArgv()).toEqual(["/usr/bin/codex", "login"]);
  });

  test("honours the status override", () => {
    process.env.TENSOR_CODEX_STATUS_COMMAND = json(["/usr/bin/codex", "login", "status"]);
    expect(codexStatusArgv()).toEqual(["/usr/bin/codex", "login", "status"]);
  });
});

describe("codexLoginStatus", () => {
  test("is signed in on a zero exit", async () => {
    process.env.TENSOR_CODEX_STATUS_COMMAND = runNode("process.exit(0)");
    expect(await codexLoginStatus()).toBe(true);
  });

  test("is signed out on a non-zero exit", async () => {
    process.env.TENSOR_CODEX_STATUS_COMMAND = runNode(
      'console.error("not logged in"); process.exit(1)',
    );
    expect(await codexLoginStatus()).toBe(false);
  });

  test("is unknown when the CLI has no status subcommand", async () => {
    process.env.TENSOR_CODEX_STATUS_COMMAND = runNode(
      'console.error("unexpected argument: status"); process.exit(1)',
    );
    expect(await codexLoginStatus()).toBeUndefined();
  });

  test("is unknown when the status command cannot run", async () => {
    process.env.TENSOR_CODEX_STATUS_COMMAND = json(["tensor-definitely-not-a-real-command"]);
    expect(await codexLoginStatus()).toBeUndefined();
  });
});
