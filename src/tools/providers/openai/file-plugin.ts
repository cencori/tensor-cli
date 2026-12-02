/**
 * src/tools/providers/openai/file-plugin.ts
 *
 * OpenAI provider — file plugin.
 *
 * Gives an OpenAI-compatible model the ability to read files off the user's
 * disk and actually *understand* them. Mirrors the Venice provider file plugin
 * on this task branch, but emits OpenAI-style tool definitions and
 * OpenAI-style multimodal content parts (`text` / `image_url`).
 *
 * Capabilities
 *  - read_file      : text, source code, JSON, CSV, HTML, PDF, DOCX, XLSX,
 *                     PPTX, EPUB, images (returned as vision parts), and
 *                     arbitrary binary (metadata / base64).
 *  - list_files     : directory listing with glob filtering + recursion.
 *  - search_files   : literal or regex content search with context lines.
 *  - file_info      : stat + hash + detected type.
 *
 * Safety
 *  - Path sandboxing against a configurable set of roots.
 *  - Symlink escape protection (realpath re-check).
 *  - Byte / line / output-character budgets with explicit truncation notices.
 *  - AbortSignal aware.
 *
 * Zero runtime dependencies beyond Node built-ins.
 */

import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { promises as fsp } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";

/* -------------------------------------------------------------------------- */
/*  Public types                                                              */
/* -------------------------------------------------------------------------- */

export type ToolContentPart =
  | { type: "text"; text: string }
  | {
      type: "image_url";
      image_url: { url: string; detail?: "low" | "high" | "auto" };
    };

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolPluginContext {
  /** Working directory used to resolve relative paths. */
  cwd?: string;
  /** Additional sandbox roots merged with the plugin's configured roots. */
  roots?: string[];
  signal?: AbortSignal;
  logger?: (message: string, meta?: unknown) => void;
}

export interface ToolExecutionResult {
  ok: boolean;
  content: ToolContentPart[];
  summary?: string;
  meta?: Record<string, unknown>;
  error?: string;
}

export interface ToolPlugin {
  id: string;
  name: string;
  description: string;
  tools: ToolDefinition[];
  execute(
    toolName: string,
    args: Record<string, unknown>,
    ctx?: ToolPluginContext,
  ): Promise<ToolExecutionResult>;
}

export interface FilePluginOptions {
  /** Directories the plugin is allowed to read from. Defaults to cwd + home. */
  roots?: string[];
  /** Allow reads outside `roots`. Defaults to false. */
  allowOutsideRoots?: boolean;
  /** Follow symlinks that resolve outside the sandbox. Defaults to false. */
  followSymlinks?: boolean;
  /** Max bytes read from disk for a single file. Defaults to 8 MiB. */
  maxBytes?: number;
  /** Max bytes for an image handed to the vision model. Defaults to 20 MiB. */
  maxImageBytes?: number;
  /** Max characters emitted into the model context. Defaults to 120k. */
  maxOutputChars?: number;
  /** Default line window when the caller does not specify one. */
  defaultLineLimit?: number;
  /** Vision detail hint for image parts. Defaults to "auto". */
  imageDetail?: "low" | "high" | "auto";
  /** Include dotfiles in listings/searches. Defaults to false. */
  includeHidden?: boolean;
  /** Extra directory names to skip while walking. */
  ignoreDirs?: string[];
}

/* -------------------------------------------------------------------------- */
/*  Constants                                                                 */
/* -------------------------------------------------------------------------- */

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_CHARS = 120_000;
const DEFAULT_LINE_LIMIT = 2_000;
const SNIFF_BYTES = 8_192;
const MAX_WALK_ENTRIES = 20_000;

const DEFAULT_IGNORE_DIRS = [
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".cache",
  ".turbo",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".mypy_cache",
  ".pytest_cache",
  "target",
  "vendor",
  ".idea",
  ".vscode",
];

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".text",
  ".md",
  ".markdown",
  ".mdx",
  ".rst",
  ".adoc",
  ".org",
  ".json",
  ".jsonc",
  ".json5",
  ".ndjson",
  ".jsonl",
  ".geojson",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".properties",
  ".env",
  ".csv",
  ".tsv",
  ".psv",
  ".xml",
  ".xsl",
  ".xslt",
  ".svg",
  ".plist",
  ".rss",
  ".atom",
  ".html",
  ".htm",
  ".xhtml",
  ".vue",
  ".svelte",
  ".astro",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".styl",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  ".py",
  ".pyi",
  ".rb",
  ".php",
  ".java",
  ".kt",
  ".kts",
  ".scala",
  ".groovy",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".cxx",
  ".hpp",
  ".hh",
  ".hxx",
  ".m",
  ".mm",
  ".cs",
  ".fs",
  ".fsx",
  ".vb",
  ".go",
  ".rs",
  ".swift",
  ".dart",
  ".lua",
  ".pl",
  ".pm",
  ".r",
  ".jl",
  ".ex",
  ".exs",
  ".erl",
  ".hrl",
  ".clj",
  ".cljs",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".psm1",
  ".bat",
  ".cmd",
  ".sql",
  ".graphql",
  ".gql",
  ".proto",
  ".thrift",
  ".avsc",
  ".dockerfile",
  ".makefile",
  ".mk",
  ".cmake",
  ".gradle",
  ".bazel",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".npmrc",
  ".nvmrc",
  ".lock",
  ".log",
  ".diff",
  ".patch",
  ".srt",
  ".vtt",
  ".ass",
  ".tex",
  ".bib",
  ".sty",
  ".cls",
]);

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".jfif": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
};

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".ndjson": "application/x-ndjson",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".jsx": "text/javascript",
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
  ".sql": "application/sql",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".epub": "application/epub+zip",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

