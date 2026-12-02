/**
 * src/tools/providers/google/file-plugin.ts
 *
 * Google Gemini file plugin.
 *
 * Lets the tool handler route file inputs to Google the same way it routes them
 * to the OpenAI and Venice providers. Given a path on the user's disk (or raw
 * bytes), this plugin produces a `Content` part that can be dropped straight
 * into a `generateContent` request so the model can actually read and reason
 * about the file.
 *
 * Two transport strategies are used, mirroring what the Gemini API expects:
 *
 *   1. Inline data  - files at or below `inlineThresholdBytes` are base64 encoded
 *                     and sent as `inlineData`. No upload, no TTL, no polling.
 *   2. File API     - larger files are uploaded through the resumable upload
 *                     endpoint, polled until `state === "ACTIVE"`, then referenced
 *                     as `fileData` with the returned `fileUri`.
 *
 * Uploaded files live for 48 hours on Google's side, so successful uploads are
 * cached in-process (keyed by content hash + mime type) to avoid re-uploading
 * the same file on every turn.
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
export const GEMINI_UPLOAD_BASE = "https://generativelanguage.googleapis.com/upload/v1beta";

/** Gemini accepts inline payloads up to ~20MB of total request size. */
export const INLINE_MAX_BYTES = 20 * 1024 * 1024;

/** Hard ceiling enforced by the Gemini File API. */
export const FILE_API_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** Uploaded files are retained by Google for 48 hours. */
export const FILE_TTL_MS = 48 * 60 * 60 * 1000;

export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_POLL_TIMEOUT_MS = 5 * 60 * 1_000;
export const DEFAULT_MAX_RETRIES = 3;

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type GoogleFileState = "STATE_UNSPECIFIED" | "PROCESSING" | "ACTIVE" | "FAILED";

export interface GoogleFileResource {
  /** Resource name, e.g. `files/abc123`. */
  name: string;
  /** Fully qualified URI used inside `fileData.fileUri`. */
  uri: string;
  mimeType: string;
  displayName?: string;
  sizeBytes?: string;
  createTime?: string;
  updateTime?: string;
  expirationTime?: string;
  sha256Hash?: string;
  state?: GoogleFileState;
  source?: "SOURCE_UNSPECIFIED" | "UPLOADED" | "GENERATED" | "REGISTERED";
  error?: {
    code?: number;
    message?: string;
    details?: unknown[];
  };
}

export interface GoogleFileListResponse {
  files?: GoogleFileResource[];
  nextPageToken?: string;
}

/** Anything the handler can hand us: a disk path, raw bytes, or a string. */
export interface FileInput {
  /** Absolute or relative path on the user's disk. */
  path?: string;
  /** Raw content, used when `path` is not supplied. */
  data?: Uint8Array | ArrayBuffer | Buffer | string;
  /** Overrides MIME detection. */
  mimeType?: string;
  /** Human readable label shown in the Gemini console. */
  displayName?: string;
  /** Abort signal forwarded to every network call. */
  signal?: AbortSignal;
}

export interface ResolvedFileInput {
  data: Buffer;
  mimeType: string;
  displayName: string;
  sizeBytes: number;
  /** Present only when the input came from disk. */
  path?: string;
}

export type GoogleContentPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { fileData: { mimeType: string; fileUri: string; displayName?: string } };

/**
 * Structural contract shared by the OpenAI / Venice / Google file plugins so
 * the handler can treat them interchangeably.
 */
export interface FilePlugin {
  readonly name: string;
  readonly provider: string;
  supports(mimeType: string): boolean;
  supportsPath(path: string): boolean;
  toPart(input: FileInput): Promise<GoogleContentPart>;
  toParts(inputs: FileInput[]): Promise<GoogleContentPart[]>;
  upload(input: FileInput): Promise<GoogleFileResource>;
  delete(name: string): Promise<void>;
}

export interface GoogleFilePluginOptions {
  /** Gemini API key. Falls back to GOOGLE_API_KEY / GEMINI_API_KEY. */
  apiKey?: string;
  /** Injectable fetch, mainly for tests. */
  fetch?: typeof fetch;
  baseUrl?: string;
  uploadBaseUrl?: string;
  /** Files at or below this size are sent inline instead of uploaded. */
  inlineThresholdBytes?: number;
  /** Reject files larger than this. */
  maxFileBytes?: number;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  maxRetries?: number;
  /** Cache successful uploads for the lifetime of the process. */
  cache?: boolean;
  cacheTtlMs?: number;
  logger?: (message: string, meta?: Record<string, unknown>) => void;
}

