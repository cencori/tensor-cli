import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loginSubscription, probeSubscription, shutdownSubscription } from "./auth";

const envNames = [
  "TENSOR_OPENCODE_ACP_COMMAND",
  "TENSOR_OPENCODE_STATUS_COMMAND",
  "TENSOR_HERMES_STATUS_COMMAND",
] as const;

const acpFixture = join(import.meta.dir, "..", "acp", "__fixtures__", "fake-acp-server.ts");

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

const runNode = (script: string): string => JSON.stringify([process.execPath, "-e", script]);

describe("subscription auth orchestration", () => {
  test("rejects an unknown provider", async () => {
    await expect(probeSubscription("NOT_A_PROVIDER")).resolves.toEqual({
      ok: false,
      error: "Unknown subscription provider: NOT_A_PROVIDER",
    });
    await expect(loginSubscription("NOT_A_PROVIDER")).resolves.toEqual({
      ok: false,
      error: "Unknown subscription provider: NOT_A_PROVIDER",
    });
  });

  test("allows signed-out OpenCode when ACP advertises free models", async () => {
    process.env.TENSOR_OPENCODE_STATUS_COMMAND = runNode("console.log('[]')");
    process.env.TENSOR_OPENCODE_ACP_COMMAND = JSON.stringify([process.execPath, acpFixture]);
    const result = await probeSubscription("opencode");
    expect(result.ok).toBe(true);
    expect(result.models?.length ?? 0).toBeGreaterThan(0);
  });

  test("reports an unconfigured Hermes CLI before starting ACP", async () => {
    process.env.TENSOR_HERMES_STATUS_COMMAND = runNode(
      'console.log("  Providers:    none connected")',
    );
    const result = await probeSubscription("hermes");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Hermes has no provider configured");
  });

  test("shuts down the new providers without throwing", () => {
    expect(() => shutdownSubscription("OPENCODE")).not.toThrow();
    expect(() => shutdownSubscription("HERMES")).not.toThrow();
  });
});
