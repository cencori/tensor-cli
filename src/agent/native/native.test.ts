import { describe, expect, test } from "bun:test";
import { buildNativeToolPrompt } from "../../tools/harness-prompts";
import { intentForTool, type MappedNativeCall, mapNativeCall } from "./map-call";
import { resolveNativeTarget } from "./target";
import {
  isNativeToolName,
  MUTATING_NATIVE_TOOLS,
  NATIVE_TOOL_NAMES,
  nativeToolDefinitions,
} from "./tool-schemas";

const visibleNames = (
  planMode: boolean,
  extra: { hasAgents?: boolean; allowWebSearch?: boolean } = {},
) => nativeToolDefinitions({ planMode, ...extra }).map((tool) => tool.function.name);

describe("native tool surface", () => {
  test("plan mode omits every mutating tool", () => {
    const names = visibleNames(true);
    for (const mutating of MUTATING_NATIVE_TOOLS) {
      expect(names).not.toContain(mutating);
    }
    expect(names).toContain("read");
    expect(names).toContain("grep");
    expect(names).toContain("glob");
    expect(names).toContain("lsp");
    expect(names).toContain("ask_user_question");
    // UI inspection is read-only, so it survives plan mode.
    expect(names).toContain("browser");
    expect(names).toContain("figma");
    expect(names).toContain("design_compare");
  });

  test("handoff_task is available in plan and build mode", () => {
    expect(visibleNames(true)).toContain("handoff_task");
    expect(visibleNames(false)).toContain("handoff_task");
    expect(visibleNames(true, { hasAgents: true })).toContain("handoff_task");
    expect(visibleNames(false, { hasAgents: true })).toContain("handoff_task");
  });

  test("invoke_agent is available in plan and build mode when delegation is enabled", () => {
    expect(visibleNames(true, { hasAgents: true })).toContain("invoke_agent");
    expect(visibleNames(false, { hasAgents: true })).toContain("invoke_agent");
  });

  test("plan mode keeps delegation/read-session tools alongside read-only tools", () => {
    const names = visibleNames(true, { hasAgents: true });
    expect(names).toContain("read_session");
    expect(names).toContain("handoff_task");
    expect(names).toContain("invoke_agent");
    expect(names).not.toContain("write");
    expect(names).not.toContain("edit");
    expect(names).not.toContain("shell");
  });

  test("build mode offers edit/write/shell but not append (write has a mode)", () => {
    const names = visibleNames(false);
    expect(names).toContain("edit");
    expect(names).toContain("write");
    expect(names).toContain("shell");
    expect(names).not.toContain("append");
  });

  test("invoke_agent is offered only when an agent exists", () => {
    expect(visibleNames(false)).not.toContain("invoke_agent");
    expect(visibleNames(false, { hasAgents: true })).toContain("invoke_agent");
  });

  test("web_search is removed when the session forbids the web", () => {
    expect(visibleNames(false, { allowWebSearch: false })).not.toContain("web_search");
  });

  test("every schema has a strict object parameter block", () => {
    for (const tool of nativeToolDefinitions({ planMode: false, hasAgents: true })) {
      expect(tool.type).toBe("function");
      expect(tool.function.description.length).toBeGreaterThan(20);
      expect(tool.function.parameters.type).toBe("object");
      expect(tool.function.parameters.additionalProperties).toBe(false);
      expect(Object.keys(tool.function.parameters.properties).length).toBeGreaterThan(0);
    }
  });

  test("the canonical name list matches the schemas", () => {
    for (const name of NATIVE_TOOL_NAMES) expect(isNativeToolName(name)).toBe(true);
    expect(isNativeToolName("rm")).toBe(false);
  });
});

