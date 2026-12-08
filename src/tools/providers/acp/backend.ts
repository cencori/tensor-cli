/**
 * Generic text-only backend over the Agent Client Protocol (ACP).
 *
 * Codex CLI and Claude Code expose ACP adapters. Tensor drives them the same
 * way it drives the Antigravity CLI: one ACP chat reused across model calls, no
 * client filesystem or terminal capabilities, and every mutating permission
 * request rejected. The adapter owns its own sign-in and account refresh, so
 * Tensor never handles those credentials.
 *
 * ACP is an agent protocol, not a chat-completions API. The conversation is
 * flattened into a single prompt and the agent's `agent_message_chunk` updates
 * are returned as text deltas. Anything that needs the full agent loop should
 * grow a separate delegation surface; this module stays in the "text backend"
 * lane.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  type Client,
  ClientSideConnection,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type McpServer,
  ndJsonStream,
  PROTOCOL_VERSION,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { diffTexts, type FileDiff } from "../../../components/DiffView";
import { resolveModelContextWindow } from "../../../constants/model-context-window";
import { loadMcpConfig, type McpServerConfig } from "../../mcp";
import { isTermux } from "../../platform";
import { encodeToolMarker, type ToolStatus } from "../../toolMarkers";
import { parseCommand } from "./command";
import { AcpSessionTracker } from "./session-tracker";

/** Provider-neutral message shape; kept local to avoid a runtime import cycle. */
export type AcpMessage = { role: string; content: unknown };

export interface AcpModelInfo {
  id: string;
  name: string;
  description?: string;
  /**
   * Resolved from Tensor's static model tables. ACP adapters report only an id
   * and a display name, so the catalogue would otherwise show an unknown window.
   */
  context_window?: number;
}

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string;
}

/**
 * Everything provider-specific about an ACP subscription backend.
 *
 * `modelPrefix` keeps subscription model ids from colliding with the same ids
 * served by a native API key (`gpt-*` on OpenAI, `claude-*` on Anthropic).
 */
export interface AcpBackendConfig {
  /** Provider store/routing key, e.g. `CODEX`. Also namespaces env overrides. */
  key: string;
  /** Human label used in model names and error messages. */
  label: string;
  /** Tensor-only prefix applied to model ids, e.g. `codex-`. */
  modelPrefix: string;
  /** The ACP server command. */
  command: () => string;
  /** Extra environment for the ACP process (optional). */
  env?: () => Record<string, string>;
  /**
   * How the requested model is applied. Most adapters expose a `model` config
   * option; Hermes uses ACP's `session/set_model`.
   */
  modelSelection?: "config-option" | "session-model";
}

const DEFAULT_PROMPT_TIMEOUT_MS = 300_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const TRANSCRIPT_CHAR_CAP = 160_000;

const PREAMBLE =
  "You are being used as a text-only completion backend by another coding agent. " +
  "Follow any output format the request specifies. The calling agent executes tools; " +
  "describe a tool call only in the format the request asks for.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string => (typeof value === "string" ? value : "");

/** Reject instead of letting a wedged CLI hold the harness open. */
function timeoutAfter<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        const error = new Error(message);
        error.name = "TimeoutError";
        reject(error);
      }, ms);
      timer.unref?.();
    }),
  ]);
}

function envMs(config: AcpBackendConfig, suffix: string, fallback: number): number {
  const names = [`TENSOR_${config.key}_ACP_${suffix}`, `TENSOR_ACP_${suffix}`];
  for (const name of names) {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return fallback;
}

function connectTimeoutMs(config: AcpBackendConfig): number {
  return envMs(config, "CONNECT_TIMEOUT_MS", DEFAULT_CONNECT_TIMEOUT_MS);
}

function promptTimeoutMs(config: AcpBackendConfig): number {
  return envMs(config, "TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS);
}

function idleTimeoutMs(config: AcpBackendConfig): number {
  return envMs(config, "IDLE_MS", DEFAULT_IDLE_TIMEOUT_MS);
}

// ---------------------------------------------------------------------------
// Message flattening
// ---------------------------------------------------------------------------

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  const pieces: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part) pieces.push(part);
      continue;
    }
    if (!isRecord(part)) continue;
    if (typeof part.text === "string" && part.text) {
      pieces.push(part.text);
      continue;
    }
    if (isRecord(part.inlineData)) {
      pieces.push("[image omitted]");
      continue;
    }
    if (isRecord(part.source) && part.source.type === "base64") {
      pieces.push("[image omitted]");
      continue;
    }
    if (part.type === "image_url") pieces.push("[image omitted]");
  }
  return pieces.join("\n");
}

/**
 * Flatten Tensor's provider-neutral messages into one prompt.
 *
 * ACP has no system role in `session/prompt`, so roles are preserved as labels.
 * Long transcripts keep their head and tail and drop the middle, matching the
 * harness's "recent context wins" truncation policy.
 */
export function flattenAcpMessages(
  messages: readonly AcpMessage[],
  maxChars = TRANSCRIPT_CHAR_CAP,
  includePreamble = true,
): string {
  const blocks: string[] = [];
  for (const message of messages) {
    const text = contentToText(message.content).trim();
    if (!text) continue;
    blocks.push(`[${message.role}]\n${text}`);
  }

  const body = blocks.join("\n\n");
  if (!body) return includePreamble ? PREAMBLE : "";
  const joined = includePreamble ? `${PREAMBLE}\n\n${body}` : body;
  if (joined.length <= maxChars) return joined;

  const headChars = Math.min(2_000, Math.max(1, Math.floor(maxChars / 3)));
  const rawTailChars = Math.max(0, maxChars - headChars);
  const marker = `\n\n…[older context omitted: ${Math.max(
    0,
    joined.length - headChars - rawTailChars,
  )} chars]…\n\n`;
  const tailChars = Math.max(0, Math.min(rawTailChars, maxChars - headChars - marker.length));
  return joined.slice(0, headChars) + marker + joined.slice(-tailChars);
}

// ---------------------------------------------------------------------------
// Model selection
// ---------------------------------------------------------------------------

