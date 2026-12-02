import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMcpServer,
  clearMcpResultStore,
  deriveCapabilities,
  describeInputSchema,
  formatMcpInventory,
  formatMcpStatus,
  isMcpToolAllowed,
  isReadOnlyMcpOp,
  listMcpTools,
  loadMcpConfig,
  type McpClientLike,
  type McpInventoryServer,
  type McpServerConfig,
  type McpToolInfo,
  mcpIntentHint,
  mcpPolicyMatches,
  mcpServerSnapshot,
  mcpServerStatuses,
  mcpToolInventory,
  normalizeServerConfig,
  parseMcpShellCommand,
  removeMcpServer,
  runMcpTool,
  saveMcpConfig,
  setMcpClientFactoryForTest,
  validateMcpArgs,
} from "./mcp";
import { clearMcpStats, formatMcpStats, mcpStatsSnapshot } from "./mcp-stats";

const dirs: string[] = [];

const tempConfig = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "tensor-mcp-"));
  dirs.push(dir);
  return join(dir, "MCP.json");
};

afterEach(() => {
  setMcpClientFactoryForTest(null);
  clearMcpResultStore();
  clearMcpStats();
  delete process.env.TENSOR_MCP_CONFIG;
  delete process.env.TENSOR_MCP_DISCOVERY;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("mcp config", () => {
  test("normalizes url and command shorthands", () => {
    expect(normalizeServerConfig({ url: "http://127.0.0.1:3845/mcp" })).toEqual({
      type: "http",
      url: "http://127.0.0.1:3845/mcp",
    });
    expect(normalizeServerConfig({ command: "npx", args: ["-y", "pkg"] })).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "pkg"],
    });
    expect(normalizeServerConfig({ type: "stdio", command: "" })).toBeNull();
    expect(normalizeServerConfig({ nothing: true })).toBeNull();
  });

  test("round-trips servers through the config file", () => {
    const path = tempConfig();
    saveMcpConfig(
      { mcpServers: { figma: { type: "http", url: "http://127.0.0.1:3845/mcp" } } },
      path,
    );
    expect(existsSync(path)).toBe(true);
    expect(loadMcpConfig(path).mcpServers.figma).toEqual({
      type: "http",
      url: "http://127.0.0.1:3845/mcp",
    });
  });

  test("adds and removes a server", async () => {
    const path = tempConfig();
    addMcpServer("github", { type: "stdio", command: "npx" }, path);
    expect(loadMcpConfig(path).mcpServers.github).toBeDefined();
    expect(await removeMcpServer("github", path)).toBe(true);
    expect(await removeMcpServer("github", path)).toBe(false);
    expect(loadMcpConfig(path).mcpServers.github).toBeUndefined();
  });

  test("describes input schema arguments", () => {
    expect(
      describeInputSchema({
        type: "object",
        required: ["nodeId"],
        properties: { nodeId: { type: "string" }, depth: { type: "number" } },
      }),
    ).toBe("nodeId:string, depth?:number");
  });

  test("treats listing as read-only and call as side-effecting", () => {
    expect(isReadOnlyMcpOp("servers")).toBe(true);
    expect(isReadOnlyMcpOp("tools")).toBe(true);
    expect(isReadOnlyMcpOp("call")).toBe(false);
  });
});