interface CacheEntry {
  resource: GoogleFileResource;
  expiresAt: number;
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export class GoogleFileError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: string;
      details?: unknown;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "GoogleFileError";
    this.status = options.status;
    this.code = options.code;
    this.details = options.details;
  }
}

export class UnsupportedFileTypeError extends GoogleFileError {
  constructor(mimeType: string) {
    super(`Gemini does not accept files of type "${mimeType}".`, {
      code: "UNSUPPORTED_MIME_TYPE",
    });
    this.name = "UnsupportedFileTypeError";
  }
}

export class FileTooLargeError extends GoogleFileError {
  constructor(sizeBytes: number, maxBytes: number) {
    super(`File is ${formatBytes(sizeBytes)}, which exceeds the ${formatBytes(maxBytes)} limit.`, {
      code: "FILE_TOO_LARGE",
    });
    this.name = "FileTooLargeError";
  }
}

/* -------------------------------------------------------------------------- */
/* MIME handling                                                              */
/* -------------------------------------------------------------------------- */

/** MIME types the Gemini API documents as supported for file input. */
export const SUPPORTED_MIME_TYPES: ReadonlySet<string> = new Set([
  // Documents / text
  "application/pdf",
  "application/json",
  "application/xml",
  "text/xml",
  "text/plain",
  "text/markdown",
  "text/html",
  "text/css",
  "text/csv",
  "text/tab-separated-values",
  "text/rtf",
  "text/javascript",
  "application/x-javascript",
  "text/x-typescript",
  "application/x-typescript",
  "text/x-python",
  "application/x-python-code",
  "text/x-java",
  "text/x-c",
  "text/x-c++",
  "text/x-csharp",
  "text/x-go",
  "text/x-ruby",
  "text/x-php",
  "text/x-rust",
  "text/x-sh",
  "text/x-kotlin",
  "text/x-swift",
  "text/x-scala",
  "text/x-perl",
  "text/x-lua",
  "text/x-r",
  "text/x-dart",
  "text/x-vb",
  "text/x-pascal",
  "text/x-proto",
  "application/sql",
  // Images
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/heic",
  "image/heif",
  // Video
  "video/mp4",
  "video/mpeg",
  "video/mov",
  "video/avi",
  "video/x-flv",
  "video/mpg",
  "video/webm",
  "video/wmv",
  "video/3gpp",
  // Audio
  "audio/wav",
  "audio/mp3",
  "audio/aiff",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
]);

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  ".txt": "text/plain",
  ".text": "text/plain",
  ".log": "text/plain",
  ".ini": "text/plain",
  ".cfg": "text/plain",
  ".conf": "text/plain",
  ".env": "text/plain",
  ".toml": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".mdx": "text/markdown",
  ".html": "text/html",
  ".htm": "text/html",
  ".xhtml": "text/html",
  ".css": "text/css",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".rtf": "text/rtf",
  ".xml": "text/xml",
  ".json": "application/json",
  ".jsonl": "application/json",
  ".ndjson": "application/json",
  ".yaml": "text/plain",
  ".yml": "text/plain",
  ".js": "application/x-javascript",
  ".mjs": "application/x-javascript",
  ".cjs": "application/x-javascript",
  ".jsx": "application/x-javascript",
  ".ts": "text/x-typescript",
  ".tsx": "text/x-typescript",
  ".mts": "text/x-typescript",
  ".cts": "text/x-typescript",
  ".py": "text/x-python",
  ".pyi": "text/x-python",
  ".java": "text/x-java",
  ".c": "text/x-c",
  ".h": "text/x-c",
  ".cpp": "text/x-c++",
  ".cc": "text/x-c++",
  ".cxx": "text/x-c++",
  ".hpp": "text/x-c++",
  ".cs": "text/x-csharp",
  ".go": "text/x-go",
  ".rb": "text/x-ruby",
  ".php": "text/x-php",
  ".rs": "text/x-rust",
  ".sh": "text/x-sh",
  ".bash": "text/x-sh",
  ".zsh": "text/x-sh",
  ".kt": "text/x-kotlin",
  ".kts": "text/x-kotlin",
  ".swift": "text/x-swift",
  ".scala": "text/x-scala",
  ".pl": "text/x-perl",
  ".lua": "text/x-lua",
  ".r": "text/x-r",
  ".dart": "text/x-dart",
  ".vb": "text/x-vb",
  ".pas": "text/x-pascal",
  ".proto": "text/x-proto",
  ".sql": "application/sql",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".mp4": "video/mp4",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpg",
  ".mov": "video/mov",
  ".avi": "video/avi",
  ".flv": "video/x-flv",
  ".webm": "video/webm",
  ".wmv": "video/wmv",
  ".3gp": "video/3gpp",
  ".wav": "audio/wav",
  ".mp3": "audio/mp3",
  ".aiff": "audio/aiff",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
};