type AcpModel = { modelId: string; name?: string };

type AcpModelsPayload = {
  models?: {
    availableModels?: AcpModel[];
    currentModelId?: string;
  } | null;
};

type AcpConfigOption = {
  id?: string;
  category?: string | null;
  currentValue?: unknown;
  options?: Array<{ value?: string; name?: string; description?: string }> | null;
};

/** `gpt-5-codex[high]` → `codex-gpt-5-codex[high]`. */
export const toTensorAcpModelId = (config: AcpBackendConfig, modelId: string): string =>
  modelId.startsWith(config.modelPrefix) ? modelId : `${config.modelPrefix}${modelId}`;

/** `codex-gpt-5-codex[high]` → `gpt-5-codex[high]`. */
export const toAcpModelId = (config: AcpBackendConfig, modelId: string): string =>
  modelId.startsWith(config.modelPrefix) ? modelId.slice(config.modelPrefix.length) : modelId;

function modelsFromSession(response: unknown, config: AcpBackendConfig): AcpModelInfo[] {
  const payload = response as AcpModelsPayload;
  const availableRaw = payload?.models?.availableModels;
  const out = new Map<string, AcpModelInfo>();
  const withWindow = (model: AcpModelInfo): AcpModelInfo => {
    const window = resolveModelContextWindow({
      id: model.id,
      name: model.name,
      provider: config.key,
      owned_by: config.label,
    });
    return window > 0 ? { ...model, context_window: window } : model;
  };

  const addModel = (raw: unknown, description?: string): void => {
    if (!isRecord(raw)) return;
    const id =
      asString(raw.modelId).trim() || asString(raw.id).trim() || asString(raw.value).trim();
    if (!id) return;
    const name = asString(raw.name).trim() || asString(raw.label).trim() || id;
    const tensorId = toTensorAcpModelId(config, id);
    if (out.has(tensorId)) return;
    out.set(
      tensorId,
      withWindow({
        id: tensorId,
        name: `${name} (${config.label})`,
        ...(description ? { description } : {}),
      }),
    );
  };

  const available = Array.isArray(availableRaw)
    ? availableRaw
    : Array.isArray((payload as any)?.models)
      ? ((payload as any).models as unknown[])
      : Array.isArray((payload as any)?.availableModels)
        ? ((payload as any).availableModels as unknown[])
        : [];

  for (const model of available) addModel(model);

  // Some adapters (notably Claude Code) expose the catalogue only as a `model`
  // config option rather than `models.availableModels`.
  if (isRecord(response) && Array.isArray(response.configOptions)) {
    for (const option of response.configOptions as AcpConfigOption[]) {
      const category = asString(option?.category).toLowerCase();
      const optionId = asString(option?.id).toLowerCase();
      if (category !== "model" && optionId !== "model") continue;
      for (const value of option.options ?? [])
        addModel(value, asString(value?.description) || undefined);
    }
  }

  // Fallback: some adapters return models at the top level.
  if (out.size === 0 && isRecord(response)) {
    for (const key of ["models", "availableModels", "modelOptions"]) {
      const v = (response as any)[key];
      if (Array.isArray(v)) for (const m of v) addModel(m);
    }
  }

  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Streaming text queue
// ---------------------------------------------------------------------------

class TextQueue {
  private items: string[] = [];
  private waiters: Array<(value: string | null) => void> = [];
  private closed = false;

  push(text: string): void {
    if (this.closed || !text) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter(text);
    else this.items.push(text);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }

  async next(): Promise<string | null> {
    const item = this.items.shift();
    if (item !== undefined) return item;
    if (this.closed) return null;
    return new Promise<string | null>((resolve) => this.waiters.push(resolve));
  }
}

// ---------------------------------------------------------------------------
// ACP host process
// ---------------------------------------------------------------------------

type AcpToolView = {
  id: number;
  name: string;
  arg: string;
};

export type AcpElicitationRequest = CreateElicitationRequest;
export type AcpElicitationResponse = CreateElicitationResponse;
export type AcpElicitationHandler = (
  params: AcpElicitationRequest,
) => Promise<AcpElicitationResponse>;

type SessionSink = {
  queue: TextQueue;
  toolSeq: number;
  tools: Map<string, AcpToolView>;
  onToolDiff?: (id: number, diffs: FileDiff[]) => void;
  onElicitation?: AcpElicitationHandler;
};

const ACP_TOOL_STATUS: Record<string, ToolStatus> = {
  pending: "running",
  in_progress: "running",
  completed: "ok",
  failed: "failed",
};

function acpToolStatus(status: string | null | undefined): ToolStatus {
  if (!status) return "running";
  return ACP_TOOL_STATUS[status] ?? "running";
}

function acpToolName(tool: {
  kind?: string | null;
  title?: string | null;
  name?: string | null;
}): string {
  const kind = typeof tool.kind === "string" && tool.kind ? tool.kind : "";
  const rawName = typeof tool.name === "string" && tool.name ? tool.name : "";
  // Prefer kind for a compact, familiar label (read/edit/execute/...), fall back to name/title.
  if (kind) return kind;
  if (rawName) return rawName;
  return "acp_tool";
}

function acpToolArg(tool: {
  title?: string | null;
  kind?: string | null;
  name?: string | null;
}): string {
  const title = typeof tool.title === "string" ? tool.title.trim() : "";
  if (title) return title.replace(/\s+/g, " ").slice(0, 120);
  const rawName = typeof tool.name === "string" ? tool.name.trim() : "";
  if (rawName) return rawName;
  return "";
}

function acpToolDiffs(update: { content?: unknown }): FileDiff[] {
  const content = Array.isArray(update.content) ? update.content : [];
  const diffs: FileDiff[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type !== "diff") continue;
    const path = typeof rec.path === "string" ? rec.path : "";
    if (!path) continue;
    const oldText =
      typeof rec.oldText === "string" ? rec.oldText : rec.oldText == null ? null : undefined;
    const newText = typeof rec.newText === "string" ? rec.newText : undefined;
    if (newText === undefined) continue;
    const diff = diffTexts(path, oldText, newText);
    if (diff) diffs.push(diff);
  }
  return diffs;
}

