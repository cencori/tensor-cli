/**
 * Anthropic provider plugin.
 *
 * Style contract for this module: every callable is declared as an ES6
 * arrow-function `const`. There are no `function` declarations, no class
 * methods, and no prototype-based helpers anywhere in this file. This mirrors
 * the OpenAI plugin so both providers can be swapped without stylistic drift.
 */

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

import { ensureOk, ProviderHttpError, withJitteredRetry } from "../retry";

export const ANTHROPIC_PROVIDER_ID = "anthropic";
export const ANTHROPIC_DISPLAY_NAME = "Anthropic";
export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com/v1";
export const ANTHROPIC_API_VERSION = "2023-06-01";
export const ANTHROPIC_DEFAULT_MODEL = "claude-sonnet-4-5";
export const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096;
export const ANTHROPIC_DEFAULT_TEMPERATURE = 1;
export const ANTHROPIC_STREAM_CONTENT_TYPE = "text/event-stream";
export const ANTHROPIC_STREAM_DONE = "[DONE]";
export const ANTHROPIC_MODELS_PATH = "/models?limit=100";
export const ANTHROPIC_MESSAGES_PATH = "/messages";

export const ANTHROPIC_BETA_PROMPT_CACHING = "prompt-caching-2024-07-31";
export const ANTHROPIC_BETA_FINE_GRAINED_TOOL_STREAMING = "fine-grained-tool-streaming-2025-05-14";

/* -------------------------------------------------------------------------- */
/* Wire types (Anthropic)                                                     */
/* -------------------------------------------------------------------------- */

export type AnthropicRole = "user" | "assistant";

export type AnthropicStopReason =
  | "end_turn"
  | "max_tokens"
  | "stop_sequence"
  | "tool_use"
  | "pause_turn"
  | "refusal"
  | null;

export interface AnthropicCacheControl {
  type: "ephemeral";
  ttl?: "5m" | "1h";
}

export interface AnthropicTextBlock {
  type: "text";
  text: string;
  cache_control?: AnthropicCacheControl;
}

export interface AnthropicImageSourceBase64 {
  type: "base64";
  media_type: string;
  data: string;
}

export interface AnthropicImageSourceUrl {
  type: "url";
  url: string;
}

export type AnthropicImageSource = AnthropicImageSourceBase64 | AnthropicImageSourceUrl;

export interface AnthropicImageBlock {
  type: "image";
  source: AnthropicImageSource;
  cache_control?: AnthropicCacheControl;
}

export interface AnthropicToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  cache_control?: AnthropicCacheControl;
}

export interface AnthropicToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string | AnthropicContentBlock[];
  is_error?: boolean;
  cache_control?: AnthropicCacheControl;
}

export interface AnthropicThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
}

export interface AnthropicRedactedThinkingBlock {
  type: "redacted_thinking";
  data: string;
}

/**
 * Document block. Anthropic accepts PDFs as base64, plain text inline, or a
 * reference to a file uploaded through the Files API.
 */
export interface AnthropicDocumentBlock {
  type: "document";
  source:
    | { type: "base64"; media_type: string; data: string }
    | { type: "text"; media_type: "text/plain"; data: string }
    | { type: "file"; file_id: string };
  title?: string;
  context?: string;
  citations?: { enabled: boolean };
}

export type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicImageBlock
  | AnthropicDocumentBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock
  | AnthropicThinkingBlock
  | AnthropicRedactedThinkingBlock;

export interface AnthropicMessage {
  role: AnthropicRole;
  content: string | AnthropicContentBlock[];
}

export interface AnthropicTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
  cache_control?: AnthropicCacheControl;
}

export type AnthropicToolChoice =
  | { type: "auto"; disable_parallel_tool_use?: boolean }
  | { type: "any"; disable_parallel_tool_use?: boolean }
  | { type: "none" }
  | { type: "tool"; name: string; disable_parallel_tool_use?: boolean };

export interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

export interface AnthropicRequest {
  model: string;
  messages: AnthropicMessage[];
  max_tokens: number;
  system?: string | AnthropicTextBlock[];
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop_sequences?: string[];
  stream?: boolean;
  tools?: AnthropicTool[];
  tool_choice?: AnthropicToolChoice;
  metadata?: Record<string, unknown>;
  thinking?: { type: "enabled"; budget_tokens: number };
}

export interface AnthropicResponse {
  id: string;
  type: "message";
  role: "assistant";
  model: string;
  content: AnthropicContentBlock[];
  stop_reason: AnthropicStopReason;
  stop_sequence?: string | null;
  usage?: AnthropicUsage;
}

