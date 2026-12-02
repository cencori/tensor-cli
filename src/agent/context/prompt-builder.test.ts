import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "../../server/Models";
import type { NativeToolDefinition } from "../native/tool-schemas";
import {
  assemblePrompt,
  canonicalJson,
  hashString,
  messageFingerprint,
  PromptDriftTracker,
  type PromptRequest,
  toolFingerprint,
} from "./prompt-builder";

const user = (text: string): ChatMessage => ({ role: "user", content: text });
const assistant = (text: string): ChatMessage => ({ role: "assistant", content: text });

const tool = (name: string): NativeToolDefinition => ({
  type: "function",
  function: {
    name,
    description: `${name} tool`,
    parameters: { type: "object", properties: { path: { type: "string" } } },
  },
});

const request = (
  history: ChatMessage[],
  volatile?: ChatMessage[],
  tools: NativeToolDefinition[] = [tool("read")],
): PromptRequest => ({
  tools,
  systemPrompt: "You are a coding agent.",
  history,
  ...(volatile ? { volatile } : {}),
});

describe("canonicalJson", () => {
  test("sorts keys at every depth so insertion order cannot drift the prefix", () => {
    const a = { b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } };
    const b = { a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(hashString(canonicalJson(a))).toBe(hashString(canonicalJson(b)));
  });

  test("keeps array order", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
});

describe("assemblePrompt", () => {
  test("orders tools-free messages as system -> history -> volatile", () => {
    const history = [user("one"), assistant("two")];
    const volatile = [user("this step only")];
    const messages = assemblePrompt(request(history, volatile));

    expect(messages[0]).toEqual({ role: "system", content: "You are a coding agent." });
    expect(messages.slice(1, 3)).toEqual(history);
    expect(messages[3]).toEqual(volatile[0]);
  });

  test("volatile content never rewrites the history prefix", () => {
    const history = [user("stable")];
    const first = assemblePrompt(request(history, [user("turn 1")]));
    const second = assemblePrompt(request(history, [user("turn 2")]));

    expect(first.slice(0, 2).map(messageFingerprint)).toEqual(
      second.slice(0, 2).map(messageFingerprint),
    );
    expect(first[2]).not.toEqual(second[2]);
  });
});

describe("toolFingerprint", () => {
  test("is independent of object key insertion order", () => {
    const a: NativeToolDefinition = {
      type: "function",
      function: { name: "read", description: "read", parameters: { type: "object", properties: {} } },
    };
    const b = {
      function: { parameters: { properties: {}, type: "object" }, description: "read", name: "read" },
      type: "function",
    } as unknown as NativeToolDefinition;
    expect(toolFingerprint([a])).toBe(toolFingerprint([b]));
  });

  test("changes when the tool order changes", () => {
    expect(toolFingerprint([tool("read"), tool("edit")])).not.toBe(
      toolFingerprint([tool("edit"), tool("read")]),
    );
  });
});

describe("PromptDriftTracker", () => {
  test("stays quiet for an append-only prefix across steps", () => {
    const tracker = new PromptDriftTracker();
    const history: ChatMessage[] = [];

    expect(tracker.observe(request(history))).toBeNull();
    for (let step = 0; step < 5; step++) {
      history.push(user(`result ${step}`));
      expect(tracker.observe(request(history))).toBeNull();
    }
  });

  test("reports the first message that changed", () => {
    const tracker = new PromptDriftTracker();
    const history = [user("a"), user("b"), user("c")];

    expect(tracker.observe(request(history))).toBeNull();
    const rewritten = [user("a"), user("B"), user("c")];
    // Index 0 is the system message, so history index 1 is wire index 2.
    expect(tracker.observe(request(rewritten))).toEqual({ kind: "message", index: 2 });
  });

  test("reports a tools change before any message change", () => {
    const tracker = new PromptDriftTracker();
    const history = [user("a")];

    expect(tracker.observe(request(history))).toBeNull();
    expect(
      tracker.observe(request(history, undefined, [tool("read"), tool("edit")])),
    ).toEqual({ kind: "tools", index: -1 });
  });

  test("reports the cut index when batch compaction shortens the prefix", () => {
    const tracker = new PromptDriftTracker();
    const history = [user("a"), user("b"), user("c"), user("d")];

    expect(tracker.observe(request(history))).toBeNull();
    const condensed = [user("summary"), user("d")];
    // Wire index 1 is the first history message (index 0 is the system prompt).
    expect(tracker.observe(request(condensed))).toEqual({ kind: "message", index: 1 });
  });
});