/** Extensions we treat as UTF-8 text when the MIME map has no entry. */
const TEXT_LIKE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".mdx",
  ".log",
  ".ini",
  ".cfg",
  ".conf",
  ".env",
  ".toml",
  ".yaml",
  ".yml",
  ".json",
  ".jsonl",
  ".ndjson",
  ".csv",
  ".tsv",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".py",
  ".pyi",
  ".java",
  ".c",
  ".h",
  ".cpp",
  ".cc",
  ".cxx",
  ".hpp",
  ".cs",
  ".go",
  ".rb",
  ".php",
  ".rs",
  ".sh",
  ".bash",
  ".zsh",
  ".kt",
  ".kts",
  ".swift",
  ".scala",
  ".pl",
  ".lua",
  ".r",
  ".dart",
  ".vb",
  ".pas",
  ".proto",
  ".sql",
  ".graphql",
  ".gql",
  ".diff",
  ".patch",
  ".gitignore",
  ".dockerfile",
  ".makefile",
]);

export function detectMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  const mapped = EXTENSION_MIME_MAP[ext];
  if (mapped) return mapped;

  const base = basename(filePath).toLowerCase();
  if (base === "dockerfile" || base === "makefile" || base === "rakefile") {
    return "text/plain";
  }
  if (base.startsWith(".env")) return "text/plain";

  if (TEXT_LIKE_EXTENSIONS.has(ext)) return "text/plain";
  return "application/octet-stream";
}

export function isSupportedMimeType(mimeType: string): boolean {
  const normalized = normalizeMimeType(mimeType);
  if (SUPPORTED_MIME_TYPES.has(normalized)) return true;
  // `text/*` and `application/*+json` style types are broadly accepted.
  if (normalized.startsWith("text/")) return true;
  if (normalized.endsWith("+json")) return true;
  if (normalized.endsWith("+xml")) return true;
  return false;
}