export interface AnthropicStreamEvent {
  type: string;
  index?: number;
  message?: AnthropicResponse;
  content_block?: AnthropicContentBlock;
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
    thinking?: string;
    signature?: string;
    stop_reason?: AnthropicStopReason;
    stop_sequence?: string | null;
  };
  usage?: AnthropicUsage;
  error?: { type?: string; message?: string };
}

/* -------------------------------------------------------------------------- */
/* Plugin-facing types (OpenAI-compatible surface)                            */
/* -------------------------------------------------------------------------- */

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ChatTextPart {
  type: "text";
  text: string;
}

export interface ChatImagePart {
  type: "image_url";
  image_url: { url: string; detail?: "auto" | "low" | "high" };
}

export type ChatContentPart =
  | ChatTextPart
  | ChatImagePart
  // `harness-core`'s buildAttachmentPart already emits Anthropic-native blocks for
  // this provider, so they can appear in a message's content array.
  | AnthropicImageBlock
  | AnthropicDocumentBlock;

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: ChatRole;
  content: string | ChatContentPart[] | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ChatToolCall[];
  /**
   * Native reasoning blocks for an in-flight tool cycle. They are replayed
   * verbatim (signature included) ahead of the text/tool_use blocks.
   */
  thinking?: Array<AnthropicThinkingBlock | AnthropicRedactedThinkingBlock>;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export type ChatToolChoice =
  | "auto"
  | "none"
  | "required"
  | "any"
  | { type: "function"; function: { name: string } };

export type ChatFinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "error";

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  system?: string;
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop?: string | string[] | null;
  stream?: boolean;
  tools?: ToolDefinition[];
  tool_choice?: ChatToolChoice;
  metadata?: Record<string, unknown>;
  /** Extended thinking request; Anthropic only. */
  thinking?: { type: "enabled"; budget_tokens: number };
}

export interface ChatResponseMessage {
  role: "assistant";
  content: string | null;
  tool_calls?: ChatToolCall[];
  /** Signed reasoning blocks returned by Anthropic, if any. */
  thinking?: Array<AnthropicThinkingBlock | AnthropicRedactedThinkingBlock>;
}

export interface ChatResponseChoice {
  index: number;
  message: ChatResponseMessage;
  finish_reason: ChatFinishReason;
}

export interface ChatResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: ChatResponseChoice[];
  usage: ChatUsage;
}

export interface ChatDelta {
  role?: "assistant";
  content?: string;
  tool_calls?: Array<{
    index: number;
    id?: string;
    type?: "function";
    function?: { name?: string; arguments?: string };
  }>;
}

export interface ChatStreamChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: ChatDelta;
    finish_reason: ChatFinishReason | null;
  }>;
  usage?: ChatUsage;
}

export interface ModelInfo {
  id: string;
  name: string;
  createdAt?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface ProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  maxTokens?: number;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

export interface ProviderPlugin {
  id: string;
  name: string;
  defaultBaseUrl: string;
  defaultModel: string;
  requiresApiKey: boolean;
  listModels: (options?: ProviderOptions) => Promise<ModelInfo[]>;
  complete: (request: ChatRequest, options?: ProviderOptions) => Promise<ChatResponse>;
  stream: (request: ChatRequest, options?: ProviderOptions) => AsyncIterable<ChatStreamChunk>;
}

export interface AnthropicPluginConfig {
  baseUrl: string;
  model: string;
  maxTokens: number;
  headers: Record<string, string>;
}

export interface ResolvedConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  maxTokens: number;
  fetch: typeof fetch;
  headers: Record<string, string>;
}

/* -------------------------------------------------------------------------- */
/* Static fallback catalogue                                                  */
/* -------------------------------------------------------------------------- */

export const ANTHROPIC_FALLBACK_MODELS: ModelInfo[] = [
  {
    id: "claude-opus-4-1",
    name: "Claude Opus 4.1",
    contextWindow: 200000,
    maxOutputTokens: 32000,
  },
  {
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    contextWindow: 200000,
    maxOutputTokens: 64000,
  },
  {
    id: "claude-haiku-4-5",
    name: "Claude Haiku 4.5",
    contextWindow: 200000,
    maxOutputTokens: 32000,
  },
  {
    id: "claude-3-7-sonnet-latest",
    name: "Claude 3.7 Sonnet",
    contextWindow: 200000,
    maxOutputTokens: 64000,
  },
  {
    id: "claude-3-5-haiku-latest",
    name: "Claude 3.5 Haiku",
    contextWindow: 200000,
    maxOutputTokens: 8192,
  },
];

