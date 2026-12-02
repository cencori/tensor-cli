import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

/* -------------------------------------------------------------------------- */
/*                                   Types                                    */
/* -------------------------------------------------------------------------- */

/** Anything we can turn into a readable file payload. */
export type FileSource =
  | string
  | URL
  | Buffer
  | Uint8Array
  | ArrayBuffer
  | Blob
  | Readable
  | NodeJS.ReadableStream;

/** Normalized representation of a file handed to a provider plugin. */
export interface FilePayload {
  /** Base name of the file, e.g. `report.pdf`. */
  name: string;
  /** Absolute path when the source came from disk. */
  path?: string;
  /** Detected (or forced) MIME type. */
  mimeType: string;
  /** Lowercase extension including the dot, e.g. `.pdf`. */
  extension: string;
  /** Size in bytes. */
  size: number;
  /** Full binary contents. */
  buffer: Buffer;
  /** Decoded UTF-8 text when the file is text-like. */
  text?: string;
  /** Free-form metadata (source, encoding, timestamps, ...). */
  metadata: Record<string, unknown>;
}

/** Context passed alongside every provider invocation. */
export interface ProviderContext {
  /** Abort signal for cancellation. */
  signal?: AbortSignal;
  /** Hard cap on bytes read from disk / streams. */
  maxBytes?: number;
  /** Encoding used when decoding text-like files. */
  encoding?: BufferEncoding;
  /** Arbitrary provider-specific options. */
  options?: Record<string, unknown>;
}

/** Result returned by a provider after it has processed a file. */
export interface ProviderResult<T = unknown> {
  /** Name of the provider that produced the result. */
  provider: string;
  /** File name the result belongs to. */
  file: string;
  /** MIME type of the processed file. */
  mimeType: string;
  /** Provider-specific parsed content. */
  content: T;
  /** Optional raw string representation (e.g. extracted text). */
  raw?: string;
  /** Optional extra metadata. */
  metadata?: Record<string, unknown>;
  /** Populated instead of throwing when `throwOnError` is false. */
  error?: string;
}

/** Contract every provider plugin must satisfy. */
export interface ProviderPlugin<T = unknown> {
  /** Unique provider identifier, e.g. `openai`. */
  name: string;
  /** Higher priority wins when multiple providers support a file. */
  priority?: number;
  /** MIME types / extensions this provider claims. */
  supportedMimeTypes?: string[];
  supportedExtensions?: string[];
  /** Return true when this provider can handle the given file. */
  supports(file: FilePayload): boolean | Promise<boolean>;
  /** Read / understand the file and return a result. */
  handle(file: FilePayload, ctx: ProviderContext): Promise<ProviderResult<T>>;
}

/** Options for the top-level handler entry points. */
export interface HandleOptions extends ProviderContext {
  /** Force a specific MIME type instead of detecting it. */
  mimeType?: string;
  /** Force a specific provider by name. */
  provider?: string;
  /** Route through every supporting provider instead of just the best one. */
  all?: boolean;
  /** When true (default) provider errors are thrown, otherwise captured. */
  throwOnError?: boolean;
}

/* -------------------------------------------------------------------------- */
/*                                   Errors                                   */
/* -------------------------------------------------------------------------- */

export class FileHandlerError extends Error {
  readonly code: string;
  readonly file?: string;

  constructor(message: string, code = "FILE_HANDLER_ERROR", file?: string) {
    super(message);
    this.name = "FileHandlerError";
    this.code = code;
    this.file = file;
  }
}

/* -------------------------------------------------------------------------- */
/*                              MIME detection                                */
/* -------------------------------------------------------------------------- */

const EXTENSION_MIME_MAP: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".ndjson": "application/x-ndjson",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".jsx": "text/jsx",
  ".ts": "text/typescript",
  ".tsx": "text/tsx",
  ".py": "text/x-python",
  ".rb": "text/x-ruby",
  ".go": "text/x-go",
  ".rs": "text/x-rust",
  ".java": "text/x-java",
  ".c": "text/x-c",
  ".h": "text/x-c",
  ".cpp": "text/x-c++",
  ".hpp": "text/x-c++",
  ".cs": "text/x-csharp",
  ".php": "text/x-php",
  ".sh": "text/x-shellscript",
  ".bash": "text/x-shellscript",
  ".zsh": "text/x-shellscript",
  ".sql": "text/x-sql",
  ".toml": "application/toml",
  ".ini": "text/plain",
  ".env": "text/plain",
  ".log": "text/plain",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".epub": "application/epub+zip",
  ".rtf": "application/rtf",
};