/* -------------------------------------------------------------------------- */
/*  Small utilities                                                           */
/* -------------------------------------------------------------------------- */

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(value >= 10 ? 1 : 2)} ${units[unit]}`;
}

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const head = Math.floor(maxChars * 0.75);
  const tail = maxChars - head;
  return {
    text:
      text.slice(0, head) +
      `\n\n… [truncated ${text.length - maxChars} characters] …\n\n` +
      text.slice(text.length - tail),
    truncated: true,
  };
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, SNIFF_BYTES));
  if (sample.length === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const byte = sample[i] ?? 0;
    if (byte === 0) return true;
    if (byte < 7 || (byte > 14 && byte < 32)) suspicious += 1;
  }
  return suspicious / sample.length > 0.3;
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function stripXmlTags(xml: string): string {
  return decodeXmlEntities(
    xml
      .replace(/<\?[\s\S]*?\?>/g, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<[^>]+>/g, ""),
  );
}

function collectXmlText(xml: string): string {
  return stripXmlTags(xml).replace(/\s+/g, " ").trim();
}

/* -------------------------------------------------------------------------- */
/*  Encoding detection                                                        */
/* -------------------------------------------------------------------------- */

function decodeText(buf: Buffer, forced?: string): { text: string; encoding: string } {
  if (forced && forced !== "auto") {
    const enc = forced.toLowerCase();
    if (enc === "utf-8" || enc === "utf8") return { text: buf.toString("utf8"), encoding: "utf-8" };
    if (enc === "utf-16le" || enc === "utf16le")
      return { text: buf.toString("utf16le"), encoding: "utf-16le" };
    if (enc === "utf-16be" || enc === "utf16be") {
      const swapped = Buffer.from(buf);
      if (swapped.length % 2 === 0) swapped.swap16();
      return { text: swapped.toString("utf16le"), encoding: "utf-16be" };
    }
    if (enc === "latin1" || enc === "binary" || enc === "iso-8859-1") {
      return { text: buf.toString("latin1"), encoding: "latin1" };
    }
    if (enc === "ascii") return { text: buf.toString("ascii"), encoding: "ascii" };
    return { text: buf.toString("utf8"), encoding: "utf-8" };
  }

  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString("utf8"), encoding: "utf-8" };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString("utf16le"), encoding: "utf-16le" };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    if (swapped.length % 2 === 0) swapped.swap16();
    return { text: swapped.toString("utf16le"), encoding: "utf-16be" };
  }

  const utf8 = buf.toString("utf8");
  if (!utf8.includes("\uFFFD")) return { text: utf8, encoding: "utf-8" };

  // A literal U+FFFD in the source is legitimate; only fall back when the
  // replacement characters were produced by the decoder itself.
  const literalReplacement = buf.includes(Buffer.from([0xef, 0xbf, 0xbd]));
  if (literalReplacement) return { text: utf8, encoding: "utf-8" };

  return { text: buf.toString("latin1"), encoding: "latin1" };
}

/* -------------------------------------------------------------------------- */
/*  Type detection                                                            */
/* -------------------------------------------------------------------------- */

export type FileKind =
  | "text"
  | "image"
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "epub"
  | "zip"
  | "audio"
  | "video"
  | "binary";

function detectKind(filePath: string, buf: Buffer): FileKind {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath).toLowerCase();

  if (IMAGE_MIME[ext]) return "image";
  if (ext === ".pdf") return "pdf";
  if (ext === ".docx") return "docx";
  if (ext === ".xlsx" || ext === ".xlsm") return "xlsx";
  if (ext === ".pptx") return "pptx";
  if (ext === ".epub") return "epub";
  if (ext === ".zip" || ext === ".jar" || ext === ".apk") return "zip";
  if (ext === ".mp3" || ext === ".wav" || ext === ".ogg" || ext === ".flac" || ext === ".m4a") {
    return "audio";
  }
  if (ext === ".mp4" || ext === ".mov" || ext === ".webm" || ext === ".mkv" || ext === ".avi") {
    return "video";
  }

  // Magic-byte sniffing for extension-less or mislabelled files.
  if (buf.length >= 4) {
    const magic = buf.subarray(0, 4).toString("latin1");
    if (magic === "%PDF") return "pdf";
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image";
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image";
    if (magic === "GIF8") return "image";
    if (magic === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image";
    if (
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)
    ) {
      if (ext === ".docx") return "docx";
      if (ext === ".xlsx") return "xlsx";
      if (ext === ".pptx") return "pptx";
      if (ext === ".epub") return "epub";
      return "zip";
    }
  }

  if (TEXT_EXTENSIONS.has(ext)) return "text";
  if (base === "dockerfile" || base === "makefile" || base === "license" || base === "readme") {
    return "text";
  }
  if (looksBinary(buf)) return "binary";
  return "text";
}

function mimeFor(filePath: string, kind: FileKind): string {
  const ext = path.extname(filePath).toLowerCase();
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  if (kind === "image") return IMAGE_MIME[ext] ?? "image/png";
  if (kind === "text") return "text/plain";
  return "application/octet-stream";
}

/* -------------------------------------------------------------------------- */
/*  Glob matching                                                             */
/* -------------------------------------------------------------------------- */

function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        let j = i + 2;
        if (glob[j] === "/") j += 1;
        const atSegmentStart = i === 0 || glob[i - 1] === "/";
        out += atSegmentStart ? "(?:.*/)?" : ".*";
        i = j - 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      const close = glob.indexOf("]", i + 1);
      if (close === -1) {
        out += "\\[";
      } else {
        let cls = glob.slice(i + 1, close);
        if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
        out += `[${cls}]`;
        i = close;
      }
    } else if (ch === "{") {
      const close = glob.indexOf("}", i + 1);
      if (close === -1) {
        out += "\\{";
      } else {
        const options = glob
          .slice(i + 1, close)
          .split(",")
          .map((part) => escapeRegExp(part.trim()));
        out += `(?:${options.join("|")})`;
        i = close;
      }
    } else {
      out += escapeRegExp(ch ?? "");
    }
  }
  return new RegExp(`^${out}$`, "i");
}

function matchesGlob(relPath: string, glob: string): boolean {
  const normalized = relPath.split(path.sep).join("/");
  const re = globToRegExp(glob);
  if (re.test(normalized)) return true;
  if (!glob.includes("/")) return re.test(path.basename(normalized));
  return false;
}

/* -------------------------------------------------------------------------- */
/*  ZIP reader (DOCX / XLSX / PPTX / EPUB)                                    */
/* -------------------------------------------------------------------------- */

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

function readZipEntries(buf: Buffer): ZipEntry[] {
  const EOCD_SIG = 0x06054b50;
  const minStart = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minStart; i -= 1) {
    if (i + 4 <= buf.length && buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) return [];

  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];

  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > buf.length) break;
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntry(buf: Buffer, entry: ZipEntry): Buffer | null {
  const lo = entry.localOffset;
  if (lo + 30 > buf.length) return null;
  if (buf.readUInt32LE(lo) !== 0x04034b50) return null;
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  const start = lo + 30 + nameLen + extraLen;
  const end = Math.min(buf.length, start + entry.compressedSize);
  const data = buf.subarray(start, end);
  if (entry.method === 0) return Buffer.from(data);
  if (entry.method === 8) {
    try {
      return zlib.inflateRawSync(data);
    } catch {
      return null;
    }
  }
  return null;
}

function zipEntryText(buf: Buffer, entry: ZipEntry): string {
  const raw = readZipEntry(buf, entry);
  return raw ? raw.toString("utf8") : "";
}

/* -------------------------------------------------------------------------- */
/*  Format extractors                                                         */
/* -------------------------------------------------------------------------- */

function extractDocxText(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const doc = entries.find((e) => e.name === "word/document.xml");
  if (!doc) return "";
  const xml = zipEntryText(buf, doc);
  return decodeXmlEntities(
    xml
      .replace(/<w:tab\b[^>]*\/>/g, "\t")
      .replace(/<w:br\b[^>]*\/>/g, "\n")
      .replace(/<\/w:p>/g, "\n")
      .replace(/<\/w:tr>/g, "\n")
      .replace(/<\/w:tc>/g, "\t")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractXlsxText(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const sharedEntry = entries.find((e) => e.name === "xl/sharedStrings.xml");
  const shared: string[] = [];
  if (sharedEntry) {
    const xml = zipEntryText(buf, sharedEntry);
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m: RegExpExecArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: regex exec loop
    while ((m = siRe.exec(xml))) shared.push(collectXmlText(m[1] ?? ""));
  }

  const sheets = entries
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const out: string[] = [];
  for (const sheet of sheets) {
    const xml = zipEntryText(buf, sheet);
    if (!xml) continue;
    out.push(`# ${sheet.name}`);
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    for (const rm of xml.matchAll(rowRe)) {
      const cells: string[] = [];
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      for (const cm of (rm[1] ?? "").matchAll(cellRe)) {
        const attrs = cm[1] ?? "";
        const body = cm[2] ?? "";
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1];
        const value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
        const inline = /<is>([\s\S]*?)<\/is>/.exec(body)?.[1];
        if (type === "s" && value != null) {
          cells.push(shared[parseInt(value, 10)] ?? "");
        } else if (type === "inlineStr" && inline != null) {
          cells.push(collectXmlText(inline));
        } else if (value != null) {
          cells.push(decodeXmlEntities(value));
        } else {
          cells.push("");
        }
      }
      out.push(cells.join("\t"));
    }
    out.push("");
  }
  return out.join("\n").trim();
}