describe("mcp tool", () => {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];

  function configure(): string {
    const path = tempConfig();
    saveMcpConfig(
      {
        mcpServers: {
          demo: { type: "http", url: "http://127.0.0.1:9999/mcp" },
        },
      },
      path,
    );
    process.env.TENSOR_MCP_CONFIG = path;
    setMcpClientFactoryForTest(async () => ({
      listTools: async () => ({
        tools: [
          {
            name: "echo",
            description: "Echo text",
            inputSchema: { properties: { text: { type: "string" } } },
          },
        ],
      }),
      callTool: async (params: { name: string; arguments?: Record<string, unknown> }) => {
        calls.push({ tool: params.name, args: params.arguments ?? {} });
        return { content: [{ type: "text", text: `echo: ${String(params.arguments?.text)}` }] };
      },
      close: async () => {},
    }));
    return path;
  }

  test("lists servers with their tool count", async () => {
    configure();
    const result = await runMcpTool({ localDir: process.cwd(), operation: "servers" });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("demo · 1 tool");
  });

  test("lists tools and schemas", async () => {
    configure();
    const result = await runMcpTool({
      localDir: process.cwd(),
      operation: "tools",
      content: "demo",
    });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("echo (text?:string) — Echo text");
  });

  test("calls a tool with JSON arguments", async () => {
    configure();
    const result = await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "demo",
      target: "echo",
      replacement: '{"text":"hi"}',
    });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("echo: hi");
    expect(calls[0]).toEqual({ tool: "echo", args: { text: "hi" } });
  });

  test("accepts an object for arguments and server/tool in content", async () => {
    configure();
    const objectArgs = await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "demo",
      target: "echo",
      replacement: { text: "object" },
    });
    expect(objectArgs.ok).toBe(true);
    expect(calls.at(-1)).toEqual({ tool: "echo", args: { text: "object" } });

    const combined = await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "demo/echo",
      replacement: { text: "slash" },
    });
    expect(combined.ok).toBe(true);
    expect(calls.at(-1)).toEqual({ tool: "echo", args: { text: "slash" } });
  });

  test("rejects an unknown server and bad JSON", async () => {
    configure();
    const unknown = await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "nope",
      target: "echo",
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.output).toContain("Unknown MCP server");

    const bad = await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "demo",
      target: "echo",
      replacement: "[1,2]",
    });
    expect(bad.ok).toBe(false);
    expect(bad.output).toContain("JSON object");
  });

  test("counts configured and running servers without probing", async () => {
    const path = tempConfig();
    saveMcpConfig(
      {
        mcpServers: {
          demo: { type: "http", url: "http://127.0.0.1:9999/mcp" },
          idle: { type: "http", url: "http://127.0.0.1:9998/mcp" },
        },
      },
      path,
    );
    process.env.TENSOR_MCP_CONFIG = path;
    setMcpClientFactoryForTest(async () => ({
      listTools: async () => ({ tools: [] }),
      callTool: async () => ({ content: [] }),
      close: async () => {},
    }));

    expect(mcpServerSnapshot()).toEqual({ configured: 2, running: 0 });

    await listMcpTools("demo", loadMcpConfig(path).mcpServers.demo as McpServerConfig);
    expect(mcpServerSnapshot()).toEqual({ configured: 2, running: 1 });
  });

  test("reports status for a connected server", async () => {
    configure();
    const statuses = await mcpServerStatuses();
    expect(statuses).toHaveLength(1);
    const first = statuses[0];
    if (!first) throw new Error("missing status");
    expect(formatMcpStatus(first)).toContain("demo · 1 tool");
  });

  test("uses a reconnect hint for a disconnected server", () => {
    const line = formatMcpStatus({
      name: "demo",
      config: { type: "http", url: "http://127.0.0.1:3845/mcp" },
      connected: false,
      toolCount: 0,
      error: "MCP error -32001: Request timed out",
    });
    expect(line).toContain("MCP disconnected");
    expect(line).toContain("/mcp-auth demo");
    expect(line).not.toContain("-32001");
  });

  test("explains that nothing is configured", async () => {
    process.env.TENSOR_MCP_CONFIG = tempConfig();
    const result = await runMcpTool({ localDir: process.cwd(), operation: "servers" });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("/mcp-add");
  });

  test("listMcpTools surfaces a connection failure", async () => {
    const path = tempConfig();
    saveMcpConfig({ mcpServers: { demo: { type: "http", url: "http://127.0.0.1:1/mcp" } } }, path);
    setMcpClientFactoryForTest(async () => {
      throw new Error("connect ECONNREFUSED");
    });
    await expect(
      listMcpTools("demo", loadMcpConfig(path).mcpServers.demo as McpServerConfig),
    ).rejects.toThrow("ECONNREFUSED");
  });

  test("includes a stdio server's stderr when it exits", async () => {
    if (process.platform === "win32") return;
    const path = tempConfig();
    saveMcpConfig(
      {
        mcpServers: {
          broken: {
            type: "stdio",
            command: "sh",
            args: ["-c", "echo 'module not found: some-package' >&2; exit 1"],
          },
        },
      },
      path,
    );
    await expect(
      listMcpTools("broken", loadMcpConfig(path).mcpServers.broken as McpServerConfig),
    ).rejects.toThrow("module not found: some-package");
  });
});