function acpToolSummary(update: {
  content?: unknown;
  rawOutput?: unknown;
  status?: string | null;
}): string | undefined {
  // Keep summaries short; they show up as a single line in the transcript.
  const content = Array.isArray(update.content) ? update.content : [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === "content") {
      const inner = rec.content;
      if (inner && typeof inner === "object") {
        const text = (inner as { text?: unknown }).text;
        if (typeof text === "string" && text.trim())
          return text.replace(/\s+/g, " ").trim().slice(0, 160);
      }
    }
    if (rec.type === "diff") {
      const path = typeof rec.path === "string" ? rec.path : "";
      if (path) return path;
    }
  }
  const raw = update.rawOutput;
  if (typeof raw === "string" && raw.trim()) return raw.replace(/\s+/g, " ").trim().slice(0, 160);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const msg =
      (raw as { message?: unknown; error?: unknown }).message ?? (raw as { error?: unknown }).error;
    if (typeof msg === "string" && msg.trim()) return msg.replace(/\s+/g, " ").trim().slice(0, 160);
  }
  if (update.status === "failed") return "failed";
  return undefined;
}

function pushAcpToolMarker(
  sink: SessionSink,
  toolCallId: string,
  tool: {
    kind?: string | null;
    title?: string | null;
    name?: string | null;
    status?: string | null;
    content?: unknown;
    rawOutput?: unknown;
  },
): void {
  const existing = sink.tools.get(toolCallId);
  const view: AcpToolView = existing ?? {
    // High base avoids colliding with the orchestrator's own tool call ids.
    id: 8_000_000 + ++sink.toolSeq,
    name: acpToolName(tool),
    arg: acpToolArg(tool),
  };
  // Updates may fill in fields the initial tool_call didn't have.
  if (!existing) sink.tools.set(toolCallId, view);
  else {
    const name = acpToolName(tool);
    const arg = acpToolArg(tool);
    if (name !== "acp_tool") view.name = name;
    if (arg) view.arg = arg;
  }

  const status = acpToolStatus(tool.status);
  const summary = status === "running" ? undefined : acpToolSummary(tool);
  const diffs = acpToolDiffs(tool);
  if (diffs.length > 0) sink.onToolDiff?.(view.id, diffs);

  sink.queue.push(
    encodeToolMarker({
      id: view.id,
      name: view.name,
      arg: view.arg,
      status,
      ...(summary ? { summary } : {}),
    }),
  );
}

export function tensorMcpToAcpServers(cwd: string): McpServer[] {
  const servers: McpServer[] = [];
  try {
    const config = loadMcpConfig();
    for (const [name, entry] of Object.entries(config.mcpServers ?? {})) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.type === "stdio") {
        servers.push({
          name,
          command: entry.command,
          args: Array.isArray(entry.args) ? entry.args : [],
          env: Object.entries(entry.env ?? {}).map(([k, v]) => ({ name: k, value: String(v) })),
        } as McpServer);
      } else if (entry.type === "http") {
        const headers = Object.entries(entry.headers ?? {}).map(([k, v]) => ({
          name: k,
          value: String(v),
        }));
        if (entry.sse) {
          servers.push({ type: "sse", name, url: entry.url, headers } as McpServer);
        } else {
          servers.push({ type: "http", name, url: entry.url, headers } as McpServer);
        }
      }
    }
  } catch {
    // ignore MCP config read failures; still provide built-in Tensor LSP bridge
  }

  // Expose Tensor's LSP as an MCP server so ACP agents can use it like direct
  // API models use the native lsp tool.
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const script = path.resolve(here, "../../tensor-lsp-mcp-server.ts");
    const hasTensorLsp = servers.some((s) => (s as { name?: string }).name === "tensor-lsp");
    if (!hasTensorLsp && existsSync(script)) {
      const env: Array<{ name: string; value: string }> = [];
      for (const [name, value] of Object.entries(process.env)) {
        if (typeof value === "string") env.push({ name, value });
      }
      // Ensure the bridge resolves files against the session workspace.
      const rootIdx = env.findIndex((e) => e.name === "TENSOR_LSP_ROOT");
      if (rootIdx >= 0) env[rootIdx] = { name: "TENSOR_LSP_ROOT", value: cwd };
      else env.push({ name: "TENSOR_LSP_ROOT", value: cwd });

      servers.push({
        name: "tensor-lsp",
        command: process.execPath,
        args: ["run", script],
        env,
      } as McpServer);
    }
  } catch {
    // best-effort
  }

  return servers;
}

function abortError(config: AcpBackendConfig): Error {
  const error = new Error(`${config.label} ACP request was cancelled`);
  error.name = "AbortError";
  return error;
}

class AcpHost {
  private readonly command: string[];
  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: ClientSideConnection | null = null;
  private starting: Promise<ClientSideConnection> | null = null;
  private readonly sinks = new Map<string, SessionSink>();
  private stderrTail = "";
  /** How the adapter last exited, so a dropped connection can say why. */
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  /** Set when the OS refused to spawn the adapter at all (ENOENT/EACCES/…). */
  private spawnError: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private activePrompts = 0;
  private authMethods: AcpAuthMethod[] = [];
  /** Advertised by `initialize`; gates `session/delete`. */
  private canDeleteSessions = false;
  /** The single chat reused across model calls, so history is not scattered. */
  private readonly tracker = new AcpSessionTracker();
  private sessionId: string | null = null;
  private sessionModel: string | null = null;
  private persistent = false;
  /** One-time warning when session/new had to degrade MCP server config. */
  private pendingMcpNotice: string | null = null;
  /** Optional interactive permission handler (TUI). Return true to allow. */
  public permissionHandler:
    | ((req: { kind?: string | null; title?: string | null; toolName?: string | null; rawInput?: unknown }) => Promise<boolean>)
    | null = null;
  /** Monotonic tool marker id counter across prompts in this host. */
  private toolSeqCounter = 0;

