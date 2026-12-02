/**
 * src/tools/providers/groq/file-plugin.ts
 *
 * Self-contained Groq FilePlugin implementation for the provider registry.
 *
 * Contract:
 *   id       -> stable plugin identifier
 *   provider -> "groq"
 *   models   -> model ids this plugin can route to
 *   kinds    -> file kinds this plugin understands
 *   supports -> cheap predicate used by the orchestrator for routing
 *   handle   -> reads the file, routes it through the correct Groq endpoint
 *               for the selected model, and returns a normalized PluginResponse
 *
 * The orchestrator only needs to:
 *   1. resolve a plugin via registry.getForFile(filePath, model)
 *   2. await plugin.handle({ filePath, model, prompt })
 *   3. read response.content / response.error
 *
 * No cross-plugin imports. Node builtins, global fetch/FormData/Blob, and the
 * shared transport helper in `../retry`.
 */

import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { withJitteredRetry } from "../retry";

/* -------------------------------------------------------------------------- */
/* Contract types                                                             */
/* -------------------------------------------------------------------------- */

export type FileKind = "text" | "code" | "json" | "markdown" | "csv" | "image" | "audio" | "binary";

export interface FilePluginInput {
  /** Absolute or relative path to the file to process. */
  filePath: string;
  /** Optional model override. Falls back to the plugin default. */
  model?: string;
  /** Optional instruction prepended to the file payload. */
  prompt?: string;
  /** Optional explicit kind override (skips extension sniffing). */
  kind?: FileKind;
  /** Provider-specific escape hatch. */
  options?: Record<string, unknown>;
}

export interface PluginUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  durationMs?: number;
}

export interface PluginError {
  code: string;
  message: string;
  status?: number;
}

export interface PluginResponse {
  ok: boolean;
  provider: string;
  model: string;
  kind: FileKind;
  /** Model output (or transcript for audio). Empty string on failure. */
  content: string;
  /** Untouched provider payload, useful for debugging / streaming. */
  raw?: unknown;
  usage?: PluginUsage;
  error?: PluginError;
  meta?: Record<string, unknown>;
}

export interface FilePlugin {
  readonly id: string;
  readonly provider: string;
  readonly models: readonly string[];
  readonly kinds: readonly FileKind[];
  supports(input: FilePluginInput | string): boolean;
  handle(input: FilePluginInput | string): Promise<PluginResponse>;
}

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

const PROVIDER = "groq";

const DEFAULT_BASE_URL = "https://api.groq.com/openai/v1";

/** Chat / vision capable models. */
const CHAT_MODELS = [
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant",
  "llama3-70b-8192",
  "llama3-8b-8192",
  "meta-llama/llama-4-scout-17b-16e-instruct",
  "meta-llama/llama-4-maverick-17b-128e-instruct",
  "gemma2-9b-it",
  "mixtral-8x7b-32768",
  "qwen/qwen3-32b",
  "deepseek-r1-distill-llama-70b",
] as const;

/** Models that accept image_url content parts. */
const VISION_MODELS = [
  "meta-llama/llama-4-scout-17b-16e-instruct",
  "meta-llama/llama-4-maverick-17b-128e-instruct",
] as const;

/** Models that accept audio input via the transcriptions endpoint. */
const AUDIO_MODELS = [
  "whisper-large-v3",
  "whisper-large-v3-turbo",
  "distil-whisper-large-v3-en",
] as const;

const ALL_MODELS: string[] = [...CHAT_MODELS, ...VISION_MODELS, ...AUDIO_MODELS].filter(
  (m, i, arr) => arr.indexOf(m) === i,
);

const DEFAULT_CHAT_MODEL = "llama-3.3-70b-versatile";
const DEFAULT_VISION_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct";
const DEFAULT_AUDIO_MODEL = "whisper-large-v3";

const SUPPORTED_KINDS: FileKind[] = ["text", "code", "json", "markdown", "csv", "image", "audio"];

/** Hard ceiling for inlining a file into a chat prompt. */
const MAX_INLINE_BYTES = 4 * 1024 * 1024; // 4 MiB
/** Hard ceiling for audio uploads. */
const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MiB
/** Request timeout. */
const REQUEST_TIMEOUT_MS = 120_000;

const DEFAULT_PROMPT =
  "You are given the contents of a file. Read it carefully and return a " +
  "precise, structured understanding of it: what it is, what it contains, " +
  "and anything notable. If it is code, explain its purpose and key logic. " +
  "If it is data, summarize its schema and contents.";

/* -------------------------------------------------------------------------- */
/* Extension / mime tables                                                    */
/* -------------------------------------------------------------------------- */

