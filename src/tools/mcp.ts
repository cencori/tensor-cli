/**
 * Model Context Protocol (MCP) client.
 *
 * One small port that lets Tensor connect to any MCP server — local streamable
 * HTTP servers (Figma Dev Mode, GitHub, Sentry, …) and stdio servers that ship
 * as commands. The agent reaches them through the `mcp` tool; the TUI reaches
 * them through /mcp.
 *
 * Config lives in ~/.tensor/MCP.json (override with TENSOR_MCP_CONFIG):
 *
 *   {
 *     "mcpServers": {
 *       "figma":  { "url": "http://127.0.0.1:3845/mcp" },
 *       "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] }
 *     }
 *   }
 *
 * A server entry with `url` is streamable HTTP (or legacy SSE when the type is
 * "sse" or the URL ends in /sse); an entry with `command` is stdio. Nothing is
 * required until a server is configured: the port is inert.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { uiArtifactDir } from "./browser";
import { formatMcpStats, recordMcpCall } from "./mcp-stats";

/** Per-server tool policy. `deny` wins over `allow`. Both accept `*` wildcards. */
export type McpToolPolicy = {
  /** Tool names allowed on this server. When set, anything else is refused. */
  allow?: string[];
  /** Tool names refused on this server. */
  deny?: string[];
};

export type McpHttpServer = McpToolPolicy & {
  type: "http";
  url: string;
  headers?: Record<string, string>;
  /** Legacy SSE transport (e.g. Playwright MCP's /sse endpoint). */
  sse?: boolean;
};

export type McpStdioServer = McpToolPolicy & {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
};

export type McpServerConfig = McpHttpServer | McpStdioServer;

export type McpConfigFile = {
  mcpServers: Record<string, McpServerConfig>;
};

/** The hints an MCP server can attach to a tool. */
export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type McpToolInfo = {
  name: string;
  description: string;
  inputSchema?: unknown;
  annotations?: McpToolAnnotations;
};

export type McpCallResult = {
  ok: boolean;
  /** Text parts joined in order. This is what the model reads. */
  text: string;
  /** Inline image parts, for screenshot-style tools. */
  images: Array<{ data: string; mimeType: string }>;
  isError: boolean;
  structured?: unknown;
};

/** The subset of `Client` this module uses; a fake can implement it in tests. */
export interface McpClientLike {
  listTools(
    params?: Record<string, never>,
    options?: { timeout?: number },
  ): Promise<{
    tools: Array<{
      name: string;
      description?: string;
      inputSchema?: unknown;
      annotations?: unknown;
    }>;
  }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    schema?: undefined,
    options?: { timeout?: number },
  ): Promise<unknown>;
  getInstructions?(): string | undefined;
  listResources?(
    params?: Record<string, never>,
    options?: { timeout?: number },
  ): Promise<{
    resources: Array<{ uri: string; name?: string; description?: string; mimeType?: string }>;
  }>;
  readResource?(params: { uri: string }, options?: { timeout?: number }): Promise<unknown>;
  listPrompts?(
    params?: Record<string, never>,
    options?: { timeout?: number },
  ): Promise<{
    prompts: Array<{ name: string; description?: string; arguments?: unknown[] }>;
  }>;
  getPrompt?(
    params: { name: string; arguments?: Record<string, string> },
    options?: { timeout?: number },
  ): Promise<unknown>;
  close?(): Promise<void>;
  getServerVersion?(): { name?: string; version?: string } | undefined;
}

export type McpClientFactory = (name: string, config: McpServerConfig) => Promise<McpClientLike>;

export const MCP_HELP =
  "No MCP server is configured. Add one with `/mcp-add <name> <url>` (HTTP) or " +
  "`/mcp-add <name> <command> [args…]` (stdio), or write it to ~/.tensor/MCP.json.";

/** Consistent, actionable wording for a server that failed to connect. */
export function mcpDisconnected(name: string): string {
  return `MCP disconnected · use /mcp-auth ${name} to reconnect`;
}

const CONNECT_TIMEOUT_MS = 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;

/**
 * Discovery is a per-turn probe, not a tool call. HTTP servers answer quickly,
 * so this is their connect timeout. Stdio servers get the full
 * CONNECT_TIMEOUT_MS instead (see listMcpTools), because `bunx`/`npx` cold
 * starts and a browser launch regularly take longer than a few seconds.
 */
export const MCP_DISCOVERY_TIMEOUT_MS = 8_000;
/** The prompt cannot wait for the slowest dead server; late probes still warm the connection cache. */
const MCP_DISCOVERY_OVERALL_MS = 4_000;
/** After a failed probe, leave the server alone for a minute instead of re-paying the timeout every turn. */
const MCP_DISCOVERY_RETRY_MS = 60_000;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export function resolveMcpConfigPath(): string {
  const override = (process.env.TENSOR_MCP_CONFIG ?? "").trim();
  return override || join(homedir(), ".tensor", "MCP.json");
}

/** Normalize the two shorthand forms (`url`, `command`) into explicit configs. */
export function normalizeServerConfig(raw: unknown): McpServerConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const type = typeof value.type === "string" ? value.type.toLowerCase() : "";
  const headers = readStringRecord(value.headers);

  if (type === "stdio" || (!type && typeof value.command === "string")) {
    const command = typeof value.command === "string" ? value.command.trim() : "";
    if (!command) return null;
    const args = Array.isArray(value.args)
      ? value.args.filter((arg): arg is string => typeof arg === "string")
      : undefined;
    return {
      type: "stdio",
      command,
      ...(args && args.length > 0 ? { args } : {}),
      ...(readStringRecord(value.env)
        ? { env: readStringRecord(value.env) as Record<string, string> }
        : {}),
      ...(typeof value.cwd === "string" && value.cwd.trim() ? { cwd: value.cwd.trim() } : {}),
      ...policyFrom(value),
    };
  }

  const url = typeof value.url === "string" ? value.url.trim() : "";
  if (!url) return null;
  const sse = type === "sse" || /\/sse\/?$/i.test(url.split("?")[0] ?? "");
  return {
    type: "http",
    url,
    ...(sse ? { sse: true } : {}),
    ...(headers ? { headers } : {}),
    ...policyFrom(value),
  };
}

/** `allow`/`deny` are tool-name lists; a malformed value is ignored rather than fatal. */
function policyFrom(value: Record<string, unknown>): McpToolPolicy {
  const allow = readStringArray(value.allow);
  const deny = readStringArray(value.deny);
  return {
    ...(allow ? { allow } : {}),
    ...(deny ? { deny } : {}),
  };
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter(
    (item): item is string => typeof item === "string" && item.trim() !== "",
  );
  return out.length > 0 ? out.map((item) => item.trim()) : undefined;
}

function readStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") out[key] = item;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function loadMcpConfig(path = resolveMcpConfigPath()): McpConfigFile {
  if (!existsSync(path)) return { mcpServers: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const servers = parsed.mcpServers;
    const out: Record<string, McpServerConfig> = {};
    if (servers && typeof servers === "object" && !Array.isArray(servers)) {
      for (const [name, raw] of Object.entries(servers)) {
        const config = normalizeServerConfig(raw);
        if (config) out[name] = config;
      }
    }
    return { mcpServers: out };
  } catch {
    return { mcpServers: {} };
  }
}