describe("provider call mapping", () => {
  const call = (name: string, args: Record<string, unknown>) => ({
    id: "call_1",
    name,
    arguments: JSON.stringify(args),
  });

  test("accepts file_path/filePath aliases for read", () => {
    for (const key of ["path", "file_path", "filePath", "filename", "file"]) {
      const out = mapNativeCall(call("read", { [key]: "src/a.ts" }));
      expect(out.ok).toBe(true);
      if (out.ok) expect(out.value.decision.targetFile).toBe("src/a.ts");
    }
  });

  test("accepts oldText/newText aliases for edit", () => {
    const out = mapNativeCall(
      call("edit", { file_path: "a.ts", oldText: "before", newText: "after" }),
    );
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.value.decision.target).toBe("before");
      expect(out.value.decision.replacement).toBe("after");
    }
  });

  test("accepts camelCase oldString/newString and an empty replacement", () => {
    const out = mapNativeCall(call("edit", { path: "a.ts", oldString: "before", newString: "" }));
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.value.decision.target).toBe("before");
      expect(out.value.decision.replacement).toBe("");
    }
  });

  test("write mode append maps onto the internal append tool", () => {
    const out = mapNativeCall(call("write", { path: "a.ts", content: "x", mode: "append" }));
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.value.decision.tool).toBe("append");
      expect(out.value.decision.mode).toBe("append");
    }
  });

  test("write requires non-empty content", () => {
    const missing = mapNativeCall(call("write", { path: "a.ts", content: "   " }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("content");
  });

  test("bg action expands into the internal bg_* tool", () => {
    const out = mapNativeCall(call("bg", { action: "logs", target: "p1" }));
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.value.decision.tool).toBe("bg_logs");
    expect(mapNativeCall(call("bg", { action: "start" })).ok).toBe(false);
  });

  test("browser defaults to snapshot and keeps its operation", () => {
    const snap = mapNativeCall(call("browser", {}));
    expect(snap.ok).toBe(true);
    if (snap.ok) expect(snap.value.decision.operation).toBe("snapshot");

    const open = mapNativeCall(
      call("browser", { operation: "open", content: "http://localhost:3000" }),
    );
    expect(open.ok).toBe(true);
    if (open.ok) {
      expect(open.value.decision.operation).toBe("open");
      expect(open.value.decision.content).toBe("http://localhost:3000");
    }
  });

  test("figma requires the file URL and defaults to node", () => {
    const missing = mapNativeCall(call("figma", { operation: "node" }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("content");

    const ok = mapNativeCall(call("figma", { url: "https://figma.com/file/x" }));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.decision.operation).toBe("node");
      expect(ok.value.decision.content).toBe("https://figma.com/file/x");
    }
  });

  test("design_compare requires both URLs", () => {
    expect(mapNativeCall(call("design_compare", { content: "https://figma.com/x" })).ok).toBe(
      false,
    );
    expect(mapNativeCall(call("design_compare", { target: "http://localhost" })).ok).toBe(false);

    const ok = mapNativeCall(
      call("design_compare", {
        content: "https://figma.com/x?node-id=1",
        target: "http://localhost:3000",
        replacement: "#app",
      }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.decision.target).toBe("http://localhost:3000");
      expect(ok.value.decision.replacement).toBe("#app");
      expect(ok.value.intent).toBe("READ");
    }
  });

  test("invalid JSON and unknown tools fail closed", () => {
    const badJson = mapNativeCall({ id: "x", name: "read", arguments: "{" });
    expect(badJson.ok).toBe(false);
    const unknown = mapNativeCall(call("rm", { path: "a" }));
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toContain("Unknown tool");
  });

  test("invoke_agent accepts a model-only ad-hoc spawn", () => {
    const ok = mapNativeCall(
      call("invoke_agent", { model: "google/gemini-2.5-pro", task: "Write tests." }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.decision.content).toBe("");
      expect(ok.value.decision.target).toBe("Write tests.");
    }
    const missing = mapNativeCall(call("invoke_agent", {}));
    expect(missing.ok).toBe(false);
  });

  test("intent is derived from the tool, not supplied", () => {
    expect(intentForTool("read")).toBe("READ");
    expect(intentForTool("grep")).toBe("FIND");
    expect(intentForTool("edit")).toBe("CHANGE");
    expect(intentForTool("shell")).toBe("RUN");
    expect(intentForTool("ask_user_question")).toBe("ASK");
  });
});

describe("native target resolution", () => {
  const localDir = "/tmp/ws";

  const mapped = (name: string, args: Record<string, unknown>) => {
    const out = mapNativeCall({ id: "c", name, arguments: JSON.stringify(args) });
    if (!out.ok) throw new Error(out.error);
    return out.value;
  };

  // Bypass argument validation to reach the path rule itself.
  const pathless = (name: string) =>
    ({
      id: "c",
      name,
      intent: "READ",
      decision: { targetFile: null },
      args: {},
    }) as unknown as MappedNativeCall;

  test("file tools require a path", () => {
    for (const name of ["read", "edit", "write", "lsp"]) {
      const target = resolveNativeTarget(localDir, pathless(name));
      expect("error" in target).toBe(true);
    }
  });

  test("search tools fall back to the workspace root", () => {
    for (const name of ["grep", "glob"]) {
      const target = resolveNativeTarget(localDir, mapped(name, { pattern: "x" }));
      expect("error" in target).toBe(false);
      if (!("error" in target)) {
        expect(target.filePath).toBe(localDir);
        expect(target.displayPath).toBe(".");
      }
    }
  });

  test("pathless tools are not rejected", () => {
    const shell = resolveNativeTarget(localDir, mapped("shell", { command: "bun test" }));
    expect("error" in shell).toBe(false);
    if (!("error" in shell)) {
      expect(shell.filePath).toBe(localDir);
      expect(shell.displayPath).toBe("");
    }

    for (const name of ["web_search", "browser", "figma"]) {
      const args =
        name === "web_search"
          ? { query: "x" }
          : name === "browser"
            ? { operation: "snapshot" }
            : { content: "https://figma.com/file/x" };
      const target = resolveNativeTarget(localDir, mapped(name, args));
      expect("error" in target).toBe(false);
    }
  });

  test("a real path resolves under the workspace", () => {
    const target = resolveNativeTarget(localDir, mapped("read", { path: "src/a.ts" }));
    expect("error" in target).toBe(false);
    if (!("error" in target)) {
      expect(target.filePath).toBe("/tmp/ws/src/a.ts");
      expect(target.displayPath).toBe("src/a.ts");
    }
  });
});

describe("native prompt", () => {
  test("is a short tool-use prompt with no decision fields", () => {
    const prompt = buildNativeToolPrompt({ gitDetail: true });
    expect(prompt).not.toContain("needs_more_steps");
    expect(prompt).not.toContain('"intent"');
    expect(prompt).not.toContain('"plan"');
    expect(prompt).toContain("Call tools through the tool-calling interface");
    expect(prompt.length).toBeLessThan(3500);
  });

  test("prefers TENSOR.md / AGENTS.md over README.md", () => {
    expect(buildNativeToolPrompt()).toContain("TENSOR.md or AGENTS.md before README.md");
  });
});
