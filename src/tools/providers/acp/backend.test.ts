import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNetworkError } from "../../harness-connection";
import {
  type AcpBackendConfig,
  callAcp,
  deleteAcpChats,
  fetchAcpModels,
  flattenAcpMessages,
  probeAcp,
  shutdownAcpProvider,
  streamAcp,
  toAcpModelId,
  toTensorAcpModelId,
} from "./backend";

const fixture = join(import.meta.dir, "__fixtures__", "fake-acp-server.ts");

const config = (): AcpBackendConfig => ({
  key: "TEST",
  label: "Test CLI",
  modelPrefix: "test-",
  command: () => JSON.stringify([process.execPath, fixture]),
});

const sessionModelConfig = (): AcpBackendConfig => ({
  ...config(),
  modelSelection: "session-model",
});

beforeEach(() => {
  shutdownAcpProvider("TEST");
  delete process.env.FAKE_ACP_MODE;
});

afterEach(() => {
  shutdownAcpProvider("TEST");
  delete process.env.FAKE_ACP_MODE;
});

describe("model id mapping", () => {
  test("adds and removes the Tensor-only prefix", () => {
    expect(toTensorAcpModelId(config(), "gpt-test[high]")).toBe("test-gpt-test[high]");
    expect(toAcpModelId(config(), "test-gpt-test[high]")).toBe("gpt-test[high]");
  });

  test("leaves already-prefixed ids alone", () => {
    expect(toTensorAcpModelId(config(), "test-gpt-test[high]")).toBe("test-gpt-test[high]");
    expect(toAcpModelId(config(), "gpt-test[high]")).toBe("gpt-test[high]");
  });
});

