/**
 * OpenAI provider plugin.
 *
 * ES6 arrow-function style: every callable is declared as
 * `export const name = (...) => { ... }` (or a module-private `const`).
 * No `function` declarations, no classes, no `this`.
 *
 * The plugin is a plain object built by a factory closure. It exposes
 * chat completions (buffered + streamed), embeddings, model listing and a
 * lightweight health check, all over the OpenAI REST API.
 */

import type { Effort } from "../../../agent/effort";

/* ------------------------------------------------------------------ *
 * Types
 * ------------------------------------------------------------------ */

export type OpenAIRole = "system" | "developer" | "user" | "assistant" | "tool";

export interface OpenAITextPart {
  type: "text";
  text: string;
}

export interface OpenAIImagePart {
  type: "image_url";
  image_url: {
    url: string;
    detail?: "auto" | "low" | "high";
  };
}

export type OpenAIContentPart = OpenAITextPart | OpenAIImagePart;

export interface OpenAIToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAIMessage {
  role: OpenAIRole;
  content: string | OpenAIContentPart[] | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAIToolCall[];
}

export interface OpenAIFunctionDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  strict?: boolean;
}

export interface OpenAITool {
  type: "function";
  function: OpenAIFunctionDefinition;
}

export interface OpenAIToolChoiceFunction {
  type: "function";
  function: { name: string };
}

export type OpenAIToolChoice = "none" | "auto" | "required" | OpenAIToolChoiceFunction;

export interface OpenAIJsonSchema {
  name: string;
  description?: string;
  schema?: Record<string, unknown>;
  strict?: boolean;
}

export interface OpenAIResponseFormat {
  type: "text" | "json_object" | "json_schema";
  json_schema?: OpenAIJsonSchema;
}

export interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: Record<string, number>;
  completion_tokens_details?: Record<string, number>;
}

export interface OpenAIChatRequest {
  model?: string;
  messages: OpenAIMessage[];
  temperature?: number;
  top_p?: number;
  n?: number;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  stop?: string | string[];
  max_tokens?: number;
  max_completion_tokens?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  logit_bias?: Record<string, number>;
  logprobs?: boolean;
  top_logprobs?: number;
  user?: string;
  seed?: number;
  tools?: OpenAITool[];
  tool_choice?: OpenAIToolChoice;
  parallel_tool_calls?: boolean;
  response_format?: OpenAIResponseFormat;
  reasoning_effort?: "minimal" | "low" | "medium" | "high";
  metadata?: Record<string, string>;
  [key: string]: unknown;
}

export interface OpenAIChoice {
  index: number;
  message: OpenAIMessage;
  finish_reason: string | null;
  logprobs?: unknown;
}

export interface OpenAIChatResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: OpenAIChoice[];
  usage?: OpenAIUsage;
  system_fingerprint?: string;
}

export interface OpenAIStreamDelta {
  role?: OpenAIRole;
  content?: string | null;
  tool_calls?: Array<{
    index: number;
    id?: string;
    type?: "function";
    function?: { name?: string; arguments?: string };
  }>;
  refusal?: string | null;
}

export interface OpenAIStreamChoice {
  index: number;
  delta: OpenAIStreamDelta;
  finish_reason: string | null;
  logprobs?: unknown;
}

export interface OpenAIStreamChunk {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: OpenAIStreamChoice[];
  usage?: OpenAIUsage | null;
  system_fingerprint?: string;
}

export interface OpenAIEmbeddingRequest {
  model?: string;
  input: string | string[] | number[] | number[][];
  encoding_format?: "float" | "base64";
  dimensions?: number;
  user?: string;
}

export interface OpenAIEmbedding {
  object: "embedding";
  index: number;
  embedding: number[];
}

export interface OpenAIEmbeddingResponse {
  object: "list";
  data: OpenAIEmbedding[];
  model: string;
  usage: { prompt_tokens: number; total_tokens: number };
}

export interface OpenAIModel {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
}

export interface OpenAIModelList {
  object: "list";
  data: OpenAIModel[];
}

