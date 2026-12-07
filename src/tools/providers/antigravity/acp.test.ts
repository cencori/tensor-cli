import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  callAntigravityAcp,
  computeAcpRequestDelay,
  deleteAntigravityChats,
  fetchAntigravityModelsViaAcp,
  flattenAntigravityMessages,
  parseAcpCommand,
  probeAntigravityAcp,
  shutdownAntigravityAcp,
  splitAcpModelId,
  streamAntigravityAcp,
} from "./acp";

const fixture = join(import.meta.dir, "__fixtures__", "fake-acp-server.ts");
const originalCommand = process.env.TENSOR_ANTIGRAVITY_ACP_COMMAND;

beforeEach(() => {
  shutdownAntigravityAcp();
  delete process.env.FAKE_ACP_NO_DELETE;
  delete process.env.FAKE_ACP_DELETE_LOG;
  delete process.env.FAKE_ACP_MODE;
  process.env.TENSOR_ANTIGRAVITY_ACP_COMMAND = JSON.stringify([process.execPath, fixture]);
});

afterEach(() => {
  shutdownAntigravityAcp();
  delete process.env.FAKE_ACP_NO_DELETE;
  delete process.env.FAKE_ACP_DELETE_LOG;
  delete process.env.FAKE_ACP_MODE;
  if (originalCommand === undefined) delete process.env.TENSOR_ANTIGRAVITY_ACP_COMMAND;
  else process.env.TENSOR_ANTIGRAVITY_ACP_COMMAND = originalCommand;
});

describe("ACP command parsing", () => {
  test("splits a plain command", () => {
    expect(parseAcpCommand("agy acp")).toEqual(["agy", "acp"]);
  });

  test("accepts a JSON argv array", () => {
    expect(parseAcpCommand('["npx", "antigravity-acp"]')).toEqual(["npx", "antigravity-acp"]);
  });

  test("honours quoted arguments", () => {
    expect(parseAcpCommand("bun '/tmp/a b/server.ts'")).toEqual(["bun", "/tmp/a b/server.ts"]);
  });
});

describe("conversation flattening", () => {
  test("labels roles and includes the text-only preamble", () => {
    const prompt = flattenAntigravityMessages([
      { role: "system", content: "Be terse." },
      { role: "user", content: "List files." },
    ]);
    expect(prompt).toContain("text-only completion backend");
    expect(prompt).toContain("[system]\nBe terse.");
    expect(prompt).toContain("[user]\nList files.");
  });

  test("flattens content arrays and drops images", () => {
    const prompt = flattenAntigravityMessages([
      {
        role: "user",
        content: [
          { text: "describe this" },
          { inlineData: { mimeType: "image/png", data: "abc" } },
        ],
      },
    ]);
    expect(prompt).toContain("describe this");
    expect(prompt).toContain("[image omitted]");
  });

  test("keeps the head and tail of an oversized transcript", () => {
    const prompt = flattenAntigravityMessages(
      [
        { role: "system", content: "START" },
        { role: "user", content: "x".repeat(2_000) },
        { role: "assistant", content: "y".repeat(2_000) },
        { role: "user", content: "END" },
      ],
      2_000,
    );
    expect(prompt.length).toBeLessThanOrEqual(2_000);
    expect(prompt).toContain("START");
    expect(prompt).toContain("END");
    expect(prompt).toContain("older context omitted");
  });
});

describe("model id mapping", () => {
  test("splits a tier suffix", () => {
    expect(splitAcpModelId("antigravity-gemini-3.8-flash-high")).toEqual({
      base: "gemini-3.8-flash",
      tier: "high",
    });
  });

  test("leaves an untiered id alone", () => {
    expect(splitAcpModelId("claude-sonnet-4-6")).toEqual({ base: "claude-sonnet-4-6" });
  });
});

describe("ACP request pacing", () => {
  test("keeps consecutive requests at least the minimum gap apart", () => {
    expect(computeAcpRequestDelay(1_000, 1_000, 0, 75, () => 0)).toBe(75);
    expect(computeAcpRequestDelay(1_040, 1_000, 0, 75, () => 0)).toBe(35);
    expect(computeAcpRequestDelay(1_100, 1_000, 0, 75, () => 0)).toBe(0);
  });

  test("adds randomized jitter up to the configured cap", () => {
    expect(computeAcpRequestDelay(10_000, 0, 150, 0, () => 0)).toBe(0);
    expect(computeAcpRequestDelay(10_000, 0, 150, 0, () => 0.999)).toBe(150);
  });

  test("uses whichever is larger: jitter or the remaining gap", () => {
    expect(computeAcpRequestDelay(1_000, 1_000, 150, 75, () => 0.9)).toBe(135);
    expect(computeAcpRequestDelay(1_000, 1_000, 150, 75, () => 0.1)).toBe(75);
  });
});

