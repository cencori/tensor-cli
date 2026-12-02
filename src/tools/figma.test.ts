import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  colorToHex,
  extractFigmaTargets,
  formatFigmaSpec,
  normalizeFigmaNode,
  normalizeNodeId,
  parseFigmaTarget,
  runFigmaTool,
  summarizeDesignTokens,
} from "./figma";
import { resolveFigmaMcpServer, rootNodeId, setFigmaMcpClientForTest } from "./figma-mcp";
import { saveMcpConfig } from "./mcp";

const NODE = {
  id: "1:2",
  name: "Hero",
  type: "FRAME",
  absoluteBoundingBox: { x: 0, y: 0, width: 1440, height: 600 },
  layoutMode: "HORIZONTAL",
  itemSpacing: 24,
  paddingTop: 64,
  paddingRight: 64,
  paddingBottom: 64,
  paddingLeft: 64,
  primaryAxisAlignItems: "SPACE_BETWEEN",
  counterAxisAlignItems: "CENTER",
  fills: [{ type: "SOLID", color: { r: 0.043, g: 0.059, b: 0.098, a: 1 } }],
  cornerRadius: 16,
  children: [
    {
      id: "1:3",
      name: "Title",
      type: "TEXT",
      characters: "Build faster",
      absoluteBoundingBox: { x: 64, y: 200, width: 600, height: 80 },
      style: {
        fontFamily: "Inter",
        fontSize: 64,
        fontWeight: 700,
        lineHeightPx: 72,
        letterSpacing: -1,
      },
      fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
    },
    {
      id: "1:4",
      name: "CTA",
      type: "FRAME",
      absoluteBoundingBox: { x: 1100, y: 272, width: 276, height: 56 },
      fills: [{ type: "SOLID", color: { r: 0.388, g: 0.4, b: 0.945, a: 1 } }],
      cornerRadius: 12,
      effects: [
        {
          type: "DROP_SHADOW",
          color: { r: 0, g: 0, b: 0, a: 0.2 },
          offset: { x: 0, y: 8 },
          radius: 24,
          spread: 0,
        },
      ],
    },
  ],
};

describe("figma URL parsing", () => {
  test("extracts file key and node id from a design URL", () => {
    const target = parseFigmaTarget(
      "https://www.figma.com/design/AbC123xYz/Checkout?node-id=12-34&t=abc",
    );
    expect(target).toEqual({
      fileKey: "AbC123xYz",
      nodeId: "12:34",
      url: "https://www.figma.com/design/AbC123xYz/Checkout?node-id=12-34&t=abc",
    });
  });

  test("accepts file URLs without a node", () => {
    expect(parseFigmaTarget("https://figma.com/file/KEY123/Name")?.nodeId).toBeNull();
  });

  test("accepts a raw key and a key#node pair", () => {
    expect(parseFigmaTarget("AbC123xYz9")?.fileKey).toBe("AbC123xYz9");
    expect(parseFigmaTarget("AbC123xYz9#12-34")?.nodeId).toBe("12:34");
  });

  test("normalizes dashed node ids", () => {
    expect(normalizeNodeId("12-34")).toBe("12:34");
    expect(normalizeNodeId("id=12-34")).toBe("12:34");
  });

  test("rejects unrelated input", () => {
    expect(parseFigmaTarget("not a figma link")).toBeNull();
  });

  test("extracts and dedupes links pasted in free text", () => {
    const text =
      "build this https://www.figma.com/design/KEY123/Checkout?node-id=12-34 " +
      "and https://www.figma.com/design/KEY123/Checkout?node-id=12-34 please";
    const links = extractFigmaTargets(text);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ fileKey: "KEY123", nodeId: "12:34" });
  });

  test("parses community links without a REST file key", () => {
    const target = parseFigmaTarget("https://www.figma.com/community/file/1234567890/My-File");
    expect(target).toMatchObject({ fileKey: "", communityId: "1234567890" });
  });
});

