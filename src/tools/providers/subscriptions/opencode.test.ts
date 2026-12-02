import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  OPENCODE_API_KEY_SENTINEL,
  OPENCODE_MODEL_PREFIX,
  OPENCODE_PROVIDER_KEY,
  opencodeAcpCommand,
  opencodeAcpConfig,
  opencodeAcpEnabled,
  opencodeAcpEnv,
  opencodeAvailable,
  opencodeLoginArgv,
  opencodeLoginStatus,
  opencodeStatusArgv,
  parseOpenCodeAuthList,
} from "./opencode";

const envNames = [
  "HOME",
  "OPENCODE_DB",
  "PATH",
  "PREFIX",
  "TERMUX_VERSION",
  "TENSOR_OPENCODE_ACP_COMMAND",
  "TENSOR_OPENCODE_LOGIN_COMMAND",
  "TENSOR_OPENCODE_STATUS_COMMAND",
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

describe("OpenCode constants", () => {
  test("uses a distinct provider key, model prefix and sentinel", () => {
    expect(OPENCODE_PROVIDER_KEY).toBe("OPENCODE");
    expect(OPENCODE_MODEL_PREFIX).toBe("opencode-");
    expect(OPENCODE_API_KEY_SENTINEL).toBe("opencode-auth");
  });
});

describe("OpenCode ACP command", () => {
  test("honours the command override", () => {
    process.env.TENSOR_OPENCODE_ACP_COMMAND = '"/opt/My Tools/opencode" acp';
    expect(opencodeAcpCommand()).toBe('"/opt/My Tools/opencode" acp');
    expect(opencodeAcpEnabled()).toBe(false);
    expect(opencodeAvailable()).toBe(false);
  });

  test("reports the backend configuration", () => {
    const config = opencodeAcpConfig();
    expect(config.key).toBe("OPENCODE");
    expect(config.label).toBe("OpenCode");
    expect(config.modelPrefix).toBe("opencode-");
    expect(config.env).toBe(opencodeAcpEnv);
  });

  test("gives Tensor's ACP process its own database", () => {
    const env = opencodeAcpEnv();
    expect(env.OPENCODE_DB).toMatch(/\.tensor[\\/]opencode-acp\.db$/);
  });

  test("respects an explicit OPENCODE_DB", () => {
    process.env.OPENCODE_DB = "/tmp/custom-opencode.db";
    expect(opencodeAcpEnv()).toEqual({});
  });

  test("detects a resolvable ACP executable", () => {
    process.env.TENSOR_OPENCODE_ACP_COMMAND = json([process.execPath, "--version"]);
    expect(opencodeAcpEnabled()).toBe(true);
    expect(opencodeAvailable()).toBe(true);
  });

  test("prefers a native Termux build over the npm runners", () => {
    const dir = mkdtempSync(join(tmpdir(), "tensor-termux-opencode-"));
    try {
      const bin = join(dir, "prefix", "bin");
      mkdirSync(bin, { recursive: true });
      const exe = join(bin, "opencode2");
      writeFileSync(exe, "#!/bin/sh\nexit 0\n");
      chmodSync(exe, 0o755);

      process.env.HOME = dir;
      process.env.PREFIX = join(dir, "prefix");
      process.env.TERMUX_VERSION = "0.118";
      process.env.PATH = "";

      expect(opencodeAcpCommand()).toBe(`${exe} acp`);
      expect(opencodeAcpEnabled()).toBe(true);
      expect(opencodeAvailable()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("adds the Termux bins to the ACP child PATH", () => {
    process.env.TERMUX_VERSION = "0.118";
    process.env.PREFIX = "/data/data/com.termux/files/usr";
    const env = opencodeAcpEnv();
    expect(env.PATH?.split(delimiter)[0]).toBe("/data/data/com.termux/files/usr/bin");
  });
});

describe("OpenCode login/status commands", () => {
  test("honours the login override", () => {
    process.env.TENSOR_OPENCODE_LOGIN_COMMAND = json(["/usr/bin/opencode", "auth", "login"]);
    expect(opencodeLoginArgv()).toEqual(["/usr/bin/opencode", "auth", "login"]);
  });

  test("honours the status override", () => {
    process.env.TENSOR_OPENCODE_STATUS_COMMAND = json([
      "/usr/bin/opencode",
      "auth",
      "list",
      "--format",
      "json",
    ]);
    expect(opencodeStatusArgv()).toEqual(["/usr/bin/opencode", "auth", "list", "--format", "json"]);
  });
});

describe("parseOpenCodeAuthList", () => {
  test("reads an empty credential list as signed out", () => {
    expect(parseOpenCodeAuthList("[]")).toBe(false);
  });

  test("reads any integration with connections as signed in", () => {
    expect(
      parseOpenCodeAuthList('[{"id":"anthropic","connections":[{"type":"credential"}]}]'),
    ).toBe(true);
  });

  test("returns undefined for malformed or unexpected payloads", () => {
    expect(parseOpenCodeAuthList("")).toBeUndefined();
    expect(parseOpenCodeAuthList("No authenticated integrations")).toBeUndefined();
    expect(parseOpenCodeAuthList('{"id":"anthropic"}')).toBeUndefined();
    expect(parseOpenCodeAuthList("null")).toBeUndefined();
  });
});

describe("opencodeLoginStatus", () => {
  test("is signed out when the JSON list is empty", async () => {
    process.env.TENSOR_OPENCODE_STATUS_COMMAND = runNode("console.log('[]')");
    expect(await opencodeLoginStatus()).toBe(false);
  });

  test("is signed in when the JSON list has a connection", async () => {
    process.env.TENSOR_OPENCODE_STATUS_COMMAND = runNode(
      'console.log(JSON.stringify([{id:"anthropic",connections:[{type:"credential"}]}]))',
    );
    expect(await opencodeLoginStatus()).toBe(true);
  });

  test("is unknown when the CLI does not support JSON output", async () => {
    process.env.TENSOR_OPENCODE_STATUS_COMMAND = runNode(
      'console.log("No authenticated integrations")',
    );
    expect(await opencodeLoginStatus()).toBeUndefined();
  });

  test("is unknown when the status command cannot run", async () => {
    process.env.TENSOR_OPENCODE_STATUS_COMMAND = json(["tensor-definitely-not-a-real-command"]);
    expect(await opencodeLoginStatus()).toBeUndefined();
  });
});
