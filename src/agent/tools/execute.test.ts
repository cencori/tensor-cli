import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveMcpConfig, setMcpClientFactoryForTest } from "../../tools/mcp";
import type { SearchBudget } from "../../tools/webUtils/fireCrawlWebSearch";
import { ChangeTracker } from "../integrity/falsification";
import { type ExecuteDeps, executeBuiltinTool } from "./execute";
import { shutdownLsp } from "./lsp";

const dirs: string[] = [];

const workspace = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "tensor-exec-"));
  dirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const deps = (localDir: string, actions: string[] = []): ExecuteDeps => ({
  localDir,
  completedActions: actions,
  searchBudget: {} as SearchBudget,
  markRepoMapDirty: () => {},
  onTaskBranch: () => {},
});

const call = (over: Partial<Parameters<typeof executeBuiltinTool>[0]>) => ({
  tool: "read" as const,
  targetFile: "a.ts",
  displayPath: "a.ts",
  filePath: "",
  content: null,
  target: null,
  replacement: null,
  cmd: null,
  ...over,
});

const run = async (input: Parameters<typeof executeBuiltinTool>[0], d: ExecuteDeps) => {
  const gen = executeBuiltinTool(input, d);
  let next = await gen.next();
  while (!next.done) next = await gen.next();
  return next.value;
};