export function saveMcpConfig(config: McpConfigFile, path = resolveMcpConfigPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ mcpServers: config.mcpServers }, null, 2)}\n`, "utf8");
  clearMcpInventoryCache();
}

/** Add or replace a server and persist it. */
export function addMcpServer(
  name: string,
  config: McpServerConfig,
  path = resolveMcpConfigPath(),
): void {
  const current = loadMcpConfig(path);
  current.mcpServers[name] = config;
  saveMcpConfig(current, path);
  // Close the old client too, so a replaced stdio server does not linger.
  void resetMcpConnection(name, true);
}

/** Remove a server and stop its client. Returns false when it did not exist. */
export async function removeMcpServer(
  name: string,
  path = resolveMcpConfigPath(),
): Promise<boolean> {
  const current = loadMcpConfig(path);
  if (!(name in current.mcpServers)) return false;
  delete current.mcpServers[name];
  saveMcpConfig(current, path);
  await resetMcpConnection(name, true);
  return true;
}

// ---------------------------------------------------------------------------
// Connection cache
// ---------------------------------------------------------------------------

export type McpConnection = {
  name: string;
  config: McpServerConfig;
  client: McpClientLike;
  tools?: McpToolInfo[];
  /** Server-level usage notes returned by initialize. */
  instructions?: string;
  error?: string;
  /** Last stderr text from a stdio server, for actionable failures. */
  stderr?: () => string;
};

const connections = new Map<string, Promise<McpConnection>>();
/**
 * Servers with a live client in `connections`. The TUI footer reads this
 * instead of probing, so drawing the label can never spawn a stdio server.
 */
const liveServers = new Set<string>();
/** Name -> time of the last failed discovery probe. */
const discoveryFailures = new Map<string, number>();
let clientFactory: McpClientFactory | null = null;

/** Test seam: build fake clients without touching the network or spawning. */
export function setMcpClientFactoryForTest(factory: McpClientFactory | null): void {
  clientFactory = factory;
  connections.clear();
  liveServers.clear();
  clearMcpInventoryCache();
}

export async function resetMcpConnection(name: string, close = false): Promise<void> {
  clearMcpInventoryCache();
  const pending = connections.get(name);
  connections.delete(name);
  liveServers.delete(name);
  if (!pending) return;
  if (!close) return;
  try {
    const connection = await pending;
    await connection.client?.close?.();
  } catch {
    // Already gone.
  }
}

export function resetMcpConnectionsForTest(): void {
  connections.clear();
  liveServers.clear();
  clientFactory = null;
  clearMcpInventoryCache();
}

/**
 * Close every cached client so spawned stdio servers (npx, node, docker) do not
 * outlive Tensor. Called from the process exit hook; best effort because exit
 * handlers cannot await.
 */
export function shutdownMcp(): void {
  for (const pending of connections.values()) {
    pending.then((connection) => connection.client?.close?.()).catch(() => {});
  }
  connections.clear();
  liveServers.clear();
}

process.once("exit", () => shutdownMcp());

function serverKey(name: string, config: McpServerConfig): string {
  return `${name}\u0000${JSON.stringify(config)}`;
}

/**
 * Extra variables a spawned GUI browser needs, per platform. The SDK's default
 * env already covers Windows system vars, and macOS needs nothing. Only Linux
 * loses its display session, which makes Playwright silently go headless.
 * This is an allowlist on purpose: forwarding all of process.env would hand
 * every secret in the shell to third-party MCP servers.
 */
const LINUX_DISPLAY_ENV_KEYS = [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "XDG_SESSION_TYPE",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;

function platformEnvironment(): Record<string, string> {
  if (process.platform !== "linux") return {};
  const out: Record<string, string> = {};
  for (const key of LINUX_DISPLAY_ENV_KEYS) {
    const value = process.env[key];
    if (value) out[key] = value;
  }
  return out;
}

function makeTransport(name: string, config: McpServerConfig) {
  if (config.type === "http") {
    const requestInit = config.headers ? { requestInit: { headers: config.headers } } : {};
    return config.sse
      ? new SSEClientTransport(new URL(config.url), requestInit)
      : new StreamableHTTPClientTransport(new URL(config.url), requestInit);
  }
  if (!config.command) throw new Error(`MCP server "${name}" has no command.`);
  return new StdioClientTransport({
    command: config.command,
    ...(config.args ? { args: config.args } : {}),
    // Explicit `env` from MCP.json is spread last, so it always wins.
    env: { ...getDefaultEnvironment(), ...platformEnvironment(), ...config.env },
    ...(config.cwd ? { cwd: config.cwd } : {}),
    stderr: "pipe",
  });
}

type StderrStream = {
  on(event: "data", listener: (chunk: { toString(): string }) => void): void;
};

/**
 * Capture a stdio server's stderr. A package typo or a missing binary shows up
 * here, and the SDK's bare "-32000: Connection closed" does not.
 */
function attachStderr(transport: unknown, write: (chunk: string) => void): void {
  const stream = (transport as { stderr?: StderrStream | null }).stderr;
  if (!stream) return;
  stream.on("data", (chunk) => write(chunk.toString()));
}

function errorWithStderr(connection: McpConnection, error: unknown): Error {
  const base = error instanceof Error ? error.message : String(error);
  const detail = connection.stderr?.();
  if (!detail || base.includes(detail)) return new Error(base);
  return new Error(`${base}\n${detail}`);
}

/** Connect lazily and cache the client per server name. */
export async function connectMcpServer(
  name: string,
  config: McpServerConfig,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<McpConnection> {
  const key = serverKey(name, config);
  const cached = connections.get(name);
  if (cached) {
    // A config change (or a failed connect) invalidates the cached entry.
    const current = await cached.catch(() => null);
    if (current && !current.error && serverKey(current.name, current.config) === key)
      return current;
    connections.delete(name);
    liveServers.delete(name);
  }

  const pending = (async (): Promise<McpConnection> => {
    let stderrText = "";
    const stderr = (): string => stderrText.trim();
    let sdkClient: Client | null = null;
    try {
      let client: McpClientLike;
      if (clientFactory) {
        client = await clientFactory(name, config);
      } else {
        sdkClient = new Client({ name: `tensor-${name}`, version: "1.0.0" }, { capabilities: {} });
        const transport = makeTransport(name, config);
        const connecting = sdkClient.connect(transport, { timeout: timeoutMs });
        // `connect` starts the transport synchronously, so stderr exists here.
        attachStderr(transport, (chunk) => {
          stderrText = (stderrText + chunk).slice(-4_000);
        });
        await connecting;
        client = sdkClient as unknown as McpClientLike;
      }
      let instructions: string | undefined;
      try {
        instructions = client.getInstructions?.()?.trim() || undefined;
      } catch {
        // Instructions are advisory; a broken getter must not fail the connect.
      }
      return { name, config, client, stderr, ...(instructions ? { instructions } : {}) };
    } catch (error) {
      // A timed-out connect can leave the spawned server alive and holding
      // resources (a browser profile, a port). Kill it before a retry spawns another.
      void sdkClient?.close().catch(() => {});
      const message = error instanceof Error ? error.message : String(error);
      const detail = stderr();
      return {
        name,
        config,
        client: null as unknown as McpClientLike,
        error: detail && !message.includes(detail) ? `${message}\n${detail}` : message,
        stderr,
      };
    }
  })();

  connections.set(name, pending);
  // Track only the connection that is still cached: a reset or a replacement
  // may settle this promise after the entry was swapped out.
  void pending.then((connection) => {
    if (connections.get(name) !== pending) return;
    if (connection.error || !connection.client) liveServers.delete(name);
    else liveServers.add(name);
  });
  return pending;
}

export type McpServerSnapshot = {
  /** Servers in MCP.json. */
  configured: number;
  /** Configured servers with a live client. */
  running: number;
};

/**
 * Cheap, synchronous view for the TUI footer. It never probes: a status check
 * would spawn stdio servers just to draw a label.
 */
export function mcpServerSnapshot(path = resolveMcpConfigPath()): McpServerSnapshot {
  const configured = Object.keys(loadMcpConfig(path).mcpServers);
  return {
    configured: configured.length,
    running: configured.filter((name) => liveServers.has(name)).length,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export async function listMcpTools(
  name: string,
  config: McpServerConfig,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<McpToolInfo[]> {
  // Cold `npx`/`bunx` starts need the full window. The discovery deadline in
  // mcpToolInventory still keeps the prompt from waiting on them, and a late
  // probe warms the connection cache for the next turn.
  const connectMs = config.type === "stdio" ? Math.max(timeoutMs, CONNECT_TIMEOUT_MS) : timeoutMs;
  const connection = await connectMcpServer(name, config, connectMs);
  if (connection.error || !connection.client) {
    throw new Error(connection.error || mcpDisconnected(name));
  }
  if (connection.tools) {
    discoveryFailures.delete(name);
    return connection.tools;
  }
  let result: {
    tools: Array<{
      name: string;
      description?: string;
      inputSchema?: unknown;
      annotations?: unknown;
    }>;
  };
  try {
    result = await connection.client.listTools({}, { timeout: timeoutMs });
  } catch (error) {
    throw errorWithStderr(connection, error);
  }
  connection.tools = (result.tools ?? [])
    .map((tool) => {
      const annotations = readAnnotations(tool.annotations);
      return {
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
        ...(annotations ? { annotations } : {}),
      };
    })
    // Stable ordering keeps the prompt cache warm and makes "did you mean"
    // suggestions reproducible across probes.
    .sort((a, b) => a.name.localeCompare(b.name));
  discoveryFailures.delete(name);
  return connection.tools;
}

/** Tool annotations are advisory hints; keep only the boolean fields we understand. */
function readAnnotations(value: unknown): McpToolAnnotations | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const out: McpToolAnnotations = {};
  for (const key of [
    "readOnlyHint",
    "destructiveHint",
    "idempotentHint",
    "openWorldHint",
  ] as const) {
    if (typeof raw[key] === "boolean") out[key] = raw[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Server-level instructions from initialize, or undefined when it has none. */
export async function mcpServerInstructions(
  name: string,
  config: McpServerConfig,
): Promise<string | undefined> {
  const connection = await connectMcpServer(name, config);
  return connection.error ? undefined : connection.instructions;
}

function contentFromResult(raw: unknown): McpCallResult {
  const record =
    raw && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const parts = Array.isArray(record.content) ? record.content : [];
  const texts: string[] = [];
  const images: Array<{ data: string; mimeType: string }> = [];

  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const item = part as Record<string, unknown>;
    const type = typeof item.type === "string" ? item.type : "";
    if (type === "text" && typeof item.text === "string") {
      texts.push(item.text);
    } else if (type === "image" && typeof item.data === "string") {
      images.push({
        data: item.data,
        mimeType: typeof item.mimeType === "string" ? item.mimeType : "image/png",
      });
    } else if (type === "resource") {
      const resource = item.resource as Record<string, unknown> | undefined;
      if (resource && typeof resource.text === "string") texts.push(resource.text);
      else if (resource && typeof resource.blob === "string") {
        const mimeType =
          typeof resource.mimeType === "string" ? resource.mimeType : "application/octet-stream";
        if (mimeType.startsWith("image/")) images.push({ data: resource.blob, mimeType });
        else texts.push(`[resource ${mimeType}: ${resource.blob.length} base64 chars]`);
      }
    } else if (type === "audio" && typeof item.data === "string") {
      texts.push(`[audio ${String(item.mimeType ?? "audio")}: ${item.data.length} base64 chars]`);
    } else {
      texts.push(JSON.stringify(part));
    }
  }

  const isError = record.isError === true;
  return {
    ok: !isError,
    text: texts.join("\n\n"),
    images,
    isError,
    structured: record.structuredContent,
  };
}

/** `allow`/`deny` patterns accept `*`; matching is case-insensitive. */
export function mcpPolicyMatches(pattern: string, tool: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  try {
    return new RegExp(`^${escaped}$`, "i").test(tool);
  } catch {
    return false;
  }
}

/** Deny wins over allow. An empty allow list means "everything not denied". */
export function isMcpToolAllowedByPolicy(policy: McpToolPolicy | undefined, tool: string): boolean {
  if (!policy) return true;
  if ((policy.deny ?? []).some((pattern) => mcpPolicyMatches(pattern, tool))) return false;
  const allow = policy.allow ?? [];
  if (allow.length === 0) return true;
  return allow.some((pattern) => mcpPolicyMatches(pattern, tool));
}

export function isMcpToolAllowed(config: McpServerConfig, tool: string): boolean {
  return isMcpToolAllowedByPolicy(config, tool);
}

export function mcpPolicyDescription(config: McpServerConfig): string {
  const parts: string[] = [];
  if (config.allow?.length) parts.push(`allow: ${config.allow.join(", ")}`);
  if (config.deny?.length) parts.push(`deny: ${config.deny.join(", ")}`);
  return parts.length > 0 ? `Policy — ${parts.join("; ")}.` : "No per-tool policy is configured.";
}

const RETRYABLE_MCP_ERROR_RE =
  /unreachable|ECONNREFUSED|ECONNRESET|Connection closed|not connected|fetch failed|socket|terminated|timed out|timeout/i;

export function isRetryableMcpError(message: string): boolean {
  return RETRYABLE_MCP_ERROR_RE.test(message);
}

export async function callMcpTool(
  name: string,
  config: McpServerConfig,
  tool: string,
  args: Record<string, unknown> = {},
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
): Promise<McpCallResult> {
  const started = Date.now();
  try {
    if (!isMcpToolAllowed(config, tool)) {
      throw new Error(`MCP policy refuses "${name}/${tool}". ${mcpPolicyDescription(config)}`);
    }
    const connection = await connectMcpServer(name, config);
    if (connection.error || !connection.client) {
      throw new Error(
        `MCP server "${name}" is unreachable: ${connection.error ?? "no client"}. ` +
          (config.type === "http"
            ? `Start it at ${config.url}.`
            : `Check that "${config.command}" runs.`),
      );
    }
    const raw = await (async () => {
      try {
        return await connection.client.callTool({ name: tool, arguments: args }, undefined, {
          timeout: timeoutMs,
        });
      } catch (error) {
        throw errorWithStderr(connection, error);
      }
    })();
    const result = contentFromResult(raw);
    recordMcpCall({
      server: name,
      tool,
      ok: result.ok,
      ms: Date.now() - started,
      bytes: result.text.length,
      ...(result.isError ? { error: result.text || "tool returned isError" } : {}),
    });
    return result;
  } catch (error) {
    recordMcpCall({
      server: name,
      tool,
      ok: false,
      ms: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/** JSON Schema -> a short "arg: type" list for the prompt and /mcp-tools. */
export function describeInputSchema(schema: unknown): string {
  if (!schema || typeof schema !== "object") return "";
  const record = schema as Record<string, unknown>;
  const properties =
    record.properties && typeof record.properties === "object"
      ? (record.properties as Record<string, unknown>)
      : {};
  const required = new Set(
    Array.isArray(record.required)
      ? record.required.filter((v): v is string => typeof v === "string")
      : [],
  );
  const parts = Object.entries(properties).map(([key, value]) => {
    const spec = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    const type = typeof spec.type === "string" ? spec.type : "any";
    return `${key}${required.has(key) ? "" : "?"}:${type}`;
  });
  return parts.join(", ");
}

// ---------------------------------------------------------------------------
// Argument validation, fuzzy resolution and result handling
// ---------------------------------------------------------------------------

const TYPE_ARTICLES: Record<string, string> = {
  array: "an",
  object: "an",
  integer: "an",
  number: "a",
  string: "a",
  boolean: "a",
  null: "null",
};

function matchesSchemaType(type: string, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * Validate the common JSON-Schema subset MCP servers actually use: required
 * fields, primitive types and enums. It intentionally does not try to be a
 * full validator — a false rejection is worse than letting the server answer.
 * The goal is to turn the opaque `-32602` the model cannot recover from into a
 * corrective message it can act on in one step.
 */
export function validateMcpArgs(schema: unknown, args: Record<string, unknown>): string[] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [];
  const record = schema as Record<string, unknown>;
  const properties =
    record.properties && typeof record.properties === "object" && !Array.isArray(record.properties)
      ? (record.properties as Record<string, unknown>)
      : {};
  const required = new Set(
    Array.isArray(record.required)
      ? record.required.filter((value): value is string => typeof value === "string")
      : [],
  );
  const errors: string[] = [];

  for (const key of required) {
    const value = args[key];
    if (value === undefined || value === null) {
      const spec = properties[key];
      const rawType =
        spec && typeof spec === "object" ? (spec as Record<string, unknown>).type : undefined;
      const type =
        typeof rawType === "string"
          ? rawType
          : Array.isArray(rawType) && typeof rawType[0] === "string"
            ? rawType[0]
            : "value";
      errors.push(`"${key}" is required (${type})`);
    }
  }

  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const spec = properties[key];
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
    const property = spec as Record<string, unknown>;
    const rawType = property.type;
    const types = Array.isArray(rawType)
      ? rawType.filter((type): type is string => typeof type === "string")
      : typeof rawType === "string"
        ? [rawType]
        : [];
    if (types.length > 0 && !types.some((type) => matchesSchemaType(type, value))) {
      const label = types.join(" | ");
      const article = types.length === 1 ? (TYPE_ARTICLES[types[0] as string] ?? "a") : "a";
      errors.push(`"${key}" must be ${article} ${label}`);
      continue;
    }
    if (Array.isArray(property.enum) && property.enum.length > 0) {
      const allowed = property.enum.filter(
        (item): item is string | number | boolean =>
          typeof item === "string" || typeof item === "number" || typeof item === "boolean",
      );
      if (allowed.length > 0 && !allowed.includes(value as string | number | boolean)) {
        errors.push(
          `"${key}" must be one of ${allowed.map((item) => JSON.stringify(item)).join(", ")}`,
        );
      }
    }
  }

  return errors.slice(0, 6);
}

/** Small, dependency-free edit distance for "did you mean" suggestions. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution);
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

function closestName(input: string, candidates: string[]): string | null {
  const needle = input.trim().toLowerCase();
  if (!needle) return null;
  const exact = candidates.find((candidate) => candidate.toLowerCase() === needle);
  if (exact) return exact;
  const contains = candidates
    .filter((candidate) => candidate.toLowerCase().includes(needle))
    .sort((a, b) => a.length - b.length)[0];
  if (contains && needle.length >= 3) return contains;

  let best: { name: string; distance: number } | null = null;
  for (const candidate of candidates) {
    const distance = levenshtein(needle, candidate.toLowerCase());
    if (!best || distance < best.distance) best = { name: candidate, distance };
  }
  if (!best) return null;
  const limit = Math.max(2, Math.floor(needle.length / 3));
  return best.distance <= limit ? best.name : null;
}

function resolveServer(input: string, names: string[]): { server: string | null; error?: string } {
  const value = input.trim();
  if (!value) return { server: null };
  if (names.includes(value)) return { server: value };
  const suggestion = closestName(value, names);
  return {
    server: null,
    error: suggestion
      ? `Unknown MCP server "${value}". Did you mean "${suggestion}"? Configured: ${names.join(", ")}.`
      : `Unknown MCP server "${value}". Configured: ${names.join(", ")}.`,
  };
}

function resolveTool(
  server: string,
  input: string,
  tools: McpToolInfo[],
  kind = "tool",
): { tool: McpToolInfo | null; error?: string } {
  const value = input.trim();
  const exact =
    tools.find((tool) => tool.name === value) ??
    tools.find((tool) => tool.name.toLowerCase() === value.toLowerCase());
  if (exact) return { tool: exact };
  const names = tools.map((tool) => tool.name);
  const suggestion = closestName(value, names);
  const preview =
    names.slice(0, 20).join(", ") + (names.length > 20 ? `, +${names.length - 20} more` : "");
  const label = kind === "tool" ? "Tools" : `${kind[0]?.toUpperCase() ?? ""}${kind.slice(1)}s`;
  return {
    tool: null,
    error:
      `Server "${server}" has no ${kind} "${value}".` +
      (suggestion ? ` Did you mean "${suggestion}"?` : "") +
      ` ${label}: ${preview || "(none)"}.`,
  };
}

const MCP_RESULT_CHAR_CAP = 12_000;
const MAX_STORED_MCP_RESULTS = 20;

type StoredMcpResult = { id: string; server: string; tool: string; text: string; at: number };
const storedMcpResults = new Map<string, StoredMcpResult>();
let mcpResultSeq = 0;

function storeMcpResult(server: string, tool: string, text: string): string {
  const id = `r${++mcpResultSeq}`;
  storedMcpResults.set(id, { id, server, tool, text, at: Date.now() });
  while (storedMcpResults.size > MAX_STORED_MCP_RESULTS) {
    const oldest = storedMcpResults.keys().next().value;
    if (oldest === undefined) break;
    storedMcpResults.delete(oldest);
  }
  return id;
}

/** Test seam; the store is process-local and bounded. */
export function clearMcpResultStore(): void {
  storedMcpResults.clear();
  mcpResultSeq = 0;
}

function clipMcpText(
  server: string,
  tool: string,
  text: string,
): { text: string; storedId?: string } {
  if (text.length <= MCP_RESULT_CHAR_CAP) return { text };
  const id = storeMcpResult(server, tool, text);
  return {
    text: `${text.slice(0, MCP_RESULT_CHAR_CAP)}\n…[truncated at ${MCP_RESULT_CHAR_CAP} chars]`,
    storedId: id,
  };
}

function imageExtension(mimeType: string): string {
  if (/jpe?g/i.test(mimeType)) return "jpg";
  if (/webp/i.test(mimeType)) return "webp";
  if (/gif/i.test(mimeType)) return "gif";
  if (/svg/i.test(mimeType)) return "svg";
  return "png";
}

function safeLabel(value: string): string {
  return (
    value
      .replace(/[^a-z0-9_-]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "mcp"
  );
}

/** Save at most two inline images, each under 5 MB, so screenshots become artifacts. */
function saveMcpImages(
  images: Array<{ data: string; mimeType: string }>,
  localDir: string,
  label: string,
): string[] {
  if (images.length === 0) return [];
  const dir = uiArtifactDir(localDir);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const paths: string[] = [];
  for (let index = 0; index < images.length && index < 2; index++) {
    const image = images[index];
    if (!image) continue;
    const buffer = Buffer.from(image.data, "base64");
    if (buffer.byteLength === 0 || buffer.byteLength > 5 * 1024 * 1024) continue;
    const path = join(
      dir,
      `${stamp}-${safeLabel(label)}-${index}.${imageExtension(image.mimeType)}`,
    );
    writeFileSync(path, buffer);
    paths.push(path);
  }
  return paths;
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

const CAPABILITY_GROUPS: Array<{ label: string; nouns: string[] }> = [
  {
    label: "browser",
    nouns: [
      "browser",
      "page",
      "tab",
      "navigate",
      "screenshot",
      "snapshot",
      "dom",
      "console",
      "network",
    ],
  },
  {
    label: "issues/PRs",
    nouns: ["issue", "pull", "pull_request", "review", "comment", "repository", "repo", "github"],
  },
  {
    label: "files",
    nouns: ["file", "files", "directory", "filesystem", "path", "read_file", "write_file"],
  },
  {
    label: "database",
    nouns: ["database", "sql", "query", "table", "row", "postgres", "sqlite", "mysql"],
  },
  {
    label: "design",
    nouns: ["figma", "design", "frame", "node", "token", "style", "component"],
  },
  {
    label: "chat",
    nouns: ["slack", "discord", "message", "channel", "chat", "teams"],
  },
  {
    label: "search",
    nouns: ["search", "web", "fetch", "http", "browse", "crawl"],
  },
  {
    label: "resources",
    nouns: ["resource", "prompt", "template"],
  },
];

const CAPABILITY_VERBS = [
  "navigate",
  "click",
  "type",
  "press",
  "scroll",
  "screenshot",
  "snapshot",
  "eval",
  "console",
  "network",
  "open",
  "close",
  "select",
  "upload",
  "download",
  "search",
  "create",
  "update",
  "delete",
  "list",
  "get",
  "read",
  "write",
  "query",
  "fetch",
  "send",
  "post",
  "comment",
  "review",
  "merge",
  "assign",
  "label",
  "describe",
  "find",
  "render",
  "export",
  "import",
  "run",
  "execute",
  "start",
  "stop",
];

/**
 * Map tool names and descriptions to a short capability line. This is the
 * awareness win: the model can match user intent ("take a screenshot") to a
 * server even when the exact tool name is opaque. Deterministic, no LLM call.
 */
export function deriveCapabilities(tools: McpToolInfo[]): string[] {
  if (tools.length === 0) return [];
  const text = tools
    .map((tool) => `${tool.name} ${tool.description}`)
    .join(" ")
    .toLowerCase();
  // Split underscores too: `browser_navigate` should contribute "browser" and
  // "navigate", not one opaque token.
  const words = new Set(text.split(/[^a-z0-9]+/).filter(Boolean));
  const capabilities: string[] = [];

  for (const group of CAPABILITY_GROUPS) {
    if (!group.nouns.some((noun) => words.has(noun) || (noun.includes("_") && text.includes(noun))))
      continue;
    const verbs = CAPABILITY_VERBS.filter((verb) => words.has(verb)).slice(0, 4);
    capabilities.push(`${group.label}: ${verbs.length > 0 ? verbs.join(", ") : "tools"}`);
    if (capabilities.length >= 3) break;
  }

  if (capabilities.length === 0) {
    const verbs = [...new Set(tools.flatMap((tool) => tool.name.split(/[_-]/)))]
      .filter((token) => CAPABILITY_VERBS.includes(token))
      .slice(0, 4);
    if (verbs.length > 0) capabilities.push(verbs.join(", "));
  }
  return capabilities;
}

const MCP_INTENT_RE =
  /\b(mcp|browser|screenshot|playwright|puppeteer|figma|design|github|issue|pull request|pr|database|sql|postgres|sqlite|mysql|slack|discord|sentry|linear|notion|jira|filesystem)\b/i;

/**
 * A task-specific nudge, injected only when the request actually mentions
 * something an MCP server can do. The full inventory still ships for
 * discovery; this line just tells the model which server to try first.
 */
export function mcpIntentHint(task: string, inventory: McpInventoryServer[]): string {
  if (!task.trim() || inventory.length === 0 || !MCP_INTENT_RE.test(task)) return "";
  const words = new Set(
    task
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter((word) => word.length >= 3),
  );
  const scored = inventory
    .filter((server) => server.connected)
    .map((server) => {
      // A denied tool must never be the suggestion: the call would be refused.
      const tools = server.tools.filter((tool) =>
        isMcpToolAllowedByPolicy(server.policy, tool.name),
      );
      const capabilities = server.capabilities ?? deriveCapabilities(server.tools);
      const haystack = `${server.name} ${capabilities.join(" ")} ${tools
        .map((tool) => `${tool.name} ${tool.description}`)
        .join(" ")}`.toLowerCase();
      let score = 0;
      for (const word of words) if (haystack.includes(word)) score += 1;
      if (words.has(server.name.toLowerCase())) score += 3;
      return { server, tools, score: tools.length > 0 ? score : 0 };
    })
    .sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best || best.score === 0) return "";

  const matchingTools = best.tools
    .filter((tool) => {
      const name = tool.name.toLowerCase();
      return [...words].some((word) => name.includes(word));
    })
    .slice(0, 3)
    .map((tool) => tool.name);
  const names =
    matchingTools.length > 0 ? matchingTools : best.tools.slice(0, 3).map((tool) => tool.name);
  if (names.length === 0) return "";
  return `Task matches ${best.server.name}: ${names.join(", ")}. Use mcp call before shell/browser.`;
}

// ---------------------------------------------------------------------------
// Agent-facing tool
// ---------------------------------------------------------------------------

export type McpOp =
  | "servers"
  | "tools"
  | "call"
  | "find"
  | "describe"
  | "result"
  | "resources"
  | "resource"
  | "prompts"
  | "prompt"
  | "stats";

const MCP_OPS: ReadonlySet<string> = new Set<McpOp>([
  "servers",
  "tools",
  "call",
  "find",
  "describe",
  "result",
  "resources",
  "resource",
  "prompts",
  "prompt",
  "stats",
]);

function normalizeMcpOp(operation: string | null | undefined): McpOp {
  const value = (operation ?? "servers").trim().toLowerCase();
  return (MCP_OPS.has(value) ? value : "servers") as McpOp;
}

export type McpToolInput = {
  localDir: string;
  operation?: string | null;
  /** Server name for tools/call; may also be `server/tool`. */
  content?: string | null;
  /** Tool name for call/describe/resource/prompt. */
  target?: string | null;
  /** JSON object (or JSON string) of arguments for call/prompt. */
  replacement?: string | Record<string, unknown> | null;
};

export type McpToolResult = {
  ok: boolean;
  output: string;
  artifact?: string;
  artifacts?: string[];
};

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("MCP call arguments must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Models sometimes put `server/tool` or `server tool` in one field. Accept it
 * when the left side is a configured server, instead of failing the call.
 */
function splitServerTool(
  content: string,
  target: string,
  names: ReadonlySet<string>,
): { server: string; tool: string } {
  const server = content.trim();
  const tool = target.trim();
  if (tool) return { server, tool };
  // Split on the slash even when the server name is misspelled; the caller
  // fuzzy-resolves it and can then suggest the right server.
  const slash = /^([^/\s]+)\/(.+)$/.exec(server);
  if (slash?.[1] && slash[2]) return { server: slash[1], tool: slash[2].trim() };
  const space = /^(\S+)\s+(.+)$/.exec(server);
  if (space?.[1] && space[2] && names.has(space[1])) {
    return { server: space[1], tool: space[2].trim() };
  }
  return { server, tool };
}

export type McpShellCommand = {
  operation: McpOp;
  content?: string;
  target?: string;
  replacement?: string;
};

const stripOuterQuotes = (text: string): string => {
  const trimmed = text.trim();
  const first = trimmed[0];
  if ((first === "'" || first === '"') && trimmed.at(-1) === first) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

/**
 * Models often treat the `mcp` tool as a shell command
 * (`shell: "mcp call memory create_entities '{...}'"`). Recognize that shape so
 * the loop can route it to the real tool instead of losing the call to the
 * shell allowlist.
 */
export function parseMcpShellCommand(command: string): McpShellCommand | null {
  const head = /^mcp(?:\s+([\s\S]*))?$/i.exec(command.trim());
  if (!head) return null;
  const rest = (head[1] ?? "").trim();
  if (!rest || /^servers?$/i.test(rest)) return { operation: "servers" };
  if (/^stats$/i.test(rest)) return { operation: "stats" };

  const tools = /^tools(?:\s+(\S+))?\s*$/i.exec(rest);
  if (tools) return { operation: "tools", ...(tools[1] ? { content: tools[1] } : {}) };

  const find = /^find\s+([\s\S]+)$/i.exec(rest);
  if (find?.[1]) return { operation: "find", content: stripOuterQuotes(find[1]) };

  const describe = /^describe\s+(\S+)(?:\s+(\S+))?\s*$/i.exec(rest);
  if (describe?.[1]) {
    return {
      operation: "describe",
      content: describe[1],
      ...(describe[2] ? { target: describe[2] } : {}),
    };
  }

  const result = /^result\s+(\S+)\s*$/i.exec(rest);
  if (result?.[1]) return { operation: "result", content: result[1] };

  const resources = /^resources(?:\s+(\S+))?\s*$/i.exec(rest);
  if (resources) {
    return { operation: "resources", ...(resources[1] ? { content: resources[1] } : {}) };
  }

  const resource = /^resource\s+(\S+)\s+(\S+)\s*$/i.exec(rest);
  if (resource?.[1] && resource[2]) {
    return { operation: "resource", content: resource[1], target: resource[2] };
  }

  const prompts = /^prompts(?:\s+(\S+))?\s*$/i.exec(rest);
  if (prompts) {
    return { operation: "prompts", ...(prompts[1] ? { content: prompts[1] } : {}) };
  }

  const prompt = /^prompt\s+(\S+)\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(rest);
  if (prompt?.[1] && prompt[2]) {
    const args = stripOuterQuotes(prompt[3] ?? "");
    return {
      operation: "prompt",
      content: prompt[1],
      target: prompt[2],
      ...(args ? { replacement: args } : {}),
    };
  }

  const call = /^call\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(rest);
  if (!call?.[1]) return null;
  const serverOrTool = call[1];
  let args = (call[2] ?? "").trim();
  let target = "";
  // `server/tool {json}` keeps the combined form; `server tool {json}` needs
  // the tool pulled out of the argument list.
  if (!serverOrTool.includes("/")) {
    const second = /^(\S+)\s*([\s\S]*)$/.exec(args);
    if (second?.[1] && !/^[[{]/.test(second[1])) {
      target = second[1];
      args = (second[2] ?? "").trim();
    }
  }
  const replacement = stripOuterQuotes(args);
  return {
    operation: "call",
    content: serverOrTool,
    ...(target ? { target } : {}),
    ...(replacement ? { replacement } : {}),
  };
}

// ---------------------------------------------------------------------------
// Agent-facing operations
// ---------------------------------------------------------------------------

const clipText = (value: string, max: number): string => {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

const serverTarget = (entry: McpServerConfig): string =>
  entry.type === "http" ? entry.url : `${entry.command} ${(entry.args ?? []).join(" ")}`.trim();

function toolMarker(config: McpServerConfig, tool: McpToolInfo): string {
  if (!isMcpToolAllowed(config, tool.name)) return " [denied by policy]";
  if (tool.annotations?.readOnlyHint) return " [read-only]";
  if (tool.annotations?.destructiveHint) return " [writes]";
  if (tool.annotations?.openWorldHint) return " [external]";
  return "";
}

function toolLine(config: McpServerConfig, tool: McpToolInfo): string {
  const args = describeInputSchema(tool.inputSchema);
  const description = tool.description ? ` — ${clipText(tool.description, 160)}` : "";
  return `- ${tool.name}${args ? ` (${args})` : ""}${description}${toolMarker(config, tool)}`;
}

function annotationSummary(tool: McpToolInfo): string {
  if (!tool.annotations) return "none";
  const hints = Object.entries(tool.annotations)
    .filter(([, value]) => value === true)
    .map(([key]) => key.replace(/Hint$/, ""));
  return hints.length > 0 ? hints.join(", ") : "none";
}

export type McpResourceInfo = {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
};

export async function listMcpResources(
  name: string,
  config: McpServerConfig,
  timeoutMs = MCP_DISCOVERY_TIMEOUT_MS,
): Promise<McpResourceInfo[]> {
  const connection = await connectMcpServer(name, config);
  if (connection.error || !connection.client) {
    throw new Error(connection.error || mcpDisconnected(name));
  }
  if (!connection.client.listResources) {
    throw new Error(`MCP server "${name}" does not expose resources.`);
  }
  try {
    const result = await connection.client.listResources({}, { timeout: timeoutMs });
    return (result.resources ?? [])
      .map((resource) => ({
        uri: resource.uri,
        ...(resource.name ? { name: resource.name } : {}),
        ...(resource.description ? { description: resource.description } : {}),
        ...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
      }))
      .sort((a, b) => a.uri.localeCompare(b.uri));
  } catch (error) {
    throw errorWithStderr(connection, error);
  }
}

type McpContentResult = { text: string; images: Array<{ data: string; mimeType: string }> };

function contentFromResource(raw: unknown): McpContentResult {
  const record =
    raw && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const parts = Array.isArray(record.contents) ? record.contents : [];
  const texts: string[] = [];
  const images: Array<{ data: string; mimeType: string }> = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const item = part as Record<string, unknown>;
    const mimeType = typeof item.mimeType === "string" ? item.mimeType : "application/octet-stream";
    if (typeof item.text === "string") texts.push(item.text);
    else if (typeof item.blob === "string") {
      if (mimeType.startsWith("image/")) images.push({ data: item.blob, mimeType });
      else texts.push(`[resource ${mimeType}: ${item.blob.length} base64 chars]`);
    }
  }
  return { text: texts.join("\n\n"), images };
}

export async function readMcpResource(
  name: string,
  config: McpServerConfig,
  uri: string,
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
): Promise<McpContentResult> {
  const connection = await connectMcpServer(name, config);
  if (connection.error || !connection.client) {
    throw new Error(connection.error || mcpDisconnected(name));
  }
  if (!connection.client.readResource) {
    throw new Error(`MCP server "${name}" does not expose resources.`);
  }
  try {
    return contentFromResource(
      await connection.client.readResource({ uri }, { timeout: timeoutMs }),
    );
  } catch (error) {
    throw errorWithStderr(connection, error);
  }
}

export type McpPromptInfo = {
  name: string;
  description?: string;
  arguments?: Array<{ name?: string; description?: string; required?: boolean }>;
};

export async function listMcpPrompts(
  name: string,
  config: McpServerConfig,
  timeoutMs = MCP_DISCOVERY_TIMEOUT_MS,
): Promise<McpPromptInfo[]> {
  const connection = await connectMcpServer(name, config);
  if (connection.error || !connection.client) {
    throw new Error(connection.error || mcpDisconnected(name));
  }
  if (!connection.client.listPrompts) {
    throw new Error(`MCP server "${name}" does not expose prompts.`);
  }
  try {
    const result = await connection.client.listPrompts({}, { timeout: timeoutMs });
    return (result.prompts ?? [])
      .map((prompt) => ({
        name: prompt.name,
        ...(prompt.description ? { description: prompt.description } : {}),
        ...(Array.isArray(prompt.arguments)
          ? {
              arguments: prompt.arguments
                .filter(
                  (argument): argument is Record<string, unknown> =>
                    Boolean(argument) && typeof argument === "object",
                )
                .map((argument) => ({
                  ...(typeof argument.name === "string" ? { name: argument.name } : {}),
                  ...(typeof argument.description === "string"
                    ? { description: argument.description }
                    : {}),
                  ...(argument.required === true ? { required: true } : {}),
                })),
            }
          : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    throw errorWithStderr(connection, error);
  }
}

function promptPartText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(promptPartText).filter(Boolean).join("\n");
  if (!content || typeof content !== "object") return "";
  const item = content as Record<string, unknown>;
  if (typeof item.text === "string") return item.text;
  if (typeof item.data === "string") return `[${String(item.type ?? "part")}]`;
  return JSON.stringify(content);
}

export type McpPromptResult = { description?: string; text: string };

export async function getMcpPrompt(
  name: string,
  config: McpServerConfig,
  prompt: string,
  args: Record<string, string> = {},
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
): Promise<McpPromptResult> {
  const connection = await connectMcpServer(name, config);
  if (connection.error || !connection.client) {
    throw new Error(connection.error || mcpDisconnected(name));
  }
  if (!connection.client.getPrompt) {
    throw new Error(`MCP server "${name}" does not expose prompts.`);
  }
  try {
    const raw = await connection.client.getPrompt(
      { name: prompt, arguments: args },
      { timeout: timeoutMs },
    );
    const record =
      raw && typeof raw === "object"
        ? (raw as Record<string, unknown>)
        : ({} as Record<string, unknown>);
    const messages = Array.isArray(record.messages) ? record.messages : [];
    const text = messages
      .map((message) => {
        if (!message || typeof message !== "object") return "";
        const item = message as Record<string, unknown>;
        const role = typeof item.role === "string" ? item.role : "user";
        const body = promptPartText(item.content);
        return body ? `${role}: ${body}` : "";
      })
      .filter(Boolean)
      .join("\n\n");
    return {
      ...(typeof record.description === "string" ? { description: record.description } : {}),
      text: text || "(no prompt content)",
    };
  } catch (error) {
    throw errorWithStderr(connection, error);
  }
}

async function runServers(config: McpConfigFile, names: string[]): Promise<McpToolResult> {
  const lines: string[] = [`MCP servers (${names.length})`];
  for (const name of names) {
    const entry = config.mcpServers[name];
    if (!entry) continue;
    const target = serverTarget(entry);
    try {
      const tools = await listMcpTools(name, entry);
      const capabilities = deriveCapabilities(tools);
      const instructions = await mcpServerInstructions(name, entry).catch(() => undefined);
      lines.push(
        `- ${name} · ${tools.length} tool${tools.length === 1 ? "" : "s"}` +
          `${capabilities.length > 0 ? ` · ${capabilities.join("; ")}` : ""}` +
          `${instructions ? ` · ${clipText(instructions, 120)}` : ""}` +
          ` · ${target}`,
      );
    } catch {
      lines.push(`- ${name} · ${mcpDisconnected(name)} · ${target}`);
    }
  }
  return { ok: true, output: lines.join("\n") };
}

async function runTools(
  config: McpConfigFile,
  names: string[],
  wanted: string,
): Promise<McpToolResult> {
  let selected = names;
  if (wanted) {
    const resolved = resolveServer(wanted, names);
    if (!resolved.server) return { ok: false, output: resolved.error ?? MCP_HELP };
    selected = [resolved.server];
  }
  const lines: string[] = [];
  let ok = true;
  for (const name of selected) {
    const entry = config.mcpServers[name];
    if (!entry) continue;
    try {
      const tools = await listMcpTools(name, entry);
      lines.push(`# ${name} (${tools.length})`);
      const capabilities = deriveCapabilities(tools);
      if (capabilities.length > 0) lines.push(`capabilities: ${capabilities.join("; ")}`);
      const instructions = await mcpServerInstructions(name, entry).catch(() => undefined);
      if (instructions) lines.push(`instructions: ${clipText(instructions, 300)}`);
      if (tools.length === 0) lines.push("(no tools)");
      for (const tool of tools) lines.push(toolLine(entry, tool));
      if (entry.allow?.length || entry.deny?.length) lines.push(mcpPolicyDescription(entry));
    } catch {
      ok = false;
      lines.push(`# ${name} · ${mcpDisconnected(name)}`);
    }
  }
  return { ok, output: lines.join("\n") };
}

