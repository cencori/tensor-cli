import { describe, expect, test } from "bun:test";
import { fromGeminiCandidate, geminiSupportsNativeTools, toGeminiToolPayload } from "./plugin";

describe("Gemini native tool support", () => {
  test("accepts bare and models/-prefixed Gemini ids", () => {
    expect(geminiSupportsNativeTools("gemini-3.5-flash-lite")).toBe(true);
    expect(geminiSupportsNativeTools("models/gemini-2.5-pro")).toBe(true);
    expect(geminiSupportsNativeTools(" GEMINI-3.5-FLASH ")).toBe(true);
  });

  test("rejects Gemma and non-Gemini ids", () => {
    expect(geminiSupportsNativeTools("gemma-4-31b-it")).toBe(false);
    expect(geminiSupportsNativeTools("text-embedding-004")).toBe(false);
  });
});

describe("Gemini native tool payload", () => {
  test("replays a function call with its thought signature", () => {
    const { systemInstruction, contents } = toGeminiToolPayload([
      { role: "system", content: "You are a coding agent." },
      { role: "user", content: "TASK: read package.json" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "read", arguments: '{"path":"package.json"}' },
            thought_signature: "sig-1",
          },
        ],
      },
      {
        role: "tool",
        name: "read",
        tool_call_id: "call_1",
        content: '{"name":"basecodeTUI"}',
      },
    ]);

    expect(systemInstruction).toBe("You are a coding agent.");
    expect(contents[0]).toEqual({ role: "user", parts: [{ text: "TASK: read package.json" }] });
    expect(contents[1]).toEqual({
      role: "model",
      parts: [
        {
          functionCall: { name: "read", args: { path: "package.json" }, id: "call_1" },
          thoughtSignature: "sig-1",
        },
      ],
    });
    expect(contents[2]).toEqual({
      role: "user",
      parts: [
        {
          functionResponse: {
            name: "read",
            id: "call_1",
            response: { output: '{"name":"basecodeTUI"}' },
          },
        },
      ],
    });
  });

  test("merges consecutive turns with the same role", () => {
    const { contents } = toGeminiToolPayload([
      { role: "user", content: "first" },
      { role: "user", content: "second" },
    ]);

    expect(contents).toHaveLength(1);
    expect(contents[0]?.parts).toEqual([{ text: "first" }, { text: "second" }]);
  });

  test("keeps assistant prose before the call", () => {
    const { contents } = toGeminiToolPayload([
      {
        role: "assistant",
        content: "I'll look.",
        tool_calls: [
          {
            id: "call_2",
            type: "function",
            function: { name: "glob", arguments: '{"pattern":"*"}' },
          },
        ],
      },
    ]);

    expect(contents[0]?.parts[0]).toEqual({ text: "I'll look." });
    expect(contents[0]?.parts[1]).toEqual({
      functionCall: { name: "glob", args: { pattern: "*" }, id: "call_2" },
    });
  });
});

describe("Gemini native tool result", () => {
  test("captures text and calls with signatures", () => {
    const out = fromGeminiCandidate({
      finishReason: "STOP",
      content: {
        parts: [
          { text: "Looking." },
          {
            functionCall: { name: "read", args: { path: "a.ts" }, id: "call_9" },
            thoughtSignature: "sig-9",
          },
        ],
      },
    });

    expect(out.content).toBe("Looking.");
    expect(out.finishReason).toBe("stop");
    expect(out.toolCalls).toEqual([
      {
        id: "call_9",
        type: "function",
        function: { name: "read", arguments: '{"path":"a.ts"}' },
        thought_signature: "sig-9",
      },
    ]);
  });

  test("maps MAX_TOKENS to the loop's length reason", () => {
    const out = fromGeminiCandidate({
      finishReason: "MAX_TOKENS",
      content: { parts: [{ text: "partial" }] },
    });

    expect(out.finishReason).toBe("length");
  });

  test("an empty MALFORMED_FUNCTION_CALL is an error, not an answer", () => {
    expect(() =>
      fromGeminiCandidate({
        finishReason: "MALFORMED_FUNCTION_CALL",
        content: { parts: [{ text: "" }] },
      }),
    ).toThrow(/MALFORMED_FUNCTION_CALL/);
  });
});
