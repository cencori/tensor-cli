import { afterEach, describe, expect, test } from "bun:test";
import {
  ANTIGRAVITY_SYSTEM_INSTRUCTION,
  ANTIGRAVITY_USER_AGENT,
} from "../subscriptions/antigravity";
import {
  AntigravitySseParser,
  buildAntigravityRequest,
  callAntigravityDirect,
  clearAdvertisedAntigravityModels,
  extractAntigravityText,
  resolveAntigravityModelId,
  streamAntigravityDirect,
  toAntigravityModelInfo,
} from "./plugin";

const credentials = { accessToken: "access-token", projectId: "project-1" };

const collect = async (gen: AsyncGenerator<string>): Promise<string[]> => {
  const out: string[] = [];
  for await (const chunk of gen) out.push(chunk);
  return out;
};

describe("buildAntigravityRequest", () => {
  test("wraps a Gemini payload in the Antigravity envelope", () => {
    const body = buildAntigravityRequest(
      [
        { role: "system", content: "SYSTEM RULES" },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "bye" },
      ],
      credentials,
      "antigravity-gemini-3-pro",
      0.4,
      1234,
      "agent-test",
    );

    expect(body).toMatchObject({
      project: "project-1",
      model: "gemini-3-pro-low",
      requestType: "agent",
      userAgent: "antigravity",
      requestId: "agent-test",
    });

    const request = body.request as Record<string, unknown>;
    const system = request.systemInstruction as {
      role: string;
      parts: Array<{ text: string }>;
    };
    expect(system.role).toBe("user");
    expect(system.parts[0]?.text.startsWith(ANTIGRAVITY_SYSTEM_INSTRUCTION)).toBe(true);
    expect(system.parts[0]?.text).toContain("SYSTEM RULES");

    expect(request.contents).toEqual([
      { role: "user", parts: [{ text: "hello" }] },
      { role: "model", parts: [{ text: "hi" }] },
      { role: "user", parts: [{ text: "bye" }] },
    ]);
    expect(request.generationConfig).toEqual({ temperature: 0.4, maxOutputTokens: 1234 });
  });

  test("keeps Google-native and data-URL media parts", () => {
    const body = buildAntigravityRequest(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { inlineData: { mimeType: "image/png", data: "AAAA" } },
            {
              type: "image_url",
              image_url: { url: "data:image/jpeg;base64,BBBB" },
            },
            { type: "text", text: "done" },
          ],
        },
      ],
      credentials,
      "gemini-3-flash",
      0.2,
      100,
      "agent-test",
    );

    const contents = (body.request as { contents: Array<{ parts: unknown[] }> }).contents;
    expect(contents[0]?.parts).toEqual([
      { text: "look" },
      { inlineData: { mimeType: "image/png", data: "AAAA" } },
      { inlineData: { mimeType: "image/jpeg", data: "BBBB" } },
      { text: "done" },
    ]);
  });

  test("uses the Antigravity system instruction when no system message exists", () => {
    const body = buildAntigravityRequest(
      [{ role: "user", content: "hi" }],
      credentials,
      "gemini-3-flash",
      0.2,
      100,
      "agent-test",
    );
    const system = (body.request as { systemInstruction: { parts: Array<{ text: string }> } })
      .systemInstruction;
    expect(system.parts[0]?.text).toBe(ANTIGRAVITY_SYSTEM_INSTRUCTION);
  });
});

describe("extractAntigravityText", () => {
  test("reads wrapped and unwrapped candidates", () => {
    const payload = {
      candidates: [{ content: { parts: [{ text: "hello " }, { text: "world" }] } }],
    };
    expect(extractAntigravityText(payload)).toBe("hello world");
    expect(extractAntigravityText({ response: payload })).toBe("hello world");
  });

  test("skips thought parts", () => {
    const payload = {
      candidates: [
        {
          content: {
            parts: [{ text: "secret reasoning", thought: true }, { text: "visible" }],
          },
        },
      ],
    };
    expect(extractAntigravityText(payload)).toBe("visible");
  });

  test("supports Anthropic-style content blocks and arrays of chunks", () => {
    expect(
      extractAntigravityText({ content: [{ type: "text", text: "a" }, { type: "tool_use" }] }),
    ).toBe("a");
    expect(
      extractAntigravityText([
        { content: [{ type: "text", text: "a" }] },
        { response: { candidates: [{ content: { parts: [{ text: "b" }] } }] } },
      ]),
    ).toBe("ab");
  });

  test("returns an empty string for unusable payloads", () => {
    expect(extractAntigravityText(null)).toBe("");
    expect(extractAntigravityText({ candidates: [] })).toBe("");
  });
});

