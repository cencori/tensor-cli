/**
 * Anthropic File Plugin
 *
 * Provider-specific file handling for Anthropic, mirroring the contract used by
 * the Groq file plugin (`src/tools/providers/groq/file-plugin.ts`) so the
 * orchestrator can treat every provider uniformly.
 *
 * Where Groq only supports inline (base64 / data-URL) attachments, Anthropic
 * additionally exposes the Files API. This plugin therefore supports both:
 *
 *   - Inline content blocks (base64 images, base64 PDFs, plain-text documents)
 *   - Native uploads via the Files API, referenced by `file_id`
 *
 * The plugin auto-selects the best path based on file size and the caller's
 * `preferNativeUpload` hint, and degrades gracefully when the Files API is
 * unavailable.
 *
 * @module tools/providers/anthropic/file-plugin
 */

import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";

/* ========================================================================== */
/* Shared provider contract                                                    */
/*                                                                            */
/* These types intentionally mirror the Groq plugin so both providers can be   */
/* registered against the same orchestrator registry.                          */
/* ========================================================================== */

/** Where the bytes for a file come from. */
export type FileSource =
  | { kind: "path"; path: string }
  | { kind: "buffer"; data: Uint8Array; filename?: string; mimeType?: string }
  | { kind: "base64"; data: string; filename?: string; mimeType?: string }
  | { kind: "url"; url: string; filename?: string; mimeType?: string };

/** Provider-agnostic description of a file to attach to a message. */
export interface FileInput {
  /** The underlying source of the file. */
  source: FileSource;
  /** Override the detected MIME type. */
  mimeType?: string;
  /** Override the detected filename. */
  filename?: string;
  /**
   * Force (`true`) or forbid (`false`) a native Files API upload.
   * When omitted the plugin decides based on file size.
   */
  preferNativeUpload?: boolean;
  /** Optional human-readable title (document blocks only). */
  title?: string;
  /** Optional context string (document blocks only). */
  context?: string;
}

/** A file that has been persisted on the provider side. */
export interface UploadedFile {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  createdAt: string;
  provider: string;
}

/** Anthropic image content block. */
export type AnthropicImageSource =
  | { type: "base64"; media_type: string; data: string }
  | { type: "url"; url: string };

export type AnthropicImageBlock = {
  type: "image";
  source: AnthropicImageSource;
};

/** Anthropic document content block. */
export type AnthropicDocumentSource =
  | { type: "base64"; media_type: string; data: string }
  | { type: "text"; media_type: "text/plain"; data: string }
  | { type: "file"; file_id: string };

export type AnthropicDocumentBlock = {
  type: "document";
  source: AnthropicDocumentSource;
  title?: string;
  context?: string;
};

/** Any content block this plugin can emit. */
export type AnthropicContentBlock = AnthropicImageBlock | AnthropicDocumentBlock;

/**
 * The contract every provider file plugin implements. Native-upload methods are
 * optional because not every provider exposes a Files API (e.g. Groq).
 */
export interface ProviderFilePlugin<TBlock = unknown> {
  readonly provider: string;
  readonly supportsNativeUpload: boolean;
  /** Convert a file into one or more provider-native content blocks. */
  toContentBlock(input: FileInput): Promise<TBlock>;
  /** Upload a file to the provider's Files API (if supported). */
  upload?(input: FileInput): Promise<UploadedFile>;
  /** Retrieve metadata for a previously uploaded file. */
  get?(id: string): Promise<UploadedFile>;
  /** List files previously uploaded by this API key. */
  list?(): Promise<UploadedFile[]>;
  /** Delete a previously uploaded file. */
  delete?(id: string): Promise<void>;
}

/** Minimal registry surface the orchestrator must expose. */
export interface FilePluginRegistry {
  register(plugin: ProviderFilePlugin<unknown>): void;
}

/* ========================================================================== */
/* Errors                                                                      */
/* ========================================================================== */

export class AnthropicFileError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(message: string, options: { code?: string; status?: number; cause?: unknown } = {}) {
    super(message);
    this.name = "AnthropicFileError";
    this.code = options.code ?? "anthropic_file_error";
    this.status = options.status;

