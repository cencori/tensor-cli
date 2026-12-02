import { afterEach, describe, expect, test } from "bun:test";
import { callDeepSeekDirect } from "./plugin";

const originalFetch = globalThis.fetch;
const originalEnv = {
  base: process.env.TENSOR_API_RETRY_BASE_MS,
  retries: process.env.TENSOR_API_RETRIES,
};

const restore = () => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries({
    TENSOR_API_RETRY_BASE_MS: originalEnv.base,
    TENSOR_API_RETRIES: originalEnv.retries,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

afterEach(restore);

const okResponse = () =>
  new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), { status: 200 });

describe("callDeepSeekDirect retries", () => {
  test("retries a 503 and then succeeds", async () => {
    process.env.TENSOR_API_RETRY_BASE_MS = "1";
    process.env.TENSOR_API_RETRIES = "2";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return calls < 3 ? new Response("overloaded", { status: 503 }) : okResponse();
    }) as unknown as typeof fetch;

    const content = await callDeepSeekDirect([{ role: "user", content: "x" }], "key");
    expect(content).toBe("hi");
    expect(calls).toBe(3);
  });

  test("retries a plain 429", async () => {
    process.env.TENSOR_API_RETRY_BASE_MS = "1";
    process.env.TENSOR_API_RETRIES = "2";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return calls < 2 ? new Response("rate limit exceeded", { status: 429 }) : okResponse();
    }) as unknown as typeof fetch;

    expect(await callDeepSeekDirect([{ role: "user", content: "x" }], "key")).toBe("hi");
    expect(calls).toBe(2);
  });

  test("does not retry an exhausted quota", async () => {
    process.env.TENSOR_API_RETRY_BASE_MS = "1";
    process.env.TENSOR_API_RETRIES = "5";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('{"error":{"code":"insufficient_quota"}}', { status: 429 });
    }) as unknown as typeof fetch;

    await expect(callDeepSeekDirect([{ role: "user", content: "x" }], "key")).rejects.toThrow(
      "insufficient_quota",
    );
    expect(calls).toBe(1);
  });

  test("does not retry a rejected key", async () => {
    process.env.TENSOR_API_RETRY_BASE_MS = "1";
    process.env.TENSOR_API_RETRIES = "5";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("unauthorized", { status: 401 });
    }) as unknown as typeof fetch;

    await expect(callDeepSeekDirect([{ role: "user", content: "x" }], "key")).rejects.toThrow(
      "401",
    );
    expect(calls).toBe(1);
  });
});

describe("DeepSeek reasoning effort", () => {
  const capture = async (effort: "low" | "medium" | "high" | "max" | "ultra") => {
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return okResponse();
    }) as unknown as typeof fetch;
    await callDeepSeekDirect([{ role: "user", content: "x" }], "key", "deepseek-chat", 0.2, effort);
    return bodies[0];
  };

  test("maps each level onto the API's tiers", async () => {
    expect((await capture("low"))?.reasoning_effort).toBe("low");
    expect((await capture("medium"))?.reasoning_effort).toBe("high");
    expect((await capture("high"))?.reasoning_effort).toBe("high");
    expect((await capture("max"))?.reasoning_effort).toBe("max");
    expect((await capture("ultra"))?.reasoning_effort).toBe("max");
  });

  test("retries without the field when the model rejects it", async () => {
    process.env.TENSOR_API_RETRY_BASE_MS = "1";
    process.env.TENSOR_API_RETRIES = "0";
    const bodies: Record<string, unknown>[] = [];
    let calls = 0;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      calls += 1;
      bodies.push(JSON.parse(String(init.body)));
      if (calls === 1) {
        return new Response('{"error":{"message":"unknown parameter reasoning_effort"}}', {
          status: 400,
        });
      }
      return okResponse();
    }) as unknown as typeof fetch;

    expect(
      await callDeepSeekDirect(
        [{ role: "user", content: "x" }],
        "key",
        "deepseek-chat",
        0.2,
        "max",
      ),
    ).toBe("hi");
    expect(calls).toBe(2);
    expect(bodies[0]?.reasoning_effort).toBe("max");
    expect(bodies[1]?.reasoning_effort).toBeUndefined();
  });
});
