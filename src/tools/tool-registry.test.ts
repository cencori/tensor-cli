import { describe, expect, test } from "bun:test";
import { isBatchableTool } from "../agent/reflection";
import { withStepDefaults } from "../agent/step";
import { buildNextStepPrompt } from "./harness-prompts";
import { nextStepSchema } from "./harness-schemas";
import {
  CORE_TOOL_NAMES,
  DEFERRED_TOOL_NAMES,
  deferredSchemaForError,
  parseToolHelpNames,
  preloadToolGroups,
  renderToolHelp,
  resolveToolEntries,
  toolIndexLines,
} from "./tool-registry";

const prompt = (lazyTools: boolean) =>
  JSON.parse(
    buildNextStepPrompt("src/a.ts", "pointer", {
      gitDetail: false,
      lazyTools,
    }),
  ) as Record<string, unknown>;

const stringValues = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (value && typeof value === "object")
    return Object.values(value as Record<string, unknown>).flatMap(stringValues);
  return [];
};

describe("tool registry", () => {
  test("core and deferred sets do not overlap", () => {
    const core = new Set(CORE_TOOL_NAMES);
    for (const name of DEFERRED_TOOL_NAMES) expect(core.has(name)).toBe(false);
  });

  test("every deferred tool has exactly one index signature", () => {
    const index = toolIndexLines().join("\n");
    for (const name of DEFERRED_TOOL_NAMES) expect(index).toContain(`${name}(`);
  });

  test("the index is one line per deferred tool", () => {
    const lines = toolIndexLines();
    expect(lines).toHaveLength(3);
    expect(lines.some((l) => l.includes("bg(action"))).toBe(true);
    expect(lines.some((l) => l.includes("ui(action"))).toBe(true);
    expect(lines.some((l) => l.includes("web_search("))).toBe(true);
  });

  test("bg and ui are single tools, not groups", () => {
    expect(resolveToolEntries("bg").map((e) => e.name)).toEqual(["bg"]);
    expect(resolveToolEntries("ui").map((e) => e.name)).toEqual(["ui"]);
  });

  test("tool_help renders full fields and notes from the same definition", () => {
    const help = renderToolHelp(["bg"]);
    expect(help).toContain('"tool": "bg"');
    expect(help).toContain('"action"');
    expect(help).toContain("start | list | logs | kill");
    expect(renderToolHelp(["mcp"])).toContain("servers | tools | call");
    expect(renderToolHelp(["nope"])).toContain("Unknown tool");
  });

  test("parses comma and space separated lookups", () => {
    expect(parseToolHelpNames("bg, mcp web_search")).toEqual(["bg", "mcp", "web_search"]);
  });

  test("schema-in-error gives a retry everything it needs", () => {
    const schema = deferredSchemaForError("web_search");
    expect(schema).toContain('"content"');
    expect(deferredSchemaForError("read")).toBe("");
    const retry = nextStepSchema.parse(
      withStepDefaults({ intent: "FIND", tool: "web_search", content: "bun sqlite rows" }),
    );
    expect(retry.tool).toBe("web_search");
  });

  test("tool_help is a batchable read-only lookup", () => {
    expect(isBatchableTool("tool_help")).toBe(true);
  });

  test("preloads ui for UI intent and bg for background work", () => {
    expect(
      preloadToolGroups("open the page", {
        uiIntent: true,
        hasMcpInventory: false,
        directExternalAction: false,
      }),
    ).toEqual(["ui"]);
    // mcp is a core tool now, so an MCP inventory needs no preload.
    expect(
      preloadToolGroups("use the playwright mcp to open google", {
        uiIntent: false,
        hasMcpInventory: true,
        directExternalAction: true,
      }),
    ).toEqual([]);
    expect(
      preloadToolGroups("start the dev server", {
        uiIntent: false,
        hasMcpInventory: false,
        directExternalAction: false,
      }),
    ).toEqual(["bg"]);
  });
});

describe("lazy decision prompt", () => {
  test("uses index lines instead of the full deferred policies", () => {
    const lazy = prompt(true);
    expect(lazy.deferredTools).toBeDefined();
    const text = JSON.stringify(lazy);
    expect(text).toContain("web_search(query)");
    expect(text).not.toContain("Results arrive next turn in a '[Web search results]' block.");
    expect(text).not.toContain("bg runs a long-running command");
  });

  test("the off switch restores full schemas and removes the index", () => {
    const eager = prompt(false);
    expect(eager.deferredTools).toBeUndefined();
    const text = JSON.stringify(eager);
    expect(text).toContain("Results arrive next turn in a '[Web search results]' block.");
    expect(text).toContain("bg runs a long-running command");
  });

  test("intent comes before tool in the schema object", () => {
    const keys = Object.keys(prompt(true).outputSchema as Record<string, unknown>);
    expect(keys.indexOf("intent")).toBeGreaterThan(-1);
    expect(keys.indexOf("intent")).toBeLessThan(keys.indexOf("tool"));
  });

  test("the routing block stays under 120 words and shows three wrong-to-right fixes", () => {
    const routing = prompt(true).routing as Record<string, unknown>;
    const words = stringValues(routing)
      .join(" ")
      .split(/\s+/)
      .filter((w) => /[A-Za-z]/.test(w));
    expect(words.length).toBeLessThan(120);
    const wrong = routing.wrong as string[];
    expect(wrong).toHaveLength(3);
    expect(wrong[0]).toContain("edit(");
    expect(wrong[1]).toContain("read(");
    expect(wrong[2]).toContain("grep(");
  });
});
