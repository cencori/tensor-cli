/**
 * Figma Dev Mode MCP bridge.
 *
 * Figma desktop (Dev/Full seat) can run an MCP server on
 * `http://127.0.0.1:3845/mcp`. The desktop server reads the file that is open
 * in Figma, so a pasted URL is useful only for its `node-id`; the file itself
 * must be open locally with the MCP server enabled.
 *
 * This module is a thin, Figma-shaped layer over the generic MCP port in
 * `./mcp`, so tests can inject a fake client once and everything else keeps
 * working without Figma installed.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { uiArtifactDir } from "./browser";
import {
  callMcpTool,
  listMcpTools,
  loadMcpConfig,
  MCP_DISCOVERY_TIMEOUT_MS,
  type McpCallResult,
  type McpClientFactory,
  type McpServerConfig,
  setMcpClientFactoryForTest,
} from "./mcp";

export const FIGMA_MCP_DEFAULT_URL = "http://127.0.0.1:3845/mcp";

export const FIGMA_MCP_HELP =
  "Figma Dev Mode MCP is not reachable. Open the Figma desktop app, open the " +
  "file, switch to Dev Mode (Shift+D), and click “Enable desktop MCP server”; " +
  `it listens on ${FIGMA_MCP_DEFAULT_URL}. Set FIGMA_MCP_URL to override, or ` +
  "add a server that exposes get_design_context to ~/.tensor/MCP.json. " +
  "The desktop server needs a Dev or Full seat.";

export function resolveFigmaMcpUrl(): string {
  return (
    (process.env.FIGMA_MCP_URL ?? "").trim() ||
    (process.env.TENSOR_FIGMA_MCP_URL ?? "").trim() ||
    FIGMA_MCP_DEFAULT_URL
  );
}

export type FigmaMcpTarget = { name: string; config: McpServerConfig };

/**
 * MCP first: an explicit URL wins, then a configured server that exposes Figma's
 * Dev Mode tools (`get_design_context`), then the desktop default. A configured
 * server is preferred over the hardcoded endpoint, so `/mcp-add figma <url>` is
 * enough to point the builtin `figma` tool at it.
 */
export async function resolveFigmaMcpServer(): Promise<FigmaMcpTarget> {
  const override =
    (process.env.FIGMA_MCP_URL ?? "").trim() || (process.env.TENSOR_FIGMA_MCP_URL ?? "").trim();
  if (override) return { name: "figma-desktop", config: { type: "http", url: override } };

  try {
    const config = loadMcpConfig();
    for (const [name, entry] of Object.entries(config.mcpServers)) {
      if (entry.type !== "http") continue;
      if (!/figma/i.test(name) && !/figma/i.test(entry.url)) continue;
      try {
        const tools = await listMcpTools(name, entry, MCP_DISCOVERY_TIMEOUT_MS);
        if (tools.some((tool) => tool.name === "get_design_context")) {
          return { name, config: entry };
        }
      } catch {
        // Try the next candidate; the desktop default is still available.
      }
    }
  } catch {
    // A broken config must not hide the desktop server.
  }

  return { name: "figma-desktop", config: { type: "http", url: FIGMA_MCP_DEFAULT_URL } };
}

/** Synchronous view for callers that only need the default shape. */
export function figmaMcpServer(): FigmaMcpTarget {
  return {
    name: "figma-desktop",
    config: { type: "http", url: resolveFigmaMcpUrl() },
  };
}

/** Test seam: the same fake client serves Figma and any configured MCP server. */
export function setFigmaMcpClientForTest(factory: McpClientFactory | null): void {
  setMcpClientFactoryForTest(factory);
}

export async function callFigmaMcp(
  tool: string,
  args: Record<string, unknown> = {},
  timeoutMs = 60_000,
): Promise<McpCallResult> {
  const server = await resolveFigmaMcpServer();
  try {
    return await callMcpTool(server.name, server.config, tool, args, timeoutMs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\n\n${FIGMA_MCP_HELP}`);
  }
}

export async function listFigmaMcpTools(): Promise<string[]> {
  const server = await resolveFigmaMcpServer();
  const tools = await listMcpTools(server.name, server.config);
  return tools.map((tool) => tool.name);
}

/**
 * Figma's instance node ids look like `I10:20;30:40`. Only get_design_context
 * and get_metadata accept them; screenshot/variables need the root id.
 */
export function rootNodeId(nodeId: string): string {
  return nodeId.split(";")[0] ?? nodeId;
}

export function uiArtifactDirFor(localDir: string): string {
  return uiArtifactDir(localDir);
}

function artifactPath(localDir: string, label: string, ext = "png"): string {
  const dir = uiArtifactDirFor(localDir);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(dir, `${stamp}-${label}.${ext}`);
}

const URL_RE = /https?:\/\/[^\s"'<>]+/g;

/**
 * Turn an MCP result into a PNG artifact. Handles inline base64 image parts and
 * the localhost asset URLs some Figma builds return as text.
 */
export async function saveFigmaMcpImage(
  result: McpCallResult,
  localDir: string,
  label: string,
): Promise<string | null> {
  const inline = result.images.find((image) => image.mimeType.startsWith("image/"));
  if (inline) {
    const path = artifactPath(localDir, label);
    writeFileSync(path, Buffer.from(inline.data, "base64"));
    return path;
  }

  for (const match of result.text.matchAll(URL_RE)) {
    const url = match[0];
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) continue;
      const type = response.headers.get("content-type") ?? "";
      if (!type.startsWith("image/")) continue;
      const buffer = Buffer.from(await response.arrayBuffer());
      const path = artifactPath(localDir, label);
      writeFileSync(path, buffer);
      return path;
    } catch {
      // Try the next URL.
    }
  }
  return null;
}