  constructor(
    private readonly config: AcpBackendConfig,
    command: string[],
  ) {
    this.command = command;
  }

  getAuthMethods(): AcpAuthMethod[] {
    return this.authMethods;
  }

  private touch(): void {
    if (this.activePrompts > 0) return;
    // A persistent chat keeps the adapter process alive until Tensor exits.
    // Disposing it on idle would start a new chat on the next prompt, which is
    // exactly the scattered history this session reuse exists to prevent.
    if (this.persistent) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.dispose(), idleTimeoutMs(this.config));
    this.idleTimer.unref?.();
  }

  /** Forget the persistent session without touching the process. */
  private resetSession(): void {
    this.sessionId = null;
    this.sessionModel = null;
    this.persistent = false;
    this.tracker.noteClosed();
  }

  /** Called when a prompt fails: the session may be half-consumed. */
  abandonSession(): void {
    this.resetSession();
  }

  /** Remember the text the last prompt returned, so it is not echoed back. */
  noteOutput(text: string): void {
    this.tracker.noteOutput(text);
  }

  /**
   * Resolve the prompt for one call.
   *
   * The first call opens the chat. Later calls append only the new messages to
   * it. A divergent transcript (new turn, compaction, changed system prompt)
   * resets the chat so the adapter never holds two contradictory histories.
   */
  async preparePrompt(
    cwd: string,
    modelId: string | undefined,
    messages: readonly AcpMessage[],
  ): Promise<{ sessionId: string; text: string } | null> {
    const plan = this.tracker.plan(messages);

    if (plan.action !== "reuse" || !this.sessionId) {
      if (this.sessionId) await this.deleteSession(this.sessionId);
      this.sessionId = null;
      this.tracker.noteClosed();
      const created = await this.createSession(cwd, modelId);
      this.sessionId = created.sessionId;
      this.sessionModel = modelId ?? null;
      this.persistent = true;
      this.tracker.noteOpen();
      this.tracker.noteSent(messages);
      return { sessionId: created.sessionId, text: flattenAcpMessages(messages) };
    }

    const sessionId = this.sessionId;
    if (modelId && modelId !== this.sessionModel) {
      const connection = await this.connectionOrThrow();
      await this.selectModel(connection, sessionId, modelId);
      this.sessionModel = modelId;
    }

    const delta = messages.slice(plan.deltaStart);
    if (delta.length === 0) {
      // Nothing new to say. A retry with an unchanged transcript must still
      // ask the adapter, so start a clean chat instead of returning silence.
      await this.deleteSession(sessionId);
      this.resetSession();
      return this.preparePrompt(cwd, modelId, messages);
    }
    this.tracker.noteSent(messages);
    return { sessionId, text: flattenAcpMessages(delta, undefined, false) };
  }

  async connectionOrThrow(): Promise<ClientSideConnection> {
    this.touch();
    if (this.connection) return this.connection;
    if (this.starting) return this.starting;

    this.starting = this.start();
    try {
      this.connection = await this.starting;
      return this.connection;
    } finally {
      this.starting = null;
    }
  }

  private async start(): Promise<ClientSideConnection> {
    const [command, ...args] = this.command;
    if (!command) throw new Error(`${this.config.label} ACP command is empty`);

    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...this.config.env?.() },
    });
    this.child = child;
    this.stderrTail = "";
    this.exitInfo = null;
    this.spawnError = null;

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4_000);
    });

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    const client: Client = {
      createElicitation: async (params) => {
        const sessionId =
          "sessionId" in params && typeof params.sessionId === "string"
            ? params.sessionId
            : undefined;
        const sink = sessionId ? this.sinks.get(sessionId) : undefined;
        const handler = sink?.onElicitation;
        if (!handler) return { action: "decline" };
        try {
          return await handler(params);
        } catch {
          return { action: "decline" };
        }
      },
      requestPermission: async (params) => {
        // Read-only tools are safe and make the backend more useful. Everything
        // that can mutate the workspace, run code, or switch modes is refused by default.
        const kind = params.toolCall.kind;
        const readOnly = kind === "read" || kind === "search" || kind === "think";
        const allowOption =
          params.options.find((option) => option.kind === "allow_once") ??
          params.options.find((option) => option.kind === "allow_always");
        if (readOnly && allowOption) {
          return { outcome: { outcome: "selected", optionId: allowOption.optionId } };
        }

        const sessionId = isRecord(params) && typeof (params as { sessionId?: unknown }).sessionId === "string"
          ? String((params as { sessionId?: unknown }).sessionId)
          : undefined;
        const sink = sessionId ? this.sinks.get(sessionId) : undefined;

        if (!readOnly && this.permissionHandler && allowOption) {
          try {
            const approved = await this.permissionHandler({
              kind,
              title: (params.toolCall as { title?: string | null }).title ?? null,
              toolName: (params.toolCall as { name?: string | null }).name ?? null,
              rawInput: (params.toolCall as { rawInput?: unknown }).rawInput,
            });
            if (approved) {
              return { outcome: { outcome: "selected", optionId: allowOption.optionId } };
            }
          } catch {
            // Fall through to deny.
          }
        }

        if (sink && !readOnly) {
          sink.queue.push(`\n[ACP permission] Denied ${kind ?? "unknown"} action for safety (read/search/think only).\n`);
        }
        const reject =
          params.options.find((option) => option.kind === "reject_once") ??
          params.options.find((option) => option.kind === "reject_always");
        if (reject) {
          return { outcome: { outcome: "selected", optionId: reject.optionId } };
        }
        return { outcome: { outcome: "cancelled" } };
      },
      sessionUpdate: async (params) => {
        const sink = this.sinks.get(params.sessionId);
        if (!sink) return;
        const update: SessionUpdate = params.update;
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          sink.queue.push(update.content.text);
          return;
        }
        if (update.sessionUpdate === "tool_call") {
          pushAcpToolMarker(sink, update.toolCallId, update);
          return;
        }
        if (update.sessionUpdate === "tool_call_update") {
          pushAcpToolMarker(sink, update.toolCallId, update);
        }
      },
    };

    const connection = new ClientSideConnection(() => client, stream);

    child.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
      this.connection = null;
      this.child = null;
      for (const sink of this.sinks.values()) sink.queue.close();
      this.sinks.clear();
      // The adapter lost its session with the process; the next call opens a
      // new chat instead of prompting a session id the server no longer knows.
      this.resetSession();
    });
    child.on("error", (error) => {
      this.spawnError = error.message;
      this.stderrTail = `${this.stderrTail}\n${error.message}`.slice(-4_000);
    });

    try {
      const response = await timeoutAfter(
        connection.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {} },
          },
        }),
        connectTimeoutMs(this.config),
        `${this.config.label} ACP initialize timed out`,
      );
      this.authMethods = Array.isArray(response.authMethods)
        ? response.authMethods.map((method) => ({
            id: asString(method.id),
            name: asString(method.name),
            description: asString(method.description) || undefined,
          }))
        : [];
      this.canDeleteSessions = response.agentCapabilities?.sessionCapabilities?.delete != null;
    } catch (error) {
      // Describe before disposing: dispose clears this.child, which is needed to
      // correlate the failure with the adapter's exit code and stderr.
      const failure = await this.describe(error, "initialize");
      this.dispose();
      throw failure;
    }

    return connection;
  }

  /**
   * Turn any adapter failure into one actionable error.
   *
   * A child process that dies before/while serving a prompt used to surface as
   * the SDK's bare "ACP connection closed", which the reconnect watcher then
   * misread as a network outage and retried forever. Include the exit code and
   * stderr tail, and mark the error as an ACP process failure so callers fail
   * fast instead of waiting for a network that was never down.
   */
  private async describe(error: unknown, action: string): Promise<Error> {
    // The SDK rejects on stream close, which can arrive a tick before the OS
    // reports the exit code. Give the exit/error event a moment so the message
    // can say *why* the adapter died instead of only "connection closed".
    await this.waitForProcessExit();
    const detail = error instanceof Error ? error.message : String(error);
    const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
    const causeText = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
    const stderr = this.stderrTail.trim();
    const lines = [`${this.config.label} ACP ${action} failed: ${detail}`];
    if (causeText && !detail.includes(causeText)) lines.push(`cause: ${causeText}`);
    if (this.spawnError && !detail.includes(this.spawnError)) {
      lines.push(`spawn: ${this.spawnError}`);
    }
    if (this.exitInfo) lines.push(`adapter exited ${this.exitDescription()}`);
    // Put the actionable hint before the raw stderr tail: UI error summaries
    // truncate the message, and the install guidance matters more than the log.
    const hint = this.termuxHint();
    if (hint) lines.push(hint);
    if (stderr && !detail.includes(stderr)) lines.push(stderr);

    const failure = new Error(lines.join("\n")) as Error & { tensorAcp?: true };
    failure.tensorAcp = true;
    return failure;
  }

  /** Wait briefly for the adapter's exit/error event (or give up). */
  private waitForProcessExit(timeoutMs = 300): Promise<void> {
    if (this.exitInfo || this.spawnError || !this.child) return Promise.resolve();
    const child = this.child;
    return new Promise((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        child.off("exit", finish);
        child.off("error", finish);
        resolve();
      };
      timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      child.once("exit", finish);
      child.once("error", finish);
    });
  }

  private exitDescription(): string {
    const info = this.exitInfo;
    if (!info) return "unknown";
    if (info.signal) return `with signal ${info.signal}`;
    return `with code ${info.code ?? "unknown"}`;
  }

  /**
   * Termux-specific diagnosis for a dead ACP adapter.
   *
   * Android/bionic cannot run upstream's glibc/musl Linux binaries; some Bun
   * builds also die with SIGSYS (seccomp) before they can print anything. Say
   * what to install instead of leaving the user with "connection closed".
   */
  private termuxHint(): string | null {
    if (!isTermux()) return null;
    if (!this.spawnError && !this.exitInfo) return null;
    const output = `${this.spawnError ?? ""}\n${this.stderrTail}`;
    const code = this.exitInfo?.code;
    if (this.exitInfo?.signal === "SIGSYS" || code === 159 || /bad system call/i.test(output)) {
      return "Android blocked the binary with a seccomp trap (SIGSYS/Bad system call). Install a Termux OpenCode build that ships the Bun seccomp fix, then retry.";
    }
    if (/exec format error|enoexec/i.test(output) || code === 126) {
      return "That OpenCode binary is built for a different platform. Install a native Android/aarch64 OpenCode port (opencode-termux), not the npm Linux build.";
    }
    if (/no such file|not found|enoent/i.test(output) || code === 127) {
      return "OpenCode could not be found or a runtime library is missing. Install a native Termux build so `opencode` resolves under $PREFIX/bin (or set TENSOR_OPENCODE_ACP_COMMAND).";
    }
    if (this.spawnError) {
      return "Tensor could not start the OpenCode ACP process. Check that the Termux build is executable and `opencode acp` runs outside Tensor.";
    }
    return null;
  }

  async createSession(
    cwd: string,
    modelId?: string,
  ): Promise<{ sessionId: string; response: unknown }> {
    const connection = await this.connectionOrThrow();
    let response: unknown;
    const mcpServers = tensorMcpToAcpServers(cwd);
    const withoutTensorLsp = mcpServers.filter((s) => (s as { name?: string }).name !== "tensor-lsp");
    const attempts: McpServer[][] = [mcpServers];
    if (withoutTensorLsp.length !== mcpServers.length && withoutTensorLsp.length > 0) {
      attempts.push(withoutTensorLsp);
    }
    if (mcpServers.length > 0) attempts.push([]);

    let lastError: unknown;
    for (let i = 0; i < attempts.length; i++) {
      const servers = attempts[i]!;
      try {
        response = await timeoutAfter(
          connection.newSession({ cwd, mcpServers: servers }),
          connectTimeoutMs(this.config),
          `${this.config.label} ACP session/new timed out`,
        );
        lastError = undefined;
        if (i > 0) {
          const hadTensorLsp = mcpServers.some((s) => (s as { name?: string }).name === "tensor-lsp");
          const keptTensorLsp = servers.some((s) => (s as { name?: string }).name === "tensor-lsp");
          if (mcpServers.length > 0 && servers.length === 0) {
            this.pendingMcpNotice = `[ACP] ${this.config.label}: session started without MCP/LSP bridges (session/new rejected MCP config).`;
          } else if (hadTensorLsp && !keptTensorLsp) {
            this.pendingMcpNotice = `[ACP] ${this.config.label}: session started without Tensor LSP bridge (session/new rejected MCP config); other MCP servers may still be available.`;
          } else {
            this.pendingMcpNotice = `[ACP] ${this.config.label}: session started with degraded MCP config after session/new fallback.`;
          }
        }
        break;
      } catch (error) {
        lastError = error;
        // If the full MCP set failed, try degraded sets before giving up.
        const hasMore = i < attempts.length - 1;
        if (!hasMore) {
          const failure = await this.describe(error, "session/new");
          if (error instanceof Error && error.name === "TimeoutError") this.dispose();
          throw failure;
        }
      }
    }
    if (lastError) {
      const failure = await this.describe(lastError, "session/new");
      if (lastError instanceof Error && lastError.name === "TimeoutError") this.dispose();
      throw failure;
    }
    const sessionId = asString((response as { sessionId?: unknown })?.sessionId);
    if (!sessionId) throw new Error(`${this.config.label} ACP did not return a session id`);

    if (modelId) {
      await this.selectModel(connection, sessionId, modelId);
    }
    this.touch();
    return { sessionId, response };
  }

  private async selectModel(
    connection: ClientSideConnection,
    sessionId: string,
    tensorModelId: string,
  ): Promise<void> {
    const value = toAcpModelId(this.config, tensorModelId);
    const request =
      this.config.modelSelection === "session-model"
        ? this.setSessionModel(connection, sessionId, value)
        : connection.setSessionConfigOption({ sessionId, configId: "model", value });
    try {
      await timeoutAfter(
        request,
        connectTimeoutMs(this.config),
        `${this.config.label} ACP model selection timed out`,
      );
    } catch {
      // Some servers expose the model as a read-only catalogue entry; the
      // session default is an acceptable fallback.
    }
  }

  /**
   * Hermes exposes its catalogue through `models.availableModels` and applies
   * a pick with ACP's `session/set_model`. The pinned TypeScript SDK does not
   * type that method yet, so send it through the underlying connection.
   */
  private setSessionModel(
    connection: ClientSideConnection,
    sessionId: string,
    modelId: string,
  ): Promise<unknown> {
    const raw = connection as unknown as {
      connection?: { sendRequest?: (method: string, params: unknown) => Promise<unknown> };
    };
    if (raw.connection?.sendRequest) {
      return raw.connection.sendRequest("session/set_model", { sessionId, modelId });
    }
    return connection.setSessionConfigOption({ sessionId, configId: "model", value: modelId });
  }

  /**
   * Remove the session from the vendor's history when the adapter advertises
   * `session/delete`; otherwise close it. Closing alone releases resources but
   * leaves the chat behind, which is the clutter a Tensor-created session
   * should not add.
   */
  async deleteSession(sessionId: string): Promise<void> {
    const connection = this.connection;
    if (!connection) {
      this.sinks.delete(sessionId);
      return;
    }

    if (this.canDeleteSessions && (await this.tryDelete(connection, sessionId))) {
      this.sinks.delete(sessionId);
      return;
    }

    await this.tryClose(connection, sessionId);

    // Some agents only accept deletion once the session has been closed.
    if (this.canDeleteSessions) await this.tryDelete(connection, sessionId);
    this.sinks.delete(sessionId);
  }

  private async tryDelete(connection: ClientSideConnection, sessionId: string): Promise<boolean> {
    try {
      await timeoutAfter(
        connection.deleteSession({ sessionId }),
        2_000,
        `${this.config.label} ACP session/delete timed out`,
      );
      return true;
    } catch {
      // Best-effort: some agents only delete sessions returned by session/list.
      return false;
    }
  }

  private async tryClose(connection: ClientSideConnection, sessionId: string): Promise<void> {
    try {
      await Promise.race([
        connection.closeSession({ sessionId }).catch(() => {}),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          timer.unref?.();
        }),
      ]);
    } catch {
      // Closing is best-effort; the server may not advertise the capability.
    }
  }

  /** Delete the persistent chat Tensor reused for this session, if any. */
  async endSession(): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    await this.deleteSession(sessionId);
    this.resetSession();
  }

  async *streamPrompt(
    sessionId: string,
    text: string,
    signal?: AbortSignal,
    onToolDiff?: (id: number, diffs: FileDiff[]) => void,
    onElicitation?: AcpElicitationHandler,
  ): AsyncGenerator<string, void, unknown> {
    if (signal?.aborted) throw abortError(this.config);

    const connection = await this.connectionOrThrow();
    const queue = new TextQueue();
    this.sinks.set(sessionId, {
      queue,
      toolSeq: this.toolSeqCounter,
      tools: new Map(),
      onToolDiff,
      onElicitation,
    });
    this.activePrompts += 1;

    if (this.pendingMcpNotice) {
      yield `\n${this.pendingMcpNotice}\n`;
      this.pendingMcpNotice = null;
    }

    let aborted = false;
    let timedOut = false;
    let finished = false;
    const timeoutMs = promptTimeoutMs(this.config);

    const cancel = () => {
      // Cancellation is a notification, not an API call; send it immediately so
      // an aborted turn stops as soon as possible.
      void connection.cancel({ sessionId }).catch(() => {});
      queue.close();
    };
    const onAbort = () => {
      aborted = true;
      cancel();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, timeoutMs);

    const pending = connection
      .prompt({ sessionId, prompt: [{ type: "text", text }] })
      .finally(() => queue.close());

    // A crashed server can close the update stream without settling the prompt.
    // Race the prompt against the child's exit so the generator cannot hang.
    const child = this.child;
    let exitListener: (() => void) | null = null;
    const exited = child
      ? new Promise<never>((_, reject) => {
          exitListener = () =>
            reject(new Error(`${this.config.label} ACP process exited before the turn completed`));
          child.once("exit", exitListener);
        })
      : null;

    try {
      for (;;) {
        const delta = await queue.next();
        if (delta === null) break;
        yield delta;
      }

      // Do not wait on a prompt the server may never settle after cancel.
      if (timedOut) {
        throw new Error(`${this.config.label} ACP request timed out after ${timeoutMs}ms`);
      }
      if (aborted) throw abortError(this.config);

      let response: Awaited<typeof pending>;
      try {
        response = exited ? await Promise.race([pending, exited]) : await pending;
      } catch (error) {
        // The SDK reports a dead child as "ACP connection closed". Replace that
        // with the exit code / stderr tail (and mark it non-network).
        throw await this.describe(error, "request");
      }
      finished = true;
      if (response.stopReason === "refusal") {
        throw new Error(`${this.config.label} refused the request`);
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (child && exitListener) child.off("exit", exitListener);
      const sink = this.sinks.get(sessionId);
      if (sink) this.toolSeqCounter = Math.max(this.toolSeqCounter, sink.toolSeq);
      this.sinks.delete(sessionId);
      this.activePrompts = Math.max(0, this.activePrompts - 1);
      this.touch();
      if (!finished) {
        aborted = true;
        cancel();
        void pending.catch(() => {});
      }
    }
  }

  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    for (const sink of this.sinks.values()) sink.queue.close();
    this.sinks.clear();
    this.connection = null;
    this.resetSession();
    const child = this.child;
    this.child = null;
    if (child && !child.killed) {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!child.killed) child.kill("SIGKILL");
      }, 2_000).unref?.();
    }
  }
}