async function runFind(wanted: string): Promise<McpToolResult> {
  const query = wanted.trim();
  if (!query) {
    return { ok: false, output: "MCP find needs a query. Example: mcp find screenshot." };
  }
  let inventory = await mcpToolInventory();
  if (inventory.length === 0) {
    // Explicit `mcp find` must still work when per-turn discovery is disabled.
    const config = loadMcpConfig();
    const entries = Object.entries(config.mcpServers);
    if (entries.length === 0) return { ok: false, output: MCP_HELP };
    inventory = await Promise.all(
      entries.map(async ([name, entry]): Promise<McpInventoryServer> => {
        const target = serverTarget(entry);
        try {
          return { name, target, connected: true, tools: await listMcpTools(name, entry) };
        } catch {
          return { name, target, connected: false, tools: [] };
        }
      }),
    );
  }
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches: Array<{ server: string; tool: McpToolInfo; score: number }> = [];
  for (const server of inventory) {
    if (!server.connected) continue;
    for (const tool of server.tools) {
      const name = tool.name.toLowerCase();
      const haystack = `${server.name} ${name} ${tool.description}`.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (name.includes(term)) score += 5;
        else if (haystack.includes(term)) score += 2;
      }
      if (query.length >= 3 && haystack.includes(query.toLowerCase())) score += 5;
      if (score > 0) matches.push({ server: server.name, tool, score });
    }
  }
  matches.sort(
    (a, b) =>
      b.score - a.score ||
      a.server.localeCompare(b.server) ||
      a.tool.name.localeCompare(b.tool.name),
  );
  const top = matches.slice(0, 5);
  if (top.length === 0) {
    return {
      ok: false,
      output: `No MCP tool matches "${query}". Try mcp tools <server> or a broader query.`,
    };
  }
  const lines = [`MCP tools matching "${query}" (${top.length})`];
  for (const match of top) {
    const entry = loadMcpConfig().mcpServers[match.server];
    lines.push(`- ${match.server}/${match.tool.name}${entry ? toolMarker(entry, match.tool) : ""}`);
    const args = describeInputSchema(match.tool.inputSchema);
    if (args) lines.push(`  args: ${args}`);
    if (match.tool.description) lines.push(`  ${clipText(match.tool.description, 200)}`);
  }
  return { ok: true, output: lines.join("\n") };
}