export const DEFAULT_ANTHROPIC_CONFIG: AnthropicPluginConfig = {
  baseUrl: ANTHROPIC_DEFAULT_BASE_URL,
  model: ANTHROPIC_DEFAULT_MODEL,
  maxTokens: ANTHROPIC_DEFAULT_MAX_TOKENS,
  headers: {},
};

/* -------------------------------------------------------------------------- */
/* Primitive helpers                                                          */
/* -------------------------------------------------------------------------- */

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const safeJsonParse = <T>(input: string): T | null => {
  try {
    return JSON.parse(input) as T;
  } catch {
    return null;
  }
};

export const readEnv = (key: string): string | undefined => {
  const scope = globalThis as {
    process?: { env?: Record<string, string | undefined> };
  };
  const value = scope.process?.env?.[key];
  return value === undefined || value === "" ? undefined : value;
};

export const joinUrl = (baseUrl: string, path: string): string => {
  const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
};

export const normalizeBaseUrl = (baseUrl: string): string => {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed === "") return ANTHROPIC_DEFAULT_BASE_URL;
  if (trimmed.endsWith("/v1")) return trimmed;
  return `${trimmed}/v1`;
};

export const normalizeStop = (stop?: string | string[] | null): string[] | undefined => {
  if (stop === undefined || stop === null) return undefined;
  const list = Array.isArray(stop) ? stop : [stop];
  const filtered = list.filter(
    (entry): entry is string => typeof entry === "string" && entry !== "",
  );
  return filtered.length > 0 ? filtered : undefined;
};

export const flattenText = (content: ChatMessage["content"]): string => {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter((text) => text !== "")
    .join("\n");
};

/* -------------------------------------------------------------------------- */
/* Config + transport helpers                                                 */
/* -------------------------------------------------------------------------- */

export const resolveConfig = (options: ProviderOptions = {}): ResolvedConfig => {
  const apiKey = options.apiKey ?? readEnv("ANTHROPIC_API_KEY") ?? "";
  if (apiKey === "") {
    throw new Error("Anthropic API key is missing. Pass options.apiKey or set ANTHROPIC_API_KEY.");
  }

  const baseUrl = normalizeBaseUrl(
    options.baseUrl ?? readEnv("ANTHROPIC_BASE_URL") ?? ANTHROPIC_DEFAULT_BASE_URL,
  );
  const model = options.model ?? readEnv("ANTHROPIC_MODEL") ?? ANTHROPIC_DEFAULT_MODEL;
  const maxTokens = options.maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  if (typeof fetchImpl !== "function") {
    throw new Error(
      "No fetch implementation available. Pass options.fetch or run on a runtime with global fetch.",
    );
  }

  return {
    apiKey,
    baseUrl,
    model,
    maxTokens,
    fetch: fetchImpl,
    headers: options.headers ?? {},
  };
};

export const ANTHROPIC_INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";

export const buildHeaders = (
  config: ResolvedConfig,
  stream: boolean,
  interleavedThinking = false,
): Record<string, string> => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-api-key": config.apiKey,
    "anthropic-version": ANTHROPIC_API_VERSION,
    ...config.headers,
  };
  if (stream) headers.accept = ANTHROPIC_STREAM_CONTENT_TYPE;
  if (interleavedThinking) {
    // Extended thinking with tool use requires this beta on the Messages API.
    // Keep any caller-supplied beta flags instead of replacing them.
    const existing = headers["anthropic-beta"]
      ?.split(",")
      .map((flag) => flag.trim())
      .filter(Boolean) ?? [];
    if (!existing.includes(ANTHROPIC_INTERLEAVED_THINKING_BETA)) {
      headers["anthropic-beta"] = [...existing, ANTHROPIC_INTERLEAVED_THINKING_BETA].join(",");
    }
  }
  return headers;
};

export const toProviderError = async (response: Response): Promise<Error> => {
  let detail = "";
  try {
    const text = await response.text();
    const parsed = safeJsonParse<{ error?: { message?: string; type?: string } }>(text);
    detail = parsed?.error?.message ?? text;
  } catch {
    detail = "";
  }
  const suffix = detail === "" ? "" : `: ${detail}`;
  const error = new Error(`Anthropic request failed with status ${response.status}${suffix}`);
  (error as Error & { status?: number }).status = response.status;
  return error;
};

/* -------------------------------------------------------------------------- */
/* Content translation                                                        */
/* -------------------------------------------------------------------------- */