export function normalizeMimeType(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new GoogleFileError("Aborted", { code: "ABORTED" }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GoogleFileError("Aborted", { code: "ABORTED" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function backoffDelay(attempt: number): number {
  const base = Math.min(8_000, 500 * 2 ** attempt);
  return base + Math.floor(Math.random() * 250);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown size";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = value >= 10 || unit === 0 ? Math.round(value) : Number(value.toFixed(1));
  return `${rounded} ${units[unit]}`;
}

function toBuffer(data: Uint8Array | ArrayBuffer | Buffer | string): Buffer {
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new GoogleFileError("Unsupported file payload type.", {
    code: "INVALID_PAYLOAD",
  });
}

function hashContent(data: Buffer, mimeType: string): string {
  return createHash("sha256").update(mimeType).update("\u0000").update(data).digest("hex");
}

/* -------------------------------------------------------------------------- */
/* Plugin                                                                     */
/* -------------------------------------------------------------------------- */

export class GoogleFilePlugin implements FilePlugin {
  readonly name = "google";
  readonly provider = "google";

  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly uploadBaseUrl: string;
  private readonly inlineThresholdBytes: number;
  private readonly maxFileBytes: number;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly cacheEnabled: boolean;
  private readonly cacheTtlMs: number;
  private readonly logger: (message: string, meta?: Record<string, unknown>) => void;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(options: GoogleFilePluginOptions = {}) {
    const apiKey =
      options.apiKey ??
      process.env.GOOGLE_API_KEY ??
      process.env.GEMINI_API_KEY ??
      process.env.GOOGLE_GENERATIVE_AI_API_KEY ??
      "";

    if (!apiKey) {
      throw new GoogleFileError(
        "Missing Gemini API key. Pass `apiKey` or set GOOGLE_API_KEY / GEMINI_API_KEY.",
        { code: "MISSING_API_KEY" },
      );
    }

    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new GoogleFileError(
        "No fetch implementation available. Node 18+ or an explicit `fetch` option is required.",
        { code: "NO_FETCH" },
      );
    }

    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.baseUrl = (options.baseUrl ?? GEMINI_API_BASE).replace(/\/+$/, "");
    this.uploadBaseUrl = (options.uploadBaseUrl ?? GEMINI_UPLOAD_BASE).replace(/\/+$/, "");
    this.inlineThresholdBytes = options.inlineThresholdBytes ?? INLINE_MAX_BYTES;
    this.maxFileBytes = options.maxFileBytes ?? FILE_API_MAX_BYTES;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.cacheEnabled = options.cache ?? true;
    this.cacheTtlMs = options.cacheTtlMs ?? FILE_TTL_MS;
    this.logger = options.logger ?? (() => {});
  }

  /* ----------------------------- capability ------------------------------ */

  supports(mimeType: string): boolean {
    return isSupportedMimeType(mimeType);
  }

  supportsPath(filePath: string): boolean {
    return this.supports(detectMimeType(filePath));
  }

  /* ------------------------------ disk read ------------------------------ */

  /**
   * Read a file from the user's disk and resolve its MIME type / display name.
   * This is the entry point the handler uses when a tool call references a
   * local path.
   */
  async readFromDisk(
    filePath: string,
    overrides: { mimeType?: string; displayName?: string } = {},
  ): Promise<ResolvedFileInput> {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(filePath);
    } catch (cause) {
      throw new GoogleFileError(`Cannot access file at "${filePath}".`, {
        code: "FILE_NOT_FOUND",
        cause,
      });
    }

    if (!info.isFile()) {
      throw new GoogleFileError(`"${filePath}" is not a regular file.`, {
        code: "NOT_A_FILE",
      });
    }

    if (info.size > this.maxFileBytes) {
      throw new FileTooLargeError(info.size, this.maxFileBytes);
    }

    const data = await readFile(filePath);
    const mimeType = normalizeMimeType(overrides.mimeType ?? detectMimeType(filePath));

    if (!this.supports(mimeType)) {
      throw new UnsupportedFileTypeError(mimeType);
    }

    return {
      data,
      mimeType,
      displayName: overrides.displayName ?? basename(filePath),
      sizeBytes: data.byteLength,
      path: filePath,
    };
  }

  /* ------------------------------ resolving ------------------------------ */

  async resolveInput(input: FileInput): Promise<ResolvedFileInput> {
    if (input.path) {
      return this.readFromDisk(input.path, {
        mimeType: input.mimeType,
        displayName: input.displayName,
      });
    }

    if (input.data === undefined) {
      throw new GoogleFileError("File input requires either `path` or `data`.", {
        code: "INVALID_INPUT",
      });
    }

    const data = toBuffer(input.data);
    if (data.byteLength === 0) {
      throw new GoogleFileError("Refusing to send an empty file.", {
        code: "EMPTY_FILE",
      });
    }
    if (data.byteLength > this.maxFileBytes) {
      throw new FileTooLargeError(data.byteLength, this.maxFileBytes);
    }

    const mimeType = normalizeMimeType(input.mimeType ?? "text/plain");
    if (!this.supports(mimeType)) {
      throw new UnsupportedFileTypeError(mimeType);
    }

    return {
      data,
      mimeType,
      displayName: input.displayName ?? "upload",
      sizeBytes: data.byteLength,
    };
  }

  /* -------------------------------- parts -------------------------------- */

  /**
   * Convert a file into a Gemini content part. Small files go inline, larger
   * ones are uploaded and referenced by URI.
   */
  async toPart(input: FileInput): Promise<GoogleContentPart> {
    const resolved = await this.resolveInput(input);

    if (resolved.sizeBytes <= this.inlineThresholdBytes) {
      return {
        inlineData: {
          mimeType: resolved.mimeType,
          data: resolved.data.toString("base64"),
        },
      };
    }

    const resource = await this.uploadResolved(resolved, input.signal);
    return {
      fileData: {
        mimeType: resource.mimeType,
        fileUri: resource.uri,
        displayName: resource.displayName,
      },
    };
  }

  async toParts(inputs: FileInput[]): Promise<GoogleContentPart[]> {
    const parts: GoogleContentPart[] = [];
    for (const input of inputs) {
      parts.push(await this.toPart(input));
    }
    return parts;
  }

  /**
   * Convenience wrapper: read a path from disk and return a ready-to-send part.
   */
  async partFromPath(
    filePath: string,
    overrides: { mimeType?: string; displayName?: string; signal?: AbortSignal } = {},
  ): Promise<GoogleContentPart> {
    return this.toPart({
      path: filePath,
      mimeType: overrides.mimeType,
      displayName: overrides.displayName,
      signal: overrides.signal,
    });
  }

  /* ------------------------------- upload -------------------------------- */

  async upload(input: FileInput): Promise<GoogleFileResource> {
    const resolved = await this.resolveInput(input);
    return this.uploadResolved(resolved, input.signal);
  }

  private async uploadResolved(
    resolved: ResolvedFileInput,
    signal?: AbortSignal,
  ): Promise<GoogleFileResource> {
    const cacheKey = hashContent(resolved.data, resolved.mimeType);

    if (this.cacheEnabled) {
      const cached = this.cache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        this.logger("google-file: cache hit", { name: cached.resource.name });
        return cached.resource;
      }
      if (cached) this.cache.delete(cacheKey);
    }

    const uploadUrl = await this.startResumableUpload(resolved, signal);
    const resource = await this.finalizeUpload(uploadUrl, resolved, signal);
    const active = await this.waitUntilActive(resource.name, signal);

    if (this.cacheEnabled) {
      const expiresAt = active.expirationTime
        ? Date.parse(active.expirationTime)
        : Date.now() + this.cacheTtlMs;
      this.cache.set(cacheKey, {
        resource: active,
        expiresAt: Number.isFinite(expiresAt)
          ? Math.min(expiresAt, Date.now() + this.cacheTtlMs)
          : Date.now() + this.cacheTtlMs,
      });
    }

    return active;
  }

  private async startResumableUpload(
    resolved: ResolvedFileInput,
    signal?: AbortSignal,
  ): Promise<string> {
    const response = await this.request(
      `${this.uploadBaseUrl}/files`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Upload-Protocol": "resumable",
          "X-Goog-Upload-Command": "start",
          "X-Goog-Upload-Header-Content-Length": String(resolved.sizeBytes),
          "X-Goog-Upload-Header-Content-Type": resolved.mimeType,
        },
        body: JSON.stringify({
          file: { display_name: resolved.displayName },
        }),
        signal,
      },
      { retry: true },
    );

    if (!response.ok) {
      throw await this.toError(response, "Failed to start resumable upload.");
    }

    const uploadUrl = response.headers.get("x-goog-upload-url");
    if (!uploadUrl) {
      throw new GoogleFileError("Gemini did not return an upload URL for the resumable session.", {
        code: "MISSING_UPLOAD_URL",
        status: response.status,
      });
    }
    return uploadUrl;
  }

  private async finalizeUpload(
    uploadUrl: string,
    resolved: ResolvedFileInput,
    signal?: AbortSignal,
  ): Promise<GoogleFileResource> {
    const response = await this.request(
      uploadUrl,
      {
        method: "POST",
        headers: {
          "Content-Length": String(resolved.sizeBytes),
          "X-Goog-Upload-Offset": "0",
          "X-Goog-Upload-Command": "upload, finalize",
        },
        body: resolved.data,
        signal,
      },
      { retry: false },
    );

    if (!response.ok) {
      throw await this.toError(response, "Failed to upload file bytes to Gemini.");
    }

    const resource = (await response.json()) as GoogleFileResource;
    if (!resource?.name || !resource?.uri) {
      throw new GoogleFileError("Gemini returned a malformed file resource.", {
        code: "MALFORMED_RESOURCE",
        details: resource,
      });
    }

    this.logger("google-file: uploaded", {
      name: resource.name,
      size: resolved.sizeBytes,
      mimeType: resolved.mimeType,
    });

    return resource;
  }

  /* -------------------------------- state -------------------------------- */

  async get(name: string, signal?: AbortSignal): Promise<GoogleFileResource> {
    const response = await this.request(
      `${this.baseUrl}/${normalizeResourceName(name)}`,
      { method: "GET", signal },
      { retry: true },
    );

    if (!response.ok) {
      throw await this.toError(response, `Failed to fetch file "${name}".`);
    }

    return (await response.json()) as GoogleFileResource;
  }

  async waitUntilActive(name: string, signal?: AbortSignal): Promise<GoogleFileResource> {
    const deadline = Date.now() + this.pollTimeoutMs;
    let resource = await this.get(name, signal);

    while (resource.state === "PROCESSING" || resource.state === "STATE_UNSPECIFIED") {
      if (Date.now() >= deadline) {
        throw new GoogleFileError(`Timed out waiting for "${name}" to become ACTIVE.`, {
          code: "POLL_TIMEOUT",
        });
      }
      await sleep(this.pollIntervalMs, signal);
      resource = await this.get(name, signal);
    }

    if (resource.state === "FAILED") {
      throw new GoogleFileError(resource.error?.message ?? `Gemini failed to process "${name}".`, {
        code: "PROCESSING_FAILED",
        status: resource.error?.code,
        details: resource.error?.details,
      });
    }

    return resource;
  }

  async list(pageSize = 100, signal?: AbortSignal): Promise<GoogleFileResource[]> {
    const response = await this.request(
      `${this.baseUrl}/files?pageSize=${encodeURIComponent(String(pageSize))}`,
      { method: "GET", signal },
      { retry: true },
    );

    if (!response.ok) {
      throw await this.toError(response, "Failed to list Gemini files.");
    }

    const body = (await response.json()) as GoogleFileListResponse;
    return body.files ?? [];
  }

  async delete(name: string, signal?: AbortSignal): Promise<void> {
    const normalized = normalizeResourceName(name);
    const response = await this.request(
      `${this.baseUrl}/${normalized}`,
      { method: "DELETE", signal },
      { retry: true },
    );

    if (!response.ok && response.status !== 404) {
      throw await this.toError(response, `Failed to delete file "${name}".`);
    }

    for (const [key, entry] of this.cache) {
      if (entry.resource.name === normalized) this.cache.delete(key);
    }
  }

  clearCache(): void {
    this.cache.clear();
  }

  /* ------------------------------- plumbing ------------------------------ */

  private async request(
    url: string,
    init: RequestInit,
    options: { retry: boolean },
    attempt = 0,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (!headers.has("x-goog-api-key")) {
      headers.set("x-goog-api-key", this.apiKey);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, headers });
    } catch (cause) {
      if (options.retry && attempt < this.maxRetries) {
        await sleep(backoffDelay(attempt), init.signal ?? undefined);
        return this.request(url, init, options, attempt + 1);
      }
      throw new GoogleFileError("Network error while talking to Gemini.", {
        code: "NETWORK_ERROR",
        cause,
      });
    }

    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && options.retry && attempt < this.maxRetries) {
      await sleep(backoffDelay(attempt), init.signal ?? undefined);
      return this.request(url, init, options, attempt + 1);
    }

    return response;
  }

  private async toError(response: Response, fallback: string): Promise<GoogleFileError> {
    let message = fallback;
    let code: string | undefined;
    let details: unknown;

    try {
      const body = (await response.json()) as {
        error?: { message?: string; status?: string; details?: unknown };
      };
      if (body?.error?.message) message = body.error.message;
      if (body?.error?.status) code = body.error.status;
      if (body?.error?.details) details = body.error.details;
    } catch {
      // Response body was not JSON; keep the fallback message.
    }

    return new GoogleFileError(message, {
      status: response.status,
      code,
      details,
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers / factories                                                        */
/* -------------------------------------------------------------------------- */

function normalizeResourceName(name: string): string {
  return name.startsWith("files/") ? name : `files/${name}`;
}

export function createGoogleFilePlugin(options: GoogleFilePluginOptions = {}): GoogleFilePlugin {
  return new GoogleFilePlugin(options);
}

let sharedPlugin: GoogleFilePlugin | undefined;

/**
 * Lazily constructed singleton so the handler can route files to Google without
 * threading configuration through every call site.
 */
export function getGoogleFilePlugin(options: GoogleFilePluginOptions = {}): GoogleFilePlugin {
  if (!sharedPlugin) {
    sharedPlugin = new GoogleFilePlugin(options);
  }
  return sharedPlugin;
}

export function resetGoogleFilePlugin(): void {
  sharedPlugin?.clearCache();
  sharedPlugin = undefined;
}

export default GoogleFilePlugin;
