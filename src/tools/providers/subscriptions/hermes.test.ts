import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  HERMES_API_KEY_SENTINEL,
  HERMES_MODEL_PREFIX,
  HERMES_PROVIDER_KEY,
  hermesAcpCommand,
  hermesAcpConfig,
  hermesAcpEnabled,
  hermesAvailable,
  hermesLoginArgv,
  hermesLoginStatus,
  hermesStatusArgv,
  parseHermesStatus,
} from "./hermes";

const envNames = [
  "TENSOR_HERMES_ACP_COMMAND",
  "TENSOR_HERMES_LOGIN_COMMAND",
  "TENSOR_HERMES_STATUS_COMMAND",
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

describe("Hermes constants", () => {
  test("uses a distinct provider key, model prefix and sentinel", () => {
    expect(HERMES_PROVIDER_KEY).toBe("HERMES");
    expect(HERMES_MODEL_PREFIX).toBe("hermes-");
    expect(HERMES_API_KEY_SENTINEL).toBe("hermes-auth");
  });
});

describe("Hermes ACP command", () => {
  test("honours the command override", () => {
    process.env.TENSOR_HERMES_ACP_COMMAND = '"/opt/My Tools/hermes" acp';
    expect(hermesAcpCommand()).toBe('"/opt/My Tools/hermes" acp');
    expect(hermesAcpEnabled()).toBe(false);
    expect(hermesAvailable()).toBe(false);
  });

  test("reports the backend configuration", () => {
    const config = hermesAcpConfig();
    expect(config.key).toBe("HERMES");
    expect(config.label).toBe("Hermes");
    expect(config.modelPrefix).toBe("hermes-");
  });

  test("detects a resolvable ACP executable", () => {
    process.env.TENSOR_HERMES_ACP_COMMAND = json([process.execPath, "--version"]);
    expect(hermesAcpEnabled()).toBe(true);
    expect(hermesAvailable()).toBe(true);
  });
});

describe("Hermes login/status commands", () => {
  test("honours the login override", () => {
    process.env.TENSOR_HERMES_LOGIN_COMMAND = json(["/usr/bin/hermes", "acp", "--setup"]);
    expect(hermesLoginArgv()).toEqual(["/usr/bin/hermes", "acp", "--setup"]);
  });

  test("honours the status override", () => {
    process.env.TENSOR_HERMES_STATUS_COMMAND = json(["/usr/bin/hermes", "status"]);
    expect(hermesStatusArgv()).toEqual(["/usr/bin/hermes", "status"]);
  });
});

describe("parseHermesStatus", () => {
  test("reads the summary as configured when providers are listed", () => {
    expect(
      parseHermesStatus(
        "  Model:        claude-sonnet-4-5\n  Providers:    Nous Portal, OpenRouter\n",
      ),
    ).toBe(true);
  });

  test("reads the summary as not configured when no provider is connected", () => {
    expect(parseHermesStatus("  Model:        (not set)\n  Providers:    none connected\n")).toBe(
      false,
    );
  });

  test("ignores ANSI colour and padding", () => {
    expect(parseHermesStatus("\u001b[36m  Providers:    Nous Portal\u001b[0m\n")).toBe(true);
  });

  test("returns undefined when the status row is missing or inconclusive", () => {
    expect(parseHermesStatus("")).toBeUndefined();
    expect(parseHermesStatus("  Providers:    unknown\n")).toBeUndefined();
    expect(parseHermesStatus("  Providers:\n")).toBeUndefined();
  });
});

describe("hermesLoginStatus", () => {
  test("is signed out when no provider is connected", async () => {
    process.env.TENSOR_HERMES_STATUS_COMMAND = runNode(
      'console.log("  Model:        (not set)"); console.log("  Providers:    none connected")',
    );
    expect(await hermesLoginStatus()).toBe(false);
  });

  test("is signed in when a provider is connected", async () => {
    process.env.TENSOR_HERMES_STATUS_COMMAND = runNode(
      'console.log("  Providers:    Nous Portal, OpenRouter")',
    );
    expect(await hermesLoginStatus()).toBe(true);
  });

  test("is unknown when the status output has no provider row", async () => {
    process.env.TENSOR_HERMES_STATUS_COMMAND = runNode('console.log("not the summary")');
    expect(await hermesLoginStatus()).toBeUndefined();
  });

  test("is unknown when the status command cannot run", async () => {
    process.env.TENSOR_HERMES_STATUS_COMMAND = json(["tensor-definitely-not-a-real-command"]);
    expect(await hermesLoginStatus()).toBeUndefined();
  });
});