export const toAnthropicImageSource = (url: string): AnthropicImageSource | null => {
  const dataMatch = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (dataMatch !== null) {
    return { type: "base64", media_type: dataMatch[1] ?? "", data: dataMatch[2] ?? "" };
  }
  if (/^https?:\/\//i.test(url)) {
    return { type: "url", url };
  }
  return null;
};

export const toAnthropicContent = (content: ChatMessage["content"]): AnthropicContentBlock[] => {
  if (content === null || content === undefined) return [];
  if (typeof content === "string") {
    return content === "" ? [] : [{ type: "text", text: content }];
  }

  const blocks: AnthropicContentBlock[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text !== "") blocks.push({ type: "text", text: part.text });
      continue;
    }
    if (part.type === "image_url") {
      const source = toAnthropicImageSource(part.image_url.url);
      if (source !== null) blocks.push({ type: "image", source });
      continue;
    }
    // Already-native Anthropic blocks (built by harness-core's buildAttachmentPart).
    // Dropping them silently made image/PDF attachments disappear from the request.
    blocks.push(part);
  }
  return blocks;
};

export const toAnthropicMessages = (
  messages: ChatMessage[],
): { system: string | undefined; messages: AnthropicMessage[] } => {
  const systemParts: string[] = [];
  const out: AnthropicMessage[] = [];

  const append = (role: AnthropicRole, blocks: AnthropicContentBlock[]): void => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last !== undefined && last.role === role && Array.isArray(last.content)) {
      last.content.push(...blocks);
      return;
    }
    out.push({ role, content: blocks });
  };

  for (const message of messages) {
    if (message.role === "system") {
      const text = flattenText(message.content);
      if (text !== "") systemParts.push(text);
      continue;
    }

    if (message.role === "tool") {
      append("user", [
        {
          type: "tool_result",
          tool_use_id: message.tool_call_id ?? "",
          content: flattenText(message.content),
        },
      ]);
      continue;
    }

    if (message.role === "assistant") {
      const blocks: AnthropicContentBlock[] = [];
      // Signed thinking must come before the text/tool_use blocks it produced.
      for (const block of message.thinking ?? []) blocks.push(block);
      const text = flattenText(message.content);
      if (text !== "") blocks.push({ type: "text", text });
      for (const call of message.tool_calls ?? []) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.function.name,
          input: safeJsonParse<Record<string, unknown>>(call.function.arguments) ?? {},
        });
      }
      append("assistant", blocks);
      continue;
    }

    append("user", toAnthropicContent(message.content));
  }

  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    messages: out,
  };
};

export const toAnthropicTools = (tools?: ToolDefinition[]): AnthropicTool[] | undefined => {
  if (tools === undefined || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    input_schema: tool.function.parameters ?? {
      type: "object",
      properties: {},
    },
  }));
};

export const toAnthropicToolChoice = (choice?: ChatToolChoice): AnthropicToolChoice | undefined => {
  if (choice === undefined || choice === null) return undefined;
  if (choice === "auto") return { type: "auto" };
  if (choice === "none") return { type: "none" };
  if (choice === "required" || choice === "any") return { type: "any" };
  if (typeof choice === "object" && choice.type === "function") {
    return { type: "tool", name: choice.function.name };
  }
  return undefined;
};

export const toAnthropicRequest = (
  request: ChatRequest,
  defaults: { model: string; maxTokens: number },
): AnthropicRequest => {
  const { system, messages } = toAnthropicMessages(request.messages);
  const maxTokens = request.max_tokens ?? request.max_completion_tokens ?? defaults.maxTokens;

  const body: AnthropicRequest = {
    model: request.model ?? defaults.model,
    messages,
    max_tokens: maxTokens,
  };

  const systemText = request.system ?? system;
  if (systemText !== undefined && systemText !== "") body.system = systemText;
  // Extended thinking requires temperature 1 (the default), so the caller's
  // sampling temperature is omitted rather than sent and rejected.
  if (request.temperature !== undefined && request.thinking === undefined) {
    body.temperature = request.temperature;
  }
  if (request.top_p !== undefined) body.top_p = request.top_p;
  if (request.top_k !== undefined) body.top_k = request.top_k;
  if (request.stream === true) body.stream = true;

  if (request.thinking !== undefined) {
    body.thinking = request.thinking;
    // Anthropic requires budget_tokens < max_tokens.
    body.max_tokens = Math.max(body.max_tokens, request.thinking.budget_tokens + 1);
  }

  const stop = normalizeStop(request.stop);
  if (stop !== undefined) body.stop_sequences = stop;

  const tools = toAnthropicTools(request.tools);
  if (tools !== undefined) body.tools = tools;

  const toolChoice = toAnthropicToolChoice(request.tool_choice);
  if (toolChoice !== undefined) body.tool_choice = toolChoice;

  if (request.metadata !== undefined) body.metadata = request.metadata;

  return body;
};

