/**
 * src/tools/providers/venice/file-plugin.ts
 *
 * Venice provider plugin implementing the `file-handler` capability of the
 * ProviderPlugin contract.
 *
 * What it does
 * ------------
 * Lets the Venice model read files from the user's disk and actually understand
 * them. The plugin resolves a path, sandboxes it against a set of allowed roots,
 * sniffs the content type, decodes text (with BOM / UTF-16 / latin-1 fallbacks),
 * extracts text from PDFs when an optional parser is installed, and hands back
 * both raw data and a model-ready `content` part that can be dropped straight
 * into a Venice chat completion request.
 *
 * Design notes
 * ------------
 *  - Zero hard dependencies. Optional parsers (pdf-parse / pdfjs-dist) are loaded
 *    lazily through a non-statically-analyzable dynamic import so bundlers do not
 *    try to resolve them at build time.
 *  - Every path is resolved, realpath'd and validated against allowed roots, so
 *    `../../etc/passwd` and symlink escapes are rejected.
 *  - Large files are capped, truncated and chunked instead of blowing up context.
 *  - Binary files are detected and reported rather than dumped as mojibake.
 *  - AbortSignal aware.
 */

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/* -------------------------------------------------------------------------- */
/* Contract types (mirror of the host ProviderPlugin contract)                 */
/* -------------------------------------------------------------------------- */

export type PluginCapability = "file-handler" | "chat" | "embeddings" | "vision" | "audio" | "tool";

export type FileErrorCode =
  | "INVALID_PATH"
  | "PATH_NOT_ALLOWED"
  | "NOT_FOUND"
  | "IS_DIRECTORY"
  | "TOO_LARGE"
  | "UNSUPPORTED"
  | "DECODE_FAILED"
  | "ABORTED"
  | "IO_ERROR";

export type FileKind = "text" | "image" | "pdf" | "binary" | "unsupported";

export interface PluginLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface PluginContext {
  /** Root the agent is currently working in. Relative paths resolve against it. */
  workspaceRoot?: string;
  /** Explicit allow-list of directories the plugin may read from. */
  allowedRoots?: string[];
  logger?: PluginLogger;
  signal?: AbortSignal;
  config?: Record<string, unknown>;
}

export interface FileReadRequest {
  /** Absolute path, workspace-relative path, `~/...`, or a `file://` URL. */
  path: string;
  /** Force a decoding. Defaults to auto-detection. */
  encoding?: "utf-8" | "utf-16le" | "utf-16be" | "latin1" | "auto";
  /** Hard cap for this read. Falls back to plugin config. */
  maxBytes?: number;
  /** Byte offset to start reading from. */
  offset?: number;
  /** How the payload should be returned. */
  as?: "auto" | "text" | "base64" | "buffer";
  /** Split long text into overlapping chunks for the model. */
  chunk?: boolean;
  /** Include fs metadata (size, mtime, hash) in the result. */
  includeMetadata?: boolean;
}

export interface FileChunk {
  index: number;
  text: string;
  start: number;
  end: number;
}

export interface FileMetadata {
  size: number;
  mtimeMs: number;
  birthtimeMs: number;
  mode: number;
  sha256?: string;
  lineCount?: number;
  wordCount?: number;
}

export type ModelContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

export interface FileReadResult {
  ok: boolean;
  /** Path exactly as the caller supplied it. */
  requestedPath: string;
  /** Canonical, sandbox-validated absolute path. */
  resolvedPath: string;
  name: string;
  ext: string;
  mime: string;
  kind: FileKind;
  size: number;
  bytesRead: number;
  truncated: boolean;
  encoding: string | null;
  text?: string;
  chunks?: FileChunk[];
  base64?: string;
  dataUrl?: string;
  metadata?: FileMetadata;
  /** Ready to push into a Venice chat completion `messages[].content`. */
  content?: ModelContentPart[];
  warnings: string[];
  error?: { code: FileErrorCode; message: string; details?: Record<string, unknown> };
}

export interface FileStatResult {
  ok: boolean;
  resolvedPath: string;
  name: string;
  ext: string;
  mime: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  size: number;
  mtimeMs: number;
  birthtimeMs: number;
  mode: number;
  error?: { code: FileErrorCode; message: string };
}

export interface FileListEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  isFile: boolean;
  size: number;
  mtimeMs: number;
}

export interface FileListResult {
  ok: boolean;
  resolvedPath: string;
  entries: FileListEntry[];
  truncated: boolean;
  error?: { code: FileErrorCode; message: string };
}