export interface OpenAIPluginOptions {
  /** API key. Falls back to `OPENAI_API_KEY` when omitted. */
  apiKey?: string;
  /** Base URL, e.g. `https://api.openai.com/v1`. */
  baseUrl?: string;
  /** Default model used when a request omits `model`. */
  defaultModel?: string;
  /** Default embedding model. */
  embeddingModel?: string;
  /** Optional `OpenAI-Organization` header. */
  organization?: string;
  /** Optional `OpenAI-Project` header. */
  project?: string;
  /** Extra headers merged into every request. */
  headers?: Record<string, string>;
  /** Per-request timeout in milliseconds. Defaults to 60_000. */
  timeoutMs?: number;
  /** Max retry attempts for retryable failures. Defaults to 2. */
  maxRetries?: number;
  /** Base delay for exponential backoff, in ms. Defaults to 400. */
  retryBaseDelayMs?: number;
  /** Injectable fetch implementation (useful for tests). */
  fetchImpl?: typeof fetch;
}

export interface OpenAIRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
  maxRetries?: number;
}

export interface OpenAIPlugin {
  readonly name: "openai";
  readonly version: string;
  readonly defaultModel: string;
  readonly embeddingModel: string;
  readonly baseUrl: string;
  readonly isConfigured: () => boolean;
  readonly chat: (
    request: OpenAIChatRequest,
    options?: OpenAIRequestOptions,
  ) => Promise<OpenAIChatResponse>;
  readonly stream: (
    request: OpenAIChatRequest,
    options?: OpenAIRequestOptions,
  ) => AsyncIterable<OpenAIStreamChunk>;
  readonly embed: (
    request: OpenAIEmbeddingRequest,
    options?: OpenAIRequestOptions,
  ) => Promise<OpenAIEmbeddingResponse>;
  readonly listModels: (options?: OpenAIRequestOptions) => Promise<OpenAIModel[]>;
  readonly healthCheck: (options?: OpenAIRequestOptions) => Promise<boolean>;
  readonly dispose: () => void;
}

export interface OpenAIErrorBody {
  error?: {
    message?: string;
    type?: string;
    param?: string | null;
    code?: string | null;
  };
}

/* ------------------------------------------------------------------ *
 * Constants
 * ------------------------------------------------------------------ */

export const PLUGIN_NAME = "openai" as const;
export const PLUGIN_VERSION = "1.0.0" as const;
export const DEFAULT_BASE_URL = "https://api.openai.com/v1" as const;
export const DEFAULT_MODEL = "gpt-4o-mini" as const;
export const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small" as const;
export const DEFAULT_TIMEOUT_MS = 60_000 as const;
export const DEFAULT_MAX_RETRIES = 2 as const;
export const DEFAULT_RETRY_BASE_DELAY_MS = 400 as const;
export const SSE_DONE = "[DONE]" as const;

export const RETRYABLE_STATUS_CODES: readonly number[] = [408, 409, 425, 429, 500, 502, 503, 504];

/* ------------------------------------------------------------------ *
 * Errors
 * ------------------------------------------------------------------ */

export class OpenAIRequestError extends Error {
  public readonly status: number;
  public readonly code: string | null;
  public readonly type: string | null;
  public readonly param: string | null;
  public readonly retryable: boolean;
  public readonly body: unknown;

  public constructor(
    message: string,
    status: number,
    details: {
      code?: string | null;
      type?: string | null;
      param?: string | null;
      retryable?: boolean;
      body?: unknown;
    } = {},
  ) {
    super(message);
    this.name = "OpenAIRequestError";
    this.status = status;
    this.code = details.code ?? null;
    this.type = details.type ?? null;
    this.param = details.param ?? null;
    this.retryable = details.retryable ?? RETRYABLE_STATUS_CODES.includes(status);
    this.body = details.body ?? null;
    Object.setPrototypeOf(this, OpenAIRequestError.prototype);
  }
}

/* ------------------------------------------------------------------ *
 * Small helpers (all arrow functions)
 * ------------------------------------------------------------------ */

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

export const normalizeBaseUrl = (url: string): string => {
  const trimmed = url.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : DEFAULT_BASE_URL;
};

export const resolveApiKey = (explicit?: string): string => {
  if (isNonEmptyString(explicit)) return explicit.trim();
  const fromEnv =
    typeof process !== "undefined" && process && process.env
      ? process.env.OPENAI_API_KEY
      : undefined;
  return isNonEmptyString(fromEnv) ? fromEnv.trim() : "";
};