const EXT_KIND: Record<string, FileKind> = {
  ".txt": "text",
  ".log": "text",
  ".ini": "text",
  ".env": "text",
  ".cfg": "text",
  ".conf": "text",
  ".md": "markdown",
  ".mdx": "markdown",
  ".markdown": "markdown",
  ".json": "json",
  ".jsonl": "json",
  ".ndjson": "json",
  ".csv": "csv",
  ".tsv": "csv",
  ".ts": "code",
  ".tsx": "code",
  ".js": "code",
  ".jsx": "code",
  ".mjs": "code",
  ".cjs": "code",
  ".py": "code",
  ".rb": "code",
  ".go": "code",
  ".rs": "code",
  ".java": "code",
  ".kt": "code",
  ".swift": "code",
  ".c": "code",
  ".h": "code",
  ".cpp": "code",
  ".hpp": "code",
  ".cs": "code",
  ".php": "code",
  ".sh": "code",
  ".bash": "code",
  ".zsh": "code",
  ".sql": "code",
  ".yaml": "code",
  ".yml": "code",
  ".toml": "code",
  ".xml": "code",
  ".html": "code",
  ".css": "code",
  ".scss": "code",
  ".vue": "code",
  ".svelte": "code",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".gif": "image",
  ".webp": "image",
  ".bmp": "image",
  ".tiff": "image",
  ".tif": "image",
  ".heic": "image",
  ".mp3": "audio",
  ".wav": "audio",
  ".m4a": "audio",
  ".flac": "audio",
  ".ogg": "audio",
  ".opus": "audio",
  ".webm": "audio",
  ".mp4": "audio",
  ".mpeg": "audio",
  ".mpga": "audio",
};

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
  ".heic": "image/heic",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".webm": "audio/webm",
  ".mp4": "audio/mp4",
  ".mpeg": "audio/mpeg",
  ".mpga": "audio/mpeg",
};

const _TEXTUAL_KINDS: ReadonlySet<FileKind> = new Set<FileKind>([
  "text",
  "code",
  "json",
  "markdown",
  "csv",
]);

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function normalizeInput(input: FilePluginInput | string): FilePluginInput {
  return typeof input === "string" ? { filePath: input } : input;
}

function detectKind(filePath: string): FileKind {
  const ext = extname(filePath).toLowerCase();
  return EXT_KIND[ext] ?? "binary";
}

function mimeFor(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function isVisionModel(model: string): boolean {
  return (VISION_MODELS as readonly string[]).includes(model);
}

function isAudioModel(model: string): boolean {
  return (AUDIO_MODELS as readonly string[]).includes(model);
}

function resolveModel(requested: string | undefined, kind: FileKind): string {
  if (requested && ALL_MODELS.includes(requested)) return requested;

  if (kind === "audio") return DEFAULT_AUDIO_MODEL;
  if (kind === "image") return DEFAULT_VISION_MODEL;
  return DEFAULT_CHAT_MODEL;
}

function apiKey(): string {
  const key = process.env.GROQ_API_KEY ?? process.env.GROQ_KEY ?? process.env.GROQ_API_TOKEN ?? "";
  if (!key) {
    throw Object.assign(new Error("GROQ_API_KEY is not set"), {
      code: "missing_api_key",
    });
  }
  return key;
}

function baseUrl(): string {
  const raw = process.env.GROQ_BASE_URL ?? DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, "");
}

function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}