export interface FileSearchRequest {
  /** Directory to search, defaults to the workspace root. */
  root?: string;
  /** Case-insensitive substring matched against the file name. */
  nameContains?: string;
  /** Extension filter, e.g. `.ts` or `ts`. */
  ext?: string;
  /** Regex source matched against file contents (text files only). */
  contentRegex?: string;
  maxResults?: number;
  maxDepth?: number;
  maxFileBytes?: number;
}

export interface FileSearchMatch {
  path: string;
  name: string;
  size: number;
  line?: number;
  column?: number;
  preview?: string;
}

export interface FileSearchResult {
  ok: boolean;
  matches: FileSearchMatch[];
  scanned: number;
  truncated: boolean;
  error?: { code: FileErrorCode; message: string };
}

export interface FileHandler {
  read(request: FileReadRequest, ctx: PluginContext): Promise<FileReadResult>;
  stat(target: string, ctx: PluginContext): Promise<FileStatResult>;
  list(target: string, ctx: PluginContext): Promise<FileListResult>;
  search(request: FileSearchRequest, ctx: PluginContext): Promise<FileSearchResult>;
}

export interface PluginToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ProviderPlugin {
  id: string;
  name: string;
  version: string;
  capabilities: PluginCapability[];
  tools?: PluginToolDefinition[];
  handlers: {
    file?: FileHandler;
  };
  initialize?(ctx: PluginContext): Promise<void> | void;
  dispose?(): Promise<void> | void;
}

export interface PluginRegistry {
  registerPlugin(plugin: ProviderPlugin): void | Promise<void>;
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

export class FilePluginError extends Error {
  readonly code: FileErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: FileErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "FilePluginError";
    this.code = code;
    this.details = details;
  }
}

/* -------------------------------------------------------------------------- */
/* Config                                                                      */
/* -------------------------------------------------------------------------- */

export interface VeniceFilePluginConfig {
  /** Extra directories the plugin is allowed to read from. */
  allowedRoots?: string[];
  /** Allow reads anywhere under the user's home directory. Default: false. */
  allowOutsideWorkspace?: boolean;
  /** Hard cap on bytes read per call. Default: 8 MiB. */
  maxBytes?: number;
  /** Max characters returned in `text` before truncation. Default: 200_000. */
  maxTextChars?: number;
  /** Chunk size when `chunk: true`. Default: 12_000. */
  chunkSize?: number;
  /** Overlap between chunks. Default: 400. */
  chunkOverlap?: number;
  /** Compute a sha256 of the payload. Default: true. */
  hash?: boolean;
  /** Directories skipped during recursive search. */
  ignoreDirs?: string[];
}

interface ResolvedConfig {
  allowedRoots: string[];
  allowOutsideWorkspace: boolean;
  maxBytes: number;
  maxTextChars: number;
  chunkSize: number;
  chunkOverlap: number;
  hash: boolean;
  ignoreDirs: string[];
}

const DEFAULT_IGNORE_DIRS = [
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  ".idea",
  ".vscode",
  "target",
  "vendor",
];

const DEFAULTS: ResolvedConfig = {
  allowedRoots: [],
  allowOutsideWorkspace: false,
  maxBytes: 8 * 1024 * 1024,
  maxTextChars: 200_000,
  chunkSize: 12_000,
  chunkOverlap: 400,
  hash: true,
  ignoreDirs: DEFAULT_IGNORE_DIRS,
};

function resolveConfig(config?: VeniceFilePluginConfig): ResolvedConfig {
  return {
    allowedRoots: config?.allowedRoots ? [...config.allowedRoots] : [],
    allowOutsideWorkspace: config?.allowOutsideWorkspace ?? DEFAULTS.allowOutsideWorkspace,
    maxBytes: config?.maxBytes ?? DEFAULTS.maxBytes,
    maxTextChars: config?.maxTextChars ?? DEFAULTS.maxTextChars,
    chunkSize: config?.chunkSize ?? DEFAULTS.chunkSize,
    chunkOverlap: config?.chunkOverlap ?? DEFAULTS.chunkOverlap,
    hash: config?.hash ?? DEFAULTS.hash,
    ignoreDirs: config?.ignoreDirs ?? DEFAULTS.ignoreDirs,
  };
}