describe("ACP text backend", () => {
  test("warns when session/new degrades MCP config", async () => {
    process.env.FAKE_ACP_MODE = "reject-tensor-lsp";
    shutdownAntigravityAcp();
    const text = await callAntigravityAcp({
      cwd: process.cwd(),
      modelId: "gemini-3.8-flash-high",
      messages: [{ role: "user", content: "Say hello." }],
    });
    expect(text).toContain("Hello world");
    expect(text).toMatch(/MCP|LSP bridge|degraded MCP config/);
    delete process.env.FAKE_ACP_MODE;
  }, 20_000);

  test("allows reads, rejects commands, and streams chunks", async () => {
    const deltas: string[] = [];
    for await (const delta of streamAntigravityAcp({
      cwd: process.cwd(),
      modelId: "antigravity-gemini-3.8-flash-high",
      messages: [{ role: "user", content: "Say hello." }],
    })) {
      deltas.push(delta);
    }
    expect(deltas.join("")).toContain("Hello world");
    expect(deltas.join("")).toContain("[ACP permission] Denied execute action for safety");
  }, 20_000);

  test("collects a non-streaming response", async () => {
    const text = await callAntigravityAcp({
      cwd: process.cwd(),
      modelId: "antigravity-gemini-3.8-flash-high",
      messages: [{ role: "user", content: "Say hello." }],
    });
    expect(text).toContain("Hello world");
    expect(text).toContain("[ACP permission] Denied execute action for safety");
  }, 20_000);

  test("stops on an exhausted-subscription notice instead of hanging", async () => {
    const deltas: string[] = [];
    const started = Date.now();
    await expect(
      (async () => {
        for await (const delta of streamAntigravityAcp({
          cwd: process.cwd(),
          modelId: "antigravity-gemini-3.8-flash-high",
          messages: [{ role: "user", content: "quota-exhausted please" }],
        })) {
          deltas.push(delta);
        }
      })(),
    ).rejects.toThrow(/usage exhausted.*Individual quota reached.*Resets in 150h/i);
    // The fixture deliberately never settles the prompt; detection must not wait for it.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(deltas).toEqual([]);
  }, 20_000);

  test("lists the account model catalogue", async () => {
    const models = await fetchAntigravityModelsViaAcp(process.cwd());
    expect(models.map((model) => model.id)).toContain("antigravity-gemini-3.8-flash-high");
    expect(models.map((model) => model.id)).toContain("antigravity-claude-sonnet-4-6");
  }, 20_000);

  test("probes a live session", async () => {
    const probe = await probeAntigravityAcp(process.cwd());
    expect(probe.ok).toBe(true);
    expect(probe.models?.length).toBeGreaterThan(0);
  }, 20_000);
});

describe("Antigravity ACP session cleanup", () => {
  const lifecycleLog = (): string =>
    join(tmpdir(), `tensor-antigravity-lifecycle-${randomUUID()}.log`);

  const readLog = async (path: string): Promise<string[]> => {
    try {
      const text = await readFile(path, "utf8");
      return text.trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };

  const withLog = async (run: (path: string) => Promise<void>): Promise<void> => {
    const path = lifecycleLog();
    process.env.FAKE_ACP_DELETE_LOG = path;
    try {
      await run(path);
    } finally {
      delete process.env.FAKE_ACP_DELETE_LOG;
      await rm(path, { force: true });
    }
  };

  test("deletes the reused chat when the Tensor session ends", async () => {
    await withLog(async (path) => {
      await callAntigravityAcp({
        cwd: process.cwd(),
        modelId: "antigravity-gemini-3.8-flash-high",
        messages: [{ role: "user", content: "Say hello." }],
        reuseSession: true,
      });

      await deleteAntigravityChats();
      expect(await readLog(path)).toContain("delete:fake-session");
    });
  }, 20_000);

  test("falls back to close when the agent does not advertise delete", async () => {
    process.env.FAKE_ACP_NO_DELETE = "1";
    shutdownAntigravityAcp();

    await withLog(async (path) => {
      await callAntigravityAcp({
        cwd: process.cwd(),
        modelId: "antigravity-gemini-3.8-flash-high",
        messages: [{ role: "user", content: "Say hello." }],
        reuseSession: true,
      });

      await deleteAntigravityChats();
      const entries = await readLog(path);
      expect(entries).toContain("close:fake-session");
      expect(entries.some((entry) => entry.startsWith("delete:"))).toBe(false);
    });
  }, 20_000);
});