function extractPptxText(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const slides = entries
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const out: string[] = [];
  for (const slide of slides) {
    const xml = zipEntryText(buf, slide);
    if (!xml) continue;
    const texts: string[] = [];
    const tRe = /<a:t>([\s\S]*?)<\/a:t>/g;
    for (const m of xml.matchAll(tRe)) texts.push(decodeXmlEntities(m[1] ?? ""));
    out.push(`# ${slide.name}`);
    out.push(texts.join("\n"));
    out.push("");
  }
  return out.join("\n").trim();
}

function extractEpubText(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const docs = entries
    .filter((e) => /\.(x?html?|xhtml)$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const out: string[] = [];
  for (const doc of docs) {
    const raw = zipEntryText(buf, doc);
    if (!raw) continue;
    out.push(htmlToText(raw));
    out.push("");
  }
  return out.join("\n").trim();
}

function htmlToText(html: string): string {
  return decodeXmlEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, "")
      .replace(/<style\b[\s\S]*?<\/style>/gi, "")
      .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(br|hr)\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|blockquote|pre)>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "- ")
      .replace(/<td\b[^>]*>/gi, "\t")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* -------------------------------------------------------------------------- */
/*  PDF text extraction                                                       */
/* -------------------------------------------------------------------------- */

function readPdfLiteralString(source: string, start: number): { value: string; next: number } {
  let depth = 1;
  let i = start + 1;
  let out = "";
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === "\\") {
      const next = source[i + 1];
      switch (next) {
        case "n":
          out += "\n";
          i += 2;
          break;
        case "r":
          out += "\r";
          i += 2;
          break;
        case "t":
          out += "\t";
          i += 2;
          break;
        case "b":
          out += "\b";
          i += 2;
          break;
        case "f":
          out += "\f";
          i += 2;
          break;
        case "(":
          out += "(";
          i += 2;
          break;
        case ")":
          out += ")";
          i += 2;
          break;
        case "\\":
          out += "\\";
          i += 2;
          break;
        case "\n":
          i += 2;
          break;
        case "\r":
          i += source[i + 2] === "\n" ? 3 : 2;
          break;
        default: {
          const octal = /^[0-7]{1,3}/.exec(source.slice(i + 1));
          if (octal) {
            out += String.fromCharCode(parseInt(octal[0], 8));
            i += 1 + octal[0].length;
          } else {
            out += next ?? "";
            i += 2;
          }
        }
      }
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        i += 1;
        break;
      }
    }
    out += ch;
    i += 1;
  }
  return { value: out, next: i };
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/[^0-9a-fA-F]/g, "");
  const padded = clean.length % 2 === 0 ? clean : `${clean}0`;
  const bytes = Buffer.from(padded, "hex");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(2));
    if (swapped.length % 2 === 0) swapped.swap16();
    return swapped.toString("utf16le");
  }
  return bytes.toString("latin1");
}

