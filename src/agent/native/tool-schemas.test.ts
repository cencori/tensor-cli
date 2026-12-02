import { describe, expect, test } from "bun:test";
import { nativeToolDefinitions } from "./tool-schemas";

const names = (planMode: boolean): string[] =>
  nativeToolDefinitions({ planMode, hasAgents: true, allowWebSearch: true }).map(
    (tool) => tool.function.name,
  );

describe("nativeToolDefinitions", () => {
  test("returns the same array for the same options", () => {
    const first = nativeToolDefinitions({ planMode: false, hasAgents: true, allowWebSearch: true });
    const second = nativeToolDefinitions({
      planMode: false,
      hasAgents: true,
      allowWebSearch: true,
    });
    expect(second).toBe(first);
  });

  test("ignores the insertion order of the options object", () => {
    const a = nativeToolDefinitions({ planMode: false, hasAgents: true, allowWebSearch: true });
    const b = nativeToolDefinitions({
      allowWebSearch: true,
      hasAgents: true,
      planMode: false,
    } as Parameters<typeof nativeToolDefinitions>[0]);
    expect(b).toBe(a);
  });

  test("plan mode removes every mutating tool", () => {
    const plan = names(true);
    expect(plan).toContain("read");
    expect(plan).not.toContain("edit");
    expect(plan).not.toContain("write");
    expect(plan).not.toContain("shell");
  });

  test("build mode keeps the mutating tools in a fixed order", () => {
    const build = names(false);
    expect(build.indexOf("edit")).toBeLessThan(build.indexOf("write"));
    expect(build.indexOf("write")).toBeLessThan(build.indexOf("shell"));
    expect(names(false)).toEqual(build);
  });

  test("web search can be excluded without reordering the rest", () => {
    const withWeb = nativeToolDefinitions({
      planMode: false,
      hasAgents: true,
      allowWebSearch: true,
    }).map((tool) => tool.function.name);
    const withoutWeb = nativeToolDefinitions({
      planMode: false,
      hasAgents: true,
      allowWebSearch: false,
    }).map((tool) => tool.function.name);

    expect(withoutWeb).not.toContain("web_search");
    expect(withoutWeb).toEqual(withWeb.filter((name) => name !== "web_search"));
  });

  test("the lsp schema advertises every navigation and mutation operation", () => {
    const lsp = nativeToolDefinitions({ planMode: false, hasAgents: false, allowWebSearch: true })
      .find((tool) => tool.function.name === "lsp")
      ?.function.description.toLowerCase();
    for (const operation of [
      "symbols",
      "definition",
      "references",
      "hover",
      "diagnostics",
      "rename",
      "format",
    ]) {
      expect(lsp).toContain(operation);
    }
  });

  test("read, edit and check steer symbol work to lsp", () => {
    const descriptions = new Map(
      nativeToolDefinitions({ planMode: false, hasAgents: false, allowWebSearch: true }).map(
        (tool) => [tool.function.name, tool.function.description.toLowerCase()],
      ),
    );
    expect(descriptions.get("read")).toContain("lsp");
    expect(descriptions.get("edit")).toContain("lsp");
    expect(descriptions.get("check")).toContain("lsp diagnostics");
  });
});
