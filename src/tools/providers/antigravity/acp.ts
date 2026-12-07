/**
 * Antigravity over the Agent Client Protocol (ACP).
 *
 * Tensor uses the Antigravity CLI's ACP server (`agy acp`) as a text-only
 * completion backend: one ACP chat reused across model calls, no client
 * filesystem or terminal capabilities, and every permission request rejected.
 * The CLI owns Google sign-in and account refresh, so Tensor no longer needs to
 * mint OAuth tokens for inference.
 *
 * ACP is an agent protocol, not a chat-completions API. The conversation is
 * flattened into a single prompt and the agent's `agent_message_chunk` updates
 * are returned as text deltas. Anything that needs the full Antigravity agent
 * loop should grow a separate delegation surface; this module deliberately
 * stays in the "text backend" lane.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  type Client,
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { AcpSessionTracker } from "../acp/session-tracker";
import { tensorMcpToAcpServers } from "../acp/backend";
import {
  antigravityAcpCommand,
  toAntigravityModelId,
  toTensorAntigravityModelId,
} from "../subscriptions/antigravity";

/** Provider-neutral message shape; kept local to avoid a runtime import cycle. */
export type AntigravityMessage = { role: string; content: unknown };

const DEFAULT_PROMPT_TIMEOUT_MS = 300_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;

/**
 * Antigravity reports an exhausted subscription as ordinary message text, not as
 * an RPC error, and then leaves the turn unsettled. Treat that notice as terminal
 * so a run cannot sit on it until the prompt timeout.
 */
const QUOTA_NOTICE =
  /individual quota reached|quota (?:reached|exceeded)[\s\S]{0,120}?(?:resets? in|upgrade)|upgrade your subscription to increase your limits/i;

export function isAntigravityQuotaNotice(text: string): boolean {
  return QUOTA_NOTICE.test(text);
}

export function antigravityQuotaError(text: string): Error {
  const detail = text.replace(/\s+/g, " ").trim().slice(0, 200);
  return new Error(`Antigravity usage exhausted: ${detail || "the account has no quota left"}`);
}
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_JITTER_MS = 150;
const DEFAULT_MIN_REQUEST_GAP_MS = 75;
const TRANSCRIPT_CHAR_CAP = 160_000;

const PREAMBLE =
  "You are being used as a text-only completion backend by another coding agent. " +
  "Do not call tools, do not modify files, and do not ask the user questions. " +
  "Answer the final request directly and follow any output format it specifies.";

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

function connectTimeoutMs(): number {
  return (
    Number(process.env.TENSOR_ANTIGRAVITY_ACP_CONNECT_TIMEOUT_MS) || DEFAULT_CONNECT_TIMEOUT_MS
  );
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * How long to wait before the next ACP request.
 *
 * Every request gets a random delay and requests are kept at least `minGapMs`
 * apart. Computing the delay synchronously and storing the *scheduled* time
 * also spaces out concurrent calls without needing a queue.
 */
export function computeAcpRequestDelay(
  now: number,
  lastRequestAt: number,
  jitterCapMs: number,
  minGapMs: number,
  random: () => number = Math.random,
): number {
  const jitter = jitterCapMs > 0 ? Math.floor(random() * (jitterCapMs + 1)) : 0;
  const sinceLast = Math.max(0, now - lastRequestAt);
  const gapWait = Math.max(0, minGapMs - sinceLast);
  return Math.max(jitter, gapWait);
}

// ---------------------------------------------------------------------------
// Command parsing
// ---------------------------------------------------------------------------

/**
 * Split the configured ACP command into argv.
 *
 * The default is `agy acp`. A JSON array is accepted for commands with quoted
 * arguments (`["npx", "antigravity-acp"]`); otherwise whitespace splitting
 * honours single and double quotes.
 */
export function parseAcpCommand(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((part) => typeof part === "string")) {
        return parsed.map((part) => part.trim()).filter(Boolean);
      }
    } catch {
      // Fall through to shell-like splitting.
    }
  }

  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (const char of trimmed) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        parts.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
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
export function flattenAntigravityMessages(
  messages: readonly AntigravityMessage[],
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

const TIER_RE = /-(minimal|low|medium|high)$/;

/** Split `gemini-3.8-flash-high` into its base id and thinking tier. */
export function splitAcpModelId(modelId: string): { base: string; tier?: string } {
  const baseId = toAntigravityModelId(modelId);
  const match = TIER_RE.exec(baseId);
  if (!match?.[1]) return { base: baseId };
  return { base: baseId.slice(0, -(match[1].length + 1)), tier: match[1] };
}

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
  options?: Array<{ value?: string; name?: string }> | null;
};