function decodePdfContent(source: string): string {
  const lines: string[] = [];
  let current = "";
  let i = 0;

  const flush = () => {
    if (current.trim()) lines.push(current.trimEnd());
    current = "";
  };

  while (i < source.length) {
    const ch = source[i];

    if (ch === "(") {
      const { value, next } = readPdfLiteralString(source, i);
      current += value;
      i = next;
      continue;
    }

    if (ch === "<" && source[i + 1] !== "<") {
      const close = source.indexOf(">", i);
      if (close !== -1) {
        current += decodePdfHexString(source.slice(i + 1, close));
        i = close + 1;
        continue;
      }
    }

    if (ch === "T" && (source[i + 1] === "d" || source[i + 1] === "D" || source[i + 1] === "*")) {
      flush();
      i += 2;
      continue;
    }

    if (ch === "T" && source[i + 1] === "J") {
      i += 2;
      continue;
    }

    if (ch === "E" && source.startsWith("ET", i)) {
      flush();
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"') {
      flush();
      i += 1;
      continue;
    }

    i += 1;
  }

  flush();
  return lines.join("\n");
}

function extractPdfText(buf: Buffer): string {
  const raw = buf.toString("latin1");
  const chunks: string[] = [];
  const streamRe = /stream\r?\n?/g;
  let match: RegExpExecArray | null = streamRe.exec(raw);

  while (match) {
    const start = match.index + match[0].length;
    const end = raw.indexOf("endstream", start);
    if (end === -1) break;

    const dictStart = raw.lastIndexOf("<<", match.index);
    const dict = dictStart === -1 ? "" : raw.slice(dictStart, match.index);

    let data = Buffer.from(raw.slice(start, end), "latin1");
    while (data.length && (data[data.length - 1] === 0x0a || data[data.length - 1] === 0x0d)) {
      data = data.subarray(0, data.length - 1);
    }

    if (/FlateDecode/.test(dict)) {
      try {
        data = zlib.inflateSync(data);
      } catch {
        try {
          data = zlib.inflateRawSync(data);
        } catch {
          streamRe.lastIndex = end + 9;
          match = streamRe.exec(raw);
          continue;
        }
      }
    }

    chunks.push(data.toString("latin1"));
    streamRe.lastIndex = end + 9;
    match = streamRe.exec(raw);
  }

  const text = decodePdfContent(chunks.join("\n"));
  return text
    .replace(new RegExp(String.fromCharCode(0), "g"), "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* -------------------------------------------------------------------------- */
/*  Path sandbox                                                              */
/* -------------------------------------------------------------------------- */

interface ResolvedPath {
  absolute: string;
  relative: string;
  root: string;
}

async function resolveSandboxedPath(
  input: string,
  roots: string[],
  options: Required<Pick<FilePluginOptions, "allowOutsideRoots" | "followSymlinks">>,
  cwd: string,
): Promise<ResolvedPath> {
  if (typeof input !== "string" || input.trim() === "") {
    throw new Error('A non-empty "path" argument is required.');
  }

  const expanded = expandHome(input.trim());
  const absolute = path.resolve(cwd, expanded);

  const containingRoot = roots.find((root) => isInside(absolute, root));

  if (!containingRoot && !options.allowOutsideRoots) {
    throw new Error(
      `Access denied: "${absolute}" is outside the allowed roots (${roots.join(", ")}).`,
    );
  }

  let real = absolute;
  try {
    real = await fsp.realpath(absolute);
  } catch {
    // File may not exist yet; the caller will surface a clearer error.
  }

  if (!options.followSymlinks && real !== absolute) {
    const realRoot = roots.find((root) => isInside(real, root));
    if (!realRoot && !options.allowOutsideRoots) {
      throw new Error(
        `Access denied: "${absolute}" resolves through a symlink to "${real}", which is outside the allowed roots.`,
      );
    }
  }

  const root = containingRoot ?? roots[0] ?? cwd;
  return {
    absolute: real,
    relative: path.relative(root, real) || path.basename(real),
    root,
  };
}

/* -------------------------------------------------------------------------- */
/*  Directory walking                                                         */
/* -------------------------------------------------------------------------- */

interface WalkEntry {
  absolute: string;
  relative: string;
  isDirectory: boolean;
  size: number;
}

async function collectEntries(
  root: string,
  opts: {
    maxDepth: number;
    includeHidden: boolean;
    ignoreDirs: Set<string>;
    limit: number;
    signal?: AbortSignal;
  },
): Promise<{ entries: WalkEntry[]; truncated: boolean }> {
  const results: WalkEntry[] = [];
  let truncated = false;

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (truncated) return;
    if (opts.signal?.aborted) throw new Error("Operation aborted.");

    let dirents: Dirent[];
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (opts.signal?.aborted) throw new Error("Operation aborted.");
      if (results.length >= opts.limit) {
        truncated = true;
        return;
      }
      if (!opts.includeHidden && dirent.name.startsWith(".")) continue;

      const absolute = path.join(dir, dirent.name);
      const relative = path.relative(root, absolute) || dirent.name;

      if (dirent.isDirectory()) {
        if (opts.ignoreDirs.has(dirent.name)) continue;
        results.push({ absolute, relative, isDirectory: true, size: 0 });
        if (depth + 1 < opts.maxDepth) await visit(absolute, depth + 1);
      } else if (dirent.isFile()) {
        let size = 0;
        try {
          size = (await fsp.stat(absolute)).size;
        } catch {
          size = 0;
        }
        results.push({ absolute, relative, isDirectory: false, size });
      }
    }
  };

  await visit(root, 0);
  return { entries: results, truncated };
}