export const resolveBaseUrl = (explicit?: string): string => {
  if (isNonEmptyString(explicit)) return normalizeBaseUrl(explicit);
  const fromEnv =
    typeof process !== "undefined" && process && process.env
      ? process.env.OPENAI_BASE_URL
      : undefined;
  return isNonEmptyString(fromEnv) ? normalizeBaseUrl(fromEnv) : DEFAULT_BASE_URL;
};

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export const computeBackoffDelay = (
  attempt: number,
  baseDelayMs: number,
  retryAfterHeader?: string | null,
): number => {
  if (isNonEmptyString(retryAfterHeader)) {
    const seconds = Number.parseFloat(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 30_000);
    }
    const dateMs = Date.parse(retryAfterHeader);
    if (Number.isFinite(dateMs)) {
      return Math.max(0, Math.min(dateMs - Date.now(), 30_000));
    }
  }
  const exponential = baseDelayMs * 2 ** attempt;
  const jitter = Math.random() * baseDelayMs;
  return Math.min(exponential + jitter, 30_000);
};

export const isAbortError = (error: unknown): boolean =>
  isRecord(error) && (error.name === "AbortError" || error.code === "ABORT_ERR");

export const buildHeaders = (
  apiKey: string,
  organization?: string,
  project?: string,
  extra?: Record<string, string>,
): Record<string, string> => {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (isNonEmptyString(apiKey)) headers.Authorization = `Bearer ${apiKey}`;
  if (isNonEmptyString(organization)) headers["OpenAI-Organization"] = organization.trim();
  if (isNonEmptyString(project)) headers["OpenAI-Project"] = project.trim();
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (isNonEmptyString(key) && typeof value === "string") headers[key] = value;
    }
  }
  return headers;
};

export const mergeSignals = (
  ...signals: Array<AbortSignal | undefined>
): { signal: AbortSignal; cleanup: () => void } => {
  const active = signals.filter((s): s is AbortSignal => Boolean(s));
  if (active.length === 0) {
    const controller = new AbortController();
    return { signal: controller.signal, cleanup: () => undefined };
  }
  if (active.length === 1) {
    return { signal: active[0] as AbortSignal, cleanup: () => undefined };
  }
  const controller = new AbortController();
  const listeners: Array<() => void> = [];
  for (const signal of active) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    const onAbort = (): void => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    listeners.push(() => signal.removeEventListener("abort", onAbort));
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const remove of listeners) remove();
    },
  };
};

export const parseErrorBody = async (response: Response): Promise<OpenAIErrorBody | null> => {
  try {
    const text = await response.text();
    if (!isNonEmptyString(text)) return null;
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? (parsed as OpenAIErrorBody) : null;
  } catch {
    return null;
  }
};

export const toRequestError = async (response: Response): Promise<OpenAIRequestError> => {
  const body = await parseErrorBody(response);
  const message =
    (isNonEmptyString(body?.error?.message) && body?.error?.message) ||
    `OpenAI request failed with status ${response.status} ${response.statusText}`.trim();
  return new OpenAIRequestError(message, response.status, {
    code: body?.error?.code ?? null,
    type: body?.error?.type ?? null,
    param: body?.error?.param ?? null,
    body,
  });
};

export const withRetry = async <T>(
  operation: (attempt: number) => Promise<T>,
  options: {
    maxRetries: number;
    baseDelayMs: number;
    signal?: AbortSignal;
    onRetry?: (attempt: number, error: unknown, delayMs: number) => void;
  },
): Promise<T> => {
  const { maxRetries, baseDelayMs, signal, onRetry } = options;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (isAbortError(error) || signal?.aborted) throw error;

      const retryable =
        error instanceof OpenAIRequestError
          ? error.retryable
          : error instanceof TypeError; /* network-level failure */

      if (!retryable || attempt === maxRetries) throw error;

      const delayMs = computeBackoffDelay(attempt, baseDelayMs);
      onRetry?.(attempt, error, delayMs);
      await sleep(delayMs, signal);
    }
  }

  throw lastError ?? new Error("OpenAI request failed");
};

/* ------------------------------------------------------------------ *
 * SSE parsing
 * ------------------------------------------------------------------ */

export const createLineSplitter = (): ((chunk: string) => string[]) => {
  let buffer = "";
  return (chunk: string): string[] => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    return lines;
  };
};

export const extractSseData = (line: string): string | null => {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith(":")) return null;
  if (!trimmed.startsWith("data:")) return null;
  return trimmed.slice(5).trim();
};