describe("conversation flattening", () => {
  test("labels roles and includes the text-only preamble", () => {
    const prompt = flattenAcpMessages([
      { role: "system", content: "Be terse." },
      { role: "user", content: "List files." },
    ]);
    expect(prompt).toContain("text-only completion backend");
    expect(prompt).toContain("[system]\nBe terse.");
    expect(prompt).toContain("[user]\nList files.");
  });

  test("flattens content arrays and drops images", () => {
    const prompt = flattenAcpMessages([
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
});

describe("ACP text backend", () => {
  test("streams chunks", async () => {
    const deltas: string[] = [];
    for await (const delta of streamAcp(config(), {
      cwd: process.cwd(),
      modelId: "test-gpt-test[high]",
      messages: [{ role: "user", content: "Say hello." }],
    })) {
      deltas.push(delta);
    }
    expect(deltas).toEqual(["Hello", " world"]);
  }, 20_000);

  test("collects a non-streaming response", async () => {
    const text = await callAcp(config(), {
      cwd: process.cwd(),
      modelId: "test-gpt-test[high]",
      messages: [{ role: "user", content: "Say hello." }],
    });
    expect(text).toBe("Hello world");
  }, 20_000);

  test("lists models from models.availableModels", async () => {
    const models = await fetchAcpModels(config(), process.cwd());
    expect(models.map((model) => model.id)).toEqual(["test-gpt-test[high]", "test-gpt-test[low]"]);
    expect(models[0]?.name).toBe("GPT Test High (Test CLI)");
  }, 20_000);

  test("lists models from the model config option", async () => {
    process.env.FAKE_ACP_MODE = "config";
    shutdownAcpProvider("TEST");
    const models = await fetchAcpModels(config(), process.cwd());
    expect(models.map((model) => model.id)).toEqual(["test-gpt-test[high]", "test-gpt-test[low]"]);
  }, 20_000);

  test("selects a model with session/set_model when configured", async () => {
    process.env.FAKE_ACP_MODE = "require-set-model";
    shutdownAcpProvider("TEST");
    const text = await callAcp(sessionModelConfig(), {
      cwd: process.cwd(),
      modelId: "test-gpt-test[high]",
      messages: [{ role: "user", content: "Say hello." }],
    });
    expect(text).toBe("Hello world");
  }, 20_000);

  test("probes a live session and exposes auth methods", async () => {
    const probe = await probeAcp(config(), process.cwd());
    expect(probe.ok).toBe(true);
    expect(probe.models?.length).toBe(2);
    expect(probe.authMethods?.map((method) => method.id)).toEqual(["chat-gpt"]);
  }, 20_000);

  test("reports an auth-required session as not signed in", async () => {
    process.env.FAKE_ACP_MODE = "auth-required";
    shutdownAcpProvider("TEST");
    const probe = await probeAcp(config(), process.cwd());
    expect(probe.ok).toBe(false);
    expect(probe.error).toContain("Authentication required");
  }, 20_000);

  test("warns when session/new degrades MCP config", async () => {
    process.env.FAKE_ACP_MODE = "reject-tensor-lsp";
    shutdownAcpProvider("TEST");
    const text = await callAcp(config(), {
      cwd: process.cwd(),
      modelId: "test-gpt-test[high]",
      messages: [{ role: "user", content: "Say hello." }],
    });
    expect(text).toContain("Hello world");
    expect(text).toMatch(/MCP|LSP bridge|degraded MCP config/);
  }, 20_000);
});

describe("ACP session reuse", () => {
  const echo = (): void => {
    process.env.FAKE_ACP_MODE = "echo-prompt";
    shutdownAcpProvider("TEST");
  };

  test("keeps one session and sends only the new tail", async () => {
    echo();
    const first = await callAcp(config(), {
      cwd: process.cwd(),
      modelId: "test-gpt-test[high]",
      messages: [{ role: "user", content: "first question" }],
      reuseSession: true,
    });
    expect(first).toContain("sessions=1");
    expect(first).toContain("first question");

    const second = await callAcp(config(), {
      cwd: process.cwd(),
      modelId: "test-gpt-test[high]",
      messages: [
        { role: "user", content: "first question" },
        { role: "assistant", content: first },
        { role: "user", content: "second question" },
      ],
      reuseSession: true,
    });
    // Still the same vendor chat, and the old transcript is not replayed.
    expect(second).toContain("sessions=1");
    expect(second).toContain("second question");
    expect(second).not.toContain("first question");
  }, 20_000);

  test("opens a fresh session per call when reuse is off", async () => {
    echo();
    const messages = [{ role: "user", content: "hello" }];
    const first = await callAcp(config(), {
      cwd: process.cwd(),
      modelId: "test-gpt-test[high]",
      messages,
    });
    const second = await callAcp(config(), {
      cwd: process.cwd(),
      modelId: "test-gpt-test[high]",
      messages,
    });
    expect(first).toContain("sessions=1");
    expect(second).toContain("sessions=2");
  }, 20_000);

  test("starts a new session when the transcript diverges", async () => {
    echo();
    const first = await callAcp(config(), {
      cwd: process.cwd(),
      modelId: "test-gpt-test[high]",
      messages: [{ role: "user", content: "alpha" }],
      reuseSession: true,
    });
    expect(first).toContain("sessions=1");

    const second = await callAcp(config(), {
      cwd: process.cwd(),
      modelId: "test-gpt-test[high]",
      messages: [{ role: "user", content: "beta" }],
      reuseSession: true,
    });
    expect(second).toContain("sessions=2");
    expect(second).toContain("beta");
    expect(second).not.toContain("alpha");
  }, 20_000);
});

describe("ACP session cleanup", () => {
  const lifecycleLog = (): string => join(tmpdir(), `tensor-acp-lifecycle-${randomUUID()}.log`);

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

  const echo = (mode = "echo-prompt"): void => {
    process.env.FAKE_ACP_MODE = mode;
    shutdownAcpProvider("TEST");
  };

  test("deletes the reused chat when the Tensor session ends", async () => {
    echo();
    await withLog(async (path) => {
      const reply = await callAcp(config(), {
        cwd: process.cwd(),
        modelId: "test-gpt-test[high]",
        messages: [{ role: "user", content: "hello" }],
        reuseSession: true,
      });
      expect(reply).toContain("sessions=1");
      // The chat must stay while the session is active.
      expect(await readLog(path)).not.toContain("delete:fake-session");

      await deleteAcpChats("TEST");
      expect(await readLog(path)).toContain("delete:fake-session");
    });
  }, 20_000);

  test("deletes a one-shot session after the call", async () => {
    echo();
    await withLog(async (path) => {
      await callAcp(config(), {
        cwd: process.cwd(),
        modelId: "test-gpt-test[high]",
        messages: [{ role: "user", content: "hello" }],
      });
      expect(await readLog(path)).toContain("delete:fake-session");
    });
  }, 20_000);

  test("falls back to close when the agent does not advertise delete", async () => {
    echo("no-delete");
    await withLog(async (path) => {
      await callAcp(config(), {
        cwd: process.cwd(),
        modelId: "test-gpt-test[high]",
        messages: [{ role: "user", content: "hello" }],
        reuseSession: true,
      });

      await deleteAcpChats("TEST");
      const entries = await readLog(path);
      expect(entries).toContain("close:fake-session");
      expect(entries.some((entry) => entry.startsWith("delete:"))).toBe(false);
    });
  }, 20_000);
});

describe("ACP process failures", () => {
  const brokenConfig = (): AcpBackendConfig => ({
    key: "TEST",
    label: "Broken CLI",
    modelPrefix: "broken-",
    command: () =>
      JSON.stringify([
        process.execPath,
        "-e",
        'console.error("boom: wrong arch"); process.exit(7)',
      ]),
  });

  test("reports the exit code and stderr instead of a bare connection close", async () => {
    const probe = await probeAcp(brokenConfig(), process.cwd());
    expect(probe.ok).toBe(false);
    expect(probe.error).toContain("boom: wrong arch");
    expect(probe.error).toContain("adapter exited with code 7");
    expect(isNetworkError(new Error(probe.error ?? ""))).toBe(false);
  }, 20_000);
});