    if (options.cause !== undefined) {
      Object.defineProperty(this, "cause", {
        value: options.cause,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }
  }
}

/* ========================================================================== */
/* Constants                                                                   */
/* ========================================================================== */

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_BETA_HEADER = "files-api-2025-04-14";

/** Above this size we prefer a native upload over inlining base64. */
const DEFAULT_MAX_INLINE_BYTES = 4 * 1024 * 1024;
/** Anthropic Files API per-file ceiling. */
const DEFAULT_MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

/** Anthropic inline image ceiling. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Anthropic inline PDF ceiling. */
const MAX_PDF_BYTES = 32 * 1024 * 1024;

const IMAGE_MIME_TYPES = new Set<string>(["image/jpeg", "image/png", "image/gif", "image/webp"]);

const TEXT_MIME_TYPES = new Set<string>([
  "application/json",
  "application/xml",
  "application/x-yaml",
  "application/yaml",
  "text/xml",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "text/html",
  "text/css",
  "text/javascript",
]);

const EXTENSION_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".text": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "application/json",
  ".yaml": "application/x-yaml",
  ".yml": "application/x-yaml",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".jsx": "text/plain",
  ".py": "text/plain",
  ".rb": "text/plain",
  ".go": "text/plain",
  ".rs": "text/plain",
  ".java": "text/plain",
  ".c": "text/plain",
  ".h": "text/plain",
  ".cpp": "text/plain",
  ".sh": "text/plain",
  ".sql": "text/plain",
};

/* ========================================================================== */
/* Internal types                                                              */
/* ========================================================================== */

type FetchResponse = Awaited<ReturnType<typeof fetch>>;

interface ResolvedFile {
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
  size: number;
}

interface AnthropicFileResponse {
  id: string;
  type?: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
}

interface MultipartFilePart {
  field: string;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

/* ========================================================================== */
/* Helpers                                                                     */
/* ========================================================================== */

function normalizeMime(mime: string): string {
  return (mime.split(";")[0] ?? "").trim().toLowerCase();
}

function isImageMime(mimeType: string): boolean {
  return IMAGE_MIME_TYPES.has(normalizeMime(mimeType));
}

function isPdfMime(mimeType: string): boolean {
  return normalizeMime(mimeType) === "application/pdf";
}

function isTextMime(mimeType: string): boolean {
  const mime = normalizeMime(mimeType);
  return mime.startsWith("text/") || TEXT_MIME_TYPES.has(mime);
}

/** Sniff common binary signatures so we do not rely on extensions alone. */
function sniffMimeType(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  ) {
    return "application/pdf";
  }
  return undefined;
}