describe("executeBuiltinTool", () => {
  test("writes a file, records the action and returns verified content", async () => {
    const dir = await workspace();
    const path = join(dir, "a.ts");
    const actions: string[] = [];
    const out = await run(
      call({ tool: "write", filePath: path, content: "export const a = 1;\n" }),
      deps(dir, actions),
    );
    expect(out.mutationSucceeded).toBe(true);
    expect(out.failed).toBe(false);
    expect(out.verifiedContent).toContain("export const a = 1;");
    expect(actions[0]).toContain("Wrote");
    expect(await readFile(path, "utf8")).toBe("export const a = 1;\n");
  });

  test("a no-op write is reported as no change and is not counted as a mutation", async () => {
    const dir = await workspace();
    const path = join(dir, "a.ts");
    await writeFile(path, "same\n");
    const actions: string[] = [];
    const out = await run(call({ tool: "write", filePath: path, content: "same\n" }), {
      ...deps(dir, actions),
      changeTracker: new ChangeTracker(dir),
    });

    expect(out.mutationSucceeded).toBe(false);
    expect(out.failed).toBe(true);
    expect(out.noChange).toBe(true);
    expect(out.output).toContain("No change detected");
    expect(out.output).toContain("byte-for-byte");
    expect(actions).toEqual([]);
  });

  test("a no-op edit is reported as no change and is not counted as a mutation", async () => {
    const dir = await workspace();
    const path = join(dir, "a.ts");
    await writeFile(path, "same\n");
    const actions: string[] = [];
    const out = await run(
      call({ tool: "edit", filePath: path, target: "same", replacement: "same" }),
      { ...deps(dir, actions), changeTracker: new ChangeTracker(dir) },
    );

    expect(out.mutationSucceeded).toBe(false);
    expect(out.failed).toBe(true);
    expect(out.noChange).toBe(true);
    expect(out.output).toContain("No change detected");
    expect(actions).toEqual([]);
  });

  test("a real edit is counted when the hash moves", async () => {
    const dir = await workspace();
    const path = join(dir, "a.ts");
    await writeFile(path, "before\n");
    const actions: string[] = [];
    const out = await run(
      call({ tool: "edit", filePath: path, target: "before", replacement: "after" }),
      { ...deps(dir, actions), changeTracker: new ChangeTracker(dir) },
    );

    expect(out.mutationSucceeded).toBe(true);
    expect(out.failed).toBe(false);
    expect(actions).toEqual(["Edited a.ts"]);
  });

  test("marks the repo map dirty only when write creates a new path", async () => {
    const dir = await workspace();
    const path = join(dir, "a.ts");
    let dirty = 0;
    const tracked = { ...deps(dir), markRepoMapDirty: () => void dirty++ };

    await run(call({ tool: "write", filePath: path, content: "one\n" }), tracked);
    expect(dirty).toBe(1);

    await run(call({ tool: "write", filePath: path, content: "two\n" }), tracked);
    expect(dirty).toBe(1);
  });

  test("marks the repo map dirty only when append creates a new path", async () => {
    const dir = await workspace();
    const path = join(dir, "a.ts");
    let dirty = 0;
    const tracked = { ...deps(dir), markRepoMapDirty: () => void dirty++ };

    await run(call({ tool: "append", filePath: path, content: "one\n" }), tracked);
    expect(dirty).toBe(1);

    await run(call({ tool: "append", filePath: path, content: "two\n" }), tracked);
    expect(dirty).toBe(1);
    expect(await readFile(path, "utf8")).toBe("one\ntwo\n");
  });

  test("reads a file and reports its line count", async () => {
    const dir = await workspace();
    const path = join(dir, "a.ts");
    await run(call({ tool: "write", filePath: path, content: "one\ntwo\n" }), deps(dir));
    const out = await run(
      call({ tool: "read", filePath: path, readBody: "one\ntwo\n" }),
      deps(dir),
    );
    expect(out.output).toStartWith("one\ntwo\n");
    expect(out.output).toMatch(/\[hash [0-9a-f]{12}\]$/);
    expect(out.readOk).toBe(true);
    expect(out.readLines).toBe(2);
    expect(out.failed).toBe(false);
  });

  test("failed read is reported", async () => {
    const dir = await workspace();
    const out = await run(call({ tool: "read", filePath: join(dir, "nope.ts") }), deps(dir));
    expect(out.output).toBe("Failed to read file.");
    expect(out.readOk).toBe(false);
    expect(out.failed).toBe(true);
  });

  test("empty write is skipped", async () => {
    const dir = await workspace();
    const out = await run(
      call({ tool: "write", filePath: join(dir, "a.ts"), content: "   " }),
      deps(dir),
    );
    expect(out.mutationSucceeded).toBe(false);
    expect(out.failed).toBe(true);
    expect(out.output).toContain("Write skipped");
  });

  test("grep finds matching lines and records the action", async () => {
    const dir = await workspace();
    await run(
      call({
        tool: "write",
        targetFile: "src/a.ts",
        displayPath: "src/a.ts",
        filePath: join(dir, "src/a.ts"),
        content: "const needle = 1;\nconst other = 2;\n",
      }),
      deps(dir),
    );
    const actions: string[] = [];
    const out = await run(
      call({
        tool: "grep",
        targetFile: null,
        displayPath: ".",
        filePath: dir,
        content: "needle",
      }),
      deps(dir, actions),
    );
    expect(out.failed).toBe(false);
    expect(out.output).toContain("src/a.ts:1:");
    expect(actions[0]).toContain("Grepped");
  });

  test("grep without a pattern is a failure", async () => {
    const dir = await workspace();
    const out = await run(
      call({ tool: "grep", targetFile: null, displayPath: ".", filePath: dir, content: "   " }),
      deps(dir),
    );
    expect(out.failed).toBe(true);
    expect(out.output).toContain("Failed to grep");
  });

  test("glob lists matching files", async () => {
    const dir = await workspace();
    await run(
      call({
        tool: "write",
        targetFile: "src/a.ts",
        displayPath: "src/a.ts",
        filePath: join(dir, "src/a.ts"),
        content: "export {};\n",
      }),
      deps(dir),
    );
    const out = await run(
      call({
        tool: "glob",
        targetFile: null,
        displayPath: ".",
        filePath: dir,
        content: "**/*.ts",
      }),
      deps(dir),
    );
    expect(out.failed).toBe(false);
    expect(out.output).toContain("src/a.ts");
  });

  test("lsp delegates to the language server and records the action", async () => {
    const dir = await workspace();
    const path = join(dir, "a.ts");
    await writeFile(path, "const answer = 42;\n");
    const previousCommand = process.env.TENSOR_LSP_COMMAND;
    const previousTimeout = process.env.TENSOR_LSP_TIMEOUT_MS;
    process.env.TENSOR_LSP_COMMAND = JSON.stringify([
      process.execPath,
      join(import.meta.dir, "__fixtures__", "fake-lsp-server.ts"),
    ]);
    process.env.TENSOR_LSP_TIMEOUT_MS = "15000";
    try {
      const actions: string[] = [];
      const out = await run(
        call({ tool: "lsp", filePath: path, operation: "diagnostics" }),
        deps(dir, actions),
      );
      expect(out.failed).toBe(false);
      expect(out.output).toContain("2 diagnostics:");
      expect(actions[0]).toContain("Ran LSP diagnostics");
    } finally {
      shutdownLsp();
      if (previousCommand === undefined) delete process.env.TENSOR_LSP_COMMAND;
      else process.env.TENSOR_LSP_COMMAND = previousCommand;
      if (previousTimeout === undefined) delete process.env.TENSOR_LSP_TIMEOUT_MS;
      else process.env.TENSOR_LSP_TIMEOUT_MS = previousTimeout;
    }
  });

  test("mcp dispatches a call through a configured server", async () => {
    const dir = await workspace();
    const configPath = join(dir, "MCP.json");
    saveMcpConfig(
      { mcpServers: { demo: { type: "http", url: "http://127.0.0.1:9999/mcp" } } },
      configPath,
    );
    const previous = process.env.TENSOR_MCP_CONFIG;
    process.env.TENSOR_MCP_CONFIG = configPath;
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    setMcpClientFactoryForTest(async () => ({
      listTools: async () => ({ tools: [{ name: "echo" }] }),
      callTool: async (params: { name: string; arguments?: Record<string, unknown> }) => {
        calls.push({ tool: params.name, args: params.arguments ?? {} });
        return { content: [{ type: "text", text: `echo: ${String(params.arguments?.text)}` }] };
      },
      close: async () => {},
    }));
    try {
      const actions: string[] = [];
      const out = await run(
        call({
          tool: "mcp",
          targetFile: null,
          operation: "call",
          content: "demo",
          target: "echo",
          replacement: '{"text":"hi"}',
        }),
        deps(dir, actions),
      );
      expect(out.failed).toBe(false);
      expect(out.output).toContain("echo: hi");
      expect(calls).toEqual([{ tool: "echo", args: { text: "hi" } }]);
      expect(actions[0]).toContain("MCP call demo/echo");
    } finally {
      setMcpClientFactoryForTest(null);
      if (previous === undefined) delete process.env.TENSOR_MCP_CONFIG;
      else process.env.TENSOR_MCP_CONFIG = previous;
    }
  });

  test("loads a saved skill through the injected callback", async () => {
    const dir = await workspace();
    const seen: string[] = [];
    const out = await run(
      call({ tool: "load_skill" as never, targetFile: null, content: "React/Forms" }),
      {
        ...deps(dir),
        loadSkill: async (name) => {
          seen.push(name);
          return `Loaded ${name}`;
        },
      },
    );
    expect(seen).toEqual(["React/Forms"]);
    expect(out.output).toBe("Loaded React/Forms");
    expect(out.failed).toBe(false);
  });

  test("unknown tool is a failure with the valid tool list", async () => {
    const dir = await workspace();
    const out = await run(call({ tool: "bogus" as never }), deps(dir));
    expect(out.failed).toBe(true);
    expect(out.output).toContain("Unknown tool");
  });
});