/* -------------------------------------------------------------------------- */
/*  Line windowing                                                            */
/* -------------------------------------------------------------------------- */

function windowLines(
  text: string,
  offset: number,
  limit: number,
): { text: string; startLine: number; endLine: number; totalLines: number } {
  const lines = text.split(/\r\n|\r|\n/);
  const totalLines = lines.length;
  const start = Math.max(1, Math.floor(offset) || 1);
  const count = Math.max(1, Math.floor(limit) || DEFAULT_LINE_LIMIT);
  const slice = lines.slice(start - 1, start - 1 + count);
  return {
    text: slice.join("\n"),
    startLine: start,
    endLine: Math.min(totalLines, start - 1 + slice.length),
    totalLines,
  };
}

/* -------------------------------------------------------------------------- */
/*  Tool schemas                                                              */
/* -------------------------------------------------------------------------- */

export const openaiFileTools: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a file from the user's disk and return its contents so you can reason about it. " +
        "Handles plain text and source code, JSON/YAML/CSV/HTML, PDF, Word (.docx), Excel (.xlsx), " +
        "PowerPoint (.pptx), EPUB, and images (returned as vision input). " +
        'Use "offset" and "limit" to page through large text files.',
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              'Absolute path, or a path relative to the working directory. "~" is expanded.',
          },
          offset: {
            type: "integer",
            description: "1-based line number to start reading from. Defaults to 1.",
            minimum: 1,
          },
          limit: {
            type: "integer",
            description: "Maximum number of lines to return. Defaults to 2000.",
            minimum: 1,
          },
          mode: {
            type: "string",
            enum: ["auto", "text", "base64", "meta"],
            description:
              "auto (default) extracts readable content; text forces a text decode; " +
              "base64 returns raw bytes; meta returns only metadata.",
          },
          encoding: {
            type: "string",
            enum: ["auto", "utf-8", "utf-16le", "utf-16be", "latin1", "ascii"],
            description: "Force a text encoding instead of auto-detecting.",
          },
          maxBytes: {
            type: "integer",
            description: "Cap on bytes read from disk for this call.",
            minimum: 1,
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description:
        "List files and directories under a path. Supports recursion, depth limits, and glob filtering.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Directory to list. Defaults to the working directory.",
          },
          recursive: {
            type: "boolean",
            description: "Recurse into subdirectories. Defaults to false.",
          },
          depth: {
            type: "integer",
            description: "Maximum recursion depth when recursive is true. Defaults to 3.",
            minimum: 1,
          },
          glob: {
            type: "string",
            description: 'Glob filter, e.g. "**/*.ts" or "*.md". Supports *, **, ?, {a,b}, [abc].',
          },
          limit: {
            type: "integer",
            description: "Maximum entries to return. Defaults to 500.",
            minimum: 1,
          },
          includeHidden: { type: "boolean", description: "Include dotfiles. Defaults to false." },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description:
        "Search file contents for a literal string or regular expression and return matching lines with context.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "File or directory to search. Defaults to the working directory.",
          },
          query: { type: "string", description: "Text or pattern to search for." },
          regex: {
            type: "boolean",
            description: "Treat query as a JavaScript regular expression. Defaults to false.",
          },
          ignoreCase: {
            type: "boolean",
            description: "Case-insensitive matching. Defaults to true.",
          },
          glob: { type: "string", description: "Restrict the search to files matching this glob." },
          contextLines: {
            type: "integer",
            description: "Lines of context around each match. Defaults to 2.",
            minimum: 0,
          },
          limit: {
            type: "integer",
            description: "Maximum matches to return. Defaults to 100.",
            minimum: 1,
          },
          includeHidden: { type: "boolean", description: "Include dotfiles. Defaults to false." },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "file_info",
      description:
        "Return metadata for a file: size, timestamps, detected type, MIME type, and SHA-256 hash.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to inspect." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
];

/* -------------------------------------------------------------------------- */
/*  Plugin factory                                                            */
/* -------------------------------------------------------------------------- */