async function runDescribe(
  config: McpConfigFile,
  names: string[],
  input: McpToolInput,
): Promise<McpToolResult> {
  const content = (input.content ?? "").trim();
  if (!content) return { ok: false, output: "MCP describe needs <server>/<tool>." };
  const split = splitServerTool(content, input.target ?? "", new Set(names));
  const resolved = resolveServer(split.server, names);
  if (!resolved.server) return { ok: false, output: resolved.error ?? MCP_HELP };
  const entry = config.mcpServers[resolved.server];
  if (!entry) return { ok: false, output: `Unknown MCP server "${resolved.server}".` };
  if (!split.tool) {
    return {
      ok: false,
      output: `MCP describe needs a tool. Example: mcp describe ${resolved.server}/<tool>.`,
    };
  }

  let tools: McpToolInfo[];
  try {
    tools = await listMcpTools(resolved.server, entry);
  } catch (error) {
    return {
      ok: false,
      output: `MCP describe failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const match = resolveTool(resolved.server, split.tool, tools);
  if (!match.tool) return { ok: false, output: match.error ?? "Tool not found." };
  const tool = match.tool;
  const schema =
    tool.inputSchema === undefined
      ? "(no schema)"
      : JSON.stringify(tool.inputSchema, null, 2).slice(0, 4_000);
  return {
    ok: true,
    output: [
      `# ${resolved.server}/${tool.name}`,
      tool.description || "(no description)",
      `annotations: ${annotationSummary(tool)}`,
      `arguments: ${describeInputSchema(tool.inputSchema) || "(none)"}`,
      `schema:\n${schema}`,
    ].join("\n"),
  };
}