const hosts = new Map<string, AcpHost>();
let exitHookInstalled = false;

/** Kill child processes when Tensor exits normally (TUI quit or headless end). */
function ensureExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const host of hosts.values()) host.dispose();
    hosts.clear();
  });
}

type AcpPermissionHandler = (req: { kind?: string | null; title?: string | null; toolName?: string | null; rawInput?: unknown }) => Promise<boolean>;
const permissionHandlers = new Map<string, AcpPermissionHandler | null>();
let defaultAcpPermissionHandler: AcpPermissionHandler | null | undefined = undefined;

export function setAcpPermissionHandler(key: string, handler: AcpPermissionHandler | null): void {
  if (key === "*") {
    defaultAcpPermissionHandler = handler;
    for (const host of hosts.values()) (host as any).permissionHandler = handler;
    return;
  }
  permissionHandlers.set(key, handler);
  for (const host of hosts.values()) {
    if ((host as any).config?.key === key) (host as any).permissionHandler = handler;
  }
}

function getHost(config: AcpBackendConfig, cwd: string): AcpHost {
  ensureExitHook();
  const command = parseCommand(config.command());
  const key = `${config.key}\u0000${cwd}\u0000${command.join("\u0001")}`;
  let host = hosts.get(key);
  if (!host) {
    host = new AcpHost(config, command);
    hosts.set(key, host);
  }
  const handler = permissionHandlers.has(config.key) ? permissionHandlers.get(config.key) : defaultAcpPermissionHandler;
  if (handler !== undefined) host.permissionHandler = handler ?? null;
  return host;
}

