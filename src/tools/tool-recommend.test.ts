import { describe, expect, test } from "bun:test";
import { MAX_AVOID, MAX_RECOMMENDED, recommendTools } from "./tool-recommend";

describe("recommendTools", () => {
  test("is deterministic for the same task and options", () => {
    const task = "fix the failing test in src/agent/loop.ts";
    expect(recommendTools(task)).toEqual(recommendTools(task));
    expect(recommendTools(task, { planMode: true })).toEqual(
      recommendTools(task, { planMode: true }),
    );
  });

  test("always returns a bounded, non-empty shortlist", () => {
    for (const task of [
      "",
      "hello",
      "fix the bug in src/a.ts and run the tests",
      "open the figma frame and compare it to the live page",
    ]) {
      const rec = recommendTools(task);
      expect(rec.likely.length).toBeGreaterThan(0);
      expect(rec.likely.length).toBeLessThanOrEqual(MAX_RECOMMENDED);
      expect(rec.avoid.length).toBeLessThanOrEqual(MAX_AVOID);
      expect(rec.likely).toContain(rec.first);
    }
  });

  test("an empty task falls back to the search trunk", () => {
    const rec = recommendTools("");
    expect(rec.first).toBe("grep");
    expect(rec.likely).toEqual(expect.arrayContaining(["grep", "glob", "read"]));
  });

  test("a where-is question starts with grep", () => {
    const rec = recommendTools("where is the auth middleware defined?");
    expect(rec.first).toBe("grep");
    expect(rec.likely).toContain("glob");
    expect(rec.because).toContain("find the definition");
  });

  test("a named file starts with read", () => {
    const rec = recommendTools("fix the off-by-one in src/utils/math.ts");
    expect(rec.first).toBe("read");
    expect(rec.likely).toContain("edit");
  });

  test("a localized change recommends edit, not write", () => {
    const rec = recommendTools("update the error message in src/agent/loop.ts");
    expect(rec.likely).toContain("edit");
    expect(rec.first).not.toBe("write");
  });

  test("a new file is written directly", () => {
    const rec = recommendTools("create a new file src/tools/example.ts");
    expect(rec.first).toBe("write");
    expect(rec.because).toContain("new file");
  });

  test("running tests starts with check", () => {
    const rec = recommendTools("run the test suite");
    expect(rec.first).toBe("check");
    expect(rec.because).toContain("check command");
  });

  test("a git request starts with shell", () => {
    const rec = recommendTools("commit these changes");
    expect(rec.first).toBe("shell");
    expect(rec.because).toContain("git action");
  });

  test("deleting a file starts with delete, not shell", () => {
    const rec = recommendTools("delete the old config file");
    expect(rec.first).toBe("delete");
    expect(rec.because).toContain("delete tool");
  });

  test("an explicit mcp request recommends mcp even before discovery", () => {
    const rec = recommendTools("use the playwright mcp to open the login page");
    expect(rec.first).toBe("mcp");
    expect(rec.because).toContain("MCP server");
  });

  test("symbol work starts with lsp", () => {
    const rec = recommendTools("rename parseConfig to loadConfig and update all references");
    expect(rec.first).toBe("lsp");
    expect(rec.because).toContain("language-server");
  });

  test("a signature change starts with lsp", () => {
    const rec = recommendTools("change the signature of parseConfig");
    expect(rec.first).toBe("lsp");
    expect(rec.because).toContain("language-server");
  });

  test("a type error puts lsp on the shortlist", () => {
    const rec = recommendTools("fix the type error in src/agent/loop.ts");
    expect(rec.likely).toContain("lsp");
    expect(rec.because).toContain("language-server");
  });

  test("UI intent starts with ui", () => {
    const rec = recommendTools("open the page and take a screenshot");
    expect(rec.first).toBe("ui");
    expect(recommendTools("do the thing", { uiIntent: true }).first).toBe("ui");
  });

  test("a long-running process starts with bg", () => {
    const rec = recommendTools("start the dev server on port 3000");
    expect(rec.first).toBe("bg");
  });

  test("current external information starts with web_search", () => {
    const rec = recommendTools("what is the latest version of bun?");
    expect(rec.first).toBe("web_search");
  });

  test("a matching MCP tool starts with mcp", () => {
    const inventory =
      "playwright · 2 tools · browser_navigate(url) — Open a page; browser_snapshot()";
    const rec = recommendTools("use playwright to navigate to the login page", {
      mcpInventory: inventory,
    });
    expect(rec.first).toBe("mcp");
    expect(rec.because).toContain("MCP server");
  });

  test("a generic inventory word does not fake an MCP match", () => {
    const inventory = "files · 1 tool · read_file(path) — Read a file";
    const rec = recommendTools("read the config file", { mcpInventory: inventory });
    expect(rec.likely).not.toContain("mcp");
  });

  test("an unrelated tool is named in avoid", () => {
    const rec = recommendTools("explain src/agent/loop.ts");
    expect(rec.first).toBe("read");
    expect(rec.avoid).toContain("ui");
    expect(rec.avoid).toContain("bg");
  });

  test("plan mode removes mutating and executing tools", () => {
    const rec = recommendTools("fix the bug in src/agent/loop.ts and run the tests", {
      planMode: true,
    });
    expect(rec.likely).not.toContain("edit");
    expect(rec.likely).not.toContain("write");
    expect(rec.likely).not.toContain("shell");
    expect(rec.likely).not.toContain("bg");
    expect(rec.first).toBe("read");
  });
});
