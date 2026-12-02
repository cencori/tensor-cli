import { describe, expect, test } from "bun:test";
import { toolMayMutateWorkspace } from "./loop";

describe("toolMayMutateWorkspace", () => {
  test("successful file mutations invalidate cached checks", () => {
    for (const tool of ["write", "edit", "append", "lsp"] as const) {
      expect(toolMayMutateWorkspace(tool, {}, true)).toBe(true);
    }
  });

  test("read-only tools and failed mutations keep cached checks", () => {
    for (const tool of ["read", "grep", "glob", "web_search", "load_skill", "tool_help"] as const) {
      expect(toolMayMutateWorkspace(tool, {}, false)).toBe(false);
    }
    expect(toolMayMutateWorkspace("write", {}, false)).toBe(false);
    expect(toolMayMutateWorkspace("lsp", { operation: "diagnostics" }, false)).toBe(false);
  });

  test("shell is mutating unless the allowlist proves it read-only", () => {
    expect(toolMayMutateWorkspace("shell", { cmd: "git status --short" }, false)).toBe(false);
    expect(toolMayMutateWorkspace("shell", { cmd: "rg foo src" }, false)).toBe(false);
    expect(toolMayMutateWorkspace("shell", { cmd: "cat package.json | head" }, false)).toBe(false);
    expect(toolMayMutateWorkspace("shell", { cmd: "bun install" }, false)).toBe(true);
    expect(toolMayMutateWorkspace("shell", { cmd: "echo hi > out.txt" }, false)).toBe(true);
    expect(toolMayMutateWorkspace("shell", { cmd: null }, false)).toBe(false);
  });

  test("mcp call mutates; discovery operations do not", () => {
    expect(toolMayMutateWorkspace("mcp", { operation: "call" }, false)).toBe(true);
    expect(toolMayMutateWorkspace("mcp", { operation: "servers" }, false)).toBe(false);
    expect(toolMayMutateWorkspace("mcp", { operation: undefined }, false)).toBe(false);
    expect(toolMayMutateWorkspace("mcp", { operation: "tools" }, false)).toBe(false);
  });
});