/* -------------------------------------------------------------------------- */
/* Response translation                                                       */
/* -------------------------------------------------------------------------- */

export const extractText = (blocks: AnthropicContentBlock[]): string =>
  blocks
    .filter((block): block is AnthropicTextBlock => block.type === "text")
    .map((block) => block.text)
    .join("");

export const extractToolCalls = (blocks: AnthropicContentBlock[]): ChatToolCall[] =>
  blocks
    .filter((block): block is AnthropicToolUseBlock => block.type === "tool_use")
    .map((block) => ({
      id: block.id,
      type: "function" as const,
      function: {
        name: block.name,
        arguments: JSON.stringify(block.input ?? {}),
      },
    }));

export const mapFinishReason = (stopReason: AnthropicStopReason): ChatFinishReason => {
  switch (stopReason) {
    case "end_turn":
      return "stop";
    case "stop_sequence":
      return "stop";
    case "pause_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      return "stop";
  }
};

export const toChatUsage = (usage?: AnthropicUsage): ChatUsage => {
  const prompt = usage?.input_tokens ?? 0;
  const completion = usage?.output_tokens ?? 0;
  const result: ChatUsage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
  if (usage?.cache_read_input_tokens !== undefined) {
    result.cache_read_input_tokens = usage.cache_read_input_tokens;
  }
  if (usage?.cache_creation_input_tokens !== undefined) {
    result.cache_creation_input_tokens = usage.cache_creation_input_tokens;
  }
  return result;
};

export const toChatResponse = (
  response: AnthropicResponse,
  fallbackModel: string,
): ChatResponse => {
  const text = extractText(response.content ?? []);
  const toolCalls = extractToolCalls(response.content ?? []);

  const message: ChatResponseMessage = {
    role: "assistant",
    content: text === "" ? null : text,
  };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  const thinking = (response.content ?? []).filter(
    (block): block is AnthropicThinkingBlock | AnthropicRedactedThinkingBlock =>
      block.type === "thinking" || block.type === "redacted_thinking",
  );
  if (thinking.length > 0) message.thinking = thinking;

  return {
    id: response.id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: response.model ?? fallbackModel,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapFinishReason(response.stop_reason),
      },
    ],
    usage: toChatUsage(response.usage),
  };
};

/* -------------------------------------------------------------------------- */
/* Async queue (arrow-only async iterable)                                    */
/* -------------------------------------------------------------------------- */

export interface AsyncQueue<T> {
  push: (value: T) => void;
  close: () => void;
  fail: (error: unknown) => void;
  [Symbol.asyncIterator]: () => AsyncIterator<T>;
}

export const createAsyncQueue = <T>(): AsyncQueue<T> => {
  const buffer: T[] = [];
  let closed = false;
  let failure: unknown = null;
  let pending: {
    resolve: (result: IteratorResult<T>) => void;
    reject: (error: unknown) => void;
  } | null = null;

  const flush = (): void => {
    if (pending === null) return;

    if (failure !== null) {
      const { reject } = pending;
      pending = null;
      reject(failure);
      return;
    }

    if (buffer.length > 0) {
      const { resolve } = pending;
      pending = null;
      resolve({ value: buffer.shift() as T, done: false });
      return;
    }

    if (closed) {
      const { resolve } = pending;
      pending = null;
      resolve({ value: undefined as unknown as T, done: true });
    }
  };

  const push = (value: T): void => {
    if (closed || failure !== null) return;
    buffer.push(value);
    flush();
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    flush();
  };

  const fail = (error: unknown): void => {
    if (failure !== null) return;
    failure = error;
    closed = true;
    flush();
  };

  const next = (): Promise<IteratorResult<T>> => {
    if (failure !== null) return Promise.reject(failure);
    if (buffer.length > 0) {
      return Promise.resolve({ value: buffer.shift() as T, done: false });
    }
    if (closed) {
      return Promise.resolve({ value: undefined as unknown as T, done: true });
    }
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      pending = { resolve, reject };
    });
  };

  return {
    push,
    close,
    fail,
    [Symbol.asyncIterator]: () => ({ next }),
  };
};

