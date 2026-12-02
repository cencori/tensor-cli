import { describe, expect, test } from "bun:test";
import {
  ANTHROPIC_INTERLEAVED_THINKING_BETA,
  type AnthropicResponse,
  type ChatMessage,
  completeAnthropic,
  toAnthropicMessages,
  toAnthropicRequest,
  toChatResponse,
} from "./plugin";

const signed = { type: "thinking" as const, thinking: "weigh the options", signature: "sig-1" };
const redacted = { type: "redacted_thinking" as const, data: "opaque-1" };

describe("native thinking round-trip", () => {
  test("toChatResponse captures signed and redacted blocks", () => {
    const response: AnthropicResponse = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-x",
      content: [signed, redacted, { type: "text", text: "answer" }],
      stop_reason: "end_turn",
    };
    const chat = toChatResponse(response, "fallback");
    expect(chat.choices[0]?.message.thinking).toEqual([signed, redacted]);
    expect(chat.choices[0]?.message.content).toBe("answer");
  });

  test("toAnthropicMessages replays thinking before text and tool calls", () => {
    const message: ChatMessage = {
      role: "assistant",
      content: "calling a tool",
      thinking: [signed, redacted],
      tool_calls: [
        {
          id: "tool_1",
          type: "function",
          function: { name: "read", arguments: '{"targetFile":"a.ts"}' },
        },
      ],
    };
    const { messages } = toAnthropicMessages([message]);
    const blocks = messages[0]?.content;
    expect(Array.isArray(blocks)).toBe(true);
    if (!Array.isArray(blocks)) throw new Error("expected block content");
    expect(blocks[0]).toEqual(signed);
    expect(blocks[1]).toEqual(redacted);
    expect(blocks[2]).toEqual({ type: "text", text: "calling a tool" });
    expect(blocks[3]?.type).toBe("tool_use");
  });

  test("a full mock round-trip keeps the signature verbatim", async () => {
    const captured: Record<string, unknown>[] = [];
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      captured.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      const body: AnthropicResponse = {
        id: "msg_2",
        type: "message",
        role: "assistant",
        model: "claude-x",
        content: [signed, { type: "text", text: "done" }],
        stop_reason: "end_turn",
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const response = await completeAnthropic(
      {
        model: "claude-x",
        max_tokens: 4_000,
        temperature: 0.2,
        messages: [{ role: "user", content: "think about it" }],
        thinking: { type: "enabled", budget_tokens: 2_000 },
      },
      { apiKey: "test", model: "claude-x", fetch: mockFetch },
    );

    // The request asked for thinking, dropped the incompatible temperature, and
    // left room for the JSON decision above the reasoning budget.
    const sent = captured[0] as Record<string, unknown>;
    expect(sent.thinking).toEqual({ type: "enabled", budget_tokens: 2_000 });
    expect(sent.temperature).toBeUndefined();
    expect(Number(sent.max_tokens)).toBeGreaterThan(2_000);

    const reply = response.choices[0]?.message;
    expect(reply?.thinking).toEqual([signed]);

    // Replay the reply as the next assistant message and confirm the signature
    // survives translation back to the provider.
    const replay: ChatMessage = {
      role: "assistant",
      content: reply?.content ?? "",
      thinking: reply?.thinking,
    };
    const { messages } = toAnthropicMessages([{ role: "user", content: "go" }, replay]);
    const blocks = messages[1]?.content;
    if (!Array.isArray(blocks)) throw new Error("expected block content");
    expect(blocks[0]).toEqual(signed);
  });

  test("brief budgets below the Anthropic floor are not sent as thinking", () => {
    const body = toAnthropicRequest(
      {
        model: "claude-x",
        max_tokens: 2_500,
        temperature: 0.1,
        messages: [{ role: "user", content: "hi" }],
      },
      { model: "claude-x", maxTokens: 2_500 },
    );
    expect(body.thinking).toBeUndefined();
    expect(body.temperature).toBe(0.1);
  });

  test("enabling thinking sends the interleaved-thinking beta header", async () => {
    const headers: Record<string, string>[] = [];
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      headers.push({ ...(init?.headers as Record<string, string>) });
      const body: AnthropicResponse = {
        id: "msg_3",
        type: "message",
        role: "assistant",
        model: "claude-x",
        content: [signed, { type: "text", text: "ok" }],
        stop_reason: "end_turn",
      };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;

    await completeAnthropic(
      {
        model: "claude-x",
        max_tokens: 4_000,
        messages: [{ role: "user", content: "hi" }],
        thinking: { type: "enabled", budget_tokens: 2_000 },
      },
      { apiKey: "test", model: "claude-x", fetch: mockFetch },
    );

    expect(headers[0]?.["anthropic-beta"]).toContain(ANTHROPIC_INTERLEAVED_THINKING_BETA);
  });
});