export const parseStreamChunk = (payload: string): OpenAIStreamChunk | null => {
  if (payload === SSE_DONE) return null;
  try {
    const parsed: unknown = JSON.parse(payload);
    return isRecord(parsed) ? (parsed as unknown as OpenAIStreamChunk) : null;
  } catch {
    return null;
  }
};

/* ------------------------------------------------------------------ *
 * Async queue — lets `stream()` return an AsyncIterable without
 * generator syntax (arrow functions cannot be generators).
 * ------------------------------------------------------------------ */

export interface AsyncQueue<T> {
  readonly push: (value: T) => void;
  readonly close: () => void;
  readonly fail: (error: unknown) => void;
  readonly iterable: AsyncIterable<T>;
}

export const createAsyncQueue = <T>(): AsyncQueue<T> => {
  const buffer: T[] = [];
  const waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (error: unknown) => void;
  }> = [];
  let finished = false;
  let failure: unknown = null;

  const settle = (): void => {
    while (waiters.length > 0) {
      if (buffer.length > 0) {
        const waiter = waiters.shift();
        waiter?.resolve({ value: buffer.shift() as T, done: false });
        continue;
      }
      if (failure !== null) {
        const waiter = waiters.shift();
        waiter?.reject(failure);
        continue;
      }
      if (finished) {
        const waiter = waiters.shift();
        waiter?.resolve({ value: undefined as unknown as T, done: true });
        continue;
      }
      break;
    }
  };

  const push = (value: T): void => {
    if (finished || failure !== null) return;
    buffer.push(value);
    settle();
  };

  const close = (): void => {
    if (finished || failure !== null) return;
    finished = true;
    settle();
  };

  const fail = (error: unknown): void => {
    if (finished || failure !== null) return;
    failure = error;
    settle();
  };

  const iterable: AsyncIterable<T> = {
    [Symbol.asyncIterator]: (): AsyncIterator<T> => ({
      next: (): Promise<IteratorResult<T>> => {
        if (buffer.length > 0) {
          return Promise.resolve({ value: buffer.shift() as T, done: false });
        }
        if (failure !== null) return Promise.reject(failure);
        if (finished) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          waiters.push({ resolve, reject });
        });
      },
      return: (): Promise<IteratorResult<T>> => {
        finished = true;
        settle();
        return Promise.resolve({ value: undefined as unknown as T, done: true });
      },
    }),
  };

  return { push, close, fail, iterable };
};

/* ------------------------------------------------------------------ *
 * Tool-call accumulation for streamed responses
 * ------------------------------------------------------------------ */

export interface AccumulatedToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export const accumulateToolCalls = (
  target: Map<number, AccumulatedToolCall>,
  deltas: OpenAIStreamDelta["tool_calls"],
): void => {
  if (!deltas) return;
  for (const delta of deltas) {
    const index = typeof delta.index === "number" ? delta.index : 0;
    const existing = target.get(index) ?? {
      id: "",
      type: "function" as const,
      function: { name: "", arguments: "" },
    };
    if (isNonEmptyString(delta.id)) existing.id = delta.id;
    if (delta.type === "function") existing.type = "function";
    if (delta.function?.name) existing.function.name += delta.function.name;
    if (delta.function?.arguments) existing.function.arguments += delta.function.arguments;
    target.set(index, existing);
  }
};

export const collectToolCalls = (target: Map<number, AccumulatedToolCall>): OpenAIToolCall[] =>
  [...target.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => ({
      id: call.id || `call_${Math.random().toString(36).slice(2, 10)}`,
      type: "function" as const,
      function: {
        name: call.function.name,
        arguments: call.function.arguments || "{}",
      },
    }));

/* ------------------------------------------------------------------ *
 * Factory
 * ------------------------------------------------------------------ */