describe("figma node normalization", () => {
  test("converts Figma colors to hex", () => {
    expect(colorToHex({ r: 1, g: 0, b: 0, a: 1 })).toBe("#ff0000");
    expect(colorToHex({ r: 0, g: 0, b: 0, a: 0.5 })).toBe("#00000080");
  });

  test("keeps layout, fills, radius, text and effects", () => {
    const spec = normalizeFigmaNode(NODE);
    expect(spec).not.toBeNull();
    if (!spec) return;
    expect(spec.name).toBe("Hero");
    expect(spec.box).toEqual({ x: 0, y: 0, width: 1440, height: 600 });
    expect(spec.layout).toMatchObject({
      mode: "row",
      gap: 24,
      padding: [64, 64, 64, 64],
      primary: "SPACE_BETWEEN",
      counter: "CENTER",
    });
    expect(spec.fills).toEqual(["#0b0f19"]);
    expect(spec.radius).toBe(16);
    expect(spec.children).toHaveLength(2);
    expect(spec.children?.[0]?.text).toMatchObject({
      characters: "Build faster",
      fontFamily: "Inter",
      fontSize: 64,
      fontWeight: 700,
      lineHeight: 72,
      color: "#ffffff",
    });
    expect(spec.children?.[1]?.effects?.[0]).toContain("0 8 24");
  });

  test("drops invisible nodes", () => {
    expect(
      normalizeFigmaNode({ id: "1", name: "hidden", type: "FRAME", visible: false }),
    ).toBeNull();
  });

  test("summarizes the palette and scale", () => {
    const spec = normalizeFigmaNode(NODE);
    if (!spec) throw new Error("fixture did not normalize");
    const tokens = summarizeDesignTokens(spec);
    expect(tokens.colors).toContain("#0b0f19");
    expect(tokens.colors).toContain("#ffffff");
    expect(tokens.fonts.join(" ")).toContain("Inter 64px w700");
    expect(tokens.radii).toEqual(expect.arrayContaining(["16", "12"]));
    expect(tokens.spacing).toEqual(expect.arrayContaining(["24", "64"]));
  });

  test("formats a readable spec", () => {
    const spec = normalizeFigmaNode(NODE);
    if (!spec) throw new Error("fixture did not normalize");
    const text = formatFigmaSpec(spec);
    expect(text).toContain("[FRAME] Hero 1440×600");
    expect(text).toContain("layout row gap=24 pad=64,64,64,64");
    expect(text).toContain('text: "Build faster"');
    expect(text).toContain("Inter 64px w700 72px line");
  });
});

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("figma MCP transport", () => {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const homes: string[] = [];

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "tensor-figma-cfg-"));
    homes.push(dir);
    process.env.TENSOR_MCP_CONFIG = join(dir, "MCP.json");
  });

  afterEach(() => {
    setFigmaMcpClientForTest(null);
    calls.length = 0;
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
    delete process.env.TENSOR_UI_HOME;
    delete process.env.TENSOR_MCP_CONFIG;
  });

  function fakeClient(): void {
    setFigmaMcpClientForTest(async () => ({
      listTools: async () => ({
        tools: [
          { name: "get_design_context" },
          { name: "get_metadata" },
          { name: "get_variable_defs" },
          { name: "get_screenshot" },
        ],
      }),
      callTool: async (params: { name: string; arguments?: Record<string, unknown> }) => {
        calls.push({ tool: params.name, args: params.arguments ?? {} });
        if (params.name === "get_screenshot") {
          return {
            content: [{ type: "image", data: PNG_1X1, mimeType: "image/png" }],
          };
        }
        return {
          content: [
            { type: "text", text: `${params.name} · node ${String(params.arguments?.nodeId)}` },
          ],
        };
      },
      close: async () => {},
    }));
  }

  test("url parses locally without a server", async () => {
    const result = await runFigmaTool({
      localDir: process.cwd(),
      operation: "url",
      content: "https://www.figma.com/design/KEY123/Name?node-id=1-2",
    });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("KEY123");
    expect(result.output).toContain('"mode": "figma-mcp"');
  });

  test("node calls get_design_context with the frame id", async () => {
    fakeClient();
    const result = await runFigmaTool({
      localDir: process.cwd(),
      operation: "node",
      content: "https://www.figma.com/design/KEY123/Name?node-id=1-2",
    });
    expect(result.ok).toBe(true);
    expect(calls[0]).toEqual({ tool: "get_design_context", args: { nodeId: "1:2" } });
    expect(result.output).toContain("get_design_context · node 1:2");
  });

  test("tokens calls get_variable_defs with the root id", async () => {
    fakeClient();
    const result = await runFigmaTool({
      localDir: process.cwd(),
      operation: "tokens",
      content: "https://www.figma.com/design/KEY123/Name?node-id=10-20",
    });
    expect(result.ok).toBe(true);
    expect(calls[0]).toEqual({ tool: "get_variable_defs", args: { nodeId: "10:20" } });
  });

  test("image saves the MCP screenshot as an artifact", async () => {
    fakeClient();
    const home = join("/tmp", `tensor-figma-test-${Date.now()}`);
    homes.push(home);
    process.env.TENSOR_UI_HOME = home;
    const result = await runFigmaTool({
      localDir: process.cwd(),
      operation: "image",
      content: "https://www.figma.com/design/KEY123/Name?node-id=1-2",
    });
    expect(result.ok).toBe(true);
    expect(result.artifact && existsSync(result.artifact)).toBe(true);
    expect(calls[0]).toEqual({ tool: "get_screenshot", args: { nodeId: "1:2" } });
  });

  test("image falls back to the current Figma selection without a node id", async () => {
    fakeClient();
    const home = join("/tmp", `tensor-figma-selection-${Date.now()}`);
    homes.push(home);
    process.env.TENSOR_UI_HOME = home;
    const result = await runFigmaTool({
      localDir: process.cwd(),
      operation: "image",
      content: "https://www.figma.com/design/KEY123/Name",
    });
    expect(result.ok).toBe(true);
    expect(result.artifact && existsSync(result.artifact)).toBe(true);
    expect(calls[0]).toEqual({ tool: "get_screenshot", args: {} });
  });

  test("strips instance-id tails for screenshot and variables", () => {
    expect(rootNodeId("I10:20;30:40")).toBe("I10:20");
    expect(rootNodeId("10:20")).toBe("10:20");
  });

  test("a missing server reports the enable-desktop instructions", async () => {
    setFigmaMcpClientForTest(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:3845");
    });
    const result = await runFigmaTool({
      localDir: process.cwd(),
      operation: "node",
      content: "https://www.figma.com/design/KEY123/Name?node-id=1-2",
    });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("Enable desktop MCP server");
  });
});