describe("AntigravitySseParser", () => {
  test("handles lines split across network chunks", () => {
    const parser = new AntigravitySseParser();
    const first = parser.push('data: {"response":{"candidates":[{"content":{"parts":[{"text":"he');
    expect(first).toEqual([]);

    const rest =
      'llo"}]}}]}}\n\ndata: {"response":{"candidates":[{"content":{"parts":[{"text":" world"}]}}]}}\n';
    expect(parser.push(rest)).toEqual(["hello", " world"]);
    expect(parser.flush()).toEqual([]);
  });

  test("accepts CRLF, ignores comments and malformed JSON, and stops at [DONE]", () => {
    const parser = new AntigravitySseParser();
    expect(
      parser.push(
        ': keep-alive\r\ndata: not-json\r\ndata: {"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}}\r\ndata: [DONE]\r\n',
      ),
    ).toEqual(["ok"]);
  });

  test("flushes a final line without a trailing newline", () => {
    const parser = new AntigravitySseParser();
    expect(
      parser.push('data: {"response":{"candidates":[{"content":{"parts":[{"text":"tail"}]}}]}}'),
    ).toEqual([]);
    expect(parser.flush()).toEqual(["tail"]);
  });
});

describe("toAntigravityModelInfo", () => {
  test("prefixes selectable chat models and filters internal entries", () => {
    const models = toAntigravityModelInfo({
      models: {
        "gemini-3-pro-low": { displayName: "Gemini 3 Pro (low)" },
        "claude-sonnet-4-6-thinking": { displayName: "Claude Sonnet 4.6" },
        "gemini-3-flash-image": { displayName: "Image" },
        "gemini-3-pro-tiered": { displayName: "Router" },
        "gemini-3-disabled": { displayName: "Disabled", disabled: true },
        "gemini-3-hidden": { displayName: "Hidden", selectable: false },
        "internal-model": { displayName: "Internal" },
      },
    });

    expect(models.map((model) => model.id)).toEqual([
      "antigravity-gemini-3-pro-low",
      "antigravity-claude-sonnet-4-6-thinking",
    ]);
    expect(models[0]?.name).toBe("Gemini 3 Pro (low) (Antigravity)");
  });
});

describe("resolveAntigravityModelId", () => {
  afterEach(() => clearAdvertisedAntigravityModels());

  test("defaults Gemini 3 Pro to the low thinking tier", () => {
    expect(resolveAntigravityModelId("antigravity-gemini-3-pro")).toBe("gemini-3-pro-low");
    expect(resolveAntigravityModelId("gemini-3.1-pro")).toBe("gemini-3.1-pro-low");
  });

  test("keeps an explicit tier on Pro", () => {
    expect(resolveAntigravityModelId("antigravity-gemini-3-pro-high")).toBe("gemini-3-pro-high");
  });

  test("drops a tier from Gemini 3 Flash", () => {
    expect(resolveAntigravityModelId("antigravity-gemini-3-flash-high")).toBe("gemini-3-flash");
    expect(resolveAntigravityModelId("gemini-3-flash")).toBe("gemini-3-flash");
  });

  test("sends advertised tier-suffixed ids verbatim", () => {
    toAntigravityModelInfo({ models: { "gemini-3.8-flash-low": { displayName: "Flash" } } });
    expect(resolveAntigravityModelId("antigravity-gemini-3.8-flash-low")).toBe(
      "gemini-3.8-flash-low",
    );
  });

  test("leaves Claude ids untouched", () => {
    expect(resolveAntigravityModelId("antigravity-claude-opus-4-6-thinking")).toBe(
      "claude-opus-4-6-thinking",
    );
  });
});

describe("transport", () => {
  afterEach(() => clearAdvertisedAntigravityModels());
  test("direct call sends the bearer token and parses the answer", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      seenInit = init;
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "answer" }] } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const text = await callAntigravityDirect(
      [{ role: "user", content: "hi" }],
      credentials,
      "antigravity-gemini-3-flash",
      0.2,
      100,
      fetchImpl,
    );

    expect(text).toBe("answer");
    expect(seenUrl).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent");
    const headers = new Headers(seenInit?.headers);
    expect(headers.get("Authorization")).toBe("Bearer access-token");
    expect(headers.get("User-Agent")).toBe(ANTIGRAVITY_USER_AGENT);
  });

  test("direct call reports the provider's HTTP error", async () => {
    const fetchImpl = (async () =>
      new Response("quota exhausted", {
        status: 429,
        statusText: "Too Many Requests",
      })) as unknown as typeof fetch;

    await expect(
      callAntigravityDirect(
        [{ role: "user", content: "hi" }],
        credentials,
        "antigravity-gemini-3-flash",
        0.2,
        100,
        fetchImpl,
      ),
    ).rejects.toThrow(/429 Too Many Requests.*quota exhausted/);
  });

  test("stream call parses SSE chunks end to end", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"response":{"candidates":[{"content":{"parts":[{"text":"Hello"}]}}]}}\n',
          ),
        );
        controller.enqueue(
          encoder.encode(
            'data: {"response":{"candidates":[{"content":{"parts":[{"text":" again"}]}}]}}\n',
          ),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n"));
        controller.close();
      },
    });

    const fetchImpl = (async (input: string | URL | Request) => {
      expect(String(input)).toContain("/v1internal:streamGenerateContent?alt=sse");
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;

    const chunks = await collect(
      streamAntigravityDirect(
        [{ role: "user", content: "hi" }],
        credentials,
        "antigravity-gemini-3-flash",
        0.2,
        100,
        fetchImpl,
      ),
    );

    expect(chunks).toEqual(["Hello", " again"]);
  });
});
