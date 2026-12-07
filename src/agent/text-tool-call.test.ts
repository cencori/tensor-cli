import { describe, expect, test } from "bun:test";
import { buildTextToolPrompt, parseTextToolCall, proseBeforeToolCall } from "./loop";
import { mapNativeCall } from "./native/map-call";
import { nativeToolDefinitions } from "./native/tool-schemas";
import { parseXmlToolCall, recoverMalformedToolCall } from "./step";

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

describe("malformed tool-call recovery", () => {
  const toolNames = ["read", "grep", "glob", "shell", "write", "edit"];

  test("recovers a leaked template token and a missing object prefix", () => {
    const raw =
      '<|placeholder_no_186|>glob","args":{"pattern":"{TENSOR.md,AGENTS.md,README.md}"}}';
    expect(recoverMalformedToolCall(raw, { toolNames })).toEqual({
      name: "glob",
      args: { pattern: "{TENSOR.md,AGENTS.md,README.md}" },
    });
  });

  test("recovers an OpenAI-style name/arguments object", () => {
    expect(
      recoverMalformedToolCall('{"name":"read","arguments":{"path":"src/a.ts"}}', {
        toolNames,
      }),
    ).toEqual({ name: "read", args: { path: "src/a.ts" } });
  });

  test("a Jev-preferred tool wins over an earlier prose mention", () => {
    const raw = 'I will read the file first.\n<|x|>glob","args":{"pattern":"*"}';
    expect(
      recoverMalformedToolCall(raw, { toolNames, preferredName: "glob" }),
    ).toEqual({ name: "glob", args: { pattern: "*" } });
  });

  test("does not invent a call from prose that merely mentions a tool", () => {
    expect(
      recoverMalformedToolCall("I will read the file and then explain it.", { toolNames }),
    ).toBeNull();
  });

  test("returns null when the call has no parseable arguments", () => {
    expect(recoverMalformedToolCall('<|x|>glob","args":not-json', { toolNames })).toBeNull();
  });

  test("recovers a JSON object with name/parameters fields (Mistral-style)", () => {
    const raw = 'I need to inspect files. {"name":"read","parameters":{"path":"README.md"}}';
    expect(recoverMalformedToolCall(raw, { toolNames })).toEqual({
      name: "read",
      args: { path: "README.md" },
    });
  });

  test("recovers a call when args are in a nested arguments key after tool name text", () => {
    const raw = 'tool_call: glob arguments: {"pattern":"src/**/*.ts"}';
    expect(recoverMalformedToolCall(raw, { toolNames })).toEqual({
      name: "glob",
      args: { pattern: "src/**/*.ts" },
    });
  });

  test("prefers the earliest call-like tool name in mixed text", () => {
    const raw = 'I should use grep then maybe read. grep {"pattern":"TODO","path":"src"}';
    expect(recoverMalformedToolCall(raw, { toolNames })).toEqual({
      name: "grep",
      args: { pattern: "TODO", path: "src" },
    });
  });
});