describe("mcp discovery", () => {
  function configure(
    tools: Array<{ name: string; description?: string; inputSchema?: unknown }>,
  ): void {
    const path = tempConfig();
    saveMcpConfig(
      { mcpServers: { figma: { type: "http", url: "http://127.0.0.1:3845/mcp" } } },
      path,
    );
    process.env.TENSOR_MCP_CONFIG = path;
    setMcpClientFactoryForTest(async () => ({
      listTools: async () => ({ tools }),
      callTool: async () => ({ content: [] }),
      close: async () => {},
    }));
  }

  test("lists connected servers and their tools for the decision prompt", async () => {
    configure([
      {
        name: "get_design_context",
        description: "Read the selected Figma frame",
        inputSchema: { properties: { nodeId: { type: "string" } } },
      },
    ]);
    const inventory = await mcpToolInventory();
    expect(inventory).toHaveLength(1);
    expect(inventory[0]?.connected).toBe(true);
    const text = formatMcpInventory(inventory);
    expect(text).toContain("figma · 1 tools");
    expect(text).toContain("get_design_context(nodeId?:string)");
    expect(text).toContain("Read the selected Figma frame");
  });

  test("marks a configured but unreachable server without hiding it", async () => {
    const path = tempConfig();
    saveMcpConfig({ mcpServers: { dead: { type: "http", url: "http://127.0.0.1:1/mcp" } } }, path);
    process.env.TENSOR_MCP_CONFIG = path;
    setMcpClientFactoryForTest(async () => {
      throw new Error("connect ECONNREFUSED");
    });
    const inventory = await mcpToolInventory();
    expect(inventory[0]?.connected).toBe(false);
    expect(formatMcpInventory(inventory)).toContain("dead · not running yet");
  });

  test("lists every tool name so browser_navigate is not hidden by a cap", async () => {
    const tools: McpToolInfo[] = Array.from({ length: 25 }, (_, index) => ({
      name: `browser_tool_${index}`,
      description: "does a thing",
    }));
    tools[12] = {
      name: "browser_navigate",
      description: "Navigate to a URL",
      inputSchema: { required: ["url"], properties: { url: { type: "string" } } },
    };
    const text = formatMcpInventory([
      { name: "playwright-mcp", target: "bunx @playwright/mcp", connected: true, tools },
    ]);
    expect(text).toContain("browser_navigate(url:string)");
    expect(text).toContain("browser_tool_24");
    expect(text.length).toBeLessThan(2_001);
  });

  test("a verbose server does not push another server out of the inventory", () => {
    const verbose: McpToolInfo[] = Array.from({ length: 16 }, (_, index) => ({
      name: `everything_tool_${index}`,
      description: "x".repeat(80),
    }));
    const playwright: McpToolInfo[] = Array.from({ length: 25 }, (_, index) => ({
      name: `browser_tool_${index}`,
      description: "y",
    }));
    playwright[12] = {
      name: "browser_navigate",
      description: "Navigate to a URL",
      inputSchema: { required: ["url"], properties: { url: { type: "string" } } },
    };
    const text = formatMcpInventory([
      { name: "everything-mcp", target: "x", connected: true, tools: verbose },
      { name: "playwright-mcp", target: "y", connected: true, tools: playwright },
    ]);
    expect(text).toContain("playwright-mcp");
    expect(text).toContain("browser_navigate");
  });

  test("keeps every running server and tool visible past the detail cap", () => {
    const inventory = Array.from({ length: 6 }, (_, index) => ({
      name: `server-${index}`,
      target: "x",
      connected: true,
      tools: [
        {
          name: `tool_${index}`,
          description: "does a thing",
          inputSchema: { properties: { arg: { type: "string" } } },
        },
      ],
    }));
    const text = formatMcpInventory(inventory);
    for (let index = 0; index < inventory.length; index++) {
      expect(text).toContain(`server-${index}`);
      expect(text).toContain(`tool_${index}`);
    }
    expect(text.length).toBeLessThanOrEqual(6_000);
  });

  test("names servers that do not fit instead of dropping them", () => {
    const inventory = Array.from({ length: 4 }, (_, index) => ({
      name: `server-${index}`,
      target: "x",
      connected: true,
      tools: Array.from({ length: 10 }, (_, tool) => ({
        name: `tool_${index}_${tool}`,
        description: "does a thing",
      })),
    }));
    const text = formatMcpInventory(inventory, { maxChars: 200 });
    expect(text).toContain("server-0");
    expect(text).toContain("more server(s):");
    expect(text).toContain("server-1");
    expect(text).toContain("server-3");
    expect(text.length).toBeLessThanOrEqual(200);
  });

  test("TENSOR_MCP_DISCOVERY=0 skips the per-turn probe", async () => {
    configure([{ name: "echo" }]);
    process.env.TENSOR_MCP_DISCOVERY = "0";
    expect(await mcpToolInventory()).toEqual([]);
  });
});