/* -------------------------------------------------------------------------- */
/* SSE reader                                                                 */
/* -------------------------------------------------------------------------- */

export const readSseStream = async (
  body: ReadableStream<Uint8Array>,
  onEvent: (event: AnthropicStreamEvent) => void | Promise<void>,
): Promise<void> => {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];

  const dispatch = async (): Promise<void> => {
    if (dataLines.length === 0) {
      eventName = "";
      return;
    }
    const raw = dataLines.join("\n");
    dataLines = [];
    const name = eventName;
    eventName = "";
    if (raw === ANTHROPIC_STREAM_DONE) return;

    const parsed = safeJsonParse<Record<string, unknown>>(raw);
    if (parsed === null) return;

    const type = typeof parsed.type === "string" && parsed.type !== "" ? parsed.type : name;
    await onEvent({ ...parsed, type } as AnthropicStreamEvent);
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);

        if (line === "") {
          await dispatch();
        } else if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).replace(/^ /, ""));
        }

        index = buffer.indexOf("\n");
      }
    }

    buffer += decoder.decode();
    const tail = buffer.replace(/\r$/, "");
    if (tail.startsWith("data:")) {
      dataLines.push(tail.slice(5).replace(/^ /, ""));
    }
    await dispatch();
  } finally {
    reader.releaseLock();
  }
};

/* -------------------------------------------------------------------------- */
/* Stream translator                                                          */
/* -------------------------------------------------------------------------- */

export interface StreamTranslator {
  handle: (event: AnthropicStreamEvent) => ChatStreamChunk[];
}

export const createStreamTranslator = (fallbackModel: string): StreamTranslator => {
  let id = "";
  let model = fallbackModel;
  const created = Math.floor(Date.now() / 1000);
  let promptTokens = 0;
  let completionTokens = 0;
  let finishReason: ChatFinishReason | null = null;
  const toolIndexes = new Map<number, number>();
  let nextToolIndex = 0;

  const makeChunk = (
    delta: ChatDelta,
    finish: ChatFinishReason | null = null,
  ): ChatStreamChunk => ({
    id: id === "" ? `chatcmpl_${created}` : id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });

  const handle = (event: AnthropicStreamEvent): ChatStreamChunk[] => {
    const chunks: ChatStreamChunk[] = [];

    switch (event.type) {
      case "message_start": {
        const message = event.message;
        if (message !== undefined) {
          if (typeof message.id === "string" && message.id !== "") id = message.id;
          if (typeof message.model === "string" && message.model !== "") {
            model = message.model;
          }
          promptTokens = message.usage?.input_tokens ?? promptTokens;
          completionTokens = message.usage?.output_tokens ?? completionTokens;
        }
        chunks.push(makeChunk({ role: "assistant" }));
        break;
      }

      case "content_block_start": {
        const block = event.content_block;
        if (block !== undefined && block.type === "tool_use") {
          const index = nextToolIndex;
          nextToolIndex += 1;
          toolIndexes.set(event.index ?? 0, index);
          chunks.push(
            makeChunk({
              tool_calls: [
                {
                  index,
                  id: block.id,
                  type: "function",
                  function: { name: block.name, arguments: "" },
                },
              ],
            }),
          );
        }
        break;
      }

      case "content_block_delta": {
        const delta = event.delta;
        if (delta === undefined) break;

        if (delta.type === "text_delta" && typeof delta.text === "string") {
          chunks.push(makeChunk({ content: delta.text }));
          break;
        }

        if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const index = toolIndexes.get(event.index ?? 0) ?? 0;
          chunks.push(
            makeChunk({
              tool_calls: [{ index, function: { arguments: delta.partial_json } }],
            }),
          );
        }
        break;
      }

      case "message_delta": {
        if (event.delta?.stop_reason !== undefined) {
          finishReason = mapFinishReason(event.delta.stop_reason);
        }
        if (event.usage?.output_tokens !== undefined) {
          completionTokens = event.usage.output_tokens;
        }
        break;
      }

      case "message_stop": {
        const chunk = makeChunk({}, finishReason ?? "stop");
        chunk.usage = toChatUsage({
          input_tokens: promptTokens,
          output_tokens: completionTokens,
        });
        chunks.push(chunk);
        break;
      }

      default:
        break;
    }

    return chunks;
  };

  return { handle };
};

/* -------------------------------------------------------------------------- */
/* Public operations                                                          */
/* -------------------------------------------------------------------------- */

