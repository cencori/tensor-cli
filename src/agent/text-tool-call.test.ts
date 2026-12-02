import { describe, expect, test } from "bun:test";
import { buildTextToolPrompt, parseTextToolCall, proseBeforeToolCall } from "./loop";
import { mapNativeCall } from "./native/map-call";
import { nativeToolDefinitions } from "./native/tool-schemas";
import { parseXmlToolCall } from "./step";

const dsml = [
  "<| | DSML | | calls>",
  '<| | DSML | | invoke name="glob">',
  '<| | DSML | | parameter name="pattern" string="true">*</ | | DSML | | parameter>',
  "</ | | DSML | | invoke>",
  "</ | | DSML | | calls>",
].join("\n");

const fullwidthDsml = [
  "<｜DSML｜calls>",
  '<｜DSML｜invoke name="glob">',
  '<｜DSML｜parameter name="pattern" string="true">*</｜DSML｜parameter>',
  "</｜DSML｜invoke>",
  "</｜DSML｜calls>",
].join("\n");

describe("text protocol recovery", () => {
  test("the text prompt also prefers TENSOR.md / AGENTS.md over README.md", () => {
    const prompt = buildTextToolPrompt(nativeToolDefinitions({ planMode: false }));
    expect(prompt).toContain("TENSOR.md or AGENTS.md before README.md");
  });

  test("parses the compact JSON call first", () => {
    expect(parseTextToolCall('{"tool":"read","args":{"path":"a.ts"}}')).toEqual({
      name: "read",
      args: { path: "a.ts" },
    });
  });

  test("falls back to a DSML call", () => {
    expect(parseXmlToolCall(dsml)).toEqual({ name: "glob", args: { pattern: "*" } });
    expect(parseXmlToolCall(fullwidthDsml)).toEqual({ name: "glob", args: { pattern: "*" } });
  });

  test("maps a recovered DSML call to a runnable decision", () => {
    const parsed = parseTextToolCall(dsml) ?? parseXmlToolCall(dsml);
    expect(parsed).not.toBeNull();
    if (!parsed) return;
    const mapped = mapNativeCall({
      id: "text_1_1",
      name: parsed.name,
      arguments: JSON.stringify(parsed.args),
    });
    expect(mapped.ok).toBe(true);
    if (!mapped.ok) return;
    expect(mapped.value.decision.tool).toBe("glob");
    expect(mapped.value.decision.content).toBe("*");
  });

  test("never renders a reply that is only a call", () => {
    expect(proseBeforeToolCall(dsml)).toBe("");
    expect(proseBeforeToolCall(fullwidthDsml)).toBe("");
    expect(proseBeforeToolCall('{"tool":"read","args":{"path":"a.ts"}}')).toBe("");
    expect(proseBeforeToolCall(`Let me look.\n${dsml}`)).toBe("Let me look.");
    expect(proseBeforeToolCall(`Let me look.\n${fullwidthDsml}`)).toBe("Let me look.");
  });

  test("keeps a normal final answer intact", () => {
    expect(proseBeforeToolCall("The project is a terminal coding agent.")).toBe(
      "The project is a terminal coding agent.",
    );
  });
});