describe("mcp awareness and reliability", () => {
  function configureRich(overrides: Partial<McpClientLike> = {}): string {
    const path = tempConfig();
    saveMcpConfig(
      { mcpServers: { demo: { type: "http", url: "http://127.0.0.1:9999/mcp" } } },
      path,
    );
    process.env.TENSOR_MCP_CONFIG = path;
    setMcpClientFactoryForTest(async () => ({
      listTools: async () => ({
        tools: [
          {
            name: "echo",
            description: "Echo text",
            inputSchema: {
              type: "object",
              required: ["text"],
              properties: {
                text: { type: "string" },
                mode: { type: "string", enum: ["a", "b"] },
              },
            },
            annotations: { readOnlyHint: true },
          },
          {
            name: "delete_thing",
            description: "Delete a thing",
            inputSchema: { properties: { id: { type: "string" } } },
            annotations: { destructiveHint: true },
          },
        ],
      }),
      callTool: async (params: { name: string; arguments?: Record<string, unknown> }) => ({
        content: [{ type: "text", text: `ok ${params.name}` }],
      }),
      getInstructions: () => "Use echo for text.",
      listResources: async () => ({
        resources: [{ uri: "file:///a.txt", name: "A", mimeType: "text/plain" }],
      }),
      readResource: async (params: { uri: string }) => ({
        contents: [{ uri: params.uri, text: "resource body", mimeType: "text/plain" }],
      }),
      listPrompts: async () => ({
        prompts: [
          {
            name: "greet",
            description: "Say hi",
            arguments: [{ name: "who", required: true }],
          },
        ],
      }),
      getPrompt: async (params: { name: string; arguments?: Record<string, string> }) => ({
        description: "Greeting",
        messages: [
          { role: "user", content: { type: "text", text: `hi ${String(params.arguments?.who)}` } },
        ],
      }),
      close: async () => {},
      ...overrides,
    }));
    return path;
  }

  test("normalizes per-server allow/deny policy", () => {
    expect(
      normalizeServerConfig({
        url: "http://127.0.0.1:9999/mcp",
        allow: ["browser_*"],
        deny: ["browser_close"],
      }),
    ).toEqual({
      type: "http",
      url: "http://127.0.0.1:9999/mcp",
      allow: ["browser_*"],
      deny: ["browser_close"],
    });
  });

  test("validates required fields, primitive types and enums", () => {
    const schema = {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string" },
        timeout: { type: "number" },
        mode: { type: "string", enum: ["fast", "slow"] },
      },
    };
    expect(validateMcpArgs(schema, {})).toEqual(['"url" is required (string)']);
    expect(validateMcpArgs(schema, { url: 1 })).toContain('"url" must be a string');
    expect(validateMcpArgs(schema, { url: "x", timeout: "5" })).toContain(
      '"timeout" must be a number',
    );
    expect(validateMcpArgs(schema, { url: "x", mode: "turbo" })).toContain(
      '"mode" must be one of "fast", "slow"',
    );
    expect(validateMcpArgs(schema, { url: "x", timeout: 5, mode: "fast" })).toEqual([]);
  });

  test("matches wildcard policy patterns and lets deny win", () => {
    expect(mcpPolicyMatches("browser_*", "browser_navigate")).toBe(true);
    expect(mcpPolicyMatches("browser_*", "shell_exec")).toBe(false);
    expect(isMcpToolAllowed({ type: "http", url: "http://x/mcp", allow: ["echo"] }, "echo")).toBe(
      true,
    );
    expect(
      isMcpToolAllowed({ type: "http", url: "http://x/mcp", allow: ["echo"] }, "delete_thing"),
    ).toBe(false);
    expect(
      isMcpToolAllowed(
        { type: "http", url: "http://x/mcp", allow: ["*"], deny: ["delete_*"] },
        "delete_thing",
      ),
    ).toBe(false);
  });

  test("suggests a close server name and tool name instead of a dead end", async () => {
    configureRich();
    const server = await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "dmeo",
      target: "echo",
      replacement: { text: "hi" },
    });
    expect(server.ok).toBe(false);
    expect(server.output).toContain('Did you mean "demo"');

    const tool = await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "demo",
      target: "echoo",
      replacement: { text: "hi" },
    });
    expect(tool.ok).toBe(false);
    expect(tool.output).toContain('Did you mean "echo"');
  });

  test("rejects a call before sending when required arguments are missing", async () => {
    configureRich();
    const result = await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "demo",
      target: "echo",
      replacement: {},
    });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("rejected before sending");
    expect(result.output).toContain('"text" is required (string)');
  });

  test("captures annotations and instructions in the inventory", async () => {
    configureRich();
    const inventory = await mcpToolInventory();
    const demo = inventory[0];
    if (!demo) throw new Error("missing inventory");
    expect(demo.tools.find((tool) => tool.name === "echo")?.annotations?.readOnlyHint).toBe(true);
    expect(demo.instructions).toContain("Use echo for text");
    const text = formatMcpInventory(inventory);
    expect(text).toContain("[read-only]");
    expect(text).toContain("[writes]");
    expect(text).toContain("instructions: Use echo for text.");
  });

  test("marks denied tools in the inventory and never hints them", async () => {
    const path = tempConfig();
    saveMcpConfig(
      {
        mcpServers: {
          demo: {
            type: "http",
            url: "http://127.0.0.1:9999/mcp",
            allow: ["echo"],
            deny: ["echo_secret"],
          },
        },
      },
      path,
    );
    process.env.TENSOR_MCP_CONFIG = path;
    setMcpClientFactoryForTest(async () => ({
      listTools: async () => ({
        tools: [
          { name: "echo", description: "Echo text" },
          { name: "echo_secret", description: "Echo secret" },
        ],
      }),
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      close: async () => {},
    }));

    const inventory = await mcpToolInventory();
    expect(inventory[0]?.policy).toEqual({ allow: ["echo"], deny: ["echo_secret"] });
    const text = formatMcpInventory(inventory);
    expect(text).toContain("Echo secret [denied]");
    expect(text).toContain("policy: allow echo; deny echo_secret");

    const hint = mcpIntentHint("mcp echo secret", inventory);
    expect(hint).toContain("echo");
    expect(hint).not.toContain("echo_secret");
  });

  test("derives a capability line from tool names", () => {
    const tools: McpToolInfo[] = [
      { name: "browser_navigate", description: "Navigate to a URL" },
      { name: "browser_click", description: "Click an element" },
      { name: "browser_take_screenshot", description: "Take a screenshot" },
    ];
    expect(deriveCapabilities(tools)).toContain("browser: navigate, click, screenshot");
    const text = formatMcpInventory([
      { name: "playwright", target: "bunx", connected: true, tools },
    ]);
    expect(text).toContain("browser: navigate, click, screenshot");
  });

  test("finds tools and describes their full schema", async () => {
    configureRich();
    const find = await runMcpTool({
      localDir: process.cwd(),
      operation: "find",
      content: "delete",
    });
    expect(find.ok).toBe(true);
    expect(find.output).toContain("demo/delete_thing");

    const describe = await runMcpTool({
      localDir: process.cwd(),
      operation: "describe",
      content: "demo/echo",
    });
    expect(describe.ok).toBe(true);
    expect(describe.output).toContain("schema:");
    expect(describe.output).toContain('"text"');
    expect(describe.output).toContain("annotations: readOnly");
  });

  test("find still works when per-turn discovery is disabled", async () => {
    configureRich();
    process.env.TENSOR_MCP_DISCOVERY = "0";
    const find = await runMcpTool({
      localDir: process.cwd(),
      operation: "find",
      content: "echo",
    });
    expect(find.ok).toBe(true);
    expect(find.output).toContain("demo/echo");
  });

  test("lists and reads resources and prompts", async () => {
    configureRich();
    const resources = await runMcpTool({
      localDir: process.cwd(),
      operation: "resources",
      content: "demo",
    });
    expect(resources.ok).toBe(true);
    expect(resources.output).toContain("file:///a.txt");

    const resource = await runMcpTool({
      localDir: process.cwd(),
      operation: "resource",
      content: "demo",
      target: "file:///a.txt",
    });
    expect(resource.ok).toBe(true);
    expect(resource.output).toContain("resource body");

    const prompts = await runMcpTool({
      localDir: process.cwd(),
      operation: "prompts",
      content: "demo",
    });
    expect(prompts.ok).toBe(true);
    expect(prompts.output).toContain("greet (who)");

    const prompt = await runMcpTool({
      localDir: process.cwd(),
      operation: "prompt",
      content: "demo",
      target: "greet",
      replacement: { who: "Ada" },
    });
    expect(prompt.ok).toBe(true);
    expect(prompt.output).toContain("hi Ada");
  });

  test("enforces allow/deny policy at call time", async () => {
    const path = tempConfig();
    saveMcpConfig(
      {
        mcpServers: {
          demo: {
            type: "http",
            url: "http://127.0.0.1:9999/mcp",
            allow: ["echo"],
            deny: ["echo_secret"],
          },
        },
      },
      path,
    );
    process.env.TENSOR_MCP_CONFIG = path;
    setMcpClientFactoryForTest(async () => ({
      listTools: async () => ({
        tools: [
          { name: "echo", description: "Echo text", inputSchema: { properties: {} } },
          { name: "delete_thing", description: "Delete", inputSchema: { properties: {} } },
        ],
      }),
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      close: async () => {},
    }));

    const denied = await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "demo",
      target: "delete_thing",
    });
    expect(denied.ok).toBe(false);
    expect(denied.output).toContain("policy refuses");

    const allowed = await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "demo",
      target: "echo",
      replacement: {},
    });
    expect(allowed.ok).toBe(true);
  });

  test("records call stats and exposes them through mcp stats", async () => {
    configureRich();
    await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "demo",
      target: "echo",
      replacement: { text: "hi" },
    });
    expect(mcpStatsSnapshot()[0]?.calls).toBe(1);
    const stats = await runMcpTool({ localDir: process.cwd(), operation: "stats" });
    expect(stats.ok).toBe(true);
    expect(stats.output).toContain("demo/echo");
    expect(stats.output).toContain("100% ok");
    expect(formatMcpStats()).toContain("1 call");
  });

  test("truncates large results and reopens them with mcp result", async () => {
    configureRich({
      callTool: async () => ({
        content: [{ type: "text", text: "x".repeat(13_000) }],
      }),
    });
    const call = await runMcpTool({
      localDir: process.cwd(),
      operation: "call",
      content: "demo",
      target: "echo",
      replacement: { text: "hi" },
    });
    expect(call.ok).toBe(true);
    expect(call.output).toContain("mcp result r1");

    const full = await runMcpTool({
      localDir: process.cwd(),
      operation: "result",
      content: "r1",
    });
    expect(full.ok).toBe(true);
    expect(full.output.length).toBeGreaterThan(12_000);
  });

  test("treats every discovery operation as read-only", () => {
    for (const op of [
      "servers",
      "tools",
      "find",
      "describe",
      "result",
      "resources",
      "resource",
      "prompts",
      "prompt",
      "stats",
    ]) {
      expect(isReadOnlyMcpOp(op)).toBe(true);
    }
    expect(isReadOnlyMcpOp("call")).toBe(false);
  });

  test("builds an intent hint only when the task matches a server", () => {
    const inventory: McpInventoryServer[] = [
      {
        name: "playwright",
        target: "bunx",
        connected: true,
        tools: [
          { name: "browser_navigate", description: "Navigate to a URL" },
          { name: "browser_take_screenshot", description: "Take a screenshot" },
        ],
        capabilities: ["browser: navigate, screenshot"],
      },
    ];
    const hint = mcpIntentHint("open the browser and take a screenshot", inventory);
    expect(hint).toContain("playwright");
    expect(hint).toContain("browser_take_screenshot");
    expect(mcpIntentHint("fix the parser", inventory)).toBe("");
  });
});