export const createOpenAIPlugin = (options: OpenAIPluginOptions = {}): OpenAIPlugin => {
  const apiKey = resolveApiKey(options.apiKey);
  const baseUrl = resolveBaseUrl(options.baseUrl);
  const defaultModel = isNonEmptyString(options.defaultModel)
    ? options.defaultModel.trim()
    : DEFAULT_MODEL;
  const embeddingModel = isNonEmptyString(options.embeddingModel)
    ? options.embeddingModel.trim()
    : DEFAULT_EMBEDDING_MODEL;
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxRetries =
    typeof options.maxRetries === "number" && options.maxRetries >= 0
      ? Math.floor(options.maxRetries)
      : DEFAULT_MAX_RETRIES;
  const retryBaseDelayMs =
    typeof options.retryBaseDelayMs === "number" && options.retryBaseDelayMs > 0
      ? options.retryBaseDelayMs
      : DEFAULT_RETRY_BASE_DELAY_MS;

  const fetchImpl: typeof fetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  const controllers = new Set<AbortController>();
  let disposed = false;

  const isConfigured = (): boolean => isNonEmptyString(apiKey);

  const buildUrl = (path: string): string => `${baseUrl}/${path.replace(/^\/+/, "")}`;

  const request = async (
    path: string,
    init: {
      method: "GET" | "POST";
      body?: unknown;
      stream?: boolean;
      options?: OpenAIRequestOptions;
    },
  ): Promise<Response> => {
    if (disposed) throw new Error("OpenAI plugin has been disposed");

    const requestOptions = init.options ?? {};
    const controller = new AbortController();
    controllers.add(controller);

    const effectiveTimeout =
      typeof requestOptions.timeoutMs === "number" && requestOptions.timeoutMs > 0
        ? requestOptions.timeoutMs
        : timeoutMs;

    const timeoutId = setTimeout(() => {
      controller.abort(new DOMException("Request timed out", "TimeoutError"));
    }, effectiveTimeout);

    const merged = mergeSignals(requestOptions.signal, controller.signal);

    const headers = buildHeaders(apiKey, options.organization, options.project, {
      ...(options.headers ?? {}),
      ...(requestOptions.headers ?? {}),
    });
    if (init.stream) headers.Accept = "text/event-stream";

    const effectiveRetries =
      typeof requestOptions.maxRetries === "number" && requestOptions.maxRetries >= 0
        ? Math.floor(requestOptions.maxRetries)
        : maxRetries;

    const cleanup = (): void => {
      clearTimeout(timeoutId);
      merged.cleanup();
      controllers.delete(controller);
    };

    try {
      const response = await withRetry(
        async () => {
          const response = await fetchImpl(buildUrl(path), {
            method: init.method,
            headers,
            body: init.body === undefined ? undefined : JSON.stringify(init.body),
            signal: merged.signal,
          });

          if (!response.ok) {
            const error = await toRequestError(response);
            if (!error.retryable) throw error;
            throw error;
          }

          return response;
        },
        {
          maxRetries: effectiveRetries,
          baseDelayMs: retryBaseDelayMs,
          signal: merged.signal,
        },
      );

      if (init.stream) {
        if (!response.body) {
          cleanup();
          return response;
        }
        const reader = response.body.getReader();
        const wrapped = new ReadableStream<Uint8Array>({
          async pull(streamController) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                cleanup();
                streamController.close();
                return;
              }
              streamController.enqueue(value);
            } catch (error) {
              cleanup();
              streamController.error(error);
            }
          },
          async cancel(reason) {
            cleanup();
            await reader.cancel(reason);
          },
        });
        return new Response(wrapped, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }

      return response;
    } catch (error) {
      cleanup();
      throw error;
    } finally {
      if (!init.stream) cleanup();
    }
  };

  const chat = async (
    requestBody: OpenAIChatRequest,
    requestOptions?: OpenAIRequestOptions,
  ): Promise<OpenAIChatResponse> => {
    const payload: OpenAIChatRequest = {
      ...requestBody,
      model: isNonEmptyString(requestBody.model) ? requestBody.model : defaultModel,
      stream: false,
    };
    payload.stream_options = undefined;

    const response = await request("chat/completions", {
      method: "POST",
      body: payload,
      options: requestOptions,
    });

    const json: unknown = await response.json();
    if (!isRecord(json)) {
      throw new OpenAIRequestError("Malformed chat completion response", response.status, {
        retryable: false,
        body: json,
      });
    }
    return json as unknown as OpenAIChatResponse;
  };

  const stream = (
    requestBody: OpenAIChatRequest,
    requestOptions?: OpenAIRequestOptions,
  ): AsyncIterable<OpenAIStreamChunk> => {
    const queue = createAsyncQueue<OpenAIStreamChunk>();

    const run = async (): Promise<void> => {
      let response: Response | null = null;
      try {
        const payload: OpenAIChatRequest = {
          ...requestBody,
          model: isNonEmptyString(requestBody.model) ? requestBody.model : defaultModel,
          stream: true,
          stream_options: { include_usage: true, ...(requestBody.stream_options ?? {}) },
        };

        response = await request("chat/completions", {
          method: "POST",
          body: payload,
          stream: true,
          options: requestOptions,
        });

        const body = response.body;
        if (!body) {
          throw new OpenAIRequestError("Streaming response had no body", response.status, {
            retryable: false,
          });
        }

        const reader = body.getReader();
        const decoder = new TextDecoder("utf-8");
        const splitLines = createLineSplitter();
        let sawDone = false;

        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;

          const text = decoder.decode(value, { stream: true });
          for (const line of splitLines(text)) {
            const data = extractSseData(line);
            if (data === null) continue;
            if (data === SSE_DONE) {
              sawDone = true;
              continue;
            }
            const chunk = parseStreamChunk(data);
            if (chunk) queue.push(chunk);
          }
          if (sawDone) break;
        }

        const tail = decoder.decode();
        if (tail.length > 0) {
          for (const line of splitLines(tail)) {
            const data = extractSseData(line);
            if (data === null || data === SSE_DONE) continue;
            const chunk = parseStreamChunk(data);
            if (chunk) queue.push(chunk);
          }
        }

        queue.close();
      } catch (error) {
        queue.fail(error);
      } finally {
        try {
          await response?.body?.cancel();
        } catch {
          /* already consumed or cancelled */
        }
      }
    };

    void run();
    return queue.iterable;
  };

  const embed = async (
    requestBody: OpenAIEmbeddingRequest,
    requestOptions?: OpenAIRequestOptions,
  ): Promise<OpenAIEmbeddingResponse> => {
    const payload: OpenAIEmbeddingRequest = {
      ...requestBody,
      model: isNonEmptyString(requestBody.model) ? requestBody.model : embeddingModel,
    };

    const response = await request("embeddings", {
      method: "POST",
      body: payload,
      options: requestOptions,
    });

    const json: unknown = await response.json();
    if (!isRecord(json)) {
      throw new OpenAIRequestError("Malformed embeddings response", response.status, {
        retryable: false,
        body: json,
      });
    }
    return json as unknown as OpenAIEmbeddingResponse;
  };

  const listModels = async (requestOptions?: OpenAIRequestOptions): Promise<OpenAIModel[]> => {
    const response = await request("models", {
      method: "GET",
      options: requestOptions,
    });
    const json: unknown = await response.json();
    if (!isRecord(json) || !Array.isArray(json.data)) {
      throw new OpenAIRequestError("Malformed model list response", response.status, {
        retryable: false,
        body: json,
      });
    }
    return json.data as OpenAIModel[];
  };

  const healthCheck = async (requestOptions?: OpenAIRequestOptions): Promise<boolean> => {
    if (!isConfigured()) return false;
    try {
      await listModels({ ...requestOptions, maxRetries: 0 });
      return true;
    } catch {
      return false;
    }
  };

  const dispose = (): void => {
    disposed = true;
    for (const controller of controllers) {
      try {
        controller.abort(new DOMException("Plugin disposed", "AbortError"));
      } catch {
        /* ignore */
      }
    }
    controllers.clear();
  };

  return {
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    defaultModel,
    embeddingModel,
    baseUrl,
    isConfigured,
    chat,
    stream,
    embed,
    listModels,
    healthCheck,
    dispose,
  };
};