const TEXT_LIKE_MIME_PREFIXES = ["text/"];
const TEXT_LIKE_MIME_EXACT = new Set([
  "application/json",
  "application/x-ndjson",
  "application/xml",
  "application/yaml",
  "application/toml",
  "application/javascript",
  "application/x-javascript",
  "application/sql",
  "image/svg+xml",
]);

/** Detect a MIME type from a file name / extension. */
export function detectMimeType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return EXTENSION_MIME_MAP[ext] ?? "application/octet-stream";
}

/** True when the MIME type should be decoded to a UTF-8 string. */
export function isTextLike(mimeType: string): boolean {
  if (TEXT_LIKE_MIME_EXACT.has(mimeType)) return true;
  return TEXT_LIKE_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix));
}

/* -------------------------------------------------------------------------- */
/*                              Stream helpers                                */
/* -------------------------------------------------------------------------- */

async function streamToBuffer(
  stream: NodeJS.ReadableStream | Readable,
  maxBytes?: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;

  const readable =
    stream instanceof Readable ? stream : Readable.from(stream as AsyncIterable<unknown>);

  for await (const chunk of readable) {
    if (signal?.aborted) {
      throw new FileHandlerError("File read aborted", "ABORTED");
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBufferLike);
    total += buf.byteLength;
    if (maxBytes !== undefined && total > maxBytes) {
      throw new FileHandlerError(
        `File exceeds maximum allowed size of ${maxBytes} bytes`,
        "FILE_TOO_LARGE",
      );
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks, total);
}

async function readFromDisk(
  filePath: string,
  maxBytes?: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const stat = await fs.stat(filePath).catch(() => null);
  if (!stat) {
    throw new FileHandlerError(`File not found: ${filePath}`, "FILE_NOT_FOUND", filePath);
  }
  if (!stat.isFile()) {
    throw new FileHandlerError(`Not a regular file: ${filePath}`, "NOT_A_FILE", filePath);
  }
  if (maxBytes !== undefined && stat.size > maxBytes) {
    throw new FileHandlerError(
      `File exceeds maximum allowed size of ${maxBytes} bytes`,
      "FILE_TOO_LARGE",
      filePath,
    );
  }
  if (signal?.aborted) {
    throw new FileHandlerError("File read aborted", "ABORTED", filePath);
  }

  const stream = createReadStream(filePath);
  return streamToBuffer(stream, maxBytes, signal);
}

/* -------------------------------------------------------------------------- */
/*                                FileHandler                                 */
/* -------------------------------------------------------------------------- */

export interface FileHandlerOptions {
  /** Providers registered at construction time. */
  providers?: ProviderPlugin[];
  /** Default byte cap applied to every read. */
  maxBytes?: number;
  /** Default encoding for text decoding. */
  encoding?: BufferEncoding;
  /** Directory scanned by `loadProvidersFromDirectory`. */
  providersDir?: string;
}

export class FileHandler {
  private readonly providers = new Map<string, ProviderPlugin>();
  private readonly maxBytes?: number;
  private readonly encoding: BufferEncoding;
  private providersDir?: string;

  constructor(options: FileHandlerOptions = {}) {
    this.maxBytes = options.maxBytes;
    this.encoding = options.encoding ?? "utf8";
    this.providersDir = options.providersDir;
    for (const provider of options.providers ?? []) {
      this.register(provider);
    }
  }

  /* ----------------------------- registration ----------------------------- */

  /** Register (or replace) a provider plugin. */
  register(provider: ProviderPlugin): this {
    if (!provider?.name) {
      throw new FileHandlerError("Provider must expose a non-empty `name`", "INVALID_PROVIDER");
    }
    if (typeof provider.supports !== "function" || typeof provider.handle !== "function") {
      throw new FileHandlerError(
        `Provider "${provider.name}" must implement supports() and handle()`,
        "INVALID_PROVIDER",
      );
    }
    this.providers.set(provider.name, provider);
    return this;
  }

  /** Register many providers at once. */
  registerAll(providers: ProviderPlugin[]): this {
    for (const provider of providers) this.register(provider);
    return this;
  }

  /** Remove a provider by name. */
  unregister(name: string): boolean {
    return this.providers.delete(name);
  }

  /** Retrieve a provider by name. */
  getProvider(name: string): ProviderPlugin | undefined {
    return this.providers.get(name);
  }

  /** All registered providers, sorted by descending priority. */
  listProviders(): ProviderPlugin[] {
    return [...this.providers.values()].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  }

  /** Clear every registered provider. */
  clear(): void {
    this.providers.clear();
  }

  /* ------------------------------- reading -------------------------------- */

  /** Normalize any supported source into a `FilePayload`. */
  async read(source: FileSource, options: HandleOptions = {}): Promise<FilePayload> {
    const encoding = options.encoding ?? this.encoding;
    const maxBytes = options.maxBytes ?? this.maxBytes;

    let name: string;
    let filePath: string | undefined;
    let buffer: Buffer;
    let sourceKind: string;

    if (typeof source === "string" || source instanceof URL) {
      const resolved = source instanceof URL ? source : path.resolve(source);
      filePath =
        source instanceof URL && source.protocol === "file:" ? source.pathname : String(resolved);
      name = path.basename(filePath);
      buffer = await readFromDisk(filePath, maxBytes, options.signal);
      sourceKind = "disk";
    } else if (Buffer.isBuffer(source)) {
      name = "buffer";
      buffer = source;
      sourceKind = "buffer";
    } else if (source instanceof Uint8Array) {
      name = "buffer";
      buffer = Buffer.from(source);
      sourceKind = "buffer";
    } else if (source instanceof ArrayBuffer) {
      name = "buffer";
      buffer = Buffer.from(source);
      sourceKind = "buffer";
    } else if (typeof Blob !== "undefined" && source instanceof Blob) {
      name = (source as Blob & { name?: string }).name ?? "blob";
      buffer = Buffer.from(await source.arrayBuffer());
      sourceKind = "blob";
    } else if (
      source instanceof Readable ||
      typeof (source as NodeJS.ReadableStream).pipe === "function"
    ) {
      name = "stream";
      buffer = await streamToBuffer(source as NodeJS.ReadableStream, maxBytes, options.signal);
      sourceKind = "stream";
    } else {
      throw new FileHandlerError("Unsupported file source", "UNSUPPORTED_SOURCE");
    }

    if (maxBytes !== undefined && buffer.byteLength > maxBytes) {
      throw new FileHandlerError(
        `File exceeds maximum allowed size of ${maxBytes} bytes`,
        "FILE_TOO_LARGE",
        name,
      );
    }

    const extension = path.extname(name).toLowerCase();
    const mimeType = options.mimeType ?? detectMimeType(name);

    const payload: FilePayload = {
      name,
      path: filePath,
      mimeType,
      extension,
      size: buffer.byteLength,
      buffer,
      metadata: {
        source: sourceKind,
        encoding,
        detectedAt: new Date().toISOString(),
      },
    };

    if (isTextLike(mimeType)) {
      payload.text = buffer.toString(encoding);
    }

    return payload;
  }

  /* ------------------------------- routing -------------------------------- */

  /** Providers that claim support for the given payload. */
  async resolveProviders(file: FilePayload): Promise<ProviderPlugin[]> {
    const matches: ProviderPlugin[] = [];
    for (const provider of this.listProviders()) {
      try {
        if (await provider.supports(file)) matches.push(provider);
      } catch {
        // A provider that throws during detection is simply skipped.
      }
    }
    return matches;
  }

  /** Route a payload through the single best-matching provider. */
  async handlePayload<T = unknown>(
    file: FilePayload,
    options: HandleOptions = {},
  ): Promise<ProviderResult<T>> {
    const throwOnError = options.throwOnError ?? true;
    const ctx: ProviderContext = {
      signal: options.signal,
      maxBytes: options.maxBytes ?? this.maxBytes,
      encoding: options.encoding ?? this.encoding,
      options: options.options,
    };

    let provider: ProviderPlugin | undefined;

    if (options.provider) {
      provider = this.providers.get(options.provider);
      if (!provider) {
        throw new FileHandlerError(
          `Unknown provider "${options.provider}"`,
          "PROVIDER_NOT_FOUND",
          file.name,
        );
      }
    } else {
      const matches = await this.resolveProviders(file);
      provider = matches[0];
    }

    if (!provider) {
      throw new FileHandlerError(
        `No provider supports "${file.name}" (${file.mimeType})`,
        "NO_PROVIDER",
        file.name,
      );
    }

    try {
      const result = await provider.handle(file, ctx);
      return {
        ...result,
        // Providers are registered untyped, so T is the caller's claim about this content.
        content: result.content as T,
        provider: result.provider ?? provider.name,
        file: file.name,
        mimeType: file.mimeType,
      };
    } catch (err) {
      if (!throwOnError) {
        return {
          provider: provider.name,
          file: file.name,
          mimeType: file.mimeType,
          content: null as T,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (err instanceof FileHandlerError) throw err;
      throw new FileHandlerError(
        `Provider "${provider.name}" failed on "${file.name}": ${
          err instanceof Error ? err.message : String(err)
        }`,
        "PROVIDER_FAILED",
        file.name,
      );
    }
  }

  /** Route a payload through every supporting provider. */
  async handlePayloadAll<T = unknown>(
    file: FilePayload,
    options: HandleOptions = {},
  ): Promise<ProviderResult<T>[]> {
    const throwOnError = options.throwOnError ?? false;
    const ctx: ProviderContext = {
      signal: options.signal,
      maxBytes: options.maxBytes ?? this.maxBytes,
      encoding: options.encoding ?? this.encoding,
      options: options.options,
    };

    let providers: ProviderPlugin[];
    if (options.provider) {
      const single = this.providers.get(options.provider);
      if (!single) {
        throw new FileHandlerError(
          `Unknown provider "${options.provider}"`,
          "PROVIDER_NOT_FOUND",
          file.name,
        );
      }
      providers = [single];
    } else {
      providers = await this.resolveProviders(file);
    }

    if (providers.length === 0) {
      throw new FileHandlerError(
        `No provider supports "${file.name}" (${file.mimeType})`,
        "NO_PROVIDER",
        file.name,
      );
    }

    const results: ProviderResult<T>[] = [];
    for (const provider of providers) {
      try {
        const result = await provider.handle(file, ctx);
        results.push({
          ...result,
          content: result.content as T,
          provider: result.provider ?? provider.name,
          file: file.name,
          mimeType: file.mimeType,
        });
      } catch (err) {
        if (throwOnError) {
          throw err instanceof FileHandlerError
            ? err
            : new FileHandlerError(
                `Provider "${provider.name}" failed on "${file.name}": ${
                  err instanceof Error ? err.message : String(err)
                }`,
                "PROVIDER_FAILED",
                file.name,
              );
        }
        results.push({
          provider: provider.name,
          file: file.name,
          mimeType: file.mimeType,
          content: null as T,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return results;
  }

  /* ------------------------------ entrypoints ----------------------------- */

  /** Read a source and route it through the best provider (or all of them). */
  async handle<T = unknown>(
    source: FileSource,
    options: HandleOptions = {},
  ): Promise<ProviderResult<T> | ProviderResult<T>[]> {
    const payload = await this.read(source, options);
    return options.all
      ? this.handlePayloadAll<T>(payload, options)
      : this.handlePayload<T>(payload, options);
  }

  /** Read and route many sources, preserving order. */
  async handleMany<T = unknown>(
    sources: FileSource[],
    options: HandleOptions = {},
  ): Promise<Array<ProviderResult<T> | ProviderResult<T>[]>> {
    const out: Array<ProviderResult<T> | ProviderResult<T>[]> = [];
    for (const source of sources) {
      out.push(await this.handle<T>(source, options));
    }
    return out;
  }

  /** Read a source without routing it anywhere. */
  async inspect(source: FileSource, options: HandleOptions = {}): Promise<FilePayload> {
    return this.read(source, options);
  }

  /* --------------------------- plugin discovery --------------------------- */

  /**
   * Scan a directory for `*.plugin.ts` / `*.plugin.js` modules and register
   * every provider they export (default export, `plugin`, or `providers`).
   */
  async loadProvidersFromDirectory(dir?: string): Promise<ProviderPlugin[]> {
    const target = dir ?? this.providersDir;
    if (!target) {
      throw new FileHandlerError("No providers directory configured", "NO_PROVIDERS_DIR");
    }

    const absolute = path.resolve(target);
    const entries = await fs.readdir(absolute, { withFileTypes: true }).catch(() => null);
    if (!entries) {
      throw new FileHandlerError(
        `Providers directory not found: ${absolute}`,
        "PROVIDERS_DIR_NOT_FOUND",
      );
    }

    const loaded: ProviderPlugin[] = [];

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/\.plugin\.(ts|js|mjs|cjs)$/.test(entry.name)) continue;

      const modulePath = path.join(absolute, entry.name);
      let mod: Record<string, unknown>;
      try {
        mod = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>;
      } catch (err) {
        throw new FileHandlerError(
          `Failed to load provider module "${entry.name}": ${
            err instanceof Error ? err.message : String(err)
          }`,
          "PROVIDER_LOAD_FAILED",
          modulePath,
        );
      }

      const candidates: unknown[] = [];
      if (mod.default) candidates.push(mod.default);
      if (mod.plugin) candidates.push(mod.plugin);
      if (Array.isArray(mod.providers)) candidates.push(...mod.providers);

      for (const candidate of candidates) {
        const provider = this.normalizeProviderExport(candidate, entry.name);
        if (provider) {
          this.register(provider);
          loaded.push(provider);
        }
      }
    }

    return loaded;
  }

  private normalizeProviderExport(candidate: unknown, moduleName: string): ProviderPlugin | null {
    if (!candidate) return null;

    // Direct plugin object.
    if (
      typeof candidate === "object" &&
      typeof (candidate as ProviderPlugin).supports === "function" &&
      typeof (candidate as ProviderPlugin).handle === "function"
    ) {
      return candidate as ProviderPlugin;
    }

    // Factory function returning a plugin.
    if (typeof candidate === "function") {
      try {
        const produced = (candidate as () => unknown)();
        if (
          produced &&
          typeof (produced as ProviderPlugin).supports === "function" &&
          typeof (produced as ProviderPlugin).handle === "function"
        ) {
          return produced as ProviderPlugin;
        }
      } catch {
        return null;
      }
    }

    // Object map of { name: plugin }.
    if (typeof candidate === "object") {
      const values = Object.values(candidate as Record<string, unknown>);
      for (const value of values) {
        if (
          value &&
          typeof (value as ProviderPlugin).supports === "function" &&
          typeof (value as ProviderPlugin).handle === "function"
        ) {
          return value as ProviderPlugin;
        }
      }
    }

    void moduleName;
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/*                              Default instance                              */
/* -------------------------------------------------------------------------- */

/** Shared handler instance. Register providers on it or build your own. */
export const fileHandler = new FileHandler();

/** Convenience wrapper around the shared handler. */
export function handleFile<T = unknown>(
  source: FileSource,
  options: HandleOptions = {},
): Promise<ProviderResult<T> | ProviderResult<T>[]> {
  return fileHandler.handle<T>(source, options);
}

/** Convenience wrapper that routes through every supporting provider. */
export function handleFileAll<T = unknown>(
  source: FileSource,
  options: HandleOptions = {},
): Promise<ProviderResult<T>[]> {
  return fileHandler.handle<ProviderResult<T>>(source, { ...options, all: true }) as Promise<
    ProviderResult<T>[]
  >;
}

export default FileHandler; /* -------------------------------------------------------------------------- */
/*                       Provider file-plugin contract                        */
/* -------------------------------------------------------------------------- */

/** A file attached to a request/message before it is uploaded. */
export interface FileAttachment {
  /** Base name of the file, e.g. `report.pdf`. */
  name: string;
  /** Detected or forced MIME type. */
  mimeType: string;
  /** Size in bytes. */
  size: number;
  /** Raw binary contents when the attachment is inlined. */
  buffer?: Buffer;
  /** Decoded UTF-8 text when the attachment is text-like. */
  text?: string;
  /** Remote URL when the attachment is referenced rather than inlined. */
  url?: string;
  /** Absolute path when the attachment came from disk. */
  path?: string;
  /** Free-form metadata carried through the pipeline. */
  metadata?: Record<string, unknown>;
}

/** A file that has been persisted by a provider and can be referenced by id. */
export interface FileRecord {
  /** Provider-assigned file identifier. */
  id: string;
  /** Object kind, e.g. `file`. */
  object?: string;
  /** Name of the provider that owns the record. */
  provider: string;
  /** Stored file name. */
  filename: string;
  /** MIME type of the stored file. */
  mimeType: string;
  /** Size in bytes. */
  bytes: number;
  /** Declared purpose, e.g. `assistants`, `batch`, `vision`. */
  purpose?: string;
  /** Creation timestamp (epoch millis or ISO string). */
  createdAt?: number | string;
  /** Expiry timestamp (epoch millis or ISO string). */
  expiresAt?: number | string;
  /** Provider-reported status, e.g. `processed`, `uploaded`, `error`. */
  status?: string;
  /** Download / content URL when the provider exposes one. */
  url?: string;
  /** Free-form metadata returned by the provider. */
  metadata?: Record<string, unknown>;
}

/** Declares which file operations a plugin implements. */
export interface FilePluginCapabilities {
  /** Plugin can persist new files. */
  upload?: boolean;
  /** Plugin can enumerate stored files. */
  list?: boolean;
  /** Plugin can fetch metadata for a stored file. */
  retrieve?: boolean;
  /** Plugin can download the binary contents of a stored file. */
  content?: boolean;
  /** Plugin can remove stored files. */
  delete?: boolean;
  /** Hard cap on accepted upload size in bytes. */
  maxFileBytes?: number;
  /** MIME types the plugin accepts. */
  supportedMimeTypes?: string[];
  /** Extensions the plugin accepts, including the dot. */
  supportedExtensions?: string[];
  /** Purposes the plugin understands. */
  purposes?: string[];
  /** Human-readable notes about provider-specific behaviour. */
  notes?: string;
}

/** Context passed to every file-plugin operation. */
export interface FilePluginContext extends ProviderContext {
  /** Provider name the operation is routed to. */
  provider?: string;
  /** Correlation id for tracing a single request. */
  requestId?: string;
  /** Arbitrary metadata forwarded to the plugin. */
  metadata?: Record<string, unknown>;
}

/** Input accepted by `FilePlugin.upload`. */
export interface FileUploadInput {
  /** The file to persist, in any supported source form. */
  file: FileAttachment | FilePayload | Buffer | Uint8Array | ArrayBuffer | string;
  /** Override the stored file name. */
  filename?: string;
  /** Override the detected MIME type. */
  mimeType?: string;
  /** Declared purpose for the upload. */
  purpose?: string;
  /** Extra metadata forwarded to the provider. */
  metadata?: Record<string, unknown>;
}

/** Result of a successful (or captured) upload. */
export interface FileUploadResult {
  /** Provider that handled the upload. */
  provider: string;
  /** Persisted file record. */
  file: FileRecord;
  /** Untouched provider response, when available. */
  raw?: unknown;
  /** Extra metadata attached to the result. */
  metadata?: Record<string, unknown>;
  /** Populated instead of throwing when errors are captured. */
  error?: string;
}

/** Query parameters accepted by `FilePlugin.list`. */
export interface FileListQuery {
  /** Maximum number of records to return. */
  limit?: number;
  /** Pagination cursor: return records after this id. */
  after?: string;
  /** Pagination cursor: return records before this id. */
  before?: string;
  /** Sort order for the returned page. */
  order?: "asc" | "desc";
  /** Filter by declared purpose. */
  purpose?: string;
  /** Filter by provider name. */
  provider?: string;
  /** Extra provider-specific filters. */
  metadata?: Record<string, unknown>;
}

/** Result of `FilePlugin.list`. */
export interface FileListResult {
  /** Provider that served the listing. */
  provider: string;
  /** Page of file records. */
  data: FileRecord[];
  /** True when more records are available beyond this page. */
  hasMore?: boolean;
  /** Id of the first record in the page. */
  firstId?: string;
  /** Id of the last record in the page. */
  lastId?: string;
  /** Untouched provider response, when available. */
  raw?: unknown;
  /** Populated instead of throwing when errors are captured. */
  error?: string;
}

/** Result of `FilePlugin.retrieve`. */
export interface FileRetrieveResult {
  /** Provider that served the record. */
  provider: string;
  /** Retrieved file metadata. */
  file: FileRecord;
  /** Untouched provider response, when available. */
  raw?: unknown;
  /** Populated instead of throwing when errors are captured. */
  error?: string;
}

/** Result of `FilePlugin.content`. */
export interface FileContentResult {
  /** Provider that served the contents. */
  provider: string;
  /** Metadata for the downloaded file. */
  file: FileRecord;
  /** MIME type of the returned bytes. */
  mimeType: string;
  /** Full binary contents. */
  buffer: Buffer;
  /** Decoded UTF-8 text when the file is text-like. */
  text?: string;
  /** Size of the returned payload in bytes. */
  size: number;
  /** Untouched provider response, when available. */
  raw?: unknown;
  /** Populated instead of throwing when errors are captured. */
  error?: string;
}

/** Result of `FilePlugin.delete`. */
export interface FileDeleteResult {
  /** Provider that handled the deletion. */
  provider: string;
  /** Identifier of the removed file. */
  id: string;
  /** True when the provider confirmed removal. */
  deleted: boolean;
  /** Untouched provider response, when available. */
  raw?: unknown;
  /** Populated instead of throwing when errors are captured. */
  error?: string;
}

/** File operations a plugin may expose. */
export type FileOperation = "upload" | "list" | "retrieve" | "content" | "delete";

/**
 * Contract for provider plugins that manage remote files.
 *
 * Every method is optional so a plugin only implements the operations it
 * actually supports; `capabilities` should mirror what is implemented.
 */
export interface FilePlugin {
  /** Unique provider identifier, e.g. `openai`. */
  name: string;
  /** Higher priority wins when multiple plugins can serve an operation. */
  priority?: number;
  /** Declared capabilities for this plugin. */
  capabilities?: FilePluginCapabilities;
  /** Return true when this plugin can handle the given file. */
  supports?(file: FileAttachment | FilePayload): boolean | Promise<boolean>;
  /** Persist a new file and return its record. */
  upload?(input: FileUploadInput, ctx: FilePluginContext): Promise<FileUploadResult>;
  /** Enumerate stored files. */
  list?(query: FileListQuery, ctx: FilePluginContext): Promise<FileListResult>;
  /** Fetch metadata for a stored file. */
  retrieve?(id: string, ctx: FilePluginContext): Promise<FileRetrieveResult>;
  /** Download the binary contents of a stored file. */
  content?(id: string, ctx: FilePluginContext): Promise<FileContentResult>;
  /** Remove a stored file. */
  delete?(id: string, ctx: FilePluginContext): Promise<FileDeleteResult>;
}

/* -------------------------------------------------------------------------- */
/*                              Contract helpers                              */
/* -------------------------------------------------------------------------- */

/** Returns true when the plugin implements the given operation. */
export function pluginSupportsOperation(plugin: FilePlugin, operation: FileOperation): boolean {
  if (typeof plugin[operation] !== "function") return false;
  const caps = plugin.capabilities;
  if (!caps) return true;
  return caps[operation] !== false;
}

/** Lists every operation a plugin implements. */
export function pluginOperations(plugin: FilePlugin): FileOperation[] {
  const operations: FileOperation[] = ["upload", "list", "retrieve", "content", "delete"];
  return operations.filter((op) => pluginSupportsOperation(plugin, op));
}

/** Narrows an arbitrary value to a `FileRecord`. */
export function isFileRecord(value: unknown): value is FileRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<FileRecord>;
  return (
    typeof record.id === "string" &&
    typeof record.filename === "string" &&
    typeof record.mimeType === "string" &&
    typeof record.bytes === "number"
  );
}

/** Narrows an arbitrary value to a `FileAttachment`. */
export function isFileAttachment(value: unknown): value is FileAttachment {
  if (!value || typeof value !== "object") return false;
  const attachment = value as Partial<FileAttachment>;
  return (
    typeof attachment.name === "string" &&
    typeof attachment.mimeType === "string" &&
    typeof attachment.size === "number"
  );
}

/** Converts a `FilePayload` into a `FileAttachment`. */
export function toFileAttachment(payload: FilePayload): FileAttachment {
  return {
    name: payload.name,
    mimeType: payload.mimeType,
    size: payload.size,
    buffer: payload.buffer,
    text: payload.text,
    path: payload.path,
    metadata: { ...payload.metadata, extension: payload.extension },
  };
}

/** Converts a `FileAttachment` into a `FilePayload`. */
export function toFilePayload(attachment: FileAttachment): FilePayload {
  const buffer = attachment.buffer ?? Buffer.from(attachment.text ?? "", "utf8");
  const extension = path.extname(attachment.name).toLowerCase();
  return {
    name: attachment.name,
    path: attachment.path,
    mimeType: attachment.mimeType,
    extension,
    size: attachment.size || buffer.byteLength,
    buffer,
    text: attachment.text,
    metadata: { ...(attachment.metadata ?? {}), source: "attachment" },
  };
}