describe("parseMcpShellCommand", () => {
  test("recognizes servers, tools and call", () => {
    expect(parseMcpShellCommand("mcp")).toEqual({ operation: "servers" });
    expect(parseMcpShellCommand("mcp servers")).toEqual({ operation: "servers" });
    expect(parseMcpShellCommand("mcp tools playwright-mcp")).toEqual({
      operation: "tools",
      content: "playwright-mcp",
    });
    expect(
      parseMcpShellCommand(
        'mcp call memory create_entities \'{"entities":[{"name":"test","type":"test"}]}\'',
      ),
    ).toEqual({
      operation: "call",
      content: "memory",
      target: "create_entities",
      replacement: '{"entities":[{"name":"test","type":"test"}]}',
    });
  });

  test("accepts server/tool and a JSON object without quotes", () => {
    expect(
      parseMcpShellCommand('mcp call playwright-mcp/browser_navigate {"url":"https://x.dev"}'),
    ).toEqual({
      operation: "call",
      content: "playwright-mcp/browser_navigate",
      replacement: '{"url":"https://x.dev"}',
    });
  });

  test("recognizes discovery, resources, prompts, results and stats", () => {
    expect(parseMcpShellCommand("mcp stats")).toEqual({ operation: "stats" });
    expect(parseMcpShellCommand("mcp find screenshot")).toEqual({
      operation: "find",
      content: "screenshot",
    });
    expect(parseMcpShellCommand("mcp describe demo/echo")).toEqual({
      operation: "describe",
      content: "demo/echo",
    });
    expect(parseMcpShellCommand("mcp result r1")).toEqual({
      operation: "result",
      content: "r1",
    });
    expect(parseMcpShellCommand("mcp resources demo")).toEqual({
      operation: "resources",
      content: "demo",
    });
    expect(parseMcpShellCommand("mcp resource demo file:///a.txt")).toEqual({
      operation: "resource",
      content: "demo",
      target: "file:///a.txt",
    });
    expect(parseMcpShellCommand("mcp prompts demo")).toEqual({
      operation: "prompts",
      content: "demo",
    });
    expect(parseMcpShellCommand('mcp prompt demo greet {"who":"Ada"}')).toEqual({
      operation: "prompt",
      content: "demo",
      target: "greet",
      replacement: '{"who":"Ada"}',
    });
  });

  test("does not claim unrelated shell commands", () => {
    expect(parseMcpShellCommand("npx -y @playwright/mcp@latest")).toBeNull();
    expect(parseMcpShellCommand("ls -la")).toBeNull();
    expect(parseMcpShellCommand("echo mcp")).toBeNull();
  });
});