/** Stop every ACP process for one provider. Intended for shutdown and tests. */
export function shutdownAcpProvider(providerKey: string): void {
  const prefix = `${providerKey.toUpperCase()}\u0000`;
  for (const [key, host] of hosts) {
    if (key.startsWith(prefix)) {
      host.dispose();
      hosts.delete(key);
    }
  }
}

/** Stop every ACP process. Intended for shutdown and tests. */
export function shutdownAllAcp(): void {
  for (const host of hosts.values()) host.dispose();
  hosts.clear();
}

/**
 * Delete every chat Tensor opened through ACP, then stop the adapters.
 *
 * Hosts are removed from the registry before the async delete starts, so a new
 * prompt that races this cleanup starts a fresh process instead of reusing a
 * session that is being deleted. Deletion is best-effort: agents that do not
 * advertise `session/delete` only get `session/close`.
 */
export async function deleteAcpChats(providerKey?: string): Promise<void> {
  const prefix = providerKey ? `${providerKey.toUpperCase()}\u0000` : null;
  const targets: AcpHost[] = [];
  for (const [key, host] of hosts) {
    if (prefix && !key.startsWith(prefix)) continue;
    targets.push(host);
    hosts.delete(key);
  }

  await Promise.allSettled(
    targets.map(async (host) => {
      try {
        await host.endSession();
      } finally {
        host.dispose();
      }
    }),
  );
}

