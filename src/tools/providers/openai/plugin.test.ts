import { afterEach, describe, expect, test } from "bun:test";
import type { Effort } from "../../../agent/effort";
import { callOpenAiDirect } from "./plugin";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const okResponse = () =>
  new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), { status: 200 });

describe("OpenAI reasoning effort", () => {
  const capture = async (effort: Effort) => {
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return okResponse();
    }) as unknown as typeof fetch;
    await callOpenAiDirect([{ role: "user", content: "x" }], "key", "gpt-5", 0.2, effort);
    return bodies[0];
  };

  test("sends low, medium and high unchanged", async () => {
    expect((await capture("low"))?.reasoning_effort).toBe("low");
    expect((await capture("medium"))?.reasoning_effort).toBe("medium");
    expect((await capture("high"))?.reasoning_effort).toBe("high");
  });

  test("maps max and ultra to OpenAI's highest accepted level", async () => {
    expect((await capture("max"))?.reasoning_effort).toBe("high");
    expect((await capture("ultra"))?.reasoning_effort).toBe("high");
  });

  test("retries without the field when the model rejects it", async () => {
    const bodies: Record<string, unknown>[] = [];
    let calls = 0;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      calls += 1;
      bodies.push(JSON.parse(String(init.body)));
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Unsupported parameter: 'reasoning_effort'",
              param: "reasoning_effort",
            },
          }),
          { status: 400 },
        );
      }
      return okResponse();
    }) as unknown as typeof fetch;

    expect(
      await callOpenAiDirect([{ role: "user", content: "x" }], "key", "gpt-4o", 0.2, "high"),
    ).toBe("hi");
    expect(calls).toBe(2);
    expect(bodies[0]?.reasoning_effort).toBe("high");
    expect(bodies[1]?.reasoning_effort).toBeUndefined();
  });
});