/* ------------------------------------------------------------------ *
 * Manifest + default instance
 * ------------------------------------------------------------------ */

export interface OpenAIPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly kind: "provider";
  readonly capabilities: readonly string[];
  readonly defaultModel: string;
  readonly embeddingModel: string;
  readonly envKeys: readonly string[];
}

export const manifest: OpenAIPluginManifest = {
  id: "openai",
  name: "OpenAI",
  version: PLUGIN_VERSION,
  kind: "provider",
  capabilities: ["chat", "chat.stream", "tools", "embeddings", "models"],
  defaultModel: DEFAULT_MODEL,
  embeddingModel: DEFAULT_EMBEDDING_MODEL,
  envKeys: ["OPENAI_API_KEY", "OPENAI_BASE_URL"],
};

export const openAIPlugin: OpenAIPlugin = createOpenAIPlugin();

export type OpenAiModelInfo = { id: string; name: string; description?: string };

/**
 * `/v1/models` lists every OpenAI product — images, audio, realtime, embeddings, legacy
 * completion endpoints. The picker can only chat with a subset, so offering the rest means
 * a guaranteed failure on `/chat/completions` for anyone who picks one.
 */
const isChatCompletionModel = (id: string): boolean => {
  if (!/^(gpt-|chatgpt-|o\d)/i.test(id)) return false;
  return !/(image|audio|realtime|transcrib|tts|embedding|dall-e|whisper|moderation|rerank|sora|video|live|instruct|search-api)/i.test(
    id,
  );
};