describe("figma MCP priority", () => {
  const dirs: string[] = [];

  afterEach(() => {
    setFigmaMcpClientForTest(null);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    delete process.env.TENSOR_MCP_CONFIG;
    delete process.env.FIGMA_MCP_URL;
    delete process.env.TENSOR_FIGMA_MCP_URL;
  });

  function configure(url: string): void {
    const dir = mkdtempSync(join(tmpdir(), "tensor-figma-priority-"));
    dirs.push(dir);
    const path = join(dir, "MCP.json");
    saveMcpConfig({ mcpServers: { figma: { type: "http", url } } }, path);
    process.env.TENSOR_MCP_CONFIG = path;
  }

  test("a configured Dev Mode server wins over the hardcoded endpoint", async () => {
    configure("http://127.0.0.1:9999/mcp");
    setFigmaMcpClientForTest(async () => ({
      listTools: async () => ({ tools: [{ name: "get_design_context" }] }),
      callTool: async () => ({ content: [] }),
      close: async () => {},
    }));

    const target = await resolveFigmaMcpServer();
    expect(target.name).toBe("figma");
    expect(target.config).toEqual({ type: "http", url: "http://127.0.0.1:9999/mcp" });
  });

  test("a configured server without Dev Mode tools does not hijack figma", async () => {
    configure("http://127.0.0.1:9999/mcp");
    setFigmaMcpClientForTest(async () => ({
      listTools: async () => ({ tools: [{ name: "get_figma_data" }] }),
      callTool: async () => ({ content: [] }),
      close: async () => {},
    }));

    const target = await resolveFigmaMcpServer();
    expect(target.name).toBe("figma-desktop");
    expect(target.config).toEqual({ type: "http", url: "http://127.0.0.1:3845/mcp" });
  });

  test("FIGMA_MCP_URL still overrides config", async () => {
    configure("http://127.0.0.1:9999/mcp");
    process.env.FIGMA_MCP_URL = "http://127.0.0.1:7777/mcp";
    const target = await resolveFigmaMcpServer();
    expect(target.config).toEqual({ type: "http", url: "http://127.0.0.1:7777/mcp" });
  });
});