function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n\n[... file truncated ...]`,
    truncated: true,
  };
}

async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function errorResponse(
  model: string,
  kind: FileKind,
  code: string,
  message: string,
  status?: number,
  meta?: Record<string, unknown>,
): PluginResponse {
  return {
    ok: false,
    provider: PROVIDER,
    model,
    kind,
    content: "",
    error: { code, message, status },
    meta,
  };
}

/* -------------------------------------------------------------------------- */
/* Provider calls                                                             */
/* -------------------------------------------------------------------------- */

interface ChatResult {
  content: string;
  raw: unknown;
  usage?: PluginUsage;
}

async function callChat(
  model: string,
  messages: unknown[],
  options: Record<string, unknown> = {},
): Promise<ChatResult> {
  const started = Date.now();
  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: typeof options.temperature === "number" ? options.temperature : 0.2,
    max_tokens: typeof options.maxTokens === "number" ? options.maxTokens : 4096,
  };
  if (typeof options.topP === "number") body.top_p = options.topP;
  if (options.jsonMode === true) body.response_format = { type: "json_object" };

  const res = await withJitteredRetry(
    async () => {
      const response = await withTimeout(
        (signal) =>
          fetch(`${baseUrl()}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey()}`,
            },
            body: JSON.stringify(body),
            signal,
          }),
        REQUEST_TIMEOUT_MS,
      );
      if (response.ok) return response;

      const errorText = await response.text();
      let errorParsed: any;
      try {
        errorParsed = errorText ? JSON.parse(errorText) : undefined;
      } catch {
        errorParsed = undefined;
      }
      const message =
        errorParsed?.error?.message ?? errorText ?? `Groq request failed (${response.status})`;
      throw Object.assign(new Error(message), {
        code: "groq_http_error",
        status: response.status,
      });
    },
    { baseDelayMs: 400 },
  );

  const text = await res.text();
  let parsed: any;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  const content: string = parsed?.choices?.[0]?.message?.content ?? "";
  const usage: PluginUsage | undefined = parsed?.usage
    ? {
        promptTokens: parsed.usage.prompt_tokens,
        completionTokens: parsed.usage.completion_tokens,
        totalTokens: parsed.usage.total_tokens,
        durationMs: Date.now() - started,
      }
    : { durationMs: Date.now() - started };

  return { content, raw: parsed, usage };
}

async function callTranscription(
  model: string,
  filePath: string,
  buf: Buffer,
  options: Record<string, unknown> = {},
): Promise<ChatResult> {
  const started = Date.now();
  const form = new FormData();
  const mime = mimeFor(filePath);
  const blob = new Blob([new Uint8Array(buf)], { type: mime });
  form.append("file", blob, basename(filePath));
  form.append("model", model);
  form.append("response_format", "json");
  if (typeof options.language === "string") form.append("language", options.language);
  if (typeof options.prompt === "string") form.append("prompt", options.prompt);
  if (typeof options.temperature === "number") {
    form.append("temperature", String(options.temperature));
  }

  const res = await withJitteredRetry(
    async () => {
      const response = await withTimeout(
        (signal) =>
          fetch(`${baseUrl()}/audio/transcriptions`, {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey()}` },
            body: form,
            signal,
          }),
        REQUEST_TIMEOUT_MS,
      );
      if (response.ok) return response;

      const errorText = await response.text();
      let errorParsed: any;
      try {
        errorParsed = errorText ? JSON.parse(errorText) : undefined;
      } catch {
        errorParsed = undefined;
      }
      const message =
        errorParsed?.error?.message ??
        errorText ??
        `Groq transcription failed (${response.status})`;
      throw Object.assign(new Error(message), {
        code: "groq_http_error",
        status: response.status,
      });
    },
    { baseDelayMs: 400 },
  );

  const text = await res.text();
  let parsed: any;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  const content: string = parsed?.text ?? "";
  return {
    content,
    raw: parsed,
    usage: { durationMs: Date.now() - started },
  };
}

/* -------------------------------------------------------------------------- */
/* Plugin                                                                     */
/* -------------------------------------------------------------------------- */