export function createOpenAIFilePlugin(options: FilePluginOptions = {}): ToolPlugin {
  const configuredRoots = (options.roots ?? [process.cwd(), os.homedir()])
    .map((root) => path.resolve(expandHome(root)))
    .filter((root, index, all) => all.indexOf(root) === index);

  const settings = {
    allowOutsideRoots: options.allowOutsideRoots ?? false,
    followSymlinks: options.followSymlinks ?? false,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
    maxImageBytes: options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
    maxOutputChars: options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
    defaultLineLimit: options.defaultLineLimit ?? DEFAULT_LINE_LIMIT,
    imageDetail: options.imageDetail ?? ("auto" as const),
    includeHidden: options.includeHidden ?? false,
    ignoreDirs: new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]),
  };

  const rootsFor = (ctx?: ToolPluginContext): string[] => {
    const extra = (ctx?.roots ?? []).map((root) => path.resolve(expandHome(root)));
    return [...configuredRoots, ...extra].filter((root, index, all) => all.indexOf(root) === index);
  };

  const cwdFor = (ctx?: ToolPluginContext): string => path.resolve(ctx?.cwd ?? process.cwd());

  /* ----------------------------- read_file ------------------------------ */

  async function readFile(
    args: Record<string, unknown>,
    ctx?: ToolPluginContext,
  ): Promise<ToolExecutionResult> {
    const roots = rootsFor(ctx);
    const cwd = cwdFor(ctx);
    const resolved = await resolveSandboxedPath(String(args.path ?? ""), roots, settings, cwd);

    const stat = await fsp.stat(resolved.absolute);
    if (stat.isDirectory()) {
      return {
        ok: false,
        content: [
          {
            type: "text",
            text: `"${resolved.absolute}" is a directory. Use list_files to enumerate it.`,
          },
        ],
        error: "EISDIR",
      };
    }

    const mode = String(args.mode ?? "auto").toLowerCase();
    const maxBytes = Math.max(
      1,
      Math.min(Number(args.maxBytes) || settings.maxBytes, settings.maxBytes),
    );

    const handle = await fsp.open(resolved.absolute, "r");
    let buf: Buffer;
    try {
      const readSize = Math.min(stat.size, maxBytes);
      buf = Buffer.alloc(readSize);
      await handle.read(buf, 0, readSize, 0);
    } finally {
      await handle.close();
    }

    const kind = detectKind(resolved.absolute, buf);
    const mime = mimeFor(resolved.absolute, kind);
    const digest = sha256(buf);
    const byteTruncated = stat.size > buf.length;

    const meta: Record<string, unknown> = {
      path: resolved.absolute,
      relativePath: resolved.relative,
      size: stat.size,
      bytesRead: buf.length,
      mimeType: mime,
      kind,
      sha256: digest,
      modifiedAt: stat.mtime.toISOString(),
      byteTruncated,
    };

    const header = [
      `File: ${resolved.absolute}`,
      `Type: ${kind} (${mime})`,
      `Size: ${formatBytes(stat.size)}${byteTruncated ? ` — read first ${formatBytes(buf.length)}` : ""}`,
      `Modified: ${stat.mtime.toISOString()}`,
    ].join("\n");

    if (mode === "meta") {
      return {
        ok: true,
        content: [{ type: "text", text: header }],
        summary: `Metadata for ${resolved.relative} (${kind}, ${formatBytes(stat.size)}).`,
        meta,
      };
    }

    if (mode === "base64") {
      const encoded = buf.toString("base64");
      const capped = truncateText(encoded, settings.maxOutputChars);
      return {
        ok: true,
        content: [
          {
            type: "text",
            text: `${header}\nEncoding: base64\n\n${capped.text}`,
          },
        ],
        summary: `Base64 payload for ${resolved.relative}.`,
        meta: { ...meta, truncated: capped.truncated },
      };
    }

    /* ------------------------------ images ----------------------------- */

    if (kind === "image" && mode !== "text") {
      if (buf.length > settings.maxImageBytes) {
        return {
          ok: false,
          content: [
            {
              type: "text",
              text: `${header}\n\nImage exceeds the ${formatBytes(settings.maxImageBytes)} vision limit. Use mode "meta" or raise maxImageBytes.`,
            },
          ],
          error: "EIMAGE_TOO_LARGE",
          meta,
        };
      }
      const dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
      return {
        ok: true,
        content: [
          { type: "text", text: header },
          { type: "image_url", image_url: { url: dataUrl, detail: settings.imageDetail } },
        ],
        summary: `Image ${resolved.relative} attached for visual analysis.`,
        meta,
      };
    }

    /* --------------------------- rich documents ------------------------ */

    let extracted: string | null = null;
    let extractor = "";

    try {
      if (kind === "pdf") {
        extracted = extractPdfText(buf);
        extractor = "pdf";
      } else if (kind === "docx") {
        extracted = extractDocxText(buf);
        extractor = "docx";
      } else if (kind === "xlsx") {
        extracted = extractXlsxText(buf);
        extractor = "xlsx";
      } else if (kind === "pptx") {
        extracted = extractPptxText(buf);
        extractor = "pptx";
      } else if (kind === "epub") {
        extracted = extractEpubText(buf);
        extractor = "epub";
      }
    } catch (error) {
      extracted = null;
      ctx?.logger?.("file-plugin: extraction failed", {
        path: resolved.absolute,
        kind,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (extracted !== null && extracted.trim().length > 0) {
      const windowed = windowLines(
        extracted,
        Number(args.offset) || 1,
        Number(args.limit) || settings.defaultLineLimit,
      );
      const capped = truncateText(windowed.text, settings.maxOutputChars);
      const rangeNote =
        windowed.totalLines > windowed.endLine - windowed.startLine + 1
          ? `\n\n[lines ${windowed.startLine}-${windowed.endLine} of ${windowed.totalLines}]`
          : "";
      return {
        ok: true,
        content: [
          {
            type: "text",
            text: `${header}\nExtracted via: ${extractor}\n\n---\n${capped.text}${rangeNote}`,
          },
        ],
        summary: `Extracted ${windowed.endLine - windowed.startLine + 1} line(s) from ${resolved.relative} (${extractor}).`,
        meta: {
          ...meta,
          extractor,
          startLine: windowed.startLine,
          endLine: windowed.endLine,
          totalLines: windowed.totalLines,
          truncated: capped.truncated,
        },
      };
    }

    /* ------------------------------ binary ----------------------------- */

    if (kind === "binary" || kind === "zip" || kind === "audio" || kind === "video") {
      return {
        ok: true,
        content: [
          {
            type: "text",
            text:
              `${header}\n\nThis file is binary and no text could be extracted. ` +
              `Re-run with mode "base64" if you need the raw bytes, or mode "meta" for metadata only.`,
          },
        ],
        summary: `Binary file ${resolved.relative} (${mime}).`,
        meta,
      };
    }

    /* ------------------------------- text ------------------------------ */

    const decoded = decodeText(buf, args.encoding ? String(args.encoding) : undefined);
    let text = decoded.text;

    if (kind === "text" && /\.(html?|xhtml)$/i.test(resolved.absolute)) {
      text = htmlToText(text);
    }

    const windowed = windowLines(
      text,
      Number(args.offset) || 1,
      Number(args.limit) || settings.defaultLineLimit,
    );
    const capped = truncateText(windowed.text, settings.maxOutputChars);
    const rangeNote =
      windowed.totalLines > windowed.endLine - windowed.startLine + 1
        ? `\n\n[lines ${windowed.startLine}-${windowed.endLine} of ${windowed.totalLines}]`
        : "";

    return {
      ok: true,
      content: [
        {
          type: "text",
          text: `${header}\nEncoding: ${decoded.encoding}\n\n---\n${capped.text}${rangeNote}`,
        },
      ],
      summary: `Read ${windowed.endLine - windowed.startLine + 1} line(s) from ${resolved.relative}.`,
      meta: {
        ...meta,
        encoding: decoded.encoding,
        startLine: windowed.startLine,
        endLine: windowed.endLine,
        totalLines: windowed.totalLines,
        truncated: capped.truncated,
      },
    };
  }

  /* ----------------------------- list_files ----------------------------- */

  async function listFiles(
    args: Record<string, unknown>,
    ctx?: ToolPluginContext,
  ): Promise<ToolExecutionResult> {
    const roots = rootsFor(ctx);
    const cwd = cwdFor(ctx);
    const target = args.path ? String(args.path) : ".";
    const resolved = await resolveSandboxedPath(target, roots, settings, cwd);

    const stat = await fsp.stat(resolved.absolute);
    const recursive = Boolean(args.recursive);
    const depth = Math.max(1, Math.min(Number(args.depth) || 3, 12));
    const limit = Math.max(1, Math.min(Number(args.limit) || 500, 5_000));
    const includeHidden =
      args.includeHidden === undefined ? settings.includeHidden : Boolean(args.includeHidden);
    const glob = args.glob ? String(args.glob) : null;

    if (stat.isFile()) {
      return {
        ok: true,
        content: [
          {
            type: "text",
            text: `${resolved.absolute} (${formatBytes(stat.size)})`,
          },
        ],
        summary: `Single file: ${resolved.relative}.`,
        meta: { path: resolved.absolute, entries: 1 },
      };
    }

    const { entries, truncated } = await collectEntries(resolved.absolute, {
      maxDepth: recursive ? depth : 1,
      includeHidden,
      ignoreDirs: settings.ignoreDirs,
      limit,
      signal: ctx?.signal,
    });

    const filtered = glob
      ? entries.filter((entry) => entry.isDirectory || matchesGlob(entry.relative, glob))
      : entries;

    const lines = filtered.map((entry) => {
      const suffix = entry.isDirectory ? "/" : `  ${formatBytes(entry.size)}`;
      return `${entry.relative}${suffix}`;
    });

    const body = lines.length ? lines.join("\n") : "(no matching entries)";
    const notes: string[] = [];
    if (truncated) notes.push(`listing capped at ${limit} entries`);
    if (glob) notes.push(`filtered by glob "${glob}"`);

    return {
      ok: true,
      content: [
        {
          type: "text",
          text:
            `Directory: ${resolved.absolute}\n` +
            `Entries: ${filtered.length}${notes.length ? ` (${notes.join("; ")})` : ""}\n\n` +
            body,
        },
      ],
      summary: `Listed ${filtered.length} entr${filtered.length === 1 ? "y" : "ies"} under ${resolved.relative}.`,
      meta: {
        path: resolved.absolute,
        count: filtered.length,
        truncated,
        glob,
      },
    };
  }

  /* ---------------------------- search_files ---------------------------- */

  async function searchFiles(
    args: Record<string, unknown>,
    ctx?: ToolPluginContext,
  ): Promise<ToolExecutionResult> {
    const roots = rootsFor(ctx);
    const cwd = cwdFor(ctx);
    const query = String(args.query ?? "");
    if (!query) {
      return {
        ok: false,
        content: [{ type: "text", text: 'A non-empty "query" argument is required.' }],
        error: "EINVALIDQUERY",
      };
    }

    const resolved = await resolveSandboxedPath(
      args.path ? String(args.path) : ".",
      roots,
      settings,
      cwd,
    );

    const useRegex = Boolean(args.regex);
    const ignoreCase = args.ignoreCase === undefined ? true : Boolean(args.ignoreCase);
    const contextLines = Math.max(0, Math.min(Number(args.contextLines) || 2, 20));
    const limit = Math.max(1, Math.min(Number(args.limit) || 100, 1_000));
    const glob = args.glob ? String(args.glob) : null;
    const includeHidden =
      args.includeHidden === undefined ? settings.includeHidden : Boolean(args.includeHidden);

    let matcher: RegExp;
    try {
      matcher = useRegex
        ? new RegExp(query, ignoreCase ? "i" : "")
        : new RegExp(escapeRegExp(query), ignoreCase ? "i" : "");
    } catch (error) {
      return {
        ok: false,
        content: [
          {
            type: "text",
            text: `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        error: "EINVALIDREGEX",
      };
    }

    const stat = await fsp.stat(resolved.absolute);
    let candidates: WalkEntry[];

    if (stat.isFile()) {
      candidates = [
        {
          absolute: resolved.absolute,
          relative: path.basename(resolved.absolute),
          isDirectory: false,
          size: stat.size,
        },
      ];
    } else {
      const walked = await collectEntries(resolved.absolute, {
        maxDepth: 12,
        includeHidden,
        ignoreDirs: settings.ignoreDirs,
        limit: MAX_WALK_ENTRIES,
        signal: ctx?.signal,
      });
      candidates = walked.entries.filter((entry) => !entry.isDirectory);
    }

    if (glob) {
      candidates = candidates.filter((entry) => matchesGlob(entry.relative, glob));
    }

    const matches: string[] = [];
    let scanned = 0;
    let skippedBinary = 0;
    let hitLimit = false;

    for (const candidate of candidates) {
      if (hitLimit) break;
      if (ctx?.signal?.aborted) throw new Error("Operation aborted.");
      if (candidate.size > settings.maxBytes) continue;

      let buf: Buffer;
      try {
        buf = await fsp.readFile(candidate.absolute);
      } catch {
        continue;
      }

      const kind = detectKind(candidate.absolute, buf);
      if (kind !== "text") {
        skippedBinary += 1;
        continue;
      }

      scanned += 1;
      const { text } = decodeText(buf);
      const lines = text.split(/\r\n|\r|\n/);

      for (let i = 0; i < lines.length; i += 1) {
        matcher.lastIndex = 0;
        if (!matcher.test(lines[i] ?? "")) continue;

        const from = Math.max(0, i - contextLines);
        const to = Math.min(lines.length - 1, i + contextLines);
        const block: string[] = [`${candidate.relative}:${i + 1}`];
        for (let j = from; j <= to; j += 1) {
          const marker = j === i ? ">" : " ";
          block.push(`${marker} ${String(j + 1).padStart(5, " ")} | ${lines[j]}`);
        }
        matches.push(block.join("\n"));

        if (matches.length >= limit) {
          hitLimit = true;
          break;
        }
      }
    }

    const body = matches.length
      ? matches.join("\n\n")
      : `No matches for ${useRegex ? "pattern" : "text"} "${query}".`;

    return {
      ok: true,
      content: [
        {
          type: "text",
          text:
            `Search root: ${resolved.absolute}\n` +
            `Query: ${query}${useRegex ? " (regex)" : ""}\n` +
            `Files scanned: ${scanned}${skippedBinary ? ` (${skippedBinary} binary skipped)` : ""}\n` +
            `Matches: ${matches.length}${hitLimit ? ` (capped at ${limit})` : ""}\n\n` +
            body,
        },
      ],
      summary: `${matches.length} match(es) for "${query}" across ${scanned} file(s).`,
      meta: {
        path: resolved.absolute,
        query,
        regex: useRegex,
        matches: matches.length,
        filesScanned: scanned,
        truncated: hitLimit,
      },
    };
  }

  /* ------------------------------ file_info ----------------------------- */

  async function fileInfo(
    args: Record<string, unknown>,
    ctx?: ToolPluginContext,
  ): Promise<ToolExecutionResult> {
    const roots = rootsFor(ctx);
    const cwd = cwdFor(ctx);
    const resolved = await resolveSandboxedPath(String(args.path ?? ""), roots, settings, cwd);

    const stat = await fsp.stat(resolved.absolute);
    const handle = await fsp.open(resolved.absolute, "r");
    let buf: Buffer;
    try {
      const readSize = Math.min(stat.size, Math.min(settings.maxBytes, 1024 * 1024));
      buf = Buffer.alloc(readSize);
      await handle.read(buf, 0, readSize, 0);
    } finally {
      await handle.close();
    }

    const kind = detectKind(resolved.absolute, buf);
    const mime = mimeFor(resolved.absolute, kind);
    const digest = sha256(buf);

    const lines = [
      `Path: ${resolved.absolute}`,
      `Relative: ${resolved.relative}`,
      `Kind: ${stat.isDirectory() ? "directory" : kind}`,
      `MIME: ${mime}`,
      `Size: ${formatBytes(stat.size)} (${stat.size} bytes)`,
      `Created: ${stat.birthtime.toISOString()}`,
      `Modified: ${stat.mtime.toISOString()}`,
      `Accessed: ${stat.atime.toISOString()}`,
      `Mode: ${(stat.mode & 0o777).toString(8)}`,
      `SHA-256: ${digest}`,
    ];

    return {
      ok: true,
      content: [{ type: "text", text: lines.join("\n") }],
      summary: `Metadata for ${resolved.relative}.`,
      meta: {
        path: resolved.absolute,
        relativePath: resolved.relative,
        kind,
        mimeType: mime,
        size: stat.size,
        sha256: digest,
        isDirectory: stat.isDirectory(),
      },
    };
  }

  /* ------------------------------- dispatch ----------------------------- */

  const handlers: Record<
    string,
    (args: Record<string, unknown>, ctx?: ToolPluginContext) => Promise<ToolExecutionResult>
  > = {
    read_file: readFile,
    list_files: listFiles,
    search_files: searchFiles,
    file_info: fileInfo,
  };

  return {
    id: "openai.file",
    name: "File Access",
    description:
      "Reads files from the user's disk and converts them into model-readable content, " +
      "including text, source code, PDF, Office documents, EPUB, and images.",
    tools: openaiFileTools,

    async execute(toolName, args, ctx) {
      const handler = handlers[toolName];
      if (!handler) {
        return {
          ok: false,
          content: [{ type: "text", text: `Unknown tool "${toolName}".` }],
          error: "EUNKNOWNTOOL",
        };
      }

      try {
        return await handler(args ?? {}, ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code =
          error && typeof error === "object" && "code" in error
            ? String((error as { code?: unknown }).code)
            : "EFILEPLUGIN";

        ctx?.logger?.("file-plugin: tool failed", { toolName, message, code });

        return {
          ok: false,
          content: [{ type: "text", text: `Failed to run ${toolName}: ${message}` }],
          error: code,
        };
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  Default instance                                                          */
/* -------------------------------------------------------------------------- */

export const openaiFilePlugin: ToolPlugin = createOpenAIFilePlugin();

export default openaiFilePlugin;