/* -------------------------------------------------------------------------- */
/* MIME / extension tables                                                     */
/* -------------------------------------------------------------------------- */

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".mdx": "text/markdown",
  ".rst": "text/x-rst",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonc": "application/json",
  ".json5": "application/json",
  ".ndjson": "application/x-ndjson",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".ini": "text/plain",
  ".env": "text/plain",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".scss": "text/x-scss",
  ".less": "text/x-less",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".jsx": "text/jsx",
  ".ts": "text/typescript",
  ".tsx": "text/tsx",
  ".mts": "text/typescript",
  ".cts": "text/typescript",
  ".py": "text/x-python",
  ".pyi": "text/x-python",
  ".rb": "text/x-ruby",
  ".go": "text/x-go",
  ".rs": "text/x-rust",
  ".java": "text/x-java",
  ".kt": "text/x-kotlin",
  ".kts": "text/x-kotlin",
  ".swift": "text/x-swift",
  ".c": "text/x-c",
  ".h": "text/x-c",
  ".cc": "text/x-c++",
  ".cpp": "text/x-c++",
  ".hpp": "text/x-c++",
  ".cs": "text/x-csharp",
  ".php": "text/x-php",
  ".sh": "text/x-shellscript",
  ".bash": "text/x-shellscript",
  ".zsh": "text/x-shellscript",
  ".fish": "text/x-shellscript",
  ".ps1": "text/x-powershell",
  ".sql": "text/x-sql",
  ".graphql": "text/x-graphql",
  ".gql": "text/x-graphql",
  ".proto": "text/x-protobuf",
  ".dockerfile": "text/x-dockerfile",
  ".makefile": "text/x-makefile",
  ".cmake": "text/x-cmake",
  ".lua": "text/x-lua",
  ".r": "text/x-r",
  ".dart": "text/x-dart",
  ".scala": "text/x-scala",
  ".clj": "text/x-clojure",
  ".ex": "text/x-elixir",
  ".exs": "text/x-elixir",
  ".erl": "text/x-erlang",
  ".hs": "text/x-haskell",
  ".vue": "text/x-vue",
  ".svelte": "text/x-svelte",
  ".astro": "text/x-astro",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".wasm": "application/wasm",
  ".exe": "application/vnd.microsoft.portable-executable",
  ".dll": "application/vnd.microsoft.portable-executable",
  ".so": "application/x-sharedlib",
  ".dylib": "application/x-sharedlib",
  ".bin": "application/octet-stream",
};

const IMAGE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".avif",
  ".tiff",
  ".tif",
]);

const TEXT_EXTS = new Set(
  Object.keys(MIME_BY_EXT).filter((ext) => {
    const mime = MIME_BY_EXT[ext] ?? "";
    return (
      mime.startsWith("text/") ||
      mime === "application/json" ||
      mime === "application/yaml" ||
      mime === "application/toml" ||
      mime === "application/xml" ||
      mime === "application/x-ndjson"
    );
  }),
);

const TEXT_BASENAMES = new Set([
  "dockerfile",
  "makefile",
  "rakefile",
  "gemfile",
  "procfile",
  "brewfile",
  "license",
  "licence",
  "readme",
  "changelog",

  "notice",
  ".gitignore",
  ".gitattributes",
  ".npmignore",
  ".dockerignore",
  ".editorconfig",
  ".prettierrc",
  ".eslintrc",
  ".babelrc",
  ".nvmrc",
  ".env",
  ".env.local",
]);

/* -------------------------------------------------------------------------- */
/* Small utilities                                                             */
/* -------------------------------------------------------------------------- */

const dynamicImport = new Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<any>;

function mimeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  const base = path.basename(filePath).toLowerCase();
  if (TEXT_BASENAMES.has(base)) return "text/plain";
  return "application/octet-stream";
}

function isProbablyTextExt(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (TEXT_EXTS.has(ext)) return true;
  const base = path.basename(filePath).toLowerCase();
  return TEXT_BASENAMES.has(base);
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  if (n === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < n; i += 1) {
    const b = buf[i] ?? 0;
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32)) suspicious += 1;
  }
  return suspicious / n > 0.3;
}