function resolveMimeType(
  explicit: string | undefined,
  filename: string,
  bytes: Uint8Array,
): string {
  if (explicit) {
    const normalized = normalizeMime(explicit);
    if (normalized && normalized !== "application/octet-stream") {
      return normalized;
    }
  }

  const sniffed = sniffMimeType(bytes);
  if (sniffed) return sniffed;

  const ext = extname(filename).toLowerCase();
  return EXTENSION_MIME_MAP[ext] ?? "application/octet-stream";
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(data: string): Uint8Array {
  const clean = data.includes(",") ? data.slice(data.indexOf(",") + 1) : data;
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(clean, "base64"));
  }
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function filenameFromUrl(url: string): string {
  try {
    const name = basename(new URL(url).pathname);
    return name || "file";
  } catch {
    return "file";
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function randomBoundary(): string {
  const bytes = new Uint8Array(16);
  const cryptoObj = (
    globalThis as {
      crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array };
    }
  ).crypto;

  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Build a `multipart/form-data` body without depending on the global `FormData`
 * or `Blob` constructors, so the plugin works across Node and edge runtimes.
 */
function buildMultipartBody(
  fields: Record<string, string>,
  file: MultipartFilePart,
): { body: Uint8Array; contentType: string } {
  const boundary = `----anthropic-file-plugin-${randomBoundary()}`;
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];

  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      encoder.encode(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
          `${value}\r\n`,
      ),
    );
  }

  chunks.push(
    encoder.encode(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\n` +
        `Content-Type: ${file.mimeType}\r\n\r\n`,
    ),
  );
  chunks.push(file.bytes);
  chunks.push(encoder.encode(`\r\n--${boundary}--\r\n`));

  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function mapFileResponse(file: AnthropicFileResponse): UploadedFile {
  return {
    id: file.id,
    filename: file.filename,
    mimeType: file.mime_type,
    size: file.size_bytes,
    createdAt: file.created_at,
    provider: "anthropic",
  };
}

/* ========================================================================== */
/* Configuration                                                               */
/* ========================================================================== */

export interface AnthropicFilePluginConfig {
  /** Anthropic API key (`x-api-key`). */
  apiKey: string;
  /** Override the API base URL (defaults to `https://api.anthropic.com`). */
  baseUrl?: string;
  /** `anthropic-version` header value. */
  anthropicVersion?: string;
  /** `anthropic-beta` header value enabling the Files API. */
  betaHeader?: string;
  /** Injectable fetch implementation (useful for tests / proxies). */
  fetchImpl?: typeof fetch;
  /** Files larger than this are uploaded instead of inlined. */
  maxInlineBytes?: number;
  /** Hard ceiling for native uploads. */
  maxUploadBytes?: number;
}

/* ========================================================================== */
/* Plugin                                                                      */
/* ========================================================================== */

export class AnthropicFilePlugin implements ProviderFilePlugin<AnthropicContentBlock> {
  readonly provider = "anthropic";
  readonly supportsNativeUpload = true;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly anthropicVersion: string;
  private readonly betaHeader: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxInlineBytes: number;
  private readonly maxUploadBytes: number;

  constructor(config: AnthropicFilePluginConfig) {
    if (!config?.apiKey) {
      throw new AnthropicFileError("AnthropicFilePlugin requires an apiKey", {
        code: "missing_api_key",
      });
    }

    const fetchImpl = config.fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch;

    if (typeof fetchImpl !== "function") {
      throw new AnthropicFileError(
        "No fetch implementation available; pass `fetchImpl` in the plugin config",
        { code: "missing_fetch" },
      );
    }

    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.anthropicVersion = config.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.betaHeader = config.betaHeader ?? DEFAULT_BETA_HEADER;
    this.fetchImpl = fetchImpl;
    this.maxInlineBytes = config.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES;
    this.maxUploadBytes = config.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  }

  /** Whether this plugin can represent the given MIME type. */
  supports(mimeType: string): boolean {
    const mime = normalizeMime(mimeType);
    return isImageMime(mime) || isPdfMime(mime) || isTextMime(mime);
  }

  /**
   * Convert a file into an Anthropic content block.
   *
   * Images are always inlined (base64) or referenced by URL. Documents (PDF and
   * text) are inlined when small, and uploaded to the Files API when large or
   * when `preferNativeUpload` is set.
   */
  async toContentBlock(input: FileInput): Promise<AnthropicContentBlock> {
    // Fast path: remote images can be referenced by URL without downloading.
    if (input.source.kind === "url") {
      const hinted = input.mimeType ?? input.source.mimeType;
      if (hinted && isImageMime(hinted)) {
        return { type: "image", source: { type: "url", url: input.source.url } };
      }
    }

    const { bytes, mimeType, filename, size } = await this.resolveInput(input);

    if (isImageMime(mimeType)) {
      return this.buildImageBlock(input, bytes, mimeType, size);
    }

    if (isPdfMime(mimeType) || isTextMime(mimeType)) {
      return this.buildDocumentBlock(input, bytes, mimeType, filename, size);
    }

    throw new AnthropicFileError(
      `Unsupported MIME type "${mimeType}" for the Anthropic file plugin`,
      { code: "unsupported_mime_type" },
    );
  }

  /** Upload a file to the Anthropic Files API. */
  async upload(input: FileInput): Promise<UploadedFile> {
    const { bytes, mimeType, filename, size } = await this.resolveInput(input);

    if (size > this.maxUploadBytes) {
      throw new AnthropicFileError(
        `File "${filename}" is ${formatBytes(size)}, exceeding the ` +
          `${formatBytes(this.maxUploadBytes)} upload limit`,
        { code: "file_too_large" },
      );
    }

    const { body, contentType } = buildMultipartBody(
      {},
      { field: "file", filename, mimeType, bytes },
    );

    const res = await this.fetchImpl(`${this.baseUrl}/v1/files`, {
      method: "POST",
      headers: { ...this.authHeaders(), "content-type": contentType },
      body,
    });

    if (!res.ok) {
      throw await this.toError(res, "upload");
    }

    const json = (await res.json()) as AnthropicFileResponse;
    return mapFileResponse(json);
  }

  /** Retrieve metadata for a previously uploaded file. */
  async get(id: string): Promise<UploadedFile> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/files/${encodeURIComponent(id)}`, {
      method: "GET",
      headers: this.authHeaders(),
    });

    if (!res.ok) {
      throw await this.toError(res, "get");
    }

    return mapFileResponse((await res.json()) as AnthropicFileResponse);
  }

  /** List files previously uploaded by this API key. */
  async list(): Promise<UploadedFile[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/files`, {
      method: "GET",
      headers: this.authHeaders(),
    });

    if (!res.ok) {
      throw await this.toError(res, "list");
    }

    const json = (await res.json()) as { data?: AnthropicFileResponse[] };
    return (json.data ?? []).map(mapFileResponse);
  }

  /** Delete a previously uploaded file. Missing files are treated as deleted. */
  async delete(id: string): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/files/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: this.authHeaders(),
    });

    if (!res.ok && res.status !== 404) {
      throw await this.toError(res, "delete");
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Internals                                                              */
  /* ---------------------------------------------------------------------- */

  private async resolveInput(input: FileInput): Promise<ResolvedFile> {
    const { source } = input;

    switch (source.kind) {
      case "path": {
        let bytes: Uint8Array;
        try {
          bytes = await readFile(source.path);
        } catch (cause) {
          throw new AnthropicFileError(`Failed to read file at "${source.path}"`, {
            code: "read_failed",
            cause,
          });
        }
        const filename = input.filename ?? basename(source.path);
        const mimeType = resolveMimeType(input.mimeType, filename, bytes);
        return { bytes, mimeType, filename, size: bytes.byteLength };
      }

      case "buffer": {
        const bytes = source.data;
        const filename = input.filename ?? source.filename ?? "file";
        const mimeType = resolveMimeType(input.mimeType ?? source.mimeType, filename, bytes);
        return { bytes, mimeType, filename, size: bytes.byteLength };
      }

      case "base64": {
        const bytes = base64ToBytes(source.data);
        const filename = input.filename ?? source.filename ?? "file";
        const mimeType = resolveMimeType(input.mimeType ?? source.mimeType, filename, bytes);
        return { bytes, mimeType, filename, size: bytes.byteLength };
      }

      case "url": {
        let res: FetchResponse;
        try {
          res = await this.fetchImpl(source.url);
        } catch (cause) {
          throw new AnthropicFileError(`Failed to fetch file from "${source.url}"`, {
            code: "fetch_failed",
            cause,
          });
        }

        if (!res.ok) {
          throw new AnthropicFileError(
            `Failed to fetch file from "${source.url}" ` + `(${res.status} ${res.statusText})`,
            { code: "fetch_failed", status: res.status },
          );
        }

        const bytes = new Uint8Array(await res.arrayBuffer());
        const filename = input.filename ?? source.filename ?? filenameFromUrl(source.url);
        const headerMime = res.headers.get("content-type") ?? undefined;
        const mimeType = resolveMimeType(
          input.mimeType ?? source.mimeType ?? headerMime,
          filename,
          bytes,
        );
        return { bytes, mimeType, filename, size: bytes.byteLength };
      }

      default:
        throw new AnthropicFileError("Unsupported file source kind", {
          code: "unsupported_source",
        });
    }
  }

  private buildImageBlock(
    input: FileInput,
    bytes: Uint8Array,
    mimeType: string,
    size: number,
  ): AnthropicImageBlock {
    // Remote images can be referenced directly.
    if (input.source.kind === "url") {
      return { type: "image", source: { type: "url", url: input.source.url } };
    }

    if (size > MAX_IMAGE_BYTES) {
      throw new AnthropicFileError(
        `Image is ${formatBytes(size)}, exceeding Anthropic's ` +
          `${formatBytes(MAX_IMAGE_BYTES)} inline limit`,
        { code: "image_too_large" },
      );
    }

    return {
      type: "image",
      source: {
        type: "base64",
        media_type: mimeType,
        data: bytesToBase64(bytes),
      },
    };
  }

  private async buildDocumentBlock(
    input: FileInput,
    bytes: Uint8Array,
    mimeType: string,
    filename: string,
    size: number,
  ): Promise<AnthropicDocumentBlock> {
    const title = input.title ?? filename;
    const context = input.context;

    const shouldUpload =
      this.supportsNativeUpload &&
      input.preferNativeUpload !== false &&
      (input.preferNativeUpload === true || size > this.maxInlineBytes);

    if (shouldUpload) {
      const uploaded = await this.upload(input);
      return this.withDocumentMeta(
        { type: "document", source: { type: "file", file_id: uploaded.id } },
        title,
        context,
      );
    }

    if (isPdfMime(mimeType)) {
      if (size > MAX_PDF_BYTES) {
        throw new AnthropicFileError(
          `PDF "${filename}" is ${formatBytes(size)}, exceeding Anthropic's ` +
            `${formatBytes(MAX_PDF_BYTES)} inline limit`,
          { code: "pdf_too_large" },
        );
      }
      return this.withDocumentMeta(
        {
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: bytesToBase64(bytes),
          },
        },
        title,
        context,
      );
    }

    // Plain-text document.
    return this.withDocumentMeta(
      {
        type: "document",
        source: {
          type: "text",
          media_type: "text/plain",
          data: new TextDecoder().decode(bytes),
        },
      },
      title,
      context,
    );
  }

  private withDocumentMeta(
    block: AnthropicDocumentBlock,
    title?: string,
    context?: string,
  ): AnthropicDocumentBlock {
    if (title) block.title = title;
    if (context) block.context = context;
    return block;
  }

  private authHeaders(): Record<string, string> {
    return {
      "x-api-key": this.apiKey,
      "anthropic-version": this.anthropicVersion,
      "anthropic-beta": this.betaHeader,
    };
  }

  private async toError(res: FetchResponse, operation: string): Promise<AnthropicFileError> {
    let detail = "";
    try {
      const text = await res.text();
      if (text) {
        try {
          const parsed = JSON.parse(text) as { error?: { message?: string } };
          detail = parsed?.error?.message ?? text;
        } catch {
          detail = text;
        }
      }
    } catch {
      // Body already consumed or unreadable; fall back to the status line.
    }

    return new AnthropicFileError(
      `Anthropic file ${operation} failed ` +
        `(${res.status} ${res.statusText})${detail ? `: ${detail}` : ""}`,
      { status: res.status, code: `anthropic_file_${operation}_failed` },
    );
  }
}

/* ========================================================================== */
/* Factory + orchestrator integration                                          */
/* ========================================================================== */

/** Convenience factory mirroring the Groq plugin's `create*` helper. */
export function createAnthropicFilePlugin(config: AnthropicFilePluginConfig): AnthropicFilePlugin {
  return new AnthropicFilePlugin(config);
}

/**
 * Register the Anthropic file plugin with the orchestrator's plugin registry.
 *
 * The orchestrator can call this alongside `registerGroqFilePlugin(...)` so that
 * every provider exposes the same `toContentBlock` surface.
 */
export function registerAnthropicFilePlugin(
  registry: FilePluginRegistry,
  config: AnthropicFilePluginConfig,
): AnthropicFilePlugin {
  const plugin = new AnthropicFilePlugin(config);
  registry.register(plugin);
  return plugin;
}

export default AnthropicFilePlugin;