function modelsFromSession(
  response: unknown,
): Array<{ id: string; name: string; description?: string }> {
  const payload = response as AcpModelsPayload;
  const available = payload?.models?.availableModels;
  const out = new Map<string, { id: string; name: string; description?: string }>();

  if (Array.isArray(available)) {
    for (const model of available) {
      const id = asString(model?.modelId).trim();
      if (!id) continue;
      const name = asString(model?.name).trim() || id;
      out.set(toTensorAntigravityModelId(id), {
        id: toTensorAntigravityModelId(id),
        name: `${name} (Antigravity)`,
      });
    }
  }

  // Older/leaner ACP servers expose the catalogue as a `model` config option.
  if (out.size === 0 && isRecord(response) && Array.isArray(response.configOptions)) {
    for (const option of response.configOptions as AcpConfigOption[]) {
      if (option?.category !== "model" && option?.id !== "model") continue;
      for (const value of option.options ?? []) {
        const id = asString(value?.value).trim();
        if (!id) continue;
        const name = asString(value?.name).trim() || id;
        out.set(toTensorAntigravityModelId(id), {
          id: toTensorAntigravityModelId(id),
          name: `${name} (Antigravity)`,
        });
      }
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

type SessionSink = { queue: TextQueue };

function abortError(): Error {
  const error = new Error("Antigravity ACP request was cancelled");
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
  private idleTimer: NodeJS.Timeout | null = null;
  private activePrompts = 0;
  private lastRequestAt = 0;
  /** Advertised by `initialize`; gates `session/delete`. */
  private canDeleteSessions = false;
  /** The single chat reused across model calls, so history is not scattered. */
  private readonly tracker = new AcpSessionTracker();
  private sessionId: string | null = null;
  private sessionModel: string | null = null;
  private sessionResponse: unknown = null;
  private persistent = false;
  private pendingMcpNotice: string | null = null;
  public permissionHandler:
    | ((req: { kind?: string | null; title?: string | null; toolName?: string | null; rawInput?: unknown }) => Promise<boolean>)
    | null = null;

  constructor(command: string[]) {
    this.command = command;
  }

  /** Space out outbound ACP requests so bursts do not hit Google at once. */
  private async pace(): Promise<void> {
    const now = Date.now();
    // Compare against the previously *scheduled* time, not wall-clock now, so
    // concurrent callers queue behind each other instead of racing.
    const scheduledFor = Math.max(now, this.lastRequestAt);
    const delay = computeAcpRequestDelay(
      scheduledFor,
      this.lastRequestAt,
      envMs("TENSOR_ANTIGRAVITY_ACP_JITTER_MS", DEFAULT_JITTER_MS),
      envMs("TENSOR_ANTIGRAVITY_ACP_MIN_REQUEST_GAP_MS", DEFAULT_MIN_REQUEST_GAP_MS),
    );
    this.lastRequestAt = scheduledFor + delay;
    await sleep(this.lastRequestAt - now);
  }

  private touch(): void {
    if (this.activePrompts > 0) return;
    // A persistent chat keeps the adapter process alive until Tensor exits.
    // Disposing it on idle would start a new chat on the next prompt, which is
    // exactly the scattered history this session reuse exists to prevent.
    if (this.persistent) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const idleMs = Number(process.env.TENSOR_ANTIGRAVITY_ACP_IDLE_MS) || DEFAULT_IDLE_TIMEOUT_MS;
    this.idleTimer = setTimeout(() => this.dispose(), idleMs);
    this.idleTimer.unref?.();
  }

  /** Forget the persistent session without touching the process. */
  private resetSession(): void {
    this.sessionId = null;
    this.sessionModel = null;
    this.sessionResponse = null;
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
    messages: readonly AntigravityMessage[],
  ): Promise<{ sessionId: string; text: string } | null> {
    const plan = this.tracker.plan(messages);

    if (plan.action !== "reuse" || !this.sessionId) {
      if (this.sessionId) await this.deleteSession(this.sessionId);
      this.sessionId = null;
      this.tracker.noteClosed();
      const created = await this.createSession(cwd, modelId);
      this.sessionId = created.sessionId;
      this.sessionModel = modelId ?? null;
      this.sessionResponse = created.response;
      this.persistent = true;
      this.tracker.noteOpen();
      this.tracker.noteSent(messages);
      return { sessionId: created.sessionId, text: flattenAntigravityMessages(messages) };
    }

    const sessionId = this.sessionId;
    if (modelId && modelId !== this.sessionModel) {
      const connection = await this.connectionOrThrow();
      await this.selectModel(connection, sessionId, modelId, this.sessionResponse);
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
    return { sessionId, text: flattenAntigravityMessages(delta, undefined, false) };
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
    if (!command) throw new Error("Antigravity ACP command is empty");

    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    this.child = child;
    this.stderrTail = "";

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4_000);
    });

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    const client: Client = {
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
        const sessionId = (params as { sessionId?: unknown }).sessionId;
        const sink = typeof sessionId === "string" ? this.sinks.get(sessionId) : undefined;
        if (!readOnly && this.permissionHandler && allowOption) {
          try {
            const approved = await this.permissionHandler({
              kind,
              title: (params.toolCall as { title?: string | null }).title ?? null,
              toolName: (params.toolCall as { name?: string | null }).name ?? null,
              rawInput: (params.toolCall as { rawInput?: unknown }).rawInput,
            });
            if (approved) return { outcome: { outcome: "selected", optionId: allowOption.optionId } };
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
        }
      },
    };

    const connection = new ClientSideConnection(() => client, stream);

    child.on("exit", () => {
      this.connection = null;
      this.child = null;
      for (const sink of this.sinks.values()) sink.queue.close();
      this.sinks.clear();
      // The adapter lost its session with the process; the next call opens a
      // new chat instead of prompting a session id the server no longer knows.
      this.resetSession();
    });
    child.on("error", (error) => {
      this.stderrTail = `${this.stderrTail}\n${error.message}`.slice(-4_000);
    });

    try {
      await this.pace();
      const response = await timeoutAfter(
        connection.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        }),
        connectTimeoutMs(),
        "Antigravity ACP initialize timed out",
      );
      this.canDeleteSessions = response.agentCapabilities?.sessionCapabilities?.delete != null;
    } catch (error) {
      this.dispose();
      throw this.describe(error, "initialize");
    }

    return connection;
  }

  private describe(error: unknown, action: string): Error {
    const detail = error instanceof Error ? error.message : String(error);
    const stderr = this.stderrTail.trim();
    return new Error(`Antigravity ACP ${action} failed: ${detail}${stderr ? `\n${stderr}` : ""}`);
  }

  async createSession(
    cwd: string,
    modelId?: string,
  ): Promise<{ sessionId: string; response: unknown }> {
    const connection = await this.connectionOrThrow();
    let response: unknown;
    const mcpServers = tensorMcpToAcpServers(cwd);
    const withoutTensorLsp = mcpServers.filter((s) => (s as { name?: string }).name !== "tensor-lsp");
    const attempts = [mcpServers] as Array<typeof mcpServers>;
    if (withoutTensorLsp.length !== mcpServers.length && withoutTensorLsp.length > 0) {
      attempts.push(withoutTensorLsp);
    }
    if (mcpServers.length > 0) attempts.push([]);

    let lastError: unknown;
    for (let i = 0; i < attempts.length; i++) {
      const servers = attempts[i]!;
      try {
        await this.pace();
        response = await timeoutAfter(
          connection.newSession({ cwd, mcpServers: servers }),
          connectTimeoutMs(),
          "Antigravity ACP session/new timed out",
        );
        lastError = undefined;
        if (i > 0) {
          const hadTensorLsp = mcpServers.some((s) => (s as { name?: string }).name === "tensor-lsp");
          const keptTensorLsp = servers.some((s) => (s as { name?: string }).name === "tensor-lsp");
          if (mcpServers.length > 0 && servers.length === 0) {
            this.pendingMcpNotice = `[ACP] Antigravity: session started without MCP/LSP bridges (session/new rejected MCP config).`;
          } else if (hadTensorLsp && !keptTensorLsp) {
            this.pendingMcpNotice = `[ACP] Antigravity: session started without Tensor LSP bridge (session/new rejected MCP config); other MCP servers may still be available.`;
          } else {
            this.pendingMcpNotice = `[ACP] Antigravity: session started with degraded MCP config after session/new fallback.`;
          }
        }
        break;
      } catch (error) {
        lastError = error;
        const hasMore = i < attempts.length - 1;
        if (!hasMore) {
          if (error instanceof Error && error.name === "TimeoutError") this.dispose();
          throw this.describe(error, "session/new");
        }
      }
    }
    if (lastError) {
      if (lastError instanceof Error && lastError.name === "TimeoutError") this.dispose();
      throw this.describe(lastError, "session/new");
    }
    const sessionId = asString((response as { sessionId?: unknown })?.sessionId);
    if (!sessionId) throw new Error("Antigravity ACP did not return a session id");

    if (modelId) {
      await this.selectModel(connection, sessionId, modelId, response);
    }
    this.touch();
    return { sessionId, response };
  }

  private async selectModel(
    connection: ClientSideConnection,
    sessionId: string,
    tensorModelId: string,
    response: unknown,
  ): Promise<void> {
    const { base, tier } = splitAcpModelId(tensorModelId);
    const available = (response as AcpModelsPayload)?.models?.availableModels ?? [];
    const fullId = toAntigravityModelId(tensorModelId);
    const advertised = new Set(available.map((model) => asString(model.modelId)));
    const candidates = [...(advertised.has(fullId) ? [fullId] : []), base];

    for (const value of candidates) {
      try {
        await this.pace();
        await timeoutAfter(
          connection.setSessionConfigOption({ sessionId, configId: "model", value }),
          connectTimeoutMs(),
          "Antigravity ACP model selection timed out",
        );
        break;
      } catch {
        // Some servers expose the model as a read-only catalogue entry; the
        // session default is an acceptable fallback.
      }
    }

    if (tier) {
      try {
        await this.pace();
        await timeoutAfter(
          connection.setSessionConfigOption({
            sessionId,
            configId: "thought_level",
            value: tier,
          }),
          connectTimeoutMs(),
          "Antigravity ACP thinking-level selection timed out",
        );
      } catch {
        // Thinking level is optional.
      }
    }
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
      await this.pace();
      await timeoutAfter(
        connection.deleteSession({ sessionId }),
        2_000,
        "Antigravity ACP session/delete timed out",
      );
      return true;
    } catch {
      // Best-effort: some agents only delete sessions returned by session/list.
      return false;
    }
  }

  private async tryClose(connection: ClientSideConnection, sessionId: string): Promise<void> {
    try {
      await this.pace();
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
  ): AsyncGenerator<string, void, unknown> {
    if (signal?.aborted) throw abortError();

    const connection = await this.connectionOrThrow();
    const queue = new TextQueue();
    this.sinks.set(sessionId, { queue });
    this.activePrompts += 1;

    if (this.pendingMcpNotice) {
      yield `\n${this.pendingMcpNotice}\n`;
      this.pendingMcpNotice = null;
    }

    let aborted = false;
    let timedOut = false;
    let finished = false;
    const timeoutMs =
      Number(process.env.TENSOR_ANTIGRAVITY_ACP_TIMEOUT_MS) || DEFAULT_PROMPT_TIMEOUT_MS;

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

    await this.pace();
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
            reject(new Error("Antigravity ACP process exited before the turn completed"));
          child.once("exit", exitListener);
        })
      : null;

    try {
      let seen = "";
      for (;;) {
        const delta = await queue.next();
        if (delta === null) break;
        seen = `${seen}${delta}`.slice(-400);
        // Check before yielding so the warning is never mistaken for an answer.
        if (isAntigravityQuotaNotice(seen)) throw antigravityQuotaError(seen);
        yield delta;
      }

      // Do not wait on a prompt the server may never settle after cancel.
      if (timedOut) {
        throw new Error(`Antigravity ACP request timed out after ${timeoutMs}ms`);
      }
      if (aborted) throw abortError();

      const response = exited ? await Promise.race([pending, exited]) : await pending;
      finished = true;
      if (response.stopReason === "refusal") {
        throw new Error("Antigravity refused the request");
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (child && exitListener) child.off("exit", exitListener);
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
let antigravityPermissionHandler: AcpPermissionHandler | null = null;
export function setAntigravityAcpPermissionHandler(handler: AcpPermissionHandler | null): void {
  antigravityPermissionHandler = handler;
  for (const host of hosts.values()) (host as any).permissionHandler = handler;
}

function getHost(cwd: string): AcpHost {
  ensureExitHook();
  const command = parseAcpCommand(antigravityAcpCommand());
  const key = `${cwd}\u0000${command.join("\u0001")}`;
  let host = hosts.get(key);
  if (!host) {
    host = new AcpHost(command);
    hosts.set(key, host);
  }
  host.permissionHandler = antigravityPermissionHandler;
  return host;
}

/** Stop every Antigravity ACP process. Intended for shutdown and tests. */
export function shutdownAntigravityAcp(): void {
  for (const host of hosts.values()) host.dispose();
  hosts.clear();
}

/**
 * Delete every chat Tensor opened through Antigravity ACP, then stop the
 * adapters. Hosts are removed from the registry before the async delete starts,
 * so a racing prompt starts a fresh process instead of reusing a session that is
 * being deleted.
 */
export async function deleteAntigravityChats(): Promise<void> {
  const targets: AcpHost[] = [];
  for (const [key, host] of hosts) {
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

export interface AntigravityAcpOptions {
  cwd: string;
  modelId: string;
  messages: readonly AntigravityMessage[];
  signal?: AbortSignal;
  /**
   * Reuse one ACP chat for the whole Tensor session instead of opening a new
   * session per call. The agent loop sets this; one-shot auxiliary calls leave
   * it false so they cannot rewrite the main chat.
   */
  reuseSession?: boolean;
}

const ACP_RETRY_ATTEMPTS = 3;

const isAntigravityQuotaOrLimitError = (err: unknown): boolean => {
  const msg = err instanceof Error ? err.message : String(err);
  return /quota|rate.?limit|usage (?:limit|exhausted)|credit|billing|payment|plan limit|insufficient|exceeded|too many requests|session (?:limit|exhausted|expired)|concurrency.?limit|capacity|no quota|out of (?:credits|quota)/i.test(
    msg,
  );
};

const isRetryableAntigravityAcpError = (err: unknown): boolean => {
  if (err instanceof Error && err.name === "AbortError") return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (/aborted/i.test(msg)) return false;
  if (isAntigravityQuotaOrLimitError(err)) return false;
  return /timed out|timeout|connection closed|closed|econnreset|econnrefused|epipe|socket hang up|terminated|killed|exit|spawn|enoent|transport/i.test(
    msg,
  );
};

function dropHost(cwd: string): void {
  const command = parseAcpCommand(antigravityAcpCommand());
  const key = `${cwd}\u0000${command.join("\u0001")}`;
  const host = hosts.get(key);
  if (host) {
    host.dispose();
    hosts.delete(key);
  }
}

/**
 * Stream one text-only completion through `agy acp`.
 *
 * With `reuseSession` the host keeps one chat and sends only the new tail of
 * the transcript, so Antigravity records a single conversation and its context
 * grows linearly. Without it a fresh session is created per call and closed
 * when the stream ends, which is right for probes and one-shot side calls.
 */
export async function* streamAntigravityAcp(
  options: AntigravityAcpOptions,
): AsyncGenerator<string, void, unknown> {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    const host = getHost(options.cwd);
    let yielded = false;

    try {
      if (!options.reuseSession) {
        const { sessionId } = await host.createSession(options.cwd, options.modelId);
        try {
          for await (const delta of host.streamPrompt(
            sessionId,
            flattenAntigravityMessages(options.messages),
            options.signal,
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
        isRetryableAntigravityAcpError(error);
      if (canRetry) {
        dropHost(options.cwd);
        await new Promise<void>((resolve) => setTimeout(resolve, 400 * attempt));
        continue;
      }
      if (isAntigravityQuotaOrLimitError(error)) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(`Antigravity quota/limit reached: ${msg}`);
      }
      if (attempt >= ACP_RETRY_ATTEMPTS && isRetryableAntigravityAcpError(error)) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(`Antigravity ACP connection failed after ${ACP_RETRY_ATTEMPTS} attempts: ${msg}`);
      }
      throw error;
    }
  }
}

/** Non-streaming wrapper used by the direct-call provider path. */
export async function callAntigravityAcp(options: AntigravityAcpOptions): Promise<string> {
  const parts: string[] = [];
  for await (const delta of streamAntigravityAcp(options)) parts.push(delta);
  return parts.join("");
}

/** Fetch the account's model catalogue through a throwaway ACP session. */
export async function fetchAntigravityModelsViaAcp(
  cwd = process.cwd(),
): Promise<Array<{ id: string; name: string; description?: string }>> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const host = getHost(cwd);
      const { sessionId, response } = await host.createSession(cwd);
      try {
        return modelsFromSession(response);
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

export interface AntigravityAcpProbe {
  ok: boolean;
  models?: Array<{ id: string; name: string; description?: string }>;
  error?: string;
}

/** Verify that the CLI exists, speaks ACP, and has a usable sign-in. */
export async function probeAntigravityAcp(cwd = process.cwd()): Promise<AntigravityAcpProbe> {
  try {
    const models = await fetchAntigravityModelsViaAcp(cwd);
    return { ok: true, models };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export type AntigravityAcpLoginResult =
  | { ok: true; email?: string; projectId: string; path: string }
  | { ok: false; error: string };

/**
 * Sign in through the Antigravity CLI.
 *
 * `agy acp --login` owns the Google flow (including the code-paste path used
 * over SSH), so Tensor never handles the OAuth exchange itself.
 */
export async function runAntigravityAcpLogin(
  options: { command?: string; cwd?: string } = {},
): Promise<AntigravityAcpLoginResult> {
  const argv = parseAcpCommand(options.command ?? antigravityAcpCommand());
  if (argv.length === 0) return { ok: false, error: "Antigravity ACP command is empty" };

  const command = argv[0];
  if (!command) return { ok: false, error: "Antigravity ACP command is empty" };
  const args = argv.slice(1);
  const label = [command, ...args].join(" ");

  let exitCode: number | null;
  try {
    exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(command, [...args, "--login"], {
        stdio: "inherit",
        cwd: options.cwd ?? process.cwd(),
        env: process.env,
      });
      child.on("error", (error) => reject(error));
      child.on("exit", (code) => resolve(code));
    });
  } catch (error) {
    return {
      ok: false,
      error: `Could not run \`${label} --login\`: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  if (exitCode !== 0) {
    return { ok: false, error: `\`${label} --login\` exited with code ${exitCode ?? "unknown"}` };
  }

  const probe = await probeAntigravityAcp(options.cwd ?? process.cwd());
  if (!probe.ok) {
    return {
      ok: false,
      error: probe.error ?? "Antigravity sign-in did not produce a usable session",
    };
  }
  return { ok: true, projectId: "", path: label };
}
