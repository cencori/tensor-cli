import { describe, expect, test } from "bun:test";
import { type ChatClient, retryingCencoriClient, shouldRetryCencori } from "./inference";

const chatOnly = (
  chat: ChatClient["ai"]["chat"],
  chatStream: ChatClient["ai"]["chatStream"] = () => {
    throw new Error("not used");
  },
): ChatClient => ({ ai: { chat, chatStream } });

describe("shouldRetryCencori", () => {
  test("retries transient failures the SDK flattened into a message", () => {
    expect(shouldRetryCencori(new Error("Cencori API error: Too Many Requests"))).toBe(true);
    expect(shouldRetryCencori(new Error("Cencori API error: Internal Server Error"))).toBe(true);
    expect(shouldRetryCencori(new Error("Cencori API error: Bad Gateway"))).toBe(true);
    expect(shouldRetryCencori(new Error("Cencori API error: Unknown error"))).toBe(true);
    expect(shouldRetryCencori(new Error("fetch failed"))).toBe(true);
  });

  test("keeps terminal failures terminal", () => {
    expect(shouldRetryCencori(new Error("Cencori API error: Unauthorized"))).toBe(false);
    expect(shouldRetryCencori(new Error("Cencori API error: Invalid API key"))).toBe(false);
    expect(shouldRetryCencori(new Error("Cencori API error: Not Found"))).toBe(false);
    expect(shouldRetryCencori(new Error("Cencori API error: insufficient quota"))).toBe(false);
  });

  test("honours SDK-shaped status codes", () => {
    expect(shouldRetryCencori({ statusCode: 503, message: "unavailable" })).toBe(true);
    expect(shouldRetryCencori({ statusCode: 401, message: "unauthorized" })).toBe(false);
  });
});

describe("retryingCencoriClient", () => {
  test("retries a transient chat failure, then returns the answer", async () => {
    let calls = 0;
    const client = chatOnly(async () => {
      calls += 1;
      if (calls < 3) throw new Error("Cencori API error: Too Many Requests");
      return { content: "ok" };
    });

    await expect(
      retryingCencoriClient(client).ai.chat({ model: "m", messages: [] }),
    ).resolves.toEqual({ content: "ok" });
    expect(calls).toBe(3);
  });

  test("does not retry a rejected key", async () => {
    let calls = 0;
    const client = chatOnly(async () => {
      calls += 1;
      throw new Error("Cencori API error: Invalid API key");
    });

    await expect(
      retryingCencoriClient(client).ai.chat({ model: "m", messages: [] }),
    ).rejects.toThrow("Invalid API key");
    expect(calls).toBe(1);
  });

  test("retries the initial stream request, then yields it once", async () => {
    let attempts = 0;
    const client = chatOnly(
      async () => ({ content: "" }),
      () => ({
        async *[Symbol.asyncIterator]() {
          attempts += 1;
          if (attempts === 1) throw new Error("Cencori API error: Bad Gateway");
          yield { delta: "a" };
          yield { delta: "b" };
        },
      }),
    );

    const out: string[] = [];
    for await (const chunk of retryingCencoriClient(client).ai.chatStream({
      model: "m",
      messages: [],
    })) {
      out.push(chunk.delta);
    }

    expect(out).toEqual(["a", "b"]);
    expect(attempts).toBe(2);
  });

  test("does not replay a stream that failed after emitting a chunk", async () => {
    let attempts = 0;
    const client = chatOnly(
      async () => ({ content: "" }),
      () => ({
        async *[Symbol.asyncIterator]() {
          attempts += 1;
          yield { delta: "a" };
          throw new Error("Cencori API error: Internal Server Error");
        },
      }),
    );

    const out: string[] = [];
    const consume = async (): Promise<void> => {
      for await (const chunk of retryingCencoriClient(client).ai.chatStream({
        model: "m",
        messages: [],
      })) {
        out.push(chunk.delta);
      }
    };
    await expect(consume()).rejects.toThrow("Internal Server Error");
    expect(out).toEqual(["a"]);
    expect(attempts).toBe(1);
  });
});