export const fetchOpenAiModels = async (apiKey: string): Promise<OpenAiModelInfo[]> => {
  // Catalogue discovery is on the routing path: keep it short and single-shot.
  const plugin = createOpenAIPlugin({ apiKey, timeoutMs: 10_000, maxRetries: 0 });
  const models = await plugin.listModels();
  return models
    .filter((model) => isChatCompletionModel(model.id))
    .map((model) => ({ id: model.id, name: model.id }));
};

/* ------------------------------------------------------------------ *
 * Direct-call helpers (used by the harness orchestrator)
 * ------------------------------------------------------------------ */

const extractOpenAiText = (message: OpenAIMessage | undefined): string => {
  if (!message) return "";
  const { content } = message;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part): part is OpenAITextPart => part.type === "text")
      .map((part) => part.text)
      .join("");
  }
  return "";
};

/**
 * True when the provider rejected the request because of `temperature`. GPT-5 and the
 * o-series only support the default value and answer HTTP 400 with
 * `Unsupported value: 'temperature' does not support 0.1 with this model`.
 */
const isTemperatureRejected = (error: unknown): boolean =>
  error instanceof OpenAIRequestError &&
  error.status === 400 &&
  (error.param === "temperature" || /temperature/i.test(error.message));

/**
 * True when the provider rejected `reasoning_effort`. Not every model exposed by
 * an OpenAI-compatible gateway supports it, and a 400 should not turn into a
 * failed turn when the same request works without the field.
 */
const isReasoningEffortRejected = (error: unknown): boolean =>
  error instanceof OpenAIRequestError &&
  error.status === 400 &&
  (error.param === "reasoning_effort" || /reasoning[_ ]effort/i.test(error.message));

/**
 * Models that already answered a temperature / reasoning_effort 400. Remembering
 * them means the doomed request is sent once per process instead of on every
 * decision step of every turn.
 */
const noCustomTemperature = new Set<string>();
const noReasoningEffort = new Set<string>();

/**
 * OpenAI exposes `minimal|low|medium|high`; `max` and `ultra` are higher local
 * tiers, so both map to OpenAI's highest accepted value instead of being
 * rejected.
 */
const openAiReasoningEffort = (effort?: Effort): OpenAIChatRequest["reasoning_effort"] => {
  if (!effort) return undefined;
  return effort === "max" || effort === "ultra" ? "high" : effort;
};

export const callOpenAiDirect = async (
  messages: OpenAIMessage[],
  apiKey: string,
  modelId: string,
  temperature: number,
  reasoningEffort?: Effort,
): Promise<string> => {
  const plugin = createOpenAIPlugin({ apiKey });
  const effort = openAiReasoningEffort(reasoningEffort);
  let withTemperature = !noCustomTemperature.has(modelId);
  let withEffort = Boolean(effort) && !noReasoningEffort.has(modelId);
  const ask = () =>
    plugin.chat({
      model: modelId,
      messages,
      ...(withTemperature ? { temperature } : {}),
      ...(withEffort && effort ? { reasoning_effort: effort } : {}),
    });
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await ask();
      return extractOpenAiText(response.choices[0]?.message);
    } catch (error) {
      // GPT-5 / o-series models only accept the default temperature (1) and answer a 400
      // "Unsupported value: 'temperature'" otherwise. Retry once without it.
      if (attempt < 2 && withTemperature && isTemperatureRejected(error)) {
        noCustomTemperature.add(modelId);
        withTemperature = false;
        continue;
      }
      // A model or gateway that does not know `reasoning_effort` gets the same
      // request without it, so effort never breaks a call.
      if (attempt < 2 && withEffort && isReasoningEffortRejected(error)) {
        noReasoningEffort.add(modelId);
        withEffort = false;
        continue;
      }
      throw error;
    }
  }
};