// ---------------------------------------------------------------------------
// Public backend
// ---------------------------------------------------------------------------

export interface AcpCallOptions {
  cwd: string;
  modelId: string;
  messages: readonly AcpMessage[];
  signal?: AbortSignal;
  /**
   * Reuse one ACP chat for the whole Tensor session instead of opening a new
   * session per call. The agent loop sets this; one-shot auxiliary calls leave
   * it false so they cannot rewrite the main chat.
   */
  reuseSession?: boolean;
  /** Receives inline diffs extracted from ACP tool_call content. */
  onToolDiff?: (id: number, diffs: FileDiff[]) => void;
  /** Handles ACP form elicitations (agent asks the user a question). */
  onElicitation?: AcpElicitationHandler;
}

const ACP_RETRY_ATTEMPTS = 3;

const ACP_LIMIT_RE =
  /quota|rate.?limit|usage[_ ](?:limit|exhausted|cap|reached)|credit|billing|payment|plan limit|insufficient|exceeded|too many requests|session (?:limit|exhausted|expired)|concurrency.?limit|capacity|no quota|out of (?:credits|quota)|hit (?:your|the|a) .*limit|limit (?:has been )?reached|spend limit|tokens? per|requests? per/i;

const acpErrorText = (err: unknown): string => {
  if (err instanceof Error) {
    const parts = [err.message, String((err as Error & { cause?: unknown }).cause ?? "")];
    return parts.filter(Boolean).join("\n");
  }
  return String(err);
};