const groqFilePlugin: FilePlugin = {
  id: "groq.file",
  provider: PROVIDER,
  models: ALL_MODELS,
  kinds: SUPPORTED_KINDS,

  supports(input: FilePluginInput | string): boolean {
    const { filePath, kind, model } = normalizeInput(input);
    if (!filePath || typeof filePath !== "string") return false;

    const resolvedKind = kind ?? detectKind(filePath);
    if (!SUPPORTED_KINDS.includes(resolvedKind)) return false;

    if (model) {
      if (!ALL_MODELS.includes(model)) return false;
      if (resolvedKind === "image" && !isVisionModel(model)) return false;
      if (resolvedKind === "audio" && !isAudioModel(model)) return false;
    }

    return true;
  },

  async handle(input: FilePluginInput | string): Promise<PluginResponse> {
    const {
      filePath,
      model: requestedModel,
      prompt,
      kind: kindOverride,
      options = {},
    } = normalizeInput(input);

    const kind = kindOverride ?? detectKind(filePath);
    const model = resolveModel(requestedModel, kind);

    if (!filePath) {
      return errorResponse(model, kind, "invalid_input", "filePath is required");
    }

    if (!SUPPORTED_KINDS.includes(kind)) {
      return errorResponse(
        model,
        kind,
        "unsupported_kind",
        `Groq plugin does not support kind "${kind}"`,
        undefined,
        { filePath },
      );
    }

    if (kind === "image" && !isVisionModel(model)) {
      return errorResponse(
        model,
        kind,
        "unsupported_model",
        `Model "${model}" does not accept image input`,
        undefined,
        { filePath },
      );
    }

    if (kind === "audio" && !isAudioModel(model)) {
      return errorResponse(
        model,
        kind,
        "unsupported_model",
        `Model "${model}" does not accept audio input`,
        undefined,
        { filePath },
      );
    }

    /* ---------------------------- read the file --------------------------- */

    let buf: Buffer;
    let size: number;
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        return errorResponse(model, kind, "not_a_file", `${filePath} is not a file`);
      }
      size = info.size;
      buf = await readFile(filePath);
    } catch (err: any) {
      return errorResponse(
        model,
        kind,
        err?.code === "ENOENT" ? "file_not_found" : "file_read_error",
        err?.message ?? `Failed to read ${filePath}`,
        undefined,
        { filePath },
      );
    }

    const meta: Record<string, unknown> = {
      filePath,
      fileName: basename(filePath),
      bytes: size,
    };

    /* ------------------------------- audio -------------------------------- */

    if (kind === "audio") {
      if (size > MAX_AUDIO_BYTES) {
        return errorResponse(
          model,
          kind,
          "file_too_large",
          `Audio file exceeds ${MAX_AUDIO_BYTES} bytes`,
          undefined,
          meta,
        );
      }
      try {
        const result = await callTranscription(model, filePath, buf, {
          ...options,
          prompt:
            typeof options.transcriptionPrompt === "string"
              ? options.transcriptionPrompt
              : undefined,
        });
        return {
          ok: true,
          provider: PROVIDER,
          model,
          kind,
          content: result.content,
          raw: result.raw,
          usage: result.usage,
          meta,
        };
      } catch (err: any) {
        return errorResponse(
          model,
          kind,
          err?.code ?? "groq_error",
          err?.message ?? "Transcription failed",
          err?.status,
          meta,
        );
      }
    }

    /* ------------------------------- image -------------------------------- */

    if (kind === "image") {
      if (size > MAX_INLINE_BYTES) {
        return errorResponse(
          model,
          kind,
          "file_too_large",
          `Image exceeds ${MAX_INLINE_BYTES} bytes`,
          undefined,
          meta,
        );
      }
      const dataUri = `data:${mimeFor(filePath)};base64,${buf.toString("base64")}`;
      const instruction = prompt?.trim() || DEFAULT_PROMPT;
      const messages = [
        {
          role: "user",
          content: [
            { type: "text", text: instruction },
            { type: "image_url", image_url: { url: dataUri } },
          ],
        },
      ];
      try {
        const result = await callChat(model, messages, options);
        return {
          ok: true,
          provider: PROVIDER,
          model,
          kind,
          content: result.content,
          raw: result.raw,
          usage: result.usage,
          meta,
        };
      } catch (err: any) {
        return errorResponse(
          model,
          kind,
          err?.code ?? "groq_error",
          err?.message ?? "Vision request failed",
          err?.status,
          meta,
        );
      }
    }

    /* --------------------------- text-ish files --------------------------- */

    if (size > MAX_INLINE_BYTES) {
      return errorResponse(
        model,
        kind,
        "file_too_large",
        `File exceeds ${MAX_INLINE_BYTES} bytes for inline processing`,
        undefined,
        meta,
      );
    }

    if (looksBinary(buf)) {
      return errorResponse(
        model,
        kind,
        "binary_content",
        "File appears to be binary and cannot be inlined as text",
        undefined,
        meta,
      );
    }

    const rawText = buf.toString("utf8");
    const { text: fileText, truncated } = truncate(rawText, 200_000);
    meta.truncated = truncated;
    meta.chars = rawText.length;

    const instruction = prompt?.trim() || DEFAULT_PROMPT;
    const language = extname(filePath).replace(/^\./, "") || "text";

    const messages = [
      {
        role: "system",
        content:
          "You are a file understanding engine. You read a file and return a " +
          "clear, accurate analysis. Never invent content that is not present.",
      },
      {
        role: "user",
        content:
          `${instruction}\n\n` +
          `File: ${basename(filePath)}\n` +
          `Kind: ${kind}\n` +
          `Format: ${language}\n` +
          `Bytes: ${size}\n\n` +
          "----- BEGIN FILE -----\n" +
          fileText +
          "\n----- END FILE -----",
      },
    ];

    try {
      const result = await callChat(model, messages, options);
      return {
        ok: true,
        provider: PROVIDER,
        model,
        kind,
        content: result.content,
        raw: result.raw,
        usage: result.usage,
        meta,
      };
    } catch (err: any) {
      return errorResponse(
        model,
        kind,
        err?.code ?? "groq_error",
        err?.message ?? "Groq request failed",
        err?.status,
        meta,
      );
    }
  },
};

/* -------------------------------------------------------------------------- */
/* Exports                                                                    */
/* -------------------------------------------------------------------------- */

export const plugin = groqFilePlugin;
export const id = groqFilePlugin.id;
export const provider = groqFilePlugin.provider;
export const models = groqFilePlugin.models;
export const kinds = groqFilePlugin.kinds;
export const supports = groqFilePlugin.supports.bind(groqFilePlugin);
export const handle = groqFilePlugin.handle.bind(groqFilePlugin);

export default groqFilePlugin;