/**
 * Native-tool variant of {@link callOpenAiDirect}.
 *
 * Keep the same degradation ladder: a model that rejects `temperature` or
 * `reasoning_effort` is retried without it, so adding tools never makes a
 * previously working model fail. Returns the assistant text and the calls the
 * provider emitted; the loop decides which of them to run.
 */
export const callOpenAiDirectTools = async (
  messages: OpenAIMessage[],
  apiKey: string,
  modelId: string,
  tools: OpenAITool[],
  temperature: number,
  maxTokens?: number,
  reasoningEffort?: Effort,
): Promise<{
  content: string;
  toolCalls: OpenAIToolCall[];
  finishReason: string | null;
  usage?: OpenAIUsage;
}> => {
  const plugin = createOpenAIPlugin({ apiKey });
  const effort = openAiReasoningEffort(reasoningEffort);
  let withTemperature = !noCustomTemperature.has(modelId);
  let withEffort = Boolean(effort) && !noReasoningEffort.has(modelId);
  let withMaxTokens = maxTokens !== undefined;
  const ask = () =>
    plugin.chat({
      model: modelId,
      messages,
      tools,
      tool_choice: "auto",
      parallel_tool_calls: true,
      ...(withTemperature ? { temperature } : {}),
      ...(withMaxTokens ? { max_tokens: maxTokens } : {}),
      ...(withEffort && effort ? { reasoning_effort: effort } : {}),
    });
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await ask();
      const choice = response.choices[0];
      const message = choice?.message;
      return {
        content: extractOpenAiText(message),
        toolCalls: Array.isArray(message?.tool_calls) ? message.tool_calls : [],
        finishReason: choice?.finish_reason ?? null,
        ...(response.usage !== undefined ? { usage: response.usage } : {}),
      };
    } catch (error) {
      if (attempt < 2 && withTemperature && isTemperatureRejected(error)) {
        noCustomTemperature.add(modelId);
        withTemperature = false;
        continue;
      }
      if (attempt < 2 && withEffort && isReasoningEffortRejected(error)) {
        noReasoningEffort.add(modelId);
        withEffort = false;
        continue;
      }
      if (attempt < 2 && withMaxTokens && isMaxTokensRejected(error)) {
        withMaxTokens = false;
        continue;
      }
      throw error;
    }
  }
};

const isMaxTokensRejected = (error: unknown): boolean =>
  error instanceof OpenAIRequestError &&
  error.status === 400 &&
  (error.param === "max_tokens" || /max[_ ]tokens|max_completion_tokens/i.test(error.message));

export const streamOpenAiDirect = (
  messages: OpenAIMessage[],
  apiKey: string,
  modelId: string,
  temperature: number,
  reasoningEffort?: Effort,
): AsyncIterable<string> => {
  const plugin = createOpenAIPlugin({ apiKey });
  const queue = createAsyncQueue<string>();

  const run = async (): Promise<void> => {
    let yielded = false;
    const effort = openAiReasoningEffort(reasoningEffort);
    let withTemperature = !noCustomTemperature.has(modelId);
    let withEffort = Boolean(effort) && !noReasoningEffort.has(modelId);
    const attempt = async (): Promise<void> => {
      for await (const chunk of plugin.stream({
        model: modelId,
        messages,
        ...(withTemperature ? { temperature } : {}),
        ...(withEffort && effort ? { reasoning_effort: effort } : {}),
      })) {
        for (const choice of chunk.choices) {
          const text = choice.delta?.content;
          if (typeof text === "string" && text.length > 0) {
            yielded = true;
            queue.push(text);
          }
        }
      }
    };
    try {
      for (let retry = 0; ; retry++) {
        try {
          await attempt();
          break;
        } catch (error) {
          // Safe only before the first chunk: a rejected parameter arrives with
          // the response headers, so nothing has been streamed to the caller yet.
          if (yielded) throw error;
          if (retry < 2 && withTemperature && isTemperatureRejected(error)) {
            noCustomTemperature.add(modelId);
            withTemperature = false;
            continue;
          }
          if (retry < 2 && withEffort && isReasoningEffortRejected(error)) {
            noReasoningEffort.add(modelId);
            withEffort = false;
            continue;
          }
          throw error;
        }
      }
      queue.close();
    } catch (error) {
      queue.fail(error);
    }
  };

  void run();
  return queue.iterable;
};

export default openAIPlugin;