function detectBomEncoding(buf: Buffer): "utf-8" | "utf-16le" | "utf-16be" | null {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return "utf-8";
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return "utf-16le";
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return "utf-16be";
  return null;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function decodeBuffer(
  buf: Buffer,
  requested: FileReadRequest["encoding"],
): { text: string; encoding: string } {
  const bom = detectBomEncoding(buf);
  const encoding = requested && requested !== "auto" ? requested : (bom ?? "utf-8");

  const label =
    encoding === "utf-8"
      ? "utf-8"
      : encoding === "utf-16le"
        ? "utf-16"
        : encoding === "utf-16be"
          ? "utf-16be"
          : "windows-1252";

  try {
    const decoder = new TextDecoder(label as ConstructorParameters<typeof TextDecoder>[0], {
      fatal: false,
    });
    return { text: stripBom(decoder.decode(buf)), encoding };
  } catch {
    return { text: stripBom(buf.toString("utf8")), encoding: "utf-8" };
  }
}

function splitIntoChunks(text: string, size: number, overlap: number): FileChunk[] {
  const chunks: FileChunk[] = [];
  if (size <= 0) return [{ index: 0, text, start: 0, end: text.length }];
  const step = Math.max(1, size - Math.max(0, overlap));
  let start = 0;
  let index = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    // Avoid splitting a surrogate pair.
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    chunks.push({ index, text: text.slice(start, end), start, end });
    index += 1;
    if (end >= text.length) break;
    start += step;
  }
  return chunks;
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function countWords(text: string): number {
  const m = text.match(/\S+/g);
  return m ? m.length : 0;
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function safeRealpath(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    // Path may not exist yet; realpath the closest existing ancestor instead.
    const dir = path.dirname(target);
    if (dir === target) return path.normalize(target);
    try {
      const realDir = await fs.realpath(dir);
      return path.join(realDir, path.basename(target));
    } catch {
      return path.normalize(target);
    }
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new FilePluginError("ABORTED", "The file operation was aborted.");
  }
}

function toErrorResult(requestedPath: string, resolvedPath: string, err: unknown): FileReadResult {
  const name = resolvedPath ? path.basename(resolvedPath) : path.basename(requestedPath || "");
  const ext = resolvedPath ? path.extname(resolvedPath).toLowerCase() : "";
  if (err instanceof FilePluginError) {
    return {
      ok: false,
      requestedPath,
      resolvedPath,
      name,
      ext,
      mime: mimeFor(resolvedPath || requestedPath),
      kind: "unsupported",
      size: 0,
      bytesRead: 0,
      truncated: false,
      encoding: null,
      warnings: [],
      error: { code: err.code, message: err.message, details: err.details },
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    ok: false,
    requestedPath,
    resolvedPath,
    name,
    ext,
    mime: mimeFor(resolvedPath || requestedPath),
    kind: "unsupported",
    size: 0,
    bytesRead: 0,
    truncated: false,
    encoding: null,
    warnings: [],
    error: { code: "IO_ERROR", message },
  };
}

/* -------------------------------------------------------------------------- */
/* Path sandboxing                                                             */
/* -------------------------------------------------------------------------- */

function collectAllowedRoots(ctx: PluginContext, cfg: ResolvedConfig): string[] {
  const roots = new Set<string>();

  const push = (value?: string | null) => {
    if (!value) return;
    try {
      roots.add(path.resolve(value));
    } catch {
      /* ignore malformed roots */
    }
  };

  for (const root of cfg.allowedRoots) push(root);
  for (const root of ctx.allowedRoots ?? []) push(root);
  push(ctx.workspaceRoot);
  push(process.cwd());

  if (cfg.allowOutsideWorkspace) {
    push(os.homedir());
  }

  return [...roots];
}

async function resolveSafePath(
  input: string,
  ctx: PluginContext,
  cfg: ResolvedConfig,
): Promise<string> {
  if (typeof input !== "string" || input.trim() === "") {
    throw new FilePluginError("INVALID_PATH", "A non-empty file path is required.");
  }

  let raw = input.trim();

  if (raw.startsWith("file://")) {
    try {
      raw = fileURLToPath(raw);
    } catch {
      throw new FilePluginError("INVALID_PATH", `Malformed file URL: ${input}`);
    }
  }

  if (raw === "~") {
    raw = os.homedir();
  } else if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    raw = path.join(os.homedir(), raw.slice(2));
  }

  const roots = collectAllowedRoots(ctx, cfg);
  const base = ctx.workspaceRoot ? path.resolve(ctx.workspaceRoot) : (roots[0] ?? process.cwd());
  const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(base, raw);
  const real = await safeRealpath(absolute);

  const allowed = roots.some((root) => isInside(real, root));
  if (!allowed) {
    throw new FilePluginError(
      "PATH_NOT_ALLOWED",
      `Refusing to read "${real}" because it is outside the allowed roots.`,
      { allowedRoots: roots },
    );
  }

  return real;
}

/* -------------------------------------------------------------------------- */
/* Optional PDF extraction                                                     */
/* -------------------------------------------------------------------------- */

async function extractPdfText(buf: Buffer): Promise<{ text: string; parser: string } | null> {
  // 1) pdf-parse (simple, sync-ish API)
  try {
    const mod = await dynamicImport("pdf-parse");
    const parse = mod?.default ?? mod;
    if (typeof parse === "function") {
      const out = await parse(buf);
      if (out && typeof out.text === "string") {
        return { text: out.text, parser: "pdf-parse" };
      }
    }
  } catch {
    /* not installed, try the next one */
  }

  // 2) pdfjs-dist legacy build
  try {
    const pdfjs = await dynamicImport("pdfjs-dist/legacy/build/pdf.mjs");
    const getDocument = pdfjs?.getDocument ?? pdfjs?.default?.getDocument;
    if (typeof getDocument === "function") {
      const doc = await getDocument({ data: new Uint8Array(buf), disableWorker: true }).promise;
      const pages: string[] = [];
      for (let i = 1; i <= doc.numPages; i += 1) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        pages.push(
          content.items
            .map((item: any) => (typeof item?.str === "string" ? item.str : ""))
            .join(" "),
        );
      }
      return { text: pages.join("\n\n"), parser: "pdfjs-dist" };
    }
  } catch {
    /* not installed either */
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* Core read implementation                                                    */
/* -------------------------------------------------------------------------- */

async function readFileImpl(
  request: FileReadRequest,
  ctx: PluginContext,
  cfg: ResolvedConfig,
): Promise<FileReadResult> {
  const requestedPath = request?.path ?? "";
  let resolvedPath = "";

  try {
    throwIfAborted(ctx.signal);
    resolvedPath = await resolveSafePath(requestedPath, ctx, cfg);
    throwIfAborted(ctx.signal);

    const stat = await fs.stat(resolvedPath);
    if (stat.isDirectory()) {
      throw new FilePluginError(
        "IS_DIRECTORY",
        `"${resolvedPath}" is a directory. Use the list handler instead.`,
      );
    }

    const maxBytes = Math.max(1, request.maxBytes ?? cfg.maxBytes);
    const offset = Math.max(0, request.offset ?? 0);
    const available = Math.max(0, stat.size - offset);
    const toRead = Math.min(available, maxBytes);
    const truncated = available > toRead;

    const handle = await fs.open(resolvedPath, "r");
    let buf: Buffer;
    try {
      buf = Buffer.alloc(toRead);
      if (toRead > 0) {
        await handle.read(buf, 0, toRead, offset);
      }
    } finally {
      await handle.close();
    }

    throwIfAborted(ctx.signal);

    const ext = path.extname(resolvedPath).toLowerCase();
    const mime = mimeFor(resolvedPath);
    const warnings: string[] = [];

    if (truncated) {
      warnings.push(`File is ${stat.size} bytes; only the first ${toRead} bytes were read.`);
    }

    const metadata: FileMetadata | undefined = request.includeMetadata
      ? {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          birthtimeMs: stat.birthtimeMs,
          mode: stat.mode,
          sha256: cfg.hash ? createHash("sha256").update(buf).digest("hex") : undefined,
        }
      : undefined;

    const base: Omit<FileReadResult, "kind"> = {
      ok: true,
      requestedPath,
      resolvedPath,
      name: path.basename(resolvedPath),
      ext,
      mime,
      size: stat.size,
      bytesRead: buf.length,
      truncated,
      encoding: null,
      metadata,
      warnings,
    };

    /* ---------------------------- images ---------------------------- */
    if (IMAGE_EXTS.has(ext) || mime.startsWith("image/")) {
      const b64 = buf.toString("base64");
      const dataUrl = `data:${mime};base64,${b64}`;
      return {
        ...base,
        kind: "image",
        base64: b64,
        dataUrl,
        content: [{ type: "image_url", image_url: { url: dataUrl, detail: "auto" } }],
      };
    }

    /* ------------------------------ PDF ----------------------------- */
    if (ext === ".pdf" || mime === "application/pdf") {
      const extracted = await extractPdfText(buf);
      if (!extracted) {
        warnings.push(
          'No PDF text extractor is installed. Install "pdf-parse" or "pdfjs-dist" to read PDFs.',
        );
        return {
          ...base,
          kind: "pdf",
          base64: request.as === "base64" ? buf.toString("base64") : undefined,
          content: [
            {
              type: "text",
              text: `[PDF: ${path.basename(resolvedPath)} — text extraction unavailable]`,
            },
          ],
        };
      }

      const text = extracted.text.replace(/\r\n/g, "\n");
      const clipped = text.length > cfg.maxTextChars ? text.slice(0, cfg.maxTextChars) : text;
      if (clipped.length < text.length) {
        warnings.push(`PDF text truncated to ${cfg.maxTextChars} characters.`);
      }

      const chunks = request.chunk
        ? splitIntoChunks(clipped, cfg.chunkSize, cfg.chunkOverlap)
        : undefined;

      return {
        ...base,
        kind: "pdf",
        encoding: "utf-8",
        text: clipped,
        chunks,
        metadata: metadata
          ? { ...metadata, lineCount: countLines(clipped), wordCount: countWords(clipped) }
          : undefined,
        content: [
          {
            type: "text",
            text:
              `File: ${path.basename(resolvedPath)} (${mime}, ${stat.size} bytes, extracted with ${extracted.parser})\n\n` +
              clipped,
          },
        ],
      };
    }

    /* --------------------------- text-ish --------------------------- */
    const binary = looksBinary(buf);
    const treatAsText =
      request.as === "text" ||
      (request.as !== "base64" &&
        request.as !== "buffer" &&
        (isProbablyTextExt(resolvedPath) || !binary));

    if (treatAsText && !binary) {
      const { text: decoded, encoding } = decodeBuffer(buf, request.encoding);
      const normalized = decoded.replace(/\r\n/g, "\n");
      const clipped =
        normalized.length > cfg.maxTextChars ? normalized.slice(0, cfg.maxTextChars) : normalized;

      if (clipped.length < normalized.length) {
        warnings.push(`Text truncated to ${cfg.maxTextChars} characters.`);
      }

      const chunks = request.chunk
        ? splitIntoChunks(clipped, cfg.chunkSize, cfg.chunkOverlap)
        : undefined;

      return {
        ...base,
        kind: "text",
        encoding,
        text: clipped,
        chunks,
        metadata: metadata
          ? { ...metadata, lineCount: countLines(clipped), wordCount: countWords(clipped) }
          : undefined,
        content: [
          {
            type: "text",
            text:
              `File: ${path.basename(resolvedPath)} (${mime}, ${stat.size} bytes, ${encoding})\n\n` +
              clipped,
          },
        ],
      };
    }

    /* ---------------------------- binary ---------------------------- */
    if (request.as === "text") {
      warnings.push("File appears to be binary; returning a lossy UTF-8 decode.");
      const { text: decoded, encoding } = decodeBuffer(buf, request.encoding);
      const clipped =
        decoded.length > cfg.maxTextChars ? decoded.slice(0, cfg.maxTextChars) : decoded;
      return {
        ...base,
        kind: "binary",
        encoding,
        text: clipped,
        content: [
          {
            type: "text",
            text: `File: ${path.basename(resolvedPath)} (binary, ${stat.size} bytes)\n\n${clipped}`,
          },
        ],
      };
    }

    const b64 = buf.toString("base64");
    warnings.push("Binary file returned as base64; the model cannot interpret it directly.");
    return {
      ...base,
      kind: "binary",
      base64: b64,
      dataUrl: `data:${mime};base64,${b64}`,
      content: [
        {
          type: "text",
          text: `File: ${path.basename(resolvedPath)} (binary, ${mime}, ${stat.size} bytes). Base64 payload omitted from the prompt.`,
        },
      ],
    };
  } catch (err) {
    return toErrorResult(requestedPath, resolvedPath, err);
  }
}

/* -------------------------------------------------------------------------- */
/* stat / list / search                                                        */
/* -------------------------------------------------------------------------- */

async function statImpl(
  target: string,
  ctx: PluginContext,
  cfg: ResolvedConfig,
): Promise<FileStatResult> {
  let resolvedPath = "";
  try {
    resolvedPath = await resolveSafePath(target, ctx, cfg);
    const lst = await fs.lstat(resolvedPath);
    const isSymlink = lst.isSymbolicLink();
    const st = isSymlink ? await fs.stat(resolvedPath) : lst;
    return {
      ok: true,
      resolvedPath,
      name: path.basename(resolvedPath),
      ext: path.extname(resolvedPath).toLowerCase(),
      mime: mimeFor(resolvedPath),
      isFile: st.isFile(),
      isDirectory: st.isDirectory(),
      isSymlink,
      size: st.size,
      mtimeMs: st.mtimeMs,
      birthtimeMs: st.birthtimeMs,
      mode: st.mode,
    };
  } catch (err) {
    const code: FileErrorCode =
      err instanceof FilePluginError
        ? err.code
        : (err as NodeJS.ErrnoException)?.code === "ENOENT"
          ? "NOT_FOUND"
          : "IO_ERROR";
    return {
      ok: false,
      resolvedPath,
      name: resolvedPath ? path.basename(resolvedPath) : path.basename(target ?? ""),
      ext: resolvedPath ? path.extname(resolvedPath).toLowerCase() : "",
      mime: mimeFor(resolvedPath || target || ""),
      isFile: false,
      isDirectory: false,
      isSymlink: false,
      size: 0,
      mtimeMs: 0,
      birthtimeMs: 0,
      mode: 0,
      error: { code, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

async function listImpl(
  target: string,
  ctx: PluginContext,
  cfg: ResolvedConfig,
  limit = 2000,
): Promise<FileListResult> {
  let resolvedPath = "";
  try {
    resolvedPath = await resolveSafePath(target, ctx, cfg);
    const dirents = await fs.readdir(resolvedPath, { withFileTypes: true });
    const entries: FileListEntry[] = [];
    let truncated = false;

    for (const dirent of dirents) {
      if (entries.length >= limit) {
        truncated = true;
        break;
      }
      const full = path.join(resolvedPath, dirent.name);
      let size = 0;
      let mtimeMs = 0;
      try {
        const st = await fs.stat(full);
        size = st.size;
        mtimeMs = st.mtimeMs;
      } catch {
        /* unreadable entry, keep going */
      }
      entries.push({
        name: dirent.name,
        path: full,
        isDirectory: dirent.isDirectory(),
        isFile: dirent.isFile(),
        size,
        mtimeMs,
      });
    }

    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return { ok: true, resolvedPath, entries, truncated };
  } catch (err) {
    const code: FileErrorCode =
      err instanceof FilePluginError
        ? err.code
        : (err as NodeJS.ErrnoException)?.code === "ENOENT"
          ? "NOT_FOUND"
          : "IO_ERROR";
    return {
      ok: false,
      resolvedPath,
      entries: [],
      truncated: false,
      error: { code, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

async function searchImpl(
  request: FileSearchRequest,
  ctx: PluginContext,
  cfg: ResolvedConfig,
): Promise<FileSearchResult> {
  const maxResults = Math.max(1, request.maxResults ?? 100);
  const maxDepth = Math.max(0, request.maxDepth ?? 12);
  const maxFileBytes = Math.max(1, request.maxFileBytes ?? 2 * 1024 * 1024);
  const ignore = new Set(cfg.ignoreDirs);

  const nameNeedle = request.nameContains?.toLowerCase();
  const extFilter = request.ext
    ? (request.ext.startsWith(".") ? request.ext : `.${request.ext}`).toLowerCase()
    : undefined;

  let contentRegex: RegExp | undefined;
  if (request.contentRegex) {
    try {
      contentRegex = new RegExp(request.contentRegex, "i");
    } catch (err) {
      return {
        ok: false,
        matches: [],
        scanned: 0,
        truncated: false,
        error: {
          code: "INVALID_PATH",
          message: `Invalid contentRegex: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
  }

  const matches: FileSearchMatch[] = [];
  let scanned = 0;
  let truncated = false;

  try {
    const root = await resolveSafePath(request.root ?? ctx.workspaceRoot ?? ".", ctx, cfg);

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (truncated || matches.length >= maxResults) {
        truncated = true;
        return;
      }
      throwIfAborted(ctx.signal);

      let dirents: import("node:fs").Dirent[];
      try {
        dirents = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const dirent of dirents) {
        if (truncated || matches.length >= maxResults) {
          truncated = true;
          return;
        }

        const full = path.join(dir, dirent.name);

        if (dirent.isDirectory()) {
          if (ignore.has(dirent.name) || dirent.name.startsWith(".")) continue;
          if (depth >= maxDepth) continue;
          await walk(full, depth + 1);
          continue;
        }

        if (!dirent.isFile()) continue;
        scanned += 1;

        const ext = path.extname(dirent.name).toLowerCase();
        if (extFilter && ext !== extFilter) continue;
        if (nameNeedle && !dirent.name.toLowerCase().includes(nameNeedle)) continue;

        let size = 0;
        try {
          size = (await fs.stat(full)).size;
        } catch {
          continue;
        }

        if (!contentRegex) {
          matches.push({ path: full, name: dirent.name, size });
          continue;
        }

        if (size > maxFileBytes || !isProbablyTextExt(full)) continue;

        let text: string;
        try {
          const raw = await fs.readFile(full);
          if (looksBinary(raw)) continue;
          text = raw.toString("utf8");
        } catch {
          continue;
        }

        const lines = text.split("\n");
        let hit = false;
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? "";
          const m = contentRegex.exec(line);
          if (m) {
            matches.push({
              path: full,
              name: dirent.name,
              size,
              line: i + 1,
              column: m.index + 1,
              preview: line.slice(0, 240),
            });
            hit = true;
            break;
          }
        }
        if (!hit) continue;
      }
    };

    await walk(root, 0);

    return { ok: true, matches, scanned, truncated };
  } catch (err) {
    const code: FileErrorCode = err instanceof FilePluginError ? err.code : "IO_ERROR";
    return {
      ok: false,
      matches,
      scanned,
      truncated,
      error: { code, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Plugin factory                                                              */
/* -------------------------------------------------------------------------- */

export const VENICE_FILE_PLUGIN_ID = "venice.file";
export const VENICE_FILE_PLUGIN_VERSION = "1.0.0";

export function createVeniceFilePlugin(config?: VeniceFilePluginConfig): ProviderPlugin {
  const cfg = resolveConfig(config);

  const handler: FileHandler = {
    read: (request, ctx) => readFileImpl(request, ctx, cfg),
    stat: (target, ctx) => statImpl(target, ctx, cfg),
    list: (target, ctx) => listImpl(target, ctx, cfg),
    search: (request, ctx) => searchImpl(request, ctx, cfg),
  };

  const tools: PluginToolDefinition[] = [
    {
      name: "read_file",
      description:
        "Read a file from the user's disk and return its contents so you can reason about it. " +
        "Supports text, source code, JSON/YAML/CSV, PDFs (when a parser is installed) and images. " +
        "Paths are sandboxed to the workspace and configured allowed roots.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Absolute path, workspace-relative path, ~/path, or a file:// URL.",
          },
          encoding: {
            type: "string",
            enum: ["auto", "utf-8", "utf-16le", "utf-16be", "latin1"],
            default: "auto",
          },
          maxBytes: {
            type: "integer",
            description: "Maximum number of bytes to read.",
          },
          offset: {
            type: "integer",
            description: "Byte offset to start reading from.",
          },
          as: {
            type: "string",
            enum: ["auto", "text", "base64", "buffer"],
            default: "auto",
          },
          chunk: {
            type: "boolean",
            description: "Split long text into overlapping chunks.",
            default: false,
          },
          includeMetadata: {
            type: "boolean",
            description: "Include size, timestamps and a sha256 hash.",
            default: false,
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    {
      name: "stat_file",
      description: "Return metadata about a file or directory without reading its contents.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    },
    {
      name: "list_directory",
      description: "List the entries of a directory.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    },
    {
      name: "search_files",
      description:
        "Recursively search a directory tree by file name, extension and/or file contents.",
      parameters: {
        type: "object",
        properties: {
          root: { type: "string" },
          nameContains: { type: "string" },
          ext: { type: "string" },
          contentRegex: { type: "string" },
          maxResults: { type: "integer", default: 100 },
          maxDepth: { type: "integer", default: 12 },
        },
        additionalProperties: false,
      },
    },
  ];

  return {
    id: VENICE_FILE_PLUGIN_ID,
    name: "Venice File Handler",
    version: VENICE_FILE_PLUGIN_VERSION,
    capabilities: ["file-handler", "tool"],
    tools,
    handlers: { file: handler },
    initialize(ctx: PluginContext): void {
      ctx.logger?.info("Venice file plugin initialized", {
        allowedRoots: collectAllowedRoots(ctx, cfg),
        maxBytes: cfg.maxBytes,
      });
    },
    async dispose(): Promise<void> {
      /* nothing to release */
    },
  };
}

/** Convenience singleton with default configuration. */
export const veniceFilePlugin: ProviderPlugin = createVeniceFilePlugin();

/** Register the plugin with a host registry. */
export async function register(registry: PluginRegistry): Promise<ProviderPlugin> {
  const plugin = createVeniceFilePlugin();
  await registry.registerPlugin(plugin);
  return plugin;
}

/**
 * Convert a read result into the `content` array expected by a Venice chat
 * completion request. Falls back to a short textual description on failure.
 */
export function toModelContent(result: FileReadResult): ModelContentPart[] {
  if (result.content && result.content.length > 0) return result.content;
  if (result.ok && typeof result.text === "string") {
    return [{ type: "text", text: result.text }];
  }
  const reason = result.error ? `${result.error.code}: ${result.error.message}` : "unknown error";
  return [
    {
      type: "text",
      text: `[Could not read ${result.requestedPath || "file"} — ${reason}]`,
    },
  ];
}

export default veniceFilePlugin;