const isAcpQuotaOrLimitError = (err: unknown): boolean => {
  return ACP_LIMIT_RE.test(acpErrorText(err));
};

const isRetryableAcpConnectionError = (err: unknown): boolean => {
  if (optionsSignalAborted(err)) return false;
  if (isAcpQuotaOrLimitError(err)) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /timed out|timeout|connection closed|closed|econnreset|econnrefused|epipe|socket hang up|terminated|killed|exit|spawn|enoent|transport/i.test(
    msg,
  );
};

const optionsSignalAborted = (err: unknown): boolean => {
  if (err instanceof Error && err.name === "AbortError") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /aborted/i.test(msg);
};

const waitAcpRetry = async (attempt: number): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, 400 * attempt));
};

function dropHost(config: AcpBackendConfig, cwd: string): void {
  const command = parseCommand(config.command());
  const key = `${config.key}\u0000${cwd}\u0000${command.join("\u0001")}`;
  const host = hosts.get(key);
  if (host) {
    host.dispose();
    hosts.delete(key);
  }
}

/**
 * Stream one text-only completion through an ACP adapter.
 *
 * With `reuseSession` the host keeps one chat and sends only the new tail of
 * the transcript, so the vendor CLI records a single conversation and the
 * adapter's context grows linearly. Without it a fresh session is created per
 * call and closed when the stream ends, which is right for probes and
 * one-shot side calls.
 */
export async function* streamAcp(
  config: AcpBackendConfig,
  options: AcpCallOptions,
): AsyncGenerator<string, void, unknown> {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    const host = getHost(config, options.cwd);
    let yielded = false;

    try {
      if (!options.reuseSession) {
        const { sessionId } = await host.createSession(options.cwd, options.modelId);
        try {
          for await (const delta of host.streamPrompt(
            sessionId,
            flattenAcpMessages(options.messages),
            options.signal,
            options.onToolDiff,
            options.onElicitation,
          )) {
            yielded = true;
            yield delta;
          }
        } finally {
          await host.deleteSession(sessionId).catch(() => {});
        }
        return;
      }

      const prepared = await host.preparePrompt(options.cwd, options.modelId, options.messages);
      if (!prepared?.text) return;

      let output = "";
      try {
        for await (const delta of host.streamPrompt(
          prepared.sessionId,
          prepared.text,
          options.signal,
          options.onToolDiff,
          options.onElicitation,
        )) {
          yielded = true;
          output += delta;
          yield delta;
        }
      } catch (error) {
        host.abandonSession();
        throw error;
      } finally {
        host.noteOutput(output);
      }
      return;
    } catch (error) {
      const canRetry =
        !yielded &&
        attempt < ACP_RETRY_ATTEMPTS &&
        !options.signal?.aborted &&
        !optionsSignalAborted(error);
      if (canRetry) {
        // Reset the broken host before retrying (covers connection drops and
        // transient ACP/internal adapter errors).
        dropHost(config, options.cwd);
        await waitAcpRetry(attempt);
        continue;
      }
      if (isAcpQuotaOrLimitError(error)) {
        const msg = acpErrorText(error);
        const clean = msg.replace(/\s+/g, " ").trim().slice(0, 280);
        throw new Error(`${config.label} usage/quota limit reached. ${clean || "Please check your plan usage and try again later."}`);
      }
      // Codex/Claude ACP adapters sometimes surface usage/rate limits as generic
      // internal prompt errors. Give a clear hint instead of leaking a raw stack.
      const raw = acpErrorText(error).replace(/\s+/g, " ").trim();
      const isPromptInternal =
        /ACP (?:prompt|request) failed: Internal error/i.test(raw) ||
        /RequestError: Internal error/i.test(raw);
      if (isPromptInternal && (config.key === "CODEX" || config.key === "CLAUDE_CODE")) {
        throw new Error(
          `${config.label} request failed (likely usage/quota limit reached). Check your ${config.label} plan/usage limits, then retry. (${raw.slice(0, 180)})`,
        );
      }
      if (attempt >= ACP_RETRY_ATTEMPTS && isRetryableAcpConnectionError(error)) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(`${config.label} ACP connection failed after ${ACP_RETRY_ATTEMPTS} attempts: ${msg}`);
      }
      throw error;
    }
  }
}

/** Non-streaming wrapper used by the direct-call provider path. */
export async function callAcp(config: AcpBackendConfig, options: AcpCallOptions): Promise<string> {
  const parts: string[] = [];
  for await (const delta of streamAcp(config, options)) parts.push(delta);
  return parts.join("");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Fetch the account's model catalogue through a throwaway ACP session. */
export async function fetchAcpModels(
  config: AcpBackendConfig,
  cwd = process.cwd(),
): Promise<AcpModelInfo[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const host = getHost(config, cwd);
      const { sessionId, response } = await host.createSession(cwd);
      try {
        return modelsFromSession(response, config);
      } finally {
        await host.deleteSession(sessionId);
      }
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(400 * (attempt + 1));
    }
  }
  throw lastError;
}

export interface AcpProbe {
  ok: boolean;
  models?: AcpModelInfo[];
  authMethods?: AcpAuthMethod[];
  error?: string;
}

/** Verify that the adapter exists, speaks ACP, and can open a session. */
export async function probeAcp(config: AcpBackendConfig, cwd = process.cwd()): Promise<AcpProbe> {
  const host = getHost(config, cwd);
  try {
    const { sessionId, response } = await host.createSession(cwd);
    try {
      return {
        ok: true,
        models: modelsFromSession(response, config),
        authMethods: host.getAuthMethods(),
      };
    } finally {
      await host.deleteSession(sessionId);
    }
  } catch (error) {
    return {
      ok: false,
      authMethods: host.getAuthMethods(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