export const fetchAnthropicModels = async (apiKey: string): Promise<ModelInfo[]> =>
  // Catalogue discovery is on the routing path; bound it rather than waiting on the default
  // undici headers timeout for a wedged connection.
  listAnthropicModels({ apiKey, signal: AbortSignal.timeout(10_000) });

export const listAnthropicModels = async (options: ProviderOptions = {}): Promise<ModelInfo[]> => {
  try {
    const config = resolveConfig(options);
    const response = await withJitteredRetry(
      async () =>
        ensureOk(
          await config.fetch(joinUrl(config.baseUrl, ANTHROPIC_MODELS_PATH), {
            method: "GET",
            headers: buildHeaders(config, false),
            signal: options.signal,
          }),
          "Anthropic",
        ),
      { maxRetries: 2, baseDelayMs: 300, signal: options.signal },
    );

    const payload = (await response.json()) as {
      data?: Array<{ id: string; display_name?: string; created_at?: string }>;
    };

    const models = (payload.data ?? []).map((entry) => ({
      id: entry.id,
      name: entry.display_name ?? entry.id,
      createdAt: entry.created_at,
    }));

    return models.length > 0 ? models : ANTHROPIC_FALLBACK_MODELS;
  } catch (error) {
    // A rejected key must not look like a working provider: returning the static
    // catalogue here would route Claude ids to Anthropic and 401 every turn. Only
    // an unreachable endpoint (or a server-side failure) falls back to it.
    if (error instanceof ProviderHttpError && error.status >= 400 && error.status < 500) {
      return [];
    }
    return ANTHROPIC_FALLBACK_MODELS;
  }
};

export const completeAnthropic = async (
  request: ChatRequest,
  options: ProviderOptions = {},
): Promise<ChatResponse> => {
  const config = resolveConfig(options);
  const body = toAnthropicRequest(request, {
    model: config.model,
    maxTokens: config.maxTokens,
  });

  const response = await withJitteredRetry(
    async () =>
      ensureOk(
        await config.fetch(joinUrl(config.baseUrl, ANTHROPIC_MESSAGES_PATH), {
          method: "POST",
          headers: buildHeaders(config, false, request.thinking !== undefined),
          body: JSON.stringify(body),
          signal: options.signal,
        }),
        "Anthropic",
      ),
    { signal: options.signal },
  );

  const payload = (await response.json()) as AnthropicResponse;
  return toChatResponse(payload, body.model);
};

export const streamAnthropic = (
  request: ChatRequest,
  options: ProviderOptions = {},
): AsyncIterable<ChatStreamChunk> => {
  const queue = createAsyncQueue<ChatStreamChunk>();

  const run = async (): Promise<void> => {
    try {
      const config = resolveConfig(options);
      const body = toAnthropicRequest(
        { ...request, stream: true },
        { model: config.model, maxTokens: config.maxTokens },
      );

      const response = await withJitteredRetry(
        async () =>
          ensureOk(
            await config.fetch(joinUrl(config.baseUrl, ANTHROPIC_MESSAGES_PATH), {
              method: "POST",
              headers: buildHeaders(config, true, request.thinking !== undefined),
              body: JSON.stringify(body),
              signal: options.signal,
            }),
            "Anthropic",
          ),
        { signal: options.signal },
      );

      if (response.body === null) {
        throw new Error("Anthropic returned an empty streaming body.");
      }

      const translator = createStreamTranslator(body.model);

      await readSseStream(response.body, (event) => {
        if (event.type === "error") {
          queue.fail(new Error(event.error?.message ?? "Anthropic stream reported an error."));
          return;
        }
        for (const chunk of translator.handle(event)) queue.push(chunk);
      });

      queue.close();
    } catch (error) {
      queue.fail(error);
    }
  };

  void run();
  return queue;
};

/* -------------------------------------------------------------------------- */
/* Plugin factory                                                             */
/* -------------------------------------------------------------------------- */

export const callAnthropicDirect = async (
  messages: ChatMessage[],
  apiKey: string,
  modelId: string,
  temperature: number,
  maxTokens?: number,
): Promise<string> => {
  const response = await completeAnthropic(
    {
      messages,
      model: modelId,
      temperature,
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    },
    { apiKey, model: modelId },
  );
  return response.choices[0]?.message.content ?? "";
};

/**
 * Direct Anthropic call that also returns signed thinking blocks.
 *
 * `thinkingBudget` is only honoured at or above Anthropic's 1024-token floor;
 * below that the request is sent without extended thinking so a brief step
 * cannot fail. Callers replay the blocks only for the in-flight tool cycle.
 */