function runResult(wanted: string): McpToolResult {
  const id = wanted.trim();
  if (!id) {
    const ids = [...storedMcpResults.keys()];
    return {
      ok: false,
      output:
        ids.length > 0
          ? `Stored MCP results: ${ids.join(", ")}. Use mcp result <id>.`
          : "No MCP results are stored.",
    };
  }
  const entry = storedMcpResults.get(id);
  if (!entry) {
    const ids = [...storedMcpResults.keys()];
    return {
      ok: false,
      output: `No stored MCP result "${id}". Available: ${ids.join(", ") || "(none)"}.`,
    };
  }
  return {
    ok: true,
    output: `MCP ${entry.server}/${entry.tool} result ${entry.id}\n${entry.text}`,
  };
}

async function runResources(
  config: McpConfigFile,
  names: string[],
  wanted: string,
): Promise<McpToolResult> {
  let selected = names;
  if (wanted) {
    const resolved = resolveServer(wanted, names);
    if (!resolved.server) return { ok: false, output: resolved.error ?? MCP_HELP };
    selected = [resolved.server];
  }
  const lines: string[] = [];
  let ok = false;
  for (const name of selected) {
    const entry = config.mcpServers[name];
    if (!entry) continue;
    try {
      const resources = await listMcpResources(name, entry);
      ok = true;
      lines.push(`# ${name} (${resources.length})`);
      if (resources.length === 0) lines.push("(no resources)");
      for (const resource of resources) {
        const label = resource.name ? ` — ${resource.name}` : "";
        const mime = resource.mimeType ? ` (${resource.mimeType})` : "";
        const description = resource.description ? ` — ${clipText(resource.description, 160)}` : "";
        lines.push(`- ${resource.uri}${label}${mime}${description}`);
      }
    } catch (error) {
      lines.push(`# ${name} · ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (lines.length === 0) return { ok: false, output: "No MCP resources are available." };
  return { ok, output: lines.join("\n") };
}

async function runResource(
  config: McpConfigFile,
  names: string[],
  input: McpToolInput,
): Promise<McpToolResult> {
  const content = (input.content ?? "").trim();
  const uri = (input.target ?? "").trim();
  if (!content) return { ok: false, output: "MCP resource needs the server name in content." };
  if (!uri) return { ok: false, output: "MCP resource needs the resource URI in target." };
  const resolved = resolveServer(content, names);
  if (!resolved.server) return { ok: false, output: resolved.error ?? MCP_HELP };
  const entry = config.mcpServers[resolved.server];
  if (!entry) return { ok: false, output: `Unknown MCP server "${resolved.server}".` };

  try {
    const result = await readMcpResource(resolved.server, entry, uri);
    const clipped = clipMcpText(resolved.server, `resource:${uri}`, result.text);
    const lines = [`MCP ${resolved.server} resource ${uri}`, clipped.text || "(no text content)"];
    if (clipped.storedId) {
      lines.push(`[full text: mcp result ${clipped.storedId}]`);
    }
    const images = saveMcpImages(result.images, input.localDir, `${resolved.server}-resource`);
    if (images.length > 0) {
      lines.push("Images saved:");
      for (const path of images) lines.push(`- ${path}`);
    }
    return {
      ok: true,
      output: lines.join("\n"),
      ...(images[0] ? { artifact: images[0] } : {}),
      ...(images.length > 0 ? { artifacts: images } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      output: `MCP resource failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function runPrompts(
  config: McpConfigFile,
  names: string[],
  wanted: string,
): Promise<McpToolResult> {
  let selected = names;
  if (wanted) {
    const resolved = resolveServer(wanted, names);
    if (!resolved.server) return { ok: false, output: resolved.error ?? MCP_HELP };
    selected = [resolved.server];
  }
  const lines: string[] = [];
  let ok = false;
  for (const name of selected) {
    const entry = config.mcpServers[name];
    if (!entry) continue;
    try {
      const prompts = await listMcpPrompts(name, entry);
      ok = true;
      lines.push(`# ${name} (${prompts.length})`);
      if (prompts.length === 0) lines.push("(no prompts)");
      for (const prompt of prompts) {
        const args = (prompt.arguments ?? [])
          .map((argument) =>
            argument.name ? `${argument.name}${argument.required ? "" : "?"}` : "",
          )
          .filter(Boolean)
          .join(", ");
        const description = prompt.description ? ` — ${clipText(prompt.description, 160)}` : "";
        lines.push(`- ${prompt.name}${args ? ` (${args})` : ""}${description}`);
      }
    } catch (error) {
      lines.push(`# ${name} · ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (lines.length === 0) return { ok: false, output: "No MCP prompts are available." };
  return { ok, output: lines.join("\n") };
}

async function runPrompt(
  config: McpConfigFile,
  names: string[],
  input: McpToolInput,
): Promise<McpToolResult> {
  const content = (input.content ?? "").trim();
  const promptName = (input.target ?? "").trim();
  if (!content) return { ok: false, output: "MCP prompt needs the server name in content." };
  if (!promptName) return { ok: false, output: "MCP prompt needs the prompt name in target." };
  const resolved = resolveServer(content, names);
  if (!resolved.server) return { ok: false, output: resolved.error ?? MCP_HELP };
  const entry = config.mcpServers[resolved.server];
  if (!entry) return { ok: false, output: `Unknown MCP server "${resolved.server}".` };

  let prompts: McpPromptInfo[];
  try {
    prompts = await listMcpPrompts(resolved.server, entry);
  } catch (error) {
    return {
      ok: false,
      output: `MCP prompt failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const match = resolveTool(
    resolved.server,
    promptName,
    prompts.map((prompt) => ({ name: prompt.name, description: prompt.description ?? "" })),
    "prompt",
  );
  if (!match.tool) return { ok: false, output: match.error ?? "Prompt not found." };

  let rawArgs: Record<string, unknown>;
  try {
    rawArgs = parseArgs(input.replacement);
  } catch (error) {
    return {
      ok: false,
      output: `MCP prompt failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const args: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (typeof value === "string") args[key] = value;
    else if (typeof value === "number" || typeof value === "boolean") args[key] = String(value);
  }

  try {
    const result = await getMcpPrompt(resolved.server, entry, match.tool.name, args);
    const clipped = clipMcpText(resolved.server, `prompt:${match.tool.name}`, result.text);
    const lines = [`MCP ${resolved.server} prompt ${match.tool.name}`];
    if (result.description) lines.push(clipText(result.description, 300));
    lines.push(clipped.text);
    if (clipped.storedId) lines.push(`[full text: mcp result ${clipped.storedId}]`);
    return { ok: true, output: lines.join("\n") };
  } catch (error) {
    return {
      ok: false,
      output: `MCP prompt failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function runCall(
  config: McpConfigFile,
  names: string[],
  input: McpToolInput,
): Promise<McpToolResult> {
  const content = (input.content ?? "").trim();
  if (!content) return { ok: false, output: "MCP call needs the server name in content." };
  const split = splitServerTool(content, input.target ?? "", new Set(names));
  if (!split.tool) return { ok: false, output: "MCP call needs the tool name in target." };
  const resolved = resolveServer(split.server, names);
  if (!resolved.server) return { ok: false, output: resolved.error ?? MCP_HELP };
  const server = resolved.server;
  const entry = config.mcpServers[server];
  if (!entry) return { ok: false, output: `Unknown MCP server "${server}".` };

  let tools: McpToolInfo[] = [];
  try {
    tools = await listMcpTools(server, entry);
  } catch {
    // The call below will surface the connection error with a better message.
  }
  const match = resolveTool(server, split.tool, tools);
  if (!match.tool && tools.length > 0)
    return { ok: false, output: match.error ?? "Tool not found." };
  const tool = match.tool?.name ?? split.tool;

  if (!isMcpToolAllowed(entry, tool)) {
    return {
      ok: false,
      output: `MCP policy refuses "${server}/${tool}". ${mcpPolicyDescription(entry)}`,
    };
  }

  let args: Record<string, unknown>;
  try {
    args = parseArgs(input.replacement);
  } catch (error) {
    return {
      ok: false,
      output: `MCP call failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (match.tool) {
    const errors = validateMcpArgs(match.tool.inputSchema, args);
    if (errors.length > 0) {
      const schema = describeInputSchema(match.tool.inputSchema);
      return {
        ok: false,
        output:
          `MCP call rejected before sending: ${errors.join("; ")}.` +
          (schema ? `\nSchema: ${schema}.` : ""),
      };
    }
  }

  let result: McpCallResult;
  try {
    result = await callMcpTool(server, entry, tool, args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!isRetryableMcpError(message)) {
      return { ok: false, output: `MCP ${server}/${tool} failed: ${message}` };
    }
    // One reconnect: a stdio server that exited or an HTTP server restarted is
    // common enough that a single transparent retry turns a dead end into a
    // successful step.
    await resetMcpConnection(server, true);
    try {
      result = await callMcpTool(server, entry, tool, args);
    } catch (retryError) {
      return {
        ok: false,
        output: `MCP ${server}/${tool} failed after reconnect: ${
          retryError instanceof Error ? retryError.message : String(retryError)
        }`,
      };
    }
  }

  const clipped = clipMcpText(server, tool, result.text);
  const lines = [
    `MCP ${server}/${tool}${result.ok ? "" : " failed"}`,
    clipped.text || "(no text content)",
  ];
  if (clipped.storedId) lines.push(`[full output: mcp result ${clipped.storedId}]`);

  const imagePaths = saveMcpImages(result.images, input.localDir, `${server}-${tool}`);
  if (imagePaths.length > 0) {
    lines.push(`Images saved (${imagePaths.length}):`);
    for (const path of imagePaths) lines.push(`- ${path}`);
  }
  if (result.images.length > imagePaths.length) {
    lines.push(
      `${result.images.length - imagePaths.length} image part(s) not saved (cap 2 or larger than 5 MB).`,
    );
  }
  if (result.structured !== undefined) {
    lines.push(`Structured: ${JSON.stringify(result.structured).slice(0, 2_000)}`);
  }
  return {
    ok: result.ok,
    output: lines.join("\n"),
    ...(imagePaths[0] ? { artifact: imagePaths[0] } : {}),
    ...(imagePaths.length > 0 ? { artifacts: imagePaths } : {}),
  };
}

export async function runMcpTool(input: McpToolInput): Promise<McpToolResult> {
  const op = normalizeMcpOp(input.operation);
  const config = loadMcpConfig();
  const names = Object.keys(config.mcpServers);
  if (names.length === 0) return { ok: false, output: MCP_HELP };

  if (op === "stats") return { ok: true, output: formatMcpStats() };

  try {
    switch (op) {
      case "servers":
        return await runServers(config, names);
      case "tools":
        return await runTools(config, names, (input.content ?? "").trim());
      case "find":
        return await runFind((input.content ?? "").trim());
      case "describe":
        return await runDescribe(config, names, input);
      case "result":
        return runResult((input.content ?? "").trim());
      case "resources":
        return await runResources(config, names, (input.content ?? "").trim());
      case "resource":
        return await runResource(config, names, input);
      case "prompts":
        return await runPrompts(config, names, (input.content ?? "").trim());
      case "prompt":
        return await runPrompt(config, names, input);
      case "call":
        return await runCall(config, names, input);
      default:
        return await runServers(config, names);
    }
  } catch (error) {
    return {
      ok: false,
      output: `MCP ${op} failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Status (TUI)
// ---------------------------------------------------------------------------

export type McpServerStatus = {
  name: string;
  config: McpServerConfig;
  connected: boolean;
  toolCount: number;
  error?: string;
};

export async function mcpServerStatuses(path = resolveMcpConfigPath()): Promise<McpServerStatus[]> {
  const config = loadMcpConfig(path);
  // A status listing must not serialize dead servers: check all configured
  // servers in parallel. HTTP servers use the short discovery timeout; stdio
  // servers get the full connect window inside listMcpTools.
  return Promise.all(
    Object.entries(config.mcpServers).map(async ([name, entry]): Promise<McpServerStatus> => {
      try {
        const tools = await listMcpTools(name, entry, MCP_DISCOVERY_TIMEOUT_MS);
        return { name, config: entry, connected: true, toolCount: tools.length };
      } catch (error) {
        return {
          name,
          config: entry,
          connected: false,
          toolCount: 0,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
}

const READ_ONLY_MCP_OPS: ReadonlySet<McpOp> = new Set<McpOp>([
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
]);

/** Every operation except `call` only reads from a server. */
export function isReadOnlyMcpOp(operation: string | null | undefined): boolean {
  return READ_ONLY_MCP_OPS.has(normalizeMcpOp(operation));
}

export function formatMcpStatus(status: McpServerStatus): string {
  const target =
    status.config.type === "http"
      ? status.config.url
      : `${status.config.command} ${(status.config.args ?? []).join(" ")}`.trim();
  const state = status.connected
    ? `${status.toolCount} tool${status.toolCount === 1 ? "" : "s"}`
    : mcpDisconnected(status.name);
  return `${status.name} · ${state} · ${target}`;
}

// ---------------------------------------------------------------------------
// Discovery (decision prompt)
//
// The agent should reach for a connected MCP tool before a builtin browser or
// Figma path. The decision prompt is resent every step, so discovery runs once
// per turn, probes in parallel with a short timeout, and formats a compact
// inventory. A dead server costs a few seconds once, not on every step.
// ---------------------------------------------------------------------------

export type McpInventoryServer = {
  name: string;
  target: string;
  connected: boolean;
  tools: McpToolInfo[];
  /** Short, derived "what this server can do" line for the prompt. */
  capabilities?: string[];
  /** Server-level usage notes from initialize. */
  instructions?: string;
  /** Per-server allow/deny policy, when one is configured. */
  policy?: McpToolPolicy;
  /** Last discovery error, when the server did not answer. */
  error?: string;
};

const MCP_INVENTORY_TTL_MS = 30_000;

let inventoryCache: { at: number; value: McpInventoryServer[] } | null = null;

export function clearMcpInventoryCache(): void {
  inventoryCache = null;
  discoveryFailures.clear();
}

/** `TENSOR_MCP_DISCOVERY=0` opts out of the per-turn probe (prompt stays smaller). */
export function mcpDiscoveryEnabled(): boolean {
  const value = (process.env.TENSOR_MCP_DISCOVERY ?? "").trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off";
}

/**
 * Configured servers plus the tools each one exposes. Connected servers come
 * first so the prompt's cap never hides the useful ones behind dead entries.
 */
export async function mcpToolInventory(
  timeoutMs = MCP_DISCOVERY_TIMEOUT_MS,
  path = resolveMcpConfigPath(),
): Promise<McpInventoryServer[]> {
  if (!mcpDiscoveryEnabled()) return [];
  if (inventoryCache && Date.now() - inventoryCache.at < MCP_INVENTORY_TTL_MS) {
    return inventoryCache.value;
  }
  const config = loadMcpConfig(path);
  const entries = Object.entries(config.mcpServers);
  if (entries.length === 0) {
    inventoryCache = { at: Date.now(), value: [] };
    return [];
  }
  const inventory = await Promise.all(
    entries.map(async ([name, entry]): Promise<McpInventoryServer> => {
      const target =
        entry.type === "http"
          ? entry.url
          : `${entry.command} ${(entry.args ?? []).join(" ")}`.trim();
      const policy: McpToolPolicy | undefined =
        entry.allow?.length || entry.deny?.length
          ? {
              ...(entry.allow?.length ? { allow: entry.allow } : {}),
              ...(entry.deny?.length ? { deny: entry.deny } : {}),
            }
          : undefined;
      const failedAt = discoveryFailures.get(name);
      if (failedAt && Date.now() - failedAt < MCP_DISCOVERY_RETRY_MS) {
        return {
          name,
          target,
          connected: false,
          tools: [],
          ...(policy ? { policy } : {}),
          error: "recent probe failed; retrying in about a minute",
        };
      }
      const probe = (async (): Promise<McpInventoryServer> => {
        try {
          const tools = await listMcpTools(name, entry, timeoutMs);
          const capabilities = deriveCapabilities(tools);
          const instructions = await mcpServerInstructions(name, entry).catch(() => undefined);
          return {
            name,
            target,
            connected: true,
            tools,
            ...(capabilities.length > 0 ? { capabilities } : {}),
            ...(instructions ? { instructions } : {}),
            ...(policy ? { policy } : {}),
          };
        } catch (error) {
          discoveryFailures.set(name, Date.now());
          const message = error instanceof Error ? error.message : String(error);
          return {
            name,
            target,
            connected: false,
            tools: [],
            ...(policy ? { policy } : {}),
            error: message.split("\n")[0]?.slice(0, 160),
          };
        }
      })();
      // A late probe may still resolve after the turn starts; it warms the
      // connection cache for the next turn, but cannot hold up this prompt.
      probe.catch(() => {});
      const deadline = new Promise<McpInventoryServer>((resolve) => {
        const timer = setTimeout(
          () =>
            resolve({
              name,
              target,
              connected: false,
              tools: [],
              ...(policy ? { policy } : {}),
              error: "discovery timed out",
            }),
          MCP_DISCOVERY_OVERALL_MS,
        );
        (timer as { unref?: () => void }).unref?.();
      });
      return Promise.race([probe, deadline]);
    }),
  );
  inventory.sort((a, b) => {
    if (a.connected !== b.connected) return a.connected ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  inventoryCache = { at: Date.now(), value: inventory };
  return inventory;
}

export type McpInventoryFormatOptions = {
  /** How many servers keep tool arguments and descriptions; the rest are listed by tool name. */
  maxServers?: number;
  maxTools?: number;
  /** How many tools per server keep their argument list and description. */
  maxDetailTools?: number;
  maxDescription?: number;
  /** Per-server cap so one verbose server cannot push another out of the prompt. */
  maxServerChars?: number;
  maxChars?: number;
};

/**
 * Compact one-line-per-server inventory for `context.mcpServers`.
 *
 * Every running server stays visible. The first `maxServers` keep argument
 * schemas and descriptions; later ones fall back to a tool-name list, and if the
 * whole block still exceeds `maxChars` the remaining servers are named in one
 * overflow line so the agent can run `mcp tools <server>` for them. No server is
 * silently dropped just because another server was verbose.
 *
 * Every tool name is listed (a Playwright server has 25 of them, and the agent
 * must see `browser_navigate`, not just the first eight). Only the first few
 * tools keep their args and description because the block is resent on every
 * step, and each server gets its own character budget.
 */
export function formatMcpInventory(
  inventory: McpInventoryServer[],
  {
    maxServers = 3,
    maxTools = 48,
    maxDetailTools = 6,
    maxDescription = 80,
    maxServerChars = 2_000,
    maxChars = 6_000,
  }: McpInventoryFormatOptions = {},
): string {
  if (inventory.length === 0) return "";
  const clip = (line: string): string =>
    line.length > maxServerChars ? `${line.slice(0, maxServerChars - 1)}…` : line;

  const metaFor = (server: McpInventoryServer): string => {
    const capabilities = server.capabilities ?? deriveCapabilities(server.tools);
    const parts: string[] = [];
    if (capabilities.length > 0) parts.push(capabilities.join("; "));
    if (server.instructions) parts.push(`instructions: ${clipText(server.instructions, 100)}`);
    const allow = server.policy?.allow ?? [];
    const deny = server.policy?.deny ?? [];
    if (allow.length > 0 || deny.length > 0) {
      const bits: string[] = [];
      if (allow.length > 0) bits.push(`allow ${allow.join(",")}`);
      if (deny.length > 0) bits.push(`deny ${deny.join(",")}`);
      parts.push(`policy: ${bits.join("; ")}`);
    }
    return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
  };

  const detailedLine = (server: McpInventoryServer): string => {
    if (!server.connected) {
      const detail = server.error ? ` (${clipText(server.error, 80)})` : "";
      return `${server.name} · not running yet${detail} — mcp tools ${server.name} starts it (first run may download)`;
    }
    const tools = server.tools.slice(0, maxTools).map((tool, index) => {
      const args = describeInputSchema(tool.inputSchema);
      const description =
        index < maxDetailTools
          ? tool.description.replace(/\s+/g, " ").trim().slice(0, maxDescription)
          : "";
      const marker = !isMcpToolAllowedByPolicy(server.policy, tool.name)
        ? " [denied]"
        : tool.annotations?.readOnlyHint
          ? " [read-only]"
          : tool.annotations?.destructiveHint
            ? " [writes]"
            : "";
      return `${tool.name}${args ? `(${args})` : ""}${description ? ` — ${description}` : ""}${marker}`;
    });
    if (tools.length === 0) tools.push("(no tools)");
    const more = server.tools.length > maxTools ? `; +${server.tools.length - maxTools} more` : "";
    return clip(
      `${server.name} · ${server.tools.length} tools${metaFor(server)} · ${tools.join("; ")}${more}`,
    );
  };

  const compactLine = (server: McpInventoryServer): string => {
    if (!server.connected) {
      return `${server.name} · not running yet — mcp tools ${server.name} starts it`;
    }
    const names = server.tools.slice(0, maxTools).map((tool) => tool.name);
    if (names.length === 0) names.push("(no tools)");
    const more = server.tools.length > maxTools ? `; +${server.tools.length - maxTools} more` : "";
    return clip(
      `${server.name} · ${server.tools.length} tools${metaFor(server)} · ${names.join(", ")}${more}`,
    );
  };

  // Prefer full detail for the first few servers, then compact the rest. Both
  // paths keep the server name and its tool names.
  const preferred = [
    ...inventory.slice(0, maxServers).map(detailedLine),
    ...inventory.slice(maxServers).map(compactLine),
  ].join("\n");
  if (preferred.length <= maxChars) return preferred;

  // Too long: drop descriptions/arguments before dropping a server.
  const compact = inventory.map(compactLine);
  const compactText = compact.join("\n");
  if (compactText.length <= maxChars) return compactText;

  // Still too long: fit as many compact lines as possible and name the rest.
  const lines: string[] = [];
  const omitted: McpInventoryServer[] = [];
  let used = 0;
  for (let index = 0; index < inventory.length; index++) {
    const line = compact[index] ?? "";
    const added = (lines.length > 0 ? 1 : 0) + line.length;
    if (used + added <= maxChars) {
      lines.push(line);
      used += added;
    } else {
      omitted.push(inventory[index] as McpInventoryServer);
    }
  }
  if (omitted.length > 0) {
    const names = omitted
      .map((server) => `${server.name}${server.connected ? "" : " (not running)"}`)
      .join(", ");
    const note = `+${omitted.length} more server(s): ${names}`;
    const room = maxChars - used - (lines.length > 0 ? 1 : 0);
    if (room > 0) {
      lines.push(note.length <= room ? note : `${note.slice(0, Math.max(0, room - 1))}…`);
    }
  }
  return lines.join("\n");
}