export const callAnthropicDirectMeta = async (
  messages: ChatMessage[],
  apiKey: string,
  modelId: string,
  temperature: number,
  maxTokens: number | undefined,
  thinkingBudget: number | undefined,
): Promise<{
  content: string;
  thinking?: Array<AnthropicThinkingBlock | AnthropicRedactedThinkingBlock>;
  usage?: ChatUsage;
}> => {
  const request: ChatRequest = {
    messages,
    model: modelId,
    temperature,
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
  };
  if (thinkingBudget !== undefined && thinkingBudget >= 1024) {
    request.thinking = { type: "enabled", budget_tokens: thinkingBudget };
  }
  const response = await completeAnthropic(request, { apiKey, model: modelId });
  const message = response.choices[0]?.message;
  return {
    content: message?.content ?? "",
    ...(message?.thinking !== undefined ? { thinking: message.thinking } : {}),
    ...(response.usage !== undefined ? { usage: toChatUsage(response.usage) } : {}),
  };
};

/**
 * Native-tool variant of {@link callAnthropicDirect}.
 *
 * `completeAnthropic` already renders `tools`, `tool_use` and `thinking`; the
 * only thing the old direct call discarded was the returned calls. This wrapper
 * keeps them and forwards extended thinking when the caller asked for it.
 */
export const callAnthropicDirectTools = async (
  messages: ChatMessage[],
  apiKey: string,
  modelId: string,
  tools: ToolDefinition[],
  temperature: number,
  maxTokens?: number,
  thinkingBudget?: number,
): Promise<{
  content: string;
  toolCalls: ChatToolCall[];
  finishReason: string | null;
  thinking?: Array<AnthropicThinkingBlock | AnthropicRedactedThinkingBlock>;
  usage?: ChatUsage;
}> => {
  const request: ChatRequest = {
    messages,
    model: modelId,
    temperature,
    tools,
    tool_choice: "auto",
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
  };
  if (thinkingBudget !== undefined && thinkingBudget >= 1024) {
    request.thinking = { type: "enabled", budget_tokens: thinkingBudget };
  }
  const response = await completeAnthropic(request, { apiKey, model: modelId });
  const choice = response.choices[0];
  const message = choice?.message;
  return {
    content: message?.content ?? "",
    toolCalls: message?.tool_calls ?? [],
    finishReason: choice?.finish_reason ?? null,
    ...(message?.thinking !== undefined ? { thinking: message.thinking } : {}),
    ...(response.usage !== undefined ? { usage: toChatUsage(response.usage) } : {}),
  };
};

const iterateAnthropicStream = async function* (
  source: AsyncIterable<ChatStreamChunk>,
): AsyncGenerator<string, void, unknown> {
  for await (const chunk of source) {
    const delta = chunk.choices[0]?.delta.content;
    if (delta) yield delta;
  }
};

export const streamAnthropicDirect = (
  messages: ChatMessage[],
  apiKey: string,
  modelId: string,
  temperature: number,
  maxTokens?: number,
): AsyncIterable<string> =>
  iterateAnthropicStream(
    streamAnthropic(
      {
        messages,
        model: modelId,
        temperature,
        stream: true,
        ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
      },
      { apiKey, model: modelId },
    ),
  );

export const createAnthropicPlugin = (
  overrides: Partial<AnthropicPluginConfig> = {},
): ProviderPlugin => {
  const config: AnthropicPluginConfig = {
    ...DEFAULT_ANTHROPIC_CONFIG,
    ...overrides,
    headers: { ...DEFAULT_ANTHROPIC_CONFIG.headers, ...(overrides.headers ?? {}) },
  };

  const withDefaults = (options?: ProviderOptions): ProviderOptions => ({
    ...(options ?? {}),
    baseUrl: options?.baseUrl ?? config.baseUrl,
    model: options?.model ?? config.model,
    maxTokens: options?.maxTokens ?? config.maxTokens,
    headers: { ...config.headers, ...(options?.headers ?? {}) },
  });

  return {
    id: ANTHROPIC_PROVIDER_ID,
    name: ANTHROPIC_DISPLAY_NAME,
    defaultBaseUrl: config.baseUrl,
    defaultModel: config.model,
    requiresApiKey: true,
    listModels: (options) => listAnthropicModels(withDefaults(options)),
    complete: (request, options) => completeAnthropic(request, withDefaults(options)),
    stream: (request, options) => streamAnthropic(request, withDefaults(options)),
  };
};

export const anthropicPlugin = createAnthropicPlugin();

export default anthropicPlugin;
