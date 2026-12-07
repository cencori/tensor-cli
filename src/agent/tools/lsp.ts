/**
 * Minimal Language Server Protocol client for the agent.
 *
 * The agent uses this for two things:
 *   1. an explicit `lsp` tool (diagnostics, symbols, definitions, references,
 *      hover) so it can navigate a codebase without guessing, and
 *   2. automatic diagnostics after every successful write/edit/append, so a
 *      type error is fed back to the model on the same turn instead of after a
 *      full build/test cycle.
 *
 * Servers are auto-detected from PATH by file extension. Clients are reused per
 * workspace + command, opened documents are kept in sync with the file on disk,
 * and every request is bounded by a timeout so a wedged server cannot stall the
 * turn.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { accessSync, existsSync, constants as fsConstants, statSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, delimiter, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  installLspServer,
  LSP_CATALOG,
  managedLspBinDirs,
  serverCommandAvailable,
} from "./lsp-install";

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_POST_EDIT_TIMEOUT_MS = 2_000;
const MAX_ITEMS = 50;
const MAX_HOVER_CHARS = 4_000;
const MAX_SYMBOL_CHARS = 200;

export type LspOperation =
  | "diagnostics"
  | "symbols"
  | "definition"
  | "references"
  | "implementation"
  | "typeDefinition"
  | "hover"
  | "workspaceSymbol"
  | "quickfix"
  | "format"
  | "organizeImports"
  | "rename";

/** Operations that change files on disk instead of only reading the server. */
const MUTATING_LSP_OPERATIONS = new Set(["format", "organizeimports", "rename", "quickfix"]);

/** True when an `lsp` call would write to the workspace. */
export const isMutatingLspOperation = (operation: string | null | undefined): boolean =>
  MUTATING_LSP_OPERATIONS.has((operation ?? "").trim().toLowerCase());

export type LspToolRequest = {
  /** Workspace root, absolute. */
  root: string;
  /** Target file, absolute or relative to root. */
  file: string;
  /** Workspace-relative path used in output. */
  displayPath: string;
  operation?: string | null;
  /** 1-based line. */
  line?: number | null;
  /** 1-based column. */
  character?: number | null;
  /** New symbol name for `rename`. */
  newName?: string | null;
  /** Build mode may install the curated server when none is found. */
  allowInstall?: boolean;
};

type ServerCandidate = {
  id: string;
  command: string[];
};

type ServerGroup = {
  label: string;
  extensions: string[];
  candidates: ServerCandidate[];
};

export type LspServerSpec = {
  id: string;
  command: string[];
  languageId: string;
};

type Resolution = { server: LspServerSpec } | { error: string };

/** Language ids per extension; catalog groups supply the default, these refine it. */
const LANGUAGE_OVERRIDES: Record<string, string> = {
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".jsx": "javascriptreact",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".hxx": "cpp",
  ".m": "objective-c",
  ".mm": "objective-cpp",
  ".jsonc": "jsonc",
  ".scss": "scss",
  ".less": "less",
  ".zsh": "shellscript",
  ".ksh": "shellscript",
  ".mdx": "markdown",
};

const LANGUAGE_IDS: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const group of LSP_CATALOG) {
    for (const extension of group.extensions) map[extension] = group.languageId;
  }
  return { ...map, ...LANGUAGE_OVERRIDES };
})();

const SERVER_GROUPS: ServerGroup[] = LSP_CATALOG.map((group) => ({
  label: group.label,
  extensions: group.extensions,
  candidates: group.candidates.map((candidate) => ({
    id: candidate.id,
    command: candidate.command,
  })),
}));

// ---------------------------------------------------------------------------
// Environment / command resolution
// ---------------------------------------------------------------------------

const envFlag = (name: string, fallback = false): boolean => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off" && value !== "no";
};

const envMs = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export const isLspDisabled = (): boolean => envFlag("TENSOR_LSP_DISABLE");

const postEditEnabled = (): boolean => !envFlag("TENSOR_LSP_POST_EDIT_DISABLE");

const requestTimeoutMs = (): number => envMs("TENSOR_LSP_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);

const postEditTimeoutMs = (): number =>
  envMs("TENSOR_LSP_POST_EDIT_TIMEOUT_MS", DEFAULT_POST_EDIT_TIMEOUT_MS);

/** JSON array, or shell-like whitespace splitting with single/double quotes. */
export function parseLspCommand(raw: string): string[] {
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

const isExecutableFile = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Directories where a locally or Tensor-installed server binary may live. */
const localBinDirs = (root: string): string[] => [
  join(root, "node_modules", ".bin"),
  join(process.cwd(), "node_modules", ".bin"),
  ...managedLspBinDirs(),
];

const commandExists = (command: string[], root: string): boolean => {
  const first = command[0];
  if (!first) return false;
  if (first.includes("/") || first.includes("\\")) return isExecutableFile(resolve(first));

  const bun = (globalThis as { Bun?: { which?: (name: string) => string | null } }).Bun;
  if (bun?.which?.(first)) return true;

  for (const dir of localBinDirs(root)) {
    if (isExecutableFile(join(dir, first))) return true;
  }

  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir && isExecutableFile(join(dir, first))) return true;
  }
  return false;
};

const supportedExtensions = (): string[] =>
  SERVER_GROUPS.flatMap((group) => group.extensions).sort();

export type AvailableLspServer = {
  id: string;
  command: string[];
  /** File extensions this server handles; empty for a TENSOR_LSP_COMMAND override. */
  extensions: string[];
};

/**
 * Every language server installed on this machine that Tensor can use, one per
 * unique command. Biome is listed once even though it handles several
 * languages. Returns an empty array when LSP is disabled.
 */
export function detectAvailableLspServers(root: string): AvailableLspServer[] {
  if (isLspDisabled()) return [];

  const override = (process.env.TENSOR_LSP_COMMAND ?? "").trim();
  if (override) {
    const command = parseLspCommand(override);
    return command.length > 0 ? [{ id: "override", command, extensions: [] }] : [];
  }

  const seen = new Set<string>();
  const available: AvailableLspServer[] = [];
  for (const group of SERVER_GROUPS) {
    for (const candidate of group.candidates) {
      const key = candidate.command.join("\u0000");
      if (seen.has(key) || !commandExists(candidate.command, root)) continue;
      seen.add(key);
      available.push({
        id: candidate.id,
        command: candidate.command,
        extensions: group.extensions,
      });
    }
  }
  return available;
}

/**
 * Pick the first installed server for the file's extension, or the explicit
 * TENSOR_LSP_COMMAND override. Returns a model-readable error when nothing is
 * installed, instead of silently pretending diagnostics are clean.
 */
export function resolveLspServer(root: string, file: string): Resolution {
  const ext =
    extname(file).toLowerCase() ||
    (basename(file).toLowerCase() === "dockerfile" ? ".dockerfile" : "");
  const languageId = LANGUAGE_IDS[ext] ?? "plaintext";

  const override = (process.env.TENSOR_LSP_COMMAND ?? "").trim();
  if (override) {
    const command = parseLspCommand(override);
    if (command.length === 0) {
      return { error: "LSP failed: TENSOR_LSP_COMMAND is set but empty." };
    }
    return { server: { id: "override", command, languageId } };
  }

  const group = SERVER_GROUPS.find((candidate) => candidate.extensions.includes(ext));
  if (!group) {
    return {
      error:
        `LSP failed: no language server is configured for "${ext || "extensionless"}" files. ` +
        `Supported extensions: ${supportedExtensions().join(", ")}.`,
    };
  }

  for (const candidate of group.candidates) {
    if (commandExists(candidate.command, root)) {
      return { server: { id: candidate.id, command: candidate.command, languageId } };
    }
  }

  return {
    error:
      `LSP failed: no ${group.label} language server found. ` +
      `Tensor installs the curated server automatically in build mode, or install one of: ` +
      `${group.candidates.map((candidate) => candidate.command.join(" ")).join(", ")}.`,
  };
}

/**
 * Curated server id to install when `file` has no working server. Null when the
 * extension has no catalog group, or when an already-installed candidate can
 * handle the file, so Tensor never reinstalls/replaces a working server.
 */
export const autoInstallCandidate = (file: string, root = process.cwd()): string | null => {
  const ext =
    extname(file).toLowerCase() ||
    (basename(file).toLowerCase() === "dockerfile" ? ".dockerfile" : "");
  const group = SERVER_GROUPS.find((candidate) => candidate.extensions.includes(ext));
  if (!group) return null;
  // Any already-installed candidate in this group can handle the file.
  if (group.candidates.some((candidate) => commandExists(candidate.command, root))) return null;
  // Defensive: an installed server from another group may also declare this extension.
  for (const other of SERVER_GROUPS) {
    if (other === group) continue;
    if (!other.extensions.includes(ext)) continue;
    if (other.candidates.some((candidate) => commandExists(candidate.command, root))) return null;
  }
  return group.candidates[0]?.id ?? null;
};

/**
 * Server id to install for a missing server, or null when installation is not
 * allowed (plan mode) or the extension has no curated server. Kept separate so
 * the build-mode/plan-mode boundary is testable without a network install.
 */
export const autoInstallFor = (
  allowInstall: boolean | null | undefined,
  file: string,
  root = process.cwd(),
): string | null => (allowInstall ? autoInstallCandidate(file, root) : null);

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const oneLine = (value: unknown): string =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const severityName = (severity: unknown): string => {
  switch (severity) {
    case 1:
      return "error";
    case 2:
      return "warning";
    case 3:
      return "info";
    case 4:
      return "hint";
    default:
      return "diagnostic";
  }
};

const SYMBOL_KINDS: Record<number, string> = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  15: "string",
  16: "number",
  17: "boolean",
  18: "array",
  19: "object",
  20: "key",
  21: "null",
  22: "enum member",
  23: "struct",
  24: "event",
  25: "operator",
  26: "type parameter",
};

const symbolKind = (kind: unknown): string =>
  typeof kind === "number" ? (SYMBOL_KINDS[kind] ?? "symbol") : "symbol";

const rangeStart = (range: unknown): { line: number; character: number } => {
  if (!isRecord(range) || !isRecord(range.start)) return { line: 0, character: 0 };
  const line = typeof range.start.line === "number" ? range.start.line : 0;
  const character = typeof range.start.character === "number" ? range.start.character : 0;
  return { line: Math.max(0, line), character: Math.max(0, character) };
};

export function formatDiagnostics(displayPath: string, items: unknown[]): string {
  if (items.length === 0) return `${displayPath}: no diagnostics.`;
  const lines = items.slice(0, MAX_ITEMS).map((item) => {
    const record = isRecord(item) ? item : {};
    const start = rangeStart(record.range);
    const source = oneLine(record.source);
    const code =
      record.code !== undefined && record.code !== null ? ` ${oneLine(record.code)}` : "";
    const tag = source ? ` [${source}${code}]` : code ? ` [${oneLine(code)}]` : "";
    return (
      `${displayPath}:${start.line + 1}:${start.character + 1}: ` +
      `${severityName(record.severity)}: ${oneLine(record.message)}${tag}`
    );
  });
  const more = items.length > MAX_ITEMS ? `\n… ${items.length - MAX_ITEMS} more` : "";
  return `${items.length} diagnostic${items.length === 1 ? "" : "s"}:\n${lines.join("\n")}${more}`;
}

const displayPathForUri = (root: string, uri: string): string => {
  if (uri.startsWith("file:")) {
    try {
      const path = fileURLToPath(uri);
      return relative(root, path) || basename(path);
    } catch {
      return uri;
    }
  }
  return uri;
};

const locationToText = (root: string, value: unknown): string | null => {
  if (!isRecord(value)) return null;
  const uri =
    typeof value.uri === "string"
      ? value.uri
      : typeof value.targetUri === "string"
        ? value.targetUri
        : "";
  const range = isRecord(value.range)
    ? value.range
    : isRecord(value.targetSelectionRange)
      ? value.targetSelectionRange
      : isRecord(value.targetRange)
        ? value.targetRange
        : null;
  if (!uri || !range) return null;
  const start = rangeStart(range);
  return `${displayPathForUri(root, uri)}:${start.line + 1}:${start.character + 1}`;
};

const symbolLines = (value: unknown, depth: number, out: string[]): void => {
  if (out.length >= MAX_ITEMS || !isRecord(value)) return;
  const name = oneLine(value.name);
  if (!name) return;
  const rawRange = isRecord(value.range)
    ? value.range
    : isRecord(value.location) && isRecord(value.location.range)
      ? value.location.range
      : null;
  const start = rangeStart(rawRange);
  out.push(
    `${"  ".repeat(depth)}${clip(name, MAX_SYMBOL_CHARS)} (${symbolKind(value.kind)}) — line ${start.line + 1}`,
  );
  if (Array.isArray(value.children)) {
    for (const child of value.children) symbolLines(child, depth + 1, out);
  }
};

export function formatSymbols(result: unknown): string {
  const values = Array.isArray(result) ? result : result ? [result] : [];
  const out: string[] = [];
  for (const value of values) symbolLines(value, 0, out);
  if (out.length === 0) return "No symbols reported.";
  return `Symbols (${out.length}):\n${out.join("\n")}`;
}

function formatWorkspaceSymbols(root: string, query: string, result: unknown): string {
  const values = Array.isArray(result) ? result : result ? [result] : [];
  const lines: string[] = [];
  for (const value of values) {
    if (lines.length >= MAX_ITEMS || !isRecord(value)) continue;
    const name = oneLine(value.name);
    if (!name) continue;
    const kind = symbolKind(value.kind);
    const container =
      typeof value.containerName === "string" && value.containerName.trim()
        ? ` in ${oneLine(value.containerName)}`
        : "";
    const loc = locationToText(root, value.location ?? value);
    lines.push(`- ${clip(name, MAX_SYMBOL_CHARS)} (${kind})${container}${loc ? ` — ${loc}` : ""}`);
  }
  if (lines.length === 0) {
    return query ? `No workspace symbols for "${query}".` : "No workspace symbols reported.";
  }
  const label = query ? `Workspace symbols for "${query}"` : "Workspace symbols";
  const more = values.length > MAX_ITEMS ? `\n… ${values.length - MAX_ITEMS} more` : "";
  return `${label} (${lines.length}):\n${lines.join("\n")}${more}`;
}

const SCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

const isScriptFile = (file: string): boolean => SCRIPT_EXTENSIONS.has(extname(file).toLowerCase());

/** Declaration shapes a lightweight scanner can recognise in TS/JS source. */
const SCRIPT_SYMBOL_PATTERNS: readonly { re: RegExp; kind: string }[] = [
  {
    re: /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)/,
    kind: "function",
  },
  {
    re: /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
    kind: "class",
  },
  {
    re: /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/,
    kind: "interface",
  },
  {
    re: /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*[<=]/,
    kind: "type",
  },
  {
    re: /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/,
    kind: "enum",
  },
  {
    re: /^(?:export\s+)?(?:declare\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$]*)/,
    kind: "namespace",
  },
  {
    re: /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=(?!=)/,
    kind: "constant",
  },
  {
    re: /^(?:export\s+)?(?:let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=(?!=)/,
    kind: "variable",
  },
];

/** Keywords that the loose declaration patterns can otherwise capture. */
const SCRIPT_RESERVED_NAMES = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "function",
  "class",
  "interface",
  "type",
  "enum",
  "namespace",
  "module",
  "const",
  "let",
  "var",
  "new",
  "do",
  "else",
  "try",
  "finally",
  "throw",
  "await",
  "yield",
  "import",
  "export",
  "default",
  "extends",
  "implements",
  "super",
  "this",
  "typeof",
  "instanceof",
  "in",
  "of",
  "delete",
  "void",
  "case",
  "break",
  "continue",
  "debugger",
  "with",
  "async",
  "static",
  "get",
  "set",
  "constructor",
]);

/**
 * Local symbol scan for TS/JS files when the running server does not implement
 * `textDocument/documentSymbol` (Biome, for example, only does diagnostics).
 * Regex-based, so it reports declaration names and lines rather than resolving
 * types or scopes. Output uses the same shape as {@link formatSymbols} so the
 * model sees a consistent listing.
 */
export function fallbackSymbolsForScript(
  text: string,
  displayPath: string,
  server: string,
): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length && out.length < MAX_ITEMS; i++) {
    const line = lines[i] ?? "";
    for (const { re, kind } of SCRIPT_SYMBOL_PATTERNS) {
      const name = re.exec(line)?.[1];
      if (!name || SCRIPT_RESERVED_NAMES.has(name)) continue;
      const key = `${name}:${i}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(`${clip(name, MAX_SYMBOL_CHARS)} (${kind}) — line ${i + 1}`);
      break;
    }
  }

  const header = `${server} does not implement documentSymbol; scanned ${displayPath} locally`;
  if (out.length === 0) return `[${header}] no symbols found.`;
  return `Symbols (${out.length}) [${header}]:\n${out.join("\n")}`;
}

/**
 * Message for an operation the resolved server does not implement. It must not
 * start with `LSP failed:` so the caller still treats the file as inspected
 * rather than retrying the same unsupported call.
 */
const unsupportedOperationMessage = (
  operation: string,
  server: string,
  displayPath: string,
): string => {
  const hint =
    server === "biome"
      ? " Install typescript-language-server for TypeScript/JavaScript navigation."
      : "";
  return (
    `LSP ${operation} is not supported by ${server} ` +
    `(it does not advertise the capability).${hint} File: ${displayPath}.`
  );
};

function formatLocations(root: string, label: string, result: unknown): string {
  const values = Array.isArray(result) ? result : result ? [result] : [];
  const lines = values
    .map((value) => locationToText(root, value))
    .filter((line): line is string => Boolean(line))
    .slice(0, MAX_ITEMS);
  if (lines.length === 0) return `${label}: no results.`;
  return `${label} (${lines.length}):\n${lines.join("\n")}`;
}

function hoverMarkdown(contents: unknown): string {
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents)) {
    return contents.map(hoverMarkdown).filter(Boolean).join("\n\n");
  }
  if (isRecord(contents) && typeof contents.value === "string") {
    if (typeof contents.language === "string") {
      return `\`\`\`${contents.language}\n${contents.value}\n\`\`\``;
    }
    return contents.value;
  }
  return "";
}

// ---------------------------------------------------------------------------
// JSON-RPC over stdio
// ---------------------------------------------------------------------------

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** JSON-RPC "Method not found" — a server does not implement the request. */
const METHOD_NOT_FOUND = -32601;

/**
 * JSON-RPC error that keeps the server's numeric code. Without it, callers only
 * see a string and cannot tell "this server does not implement symbols" apart
 * from a real transport failure.
 */
class LspRequestError extends Error {
  readonly code: number | undefined;

  constructor(message: string, code: number | undefined) {
    super(message);
    this.name = "LspRequestError";
    this.code = code;
  }
}

const isMethodNotFound = (error: unknown): boolean => {
  if (error instanceof LspRequestError && error.code === METHOD_NOT_FOUND) return true;
  // Some servers omit the code but keep the standard message.
  return error instanceof Error && /method not found/i.test(error.message);
};

type SupportedCall<T> = { ok: true; value: T } | { ok: false };

/**
 * Run a request only when the server advertises the capability, and treat a
 * `Method not found` answer as unsupported instead of a failure. This lets the
 * tool degrade gracefully on servers such as Biome, which only implements a
 * subset of the protocol.
 */
const callIfSupported = async <T>(
  supported: boolean,
  call: () => Promise<T>,
): Promise<SupportedCall<T>> => {
  if (!supported) return { ok: false };
  try {
    return { ok: true, value: await call() };
  } catch (error) {
    if (isMethodNotFound(error)) return { ok: false };
    throw error;
  }
};

class LspClient {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly root: string;
  private readonly spec: LspServerSpec;
  private readonly onExit: () => void;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly published = new Map<string, unknown[]>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly openDocs = new Map<string, { version: number; text: string }>();
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private capabilities: Record<string, unknown> = {};
  private spawnError: Error | null = null;
  private stderrTail = "";
  private closed = false;

  private constructor(
    spec: LspServerSpec,
    root: string,
    proc: ChildProcessWithoutNullStreams,
    onExit: () => void,
  ) {
    this.spec = spec;
    this.root = root;
    this.proc = proc;
    this.onExit = onExit;

    proc.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString("utf8")}`.slice(-2_000);
    });
    proc.once("error", (error: Error) => {
      this.spawnError = error;
      this.failAll(error);
    });
    proc.once("exit", () => {
      const error = new Error(
        `LSP server exited${this.stderrTail ? `: ${oneLine(this.stderrTail)}` : ""}`,
      );
      this.closed = true;
      this.failAll(error);
      this.onExit();
    });
  }

  static async create(
    spec: LspServerSpec,
    root: string,
    onExit: () => void,
    timeoutMs: number,
  ): Promise<LspClient> {
    const [command, ...args] = spec.command;
    if (!command) throw new Error("LSP command is empty.");

    // Detection finds servers in node_modules/.bin, but spawn only searches
    // PATH. Prepend the local bins so a workspace-local server is launchable.
    const env: NodeJS.ProcessEnv = { ...process.env };
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    const searchPath = [
      ...new Set([...localBinDirs(root), ...(env[pathKey] ?? "").split(delimiter).filter(Boolean)]),
    ].join(delimiter);
    env[pathKey] = searchPath;

    const proc = spawn(command, args, {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new LspClient(spec, root, proc, onExit);
    try {
      const init = await client.request(
        "initialize",
        {
          processId: process.pid,
          clientInfo: { name: "tensor", version: "0.2.1-beta" },
          rootUri: pathToFileURL(root).href,
          rootPath: root,
          workspaceFolders: [{ uri: pathToFileURL(root).href, name: basename(root) }],
          capabilities: {
            workspace: { workspaceFolders: true, configuration: true },
            textDocument: {
              synchronization: { dynamicRegistration: false, willSave: false, didSave: false },
              publishDiagnostics: { relatedInformation: true },
              diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
              definition: { linkSupport: true },
              references: {},
              hover: { contentFormat: ["markdown", "plaintext"] },
              documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            },
            window: { workDoneProgress: true },
            general: { positionEncodings: ["utf-16"] },
          },
        },
        timeoutMs,
      );
      client.capabilities = isRecord(init) && isRecord(init.capabilities) ? init.capabilities : {};
      client.notify("initialized", {});
      return client;
    } catch (error) {
      client.kill();
      throw error;
    }
  }

  private write(message: unknown): void {
    if (this.closed || this.spawnError) {
      throw this.spawnError ?? new Error("LSP server is closed.");
    }
    const body = Buffer.from(JSON.stringify(message), "utf8");
    const head = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8");
    this.proc.stdin.write(head);
    this.proc.stdin.write(body);
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.spawnError) return Promise.reject(this.spawnError);
    const id = this.nextId++;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRequest(new Error(`LSP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectRequest(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.findHeaderEnd();
      if (headerEnd === null) return;

      const header = this.buffer.subarray(0, headerEnd.index).toString("utf8");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      const length = match ? Number(match[1]) : -1;
      if (length < 0) {
        this.buffer = this.buffer.subarray(headerEnd.next);
        continue;
      }
      if (this.buffer.length < headerEnd.next + length) return;

      const body = this.buffer.subarray(headerEnd.next, headerEnd.next + length).toString("utf8");
      this.buffer = this.buffer.subarray(headerEnd.next + length);
      try {
        this.onMessage(JSON.parse(body));
      } catch {
        // Ignore a malformed frame; the server may recover on the next one.
      }
    }
  }

  private findHeaderEnd(): { index: number; next: number } | null {
    const crlf = this.buffer.indexOf("\r\n\r\n");
    const lf = this.buffer.indexOf("\n\n");
    if (crlf >= 0 && (lf < 0 || crlf <= lf)) return { index: crlf, next: crlf + 4 };
    if (lf >= 0) return { index: lf, next: lf + 2 };
    return null;
  }

  private onMessage(message: unknown): void {
    if (!isRecord(message)) return;

    if (typeof message.method === "string") {
      if (message.method === "textDocument/publishDiagnostics") {
        const params = isRecord(message.params) ? message.params : {};
        const uri = typeof params.uri === "string" ? params.uri : "";
        if (uri) {
          this.published.set(uri, Array.isArray(params.diagnostics) ? params.diagnostics : []);
          const waiters = this.waiters.get(uri);
          if (waiters) for (const finish of [...waiters]) finish();
        }
        return;
      }

      // Server-to-client requests must be answered or the server may block.
      if (message.id !== undefined) {
        this.write({ jsonrpc: "2.0", id: message.id, result: this.clientResponse(message) });
      }
      return;
    }

    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (isRecord(message.error)) {
      const code = typeof message.error.code === "number" ? message.error.code : undefined;
      pending.reject(
        new LspRequestError(oneLine(message.error.message) || "LSP request failed.", code),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  private clientResponse(message: Record<string, unknown>): unknown {
    switch (message.method) {
      case "workspace/configuration": {
        const params = isRecord(message.params) ? message.params : {};
        const items = Array.isArray(params.items) ? params.items : [];
        return items.map(() => null);
      }
      case "workspace/workspaceFolders":
        return [{ uri: pathToFileURL(this.root).href, name: basename(this.root) }];
      default:
        return null;
    }
  }

  private ensureOpen(file: string, text: string): string {
    const uri = pathToFileURL(file).href;
    const existing = this.openDocs.get(uri);
    if (existing) {
      if (existing.text !== text) {
        const version = existing.version + 1;
        this.published.delete(uri);
        this.openDocs.set(uri, { version, text });
        this.notify("textDocument/didChange", {
          textDocument: { uri, version },
          contentChanges: [{ text }],
        });
      }
      return uri;
    }

    this.published.delete(uri);
    this.openDocs.set(uri, { version: 1, text });
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: this.spec.languageId, version: 1, text },
    });
    return uri;
  }

  /** Human-readable server name for messages, e.g. "biome" or the override command. */
  get serverLabel(): string {
    return this.spec.id === "override" ? this.spec.command.join(" ") : this.spec.id;
  }

  /** LSP providers may be `true` or an options object; absent/false means unsupported. */
  private providerEnabled(capability: string): boolean {
    const value = this.capabilities[capability];
    return value === true || isRecord(value);
  }

  get supportsDocumentSymbols(): boolean {
    return this.providerEnabled("documentSymbolProvider");
  }

  get supportsDefinition(): boolean {
    return this.providerEnabled("definitionProvider");
  }

  get supportsReferences(): boolean {
    return this.providerEnabled("referencesProvider");
  }

  get supportsImplementation(): boolean {
    return this.providerEnabled("implementationProvider");
  }

  get supportsTypeDefinition(): boolean {
    return this.providerEnabled("typeDefinitionProvider");
  }

  get supportsHover(): boolean {
    return this.providerEnabled("hoverProvider");
  }

  get supportsWorkspaceSymbol(): boolean {
    return this.providerEnabled("workspaceSymbolProvider");
  }

  get supportsFormatting(): boolean {
    return this.providerEnabled("documentFormattingProvider");
  }

  get supportsCodeActions(): boolean {
    return this.providerEnabled("codeActionProvider");
  }

  get supportsRename(): boolean {
    return this.providerEnabled("renameProvider");
  }

  private supportsPullDiagnostics(): boolean {
    return isRecord(this.capabilities.diagnosticProvider);
  }

  private waitForPublished(uri: string, timeoutMs: number): Promise<unknown[]> {
    const existing = this.published.get(uri);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolveWait) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const waiters = this.waiters.get(uri);
        waiters?.delete(finish);
        if (waiters && waiters.size === 0) this.waiters.delete(uri);
        resolveWait(this.published.get(uri) ?? []);
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      const waiters = this.waiters.get(uri) ?? new Set<() => void>();
      waiters.add(finish);
      this.waiters.set(uri, waiters);
    });
  }

  async diagnostics(file: string, text: string, timeoutMs: number): Promise<unknown[]> {
    const uri = this.ensureOpen(file, text);
    if (this.supportsPullDiagnostics()) {
      try {
        const result = await this.request(
          "textDocument/diagnostic",
          { textDocument: { uri } },
          timeoutMs,
        );
        if (isRecord(result)) {
          if (Array.isArray(result.items)) {
            this.published.set(uri, result.items);
            return result.items;
          }
          // A pull server may answer "unchanged" after the first full report.
          if (result.kind === "unchanged") return this.published.get(uri) ?? [];
        }
      } catch {
        // Fall back to push diagnostics below.
      }
    }
    return this.waitForPublished(uri, timeoutMs);
  }

  async documentSymbols(file: string, text: string, timeoutMs: number): Promise<unknown> {
    const uri = this.ensureOpen(file, text);
    return this.request("textDocument/documentSymbol", { textDocument: { uri } }, timeoutMs);
  }

  async workspaceSymbol(query: string, timeoutMs: number): Promise<unknown> {
    return this.request("workspace/symbol", { query }, timeoutMs);
  }

  async definition(
    file: string,
    text: string,
    position: { line: number; character: number },
    timeoutMs: number,
  ): Promise<unknown> {
    const uri = this.ensureOpen(file, text);
    return this.request("textDocument/definition", { textDocument: { uri }, position }, timeoutMs);
  }

  async references(
    file: string,
    text: string,
    position: { line: number; character: number },
    timeoutMs: number,
  ): Promise<unknown> {
    const uri = this.ensureOpen(file, text);
    return this.request(
      "textDocument/references",
      { textDocument: { uri }, position, context: { includeDeclaration: true } },
      timeoutMs,
    );
  }

  async implementation(
    file: string,
    text: string,
    position: { line: number; character: number },
    timeoutMs: number,
  ): Promise<unknown> {
    const uri = this.ensureOpen(file, text);
    return this.request(
      "textDocument/implementation",
      { textDocument: { uri }, position },
      timeoutMs,
    );
  }

  async typeDefinition(
    file: string,
    text: string,
    position: { line: number; character: number },
    timeoutMs: number,
  ): Promise<unknown> {
    const uri = this.ensureOpen(file, text);
    return this.request(
      "textDocument/typeDefinition",
      { textDocument: { uri }, position },
      timeoutMs,
    );
  }

  async hover(
    file: string,
    text: string,
    position: { line: number; character: number },
    timeoutMs: number,
  ): Promise<unknown> {
    const uri = this.ensureOpen(file, text);
    return this.request("textDocument/hover", { textDocument: { uri }, position }, timeoutMs);
  }

  async formatting(
    file: string,
    text: string,
    options: { tabSize: number; insertSpaces: boolean },
    timeoutMs: number,
  ): Promise<unknown> {
    const uri = this.ensureOpen(file, text);
    return this.request("textDocument/formatting", { textDocument: { uri }, options }, timeoutMs);
  }

  async codeActions(
    file: string,
    text: string,
    range: LspTextEdit["range"],
    only: string[],
    timeoutMs: number,
  ): Promise<unknown> {
    const uri = this.ensureOpen(file, text);
    return this.request(
      "textDocument/codeAction",
      { textDocument: { uri }, range, context: { diagnostics: [], only } },
      timeoutMs,
    );
  }

  async rename(
    file: string,
    text: string,
    position: { line: number; character: number },
    newName: string,
    timeoutMs: number,
  ): Promise<unknown> {
    const uri = this.ensureOpen(file, text);
    return this.request(
      "textDocument/rename",
      { textDocument: { uri }, position, newName },
      timeoutMs,
    );
  }

  kill(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error("LSP client closed."));
    try {
      this.proc.kill();
    } catch {
      // Best-effort: the process may already be gone.
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const uri of [...this.waiters.keys()]) {
      const waiters = this.waiters.get(uri);
      if (!waiters) continue;
      for (const finish of [...waiters]) finish();
    }
  }
}

// ---------------------------------------------------------------------------
// Client registry
// ---------------------------------------------------------------------------

const clients = new Map<string, Promise<LspClient>>();

export type RunningLspServer = {
  id: string;
  command: string[];
  /** Workspace root the client was started for, absolute. */
  root: string;
};

/**
 * Clients that finished initializing and are still alive. `clients` holds
 * promises (including ones still starting), so this is the source of truth for
 * "running" in the UI.
 */
const runningServers = new Map<string, RunningLspServer>();

let exitHookInstalled = false;

const ensureExitHook = (): void => {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => shutdownLsp());
};

const getClient = async (spec: LspServerSpec, root: string): Promise<LspClient> => {
  ensureExitHook();
  const key = `${root}\u0000${spec.command.join("\u0000")}`;
  const existing = clients.get(key);
  if (existing) return existing;

  const created: Promise<LspClient> = LspClient.create(
    spec,
    root,
    () => {
      clients.delete(key);
      runningServers.delete(key);
    },
    requestTimeoutMs(),
  )
    .then((client) => {
      // Skip if the process already exited or was replaced during init.
      if (clients.get(key) === created) {
        runningServers.set(key, { id: spec.id, command: spec.command, root });
      }
      return client;
    })
    .catch((error: unknown) => {
      clients.delete(key);
      runningServers.delete(key);
      throw error;
    });
  clients.set(key, created);
  return created;
};

/**
 * Language servers with a live, initialized client. Pass a root to limit the
 * result to one workspace. Cheap: reads an in-memory map, no I/O.
 */
export function listRunningLspServers(root?: string): RunningLspServer[] {
  const resolved = root ? resolve(root) : null;
  return [...runningServers.values()].filter((server) => !resolved || server.root === resolved);
}

/** Stop every language server. Intended for shutdown and tests. */
export function shutdownLsp(): void {
  for (const client of clients.values()) {
    client.then((instance) => instance.kill()).catch(() => {});
  }
  clients.clear();
  runningServers.clear();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const normalizeOperation = (raw: string | null | undefined): LspOperation => {
  const value = (raw ?? "").trim().toLowerCase();
  if (
    value === "symbols" ||
    value === "definition" ||
    value === "references" ||
    value === "implementation" ||
    value === "typedefinition" ||
    value === "hover" ||
    value === "workspacesymbol" ||
    value === "quickfix" ||
    value === "format" ||
    value === "organizeimports" ||
    value === "rename"
  ) {
    if (value === "organizeimports") return "organizeImports";
    if (value === "typedefinition") return "typeDefinition";
    if (value === "workspacesymbol") return "workspaceSymbol";
    return value as LspOperation;
  }
  return "diagnostics";
};

const toPosition = (
  line: number | null | undefined,
  character: number | null | undefined,
): { line: number; character: number } => ({
  // The public API is 1-based; 0 is accepted and treated as the start of file.
  line: Math.max(0, (line ?? 1) - 1),
  character: Math.max(0, (character ?? 1) - 1),
});

const isInside = (root: string, file: string): boolean => {
  const rel = relative(root, file);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

// ---------------------------------------------------------------------------
// Applying server edits
// ---------------------------------------------------------------------------

export type LspTextEdit = {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  newText: string;
};

const isPosition = (value: unknown): value is { line: number; character: number } =>
  isRecord(value) &&
  typeof value.line === "number" &&
  typeof value.character === "number" &&
  Number.isFinite(value.line) &&
  Number.isFinite(value.character);

/** Accept only well-formed TextEdits so a malformed server cannot corrupt a file. */
const parseTextEdit = (value: unknown): LspTextEdit | null => {
  if (!isRecord(value) || !isRecord(value.range) || typeof value.newText !== "string") return null;
  const { start, end } = value.range;
  if (!isPosition(start) || !isPosition(end)) return null;
  return { range: { start, end }, newText: value.newText };
};

const lineStarts = (text: string): number[] => {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
};

const offsetAt = (
  text: string,
  starts: number[],
  position: { line: number; character: number },
): number => {
  const line = Math.max(0, Math.min(position.line, starts.length - 1));
  const base = starts[line] as number;
  const lineEnd = line + 1 < starts.length ? (starts[line + 1] as number) - 1 : text.length;
  return Math.max(base, Math.min(base + Math.max(0, position.character), lineEnd));
};

/**
 * Apply LSP TextEdits to a string. Edits are applied bottom-up so earlier
 * offsets stay valid; an edit that crosses a previous edit is clamped.
 */
export const applyTextEdits = (text: string, edits: LspTextEdit[]): string => {
  const starts = lineStarts(text);
  const ordered = [...edits].sort((a, b) => {
    if (a.range.start.line !== b.range.start.line) return b.range.start.line - a.range.start.line;
    return b.range.start.character - a.range.start.character;
  });
  let out = text;
  for (const edit of ordered) {
    const start = offsetAt(text, starts, edit.range.start);
    const end = Math.max(start, offsetAt(text, starts, edit.range.end));
    out = out.slice(0, start) + edit.newText + out.slice(end);
  }
  return out;
};

/** Collect TextEdits from a WorkspaceEdit's `changes` and `documentChanges`. */
const collectWorkspaceEdits = (value: unknown): Map<string, LspTextEdit[]> => {
  const byFile = new Map<string, LspTextEdit[]>();
  if (!isRecord(value)) return byFile;

  const add = (uri: string, edits: unknown): void => {
    if (!uri || !Array.isArray(edits)) return;
    const parsed = edits.map(parseTextEdit).filter((edit): edit is LspTextEdit => edit !== null);
    if (parsed.length === 0) return;
    const current = byFile.get(uri) ?? [];
    byFile.set(uri, [...current, ...parsed]);
  };

  if (isRecord(value.changes)) {
    for (const [uri, edits] of Object.entries(value.changes)) add(uri, edits);
  }
  if (Array.isArray(value.documentChanges)) {
    for (const change of value.documentChanges) {
      if (!isRecord(change) || !isRecord(change.textDocument)) continue;
      const uri = typeof change.textDocument.uri === "string" ? change.textDocument.uri : "";
      add(uri, change.edits);
    }
  }
  return byFile;
};

type AppliedEdits = {
  /** Workspace-relative paths whose contents changed. */
  files: string[];
  /** Edits addressed to files outside the workspace (never applied). */
  skipped: number;
};

/** Apply a WorkspaceEdit to disk, touching only files inside the workspace. */
const applyWorkspaceEdit = async (root: string, value: unknown): Promise<AppliedEdits> => {
  const byFile = collectWorkspaceEdits(value);
  const files: string[] = [];
  let skipped = 0;

  for (const [uri, edits] of byFile) {
    let file: string;
    try {
      file = fileURLToPath(uri);
    } catch {
      skipped += 1;
      continue;
    }
    if (!isInside(root, file) || !existsSync(file)) {
      skipped += 1;
      continue;
    }
    const before = await readFile(file, "utf8").catch(() => null);
    if (before === null) {
      skipped += 1;
      continue;
    }
    const after = applyTextEdits(before, edits);
    if (after !== before) {
      await writeFile(file, after, "utf8");
      files.push(relative(root, file));
    }
  }
  return { files, skipped };
};

/**
 * Run one LSP operation for the agent. Read operations return a model-readable
 * report; mutating operations (`format`, `organizeImports`, `rename`) apply the
 * server's edits to disk and report what changed. Errors are prefixed with
 * "LSP failed:" so the caller can flag them.
 */
export async function runLspTool(request: LspToolRequest): Promise<string> {
  if (isLspDisabled()) return "LSP failed: LSP is disabled (TENSOR_LSP_DISABLE).";

  const root = resolve(request.root);
  const file = resolve(root, request.file);
  if (!isInside(root, file)) {
    return `LSP failed: "${request.displayPath}" is outside the workspace.`;
  }
  if (!existsSync(file)) {
    return `LSP failed: "${request.displayPath}" does not exist.`;
  }

  const requestedOperation = (request.operation ?? "").trim().toLowerCase();
  if (
    requestedOperation &&
    requestedOperation !== "diagnostics" &&
    requestedOperation !== "symbols" &&
    requestedOperation !== "definition" &&
    requestedOperation !== "references" &&
    requestedOperation !== "implementation" &&
    requestedOperation !== "typedefinition" &&
    requestedOperation !== "hover" &&
    requestedOperation !== "workspacesymbol" &&
    requestedOperation !== "quickfix" &&
    requestedOperation !== "format" &&
    requestedOperation !== "organizeimports" &&
    requestedOperation !== "rename"
  ) {
    return (
      `LSP failed: unknown operation "${requestedOperation}". ` +
      `Use diagnostics, symbols, definition, references, implementation, typeDefinition, hover, workspaceSymbol, quickfix, format, organizeImports or rename.`
    );
  }
  const operation = normalizeOperation(requestedOperation);
  const resolution = resolveLspServer(root, file);
  if ("error" in resolution) {
    // The model has no separate install tool. In build mode, install the
    // curated server for this file and retry the same operation once.
    const installId = autoInstallFor(request.allowInstall, file, root);
    if (!installId) return resolution.error;
    const installed = await installLspServer({ query: installId, root });
    if (!installed.ok) return `${installed.message}\n${resolution.error}`;
    const output = await runLspTool({ ...request, allowInstall: false });
    return `${installed.message}\n${output}`;
  }

  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return `LSP failed: could not read "${request.displayPath}".`;

  try {
    const client = await getClient(resolution.server, root);
    const timeoutMs = requestTimeoutMs();
    const server = client.serverLabel;

    if (operation === "symbols") {
      const result = await callIfSupported(client.supportsDocumentSymbols, () =>
        client.documentSymbols(file, text, timeoutMs),
      );
      if (result.ok) return formatSymbols(result.value);
      // Diagnostics-only servers still get a useful listing for TS/JS files.
      if (isScriptFile(file)) {
        return fallbackSymbolsForScript(text, request.displayPath, server);
      }
      return unsupportedOperationMessage("symbols", server, request.displayPath);
    }

    if (operation === "workspaceSymbol") {
      if (!client.supportsWorkspaceSymbol) {
        return unsupportedOperationMessage("workspaceSymbol", server, request.displayPath);
      }
      const query = (request.newName ?? "").trim();
      const result = await client.workspaceSymbol(query, timeoutMs);
      return formatWorkspaceSymbols(root, query, result);
    }

    if (operation === "diagnostics") {
      return formatDiagnostics(
        request.displayPath,
        await client.diagnostics(file, text, timeoutMs),
      );
    }

    if (operation === "format") {
      if (!client.supportsFormatting) {
        return unsupportedOperationMessage("format", server, request.displayPath);
      }
      const result = await client.formatting(
        file,
        text,
        { tabSize: 2, insertSpaces: true },
        timeoutMs,
      );
      const edits = (Array.isArray(result) ? result : [])
        .map(parseTextEdit)
        .filter((edit): edit is LspTextEdit => edit !== null);
      if (edits.length === 0) return `${request.displayPath} is already formatted.`;
      const after = applyTextEdits(text, edits);
      if (after !== text) await writeFile(file, after, "utf8");
      return `LSP applied format to ${request.displayPath} (${edits.length} edit${edits.length === 1 ? "" : "s"}).`;
    }

    if (operation === "organizeImports") {
      if (!client.supportsCodeActions) {
        return unsupportedOperationMessage("organizeImports", server, request.displayPath);
      }
      const lines = text.split("\n").length;
      const result = await client.codeActions(
        file,
        text,
        { start: { line: 0, character: 0 }, end: { line: lines, character: 0 } },
        ["source.organizeImports"],
        timeoutMs,
      );
      const actions = Array.isArray(result) ? result : [];
      const changed = new Set<string>();
      let skipped = 0;
      let commandOnly = 0;
      for (const action of actions) {
        if (!isRecord(action)) continue;
        if (isRecord(action.edit)) {
          const applied = await applyWorkspaceEdit(root, action.edit);
          for (const changedFile of applied.files) changed.add(changedFile);
          skipped += applied.skipped;
        } else if (action.command !== undefined) {
          commandOnly += 1;
        }
      }
      if (changed.size === 0) {
        if (commandOnly > 0) {
          return (
            `LSP failed: could not apply organizeImports for ${request.displayPath}: ` +
            `${server} returned only commands. Apply the import changes manually.`
          );
        }
        return `No organize-imports changes for ${request.displayPath}.`;
      }
      return (
        `LSP organized imports in ${[...changed].join(", ")}` +
        (skipped > 0
          ? ` (skipped ${skipped} outside-workspace edit${skipped === 1 ? "" : "s"})`
          : "") +
        "."
      );
    }

    if (request.line === null || request.line === undefined) {
      return `LSP failed: "${operation}" needs a 1-based "line" and "character".`;
    }
    const position = toPosition(request.line, request.character);

    if (operation === "rename") {
      if (!client.supportsRename) {
        return unsupportedOperationMessage("rename", server, request.displayPath);
      }
      const newName = (request.newName ?? "").trim();
      if (!newName) {
        return `LSP failed: "rename" needs a new name in "replacement".`;
      }
      try {
        const prep = await client.request(
          "textDocument/prepareRename",
          { textDocument: { uri: pathToFileURL(file).href }, position },
          timeoutMs,
        );
        // null can mean "not renameable" per spec, but many servers also return
        // null/unsupported quirks; proceed and let rename give the definitive answer.
        if (prep === null) {
          // proceed
        }
      } catch {
        // Best-effort: servers without prepareRename still support rename.
      }
      const result = await client.rename(file, text, position, newName, timeoutMs);
      const applied = await applyWorkspaceEdit(root, result);
      if (applied.files.length === 0) {
        return `LSP rename produced no edits for ${request.displayPath}.`;
      }
      return (
        `LSP renamed the symbol at ${request.displayPath}:${request.line}:${request.character ?? 1} ` +
        `to "${newName}" in ${applied.files.join(", ")}` +
        (applied.skipped > 0 ? ` (skipped ${applied.skipped} outside-workspace edit(s))` : "") +
        "."
      );
    }

    if (operation === "quickfix") {
      if (!client.supportsCodeActions) {
        return unsupportedOperationMessage("quickfix", server, request.displayPath);
      }
      const diagnostics = await client.diagnostics(file, text, timeoutMs);
      const actions = await client.codeActions(
        file,
        text,
        {
          start: { line: 0, character: 0 },
          end: { line: Math.max(0, text.split("\n").length - 1), character: 0 },
        },
        ["quickfix", "source.fixAll"],
        timeoutMs,
      );
      const list = Array.isArray(actions) ? actions : [];
      const preferred =
        list.find((a) => isRecord(a) && a.isPreferred === true && (isRecord(a.edit) || Array.isArray(a.command))) ??
        list.find((a) => isRecord(a) && isRecord(a.edit));
      if (!preferred || !isRecord(preferred)) {
        return diagnostics.length > 0
          ? `No auto-applicable quick fix for ${request.displayPath} (${diagnostics.length} diagnostic(s)).`
          : `No quick fixes for ${request.displayPath}.`;
      }
      if (isRecord(preferred.edit)) {
        const applied = await applyWorkspaceEdit(root, preferred.edit);
        if (applied.files.length === 0) return `Quick fix produced no edits for ${request.displayPath}.`;
        const title = oneLine(preferred.title) || "quick fix";
        return `LSP applied quick fix "${title}" in ${applied.files.join(", ")}.`;
      }
      return `LSP quick fix "${oneLine(preferred.title) || "action"}" requires a client command and was not applied.`;
    }

    if (operation === "definition") {
      const result = await callIfSupported(client.supportsDefinition, () =>
        client.definition(file, text, position, timeoutMs),
      );
      return result.ok
        ? formatLocations(root, `Definitions for ${request.displayPath}`, result.value)
        : unsupportedOperationMessage("definition", server, request.displayPath);
    }
    if (operation === "implementation") {
      const result = await callIfSupported(client.supportsImplementation, () =>
        client.implementation(file, text, position, timeoutMs),
      );
      return result.ok
        ? formatLocations(root, `Implementations for ${request.displayPath}`, result.value)
        : unsupportedOperationMessage("implementation", server, request.displayPath);
    }
    if (operation === "typeDefinition") {
      const result = await callIfSupported(client.supportsTypeDefinition, () =>
        client.typeDefinition(file, text, position, timeoutMs),
      );
      return result.ok
        ? formatLocations(root, `Type definitions for ${request.displayPath}`, result.value)
        : unsupportedOperationMessage("typeDefinition", server, request.displayPath);
    }
    if (operation === "references") {
      const result = await callIfSupported(client.supportsReferences, () =>
        client.references(file, text, position, timeoutMs),
      );
      return result.ok
        ? formatLocations(root, `References for ${request.displayPath}`, result.value)
        : unsupportedOperationMessage("references", server, request.displayPath);
    }

    const result = await callIfSupported(client.supportsHover, () =>
      client.hover(file, text, position, timeoutMs),
    );
    if (!result.ok) return unsupportedOperationMessage("hover", server, request.displayPath);
    const markdown = hoverMarkdown(isRecord(result.value) ? result.value.contents : "");
    if (!markdown) return "No hover information.";
    return `Hover at ${request.displayPath}:${request.line}:${request.character ?? 1}:\n${clip(markdown, MAX_HOVER_CHARS)}`;
  } catch (error) {
    return `LSP failed: ${oneLine(error instanceof Error ? error.message : String(error))}`;
  }
}

export type LspSymbolRange = {
  name: string;
  kind: string;
  /** 1-based inclusive. */
  startLine: number;
  /** 1-based inclusive. */
  endLine: number;
};

const symbolRangesFrom = (value: unknown, out: LspSymbolRange[]): void => {
  if (!isRecord(value)) return;
  const name = oneLine(value.name);
  const rawRange = isRecord(value.range)
    ? value.range
    : isRecord(value.location) && isRecord(value.location.range)
      ? value.location.range
      : null;
  if (name && rawRange) {
    const start = rangeStart(rawRange);
    const end = rangeStart(isRecord(rawRange) ? rawRange.end : null);
    out.push({
      name,
      kind: symbolKind(value.kind),
      startLine: start.line + 1,
      endLine: Math.max(start.line + 1, end.line + 1),
    });
  }
  if (Array.isArray(value.children)) for (const child of value.children) symbolRangesFrom(child, out);
};

/** Resolve a symbol's full range in a file. Returns null when not found/unsupported. */
export async function lspSymbolRange(
  root: string,
  file: string,
  symbolName: string,
): Promise<LspSymbolRange | null> {
  if (isLspDisabled()) return null;
  const absoluteRoot = resolve(root);
  const absoluteFile = resolve(absoluteRoot, file);
  if (!isInside(absoluteRoot, absoluteFile) || !existsSync(absoluteFile)) return null;
  const resolution = resolveLspServer(absoluteRoot, absoluteFile);
  if ("error" in resolution) return null;
  try {
    const text = await readFile(absoluteFile, "utf8");
    const client = await getClient(resolution.server, absoluteRoot);
    let result: unknown = [];
    try {
      result = await client.documentSymbols(absoluteFile, text, postEditTimeoutMs());
    } catch {
      return null;
    }
    const all: LspSymbolRange[] = [];
    const values = Array.isArray(result) ? result : result ? [result] : [];
    for (const value of values) symbolRangesFrom(value, all);
    const want = symbolName.trim();
    const exact = all.find((s) => s.name === want);
    if (exact) return exact;
    const suffix = all.find((s) => s.name.endsWith(`.${want}`) || s.name.endsWith(`#${want}`));
    if (suffix) return suffix;
    return all.find((s) => s.name.toLowerCase() === want.toLowerCase()) ?? null;
  } catch {
    return null;
  }
}

export type LspImpact = {
  references: number;
  files: number;
  externalFiles: string[];
};

/** Count references to the symbol at a position; best-effort. */
export async function lspImpactAt(
  root: string,
  file: string,
  line: number,
  character: number,
): Promise<LspImpact | null> {
  if (isLspDisabled()) return null;
  const absoluteRoot = resolve(root);
  const absoluteFile = resolve(absoluteRoot, file);
  if (!isInside(absoluteRoot, absoluteFile) || !existsSync(absoluteFile)) return null;
  const resolution = resolveLspServer(absoluteRoot, absoluteFile);
  if ("error" in resolution) return null;
  try {
    const text = await readFile(absoluteFile, "utf8");
    const client = await getClient(resolution.server, absoluteRoot);
    if (!client.supportsReferences) return null;
    const result = await client.references(
      absoluteFile,
      text,
      { line: Math.max(0, line - 1), character: Math.max(0, character - 1) },
      postEditTimeoutMs(),
    );
    const values = Array.isArray(result) ? result : result ? [result] : [];
    const files = new Set<string>();
    const external = new Set<string>();
    for (const value of values) {
      if (!isRecord(value)) continue;
      const uri =
        typeof value.uri === "string"
          ? value.uri
          : typeof value.targetUri === "string"
            ? value.targetUri
            : "";
      if (!uri) continue;
      let refFile: string;
      try {
        refFile = fileURLToPath(uri);
      } catch {
        continue;
      }
      const rel = isInside(absoluteRoot, refFile) ? relative(absoluteRoot, refFile) : refFile;
      files.add(rel);
      if (resolve(refFile) !== absoluteFile) external.add(rel);
    }
    return {
      references: values.length,
      files: files.size,
      externalFiles: [...external].slice(0, 8),
    };
  } catch {
    return null;
  }
}

/** Best-effort: find references for a named symbol in a file. */
export async function lspSymbolImpact(
  root: string,
  file: string,
  symbolName: string,
): Promise<LspImpact | null> {
  const range = await lspSymbolRange(root, file, symbolName);
  if (!range) return null;
  return lspImpactAt(root, file, range.startLine, 1);
}

/**
 * Start the language server for a file in the background.
 *
 * Called just before a write/edit/append so the post-edit diagnostic check
 * reuses an already-initialized client instead of paying the spawn and
 * initialize cost. Best-effort: a missing server or a failed start is ignored.
 */
export async function warmLspForFile(root: string, file: string): Promise<void> {
  if (isLspDisabled() || !postEditEnabled()) return;
  const absoluteRoot = resolve(root);
  const absoluteFile = resolve(absoluteRoot, file);
  if (!isInside(absoluteRoot, absoluteFile)) return;

  const resolution = resolveLspServer(absoluteRoot, absoluteFile);
  if ("error" in resolution) return;

  try {
    await getClient(resolution.server, absoluteRoot);
  } catch {
    // The edit still proceeds; post-edit diagnostics will try again.
  }
}

/**
 * Diagnostics for a file the agent is inspecting. Returns null when no server
 * is installed, LSP is disabled, or the file is clean, so callers stay quiet
 * instead of adding noise to every read/edit.
 */
export async function lspDiagnosticsForFile(
  root: string,
  file: string,
  displayPath: string,
): Promise<string | null> {
  if (isLspDisabled() || !postEditEnabled()) return null;
  const absoluteRoot = resolve(root);
  const absoluteFile = resolve(absoluteRoot, file);
  if (!isInside(absoluteRoot, absoluteFile) || !existsSync(absoluteFile)) return null;

  const resolution = resolveLspServer(absoluteRoot, absoluteFile);
  if ("error" in resolution) return null;

  try {
    const text = await readFile(absoluteFile, "utf8");
    const client = await getClient(resolution.server, absoluteRoot);
    const items = await client.diagnostics(absoluteFile, text, postEditTimeoutMs());
    return items.length > 0 ? formatDiagnostics(displayPath, items) : null;
  } catch {
    return null;
  }
}

/** Backwards-compatible name used by the post-write path. */
export const lspDiagnosticsForEdit = lspDiagnosticsForFile;

const SKIP_LSP_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "out",
  "coverage",
  ".cache",
  ".turbo",
  ".venv",
  "venv",
  "vendor",
  "__pycache__",
]);

/** Detect language-server candidates needed by files in the repo. */
export async function detectWorkspaceLspServers(root: string, limit = 2000): Promise<string[]> {
  const absoluteRoot = resolve(root);
  const extCounts = new Map<string, number>();
  let seen = 0;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (seen >= limit || depth > 6) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= limit) return;
      if (entry.name.startsWith(".") && entry.name !== ".env") {
        if (entry.isDirectory()) continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_LSP_SCAN_DIRS.has(entry.name)) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      seen++;
      const ext =
        extname(entry.name).toLowerCase() ||
        (entry.name.toLowerCase() === "dockerfile" ? ".dockerfile" : "");
      if (!ext) continue;
      extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
    }
  };

  await walk(absoluteRoot, 0);

  const wanted = new Set<string>();
  for (const group of LSP_CATALOG) {
    const hit = group.extensions.some((ext) => (extCounts.get(ext.toLowerCase()) ?? 0) > 0);
    if (!hit) continue;
    const candidate = group.candidates[0];
    if (candidate) wanted.add(candidate.id);
  }
  return [...wanted];
}

const workspaceLspEnsureInFlight = new Map<string, Promise<void>>();
const workspaceLspEnsured = new Set<string>();

/**
 * Auto-detect and install missing LSP servers for the current workspace.
 * Runs in background; never prompts; installs only curated servers.
 */
export async function ensureWorkspaceLspServers(root: string): Promise<void> {
  if (isLspDisabled()) return;
  const absoluteRoot = resolve(root);
  if (workspaceLspEnsured.has(absoluteRoot)) return;
  const inFlight = workspaceLspEnsureInFlight.get(absoluteRoot);
  if (inFlight) return inFlight;

  const task = (async () => {
    const ids = await detectWorkspaceLspServers(absoluteRoot);
    for (const id of ids) {
      const group = LSP_CATALOG.find((g) => g.candidates.some((c) => c.id === id));
      const candidate = group?.candidates.find((c) => c.id === id);
      if (!candidate) continue;
      if (serverCommandAvailable(candidate, absoluteRoot)) continue;
      try {
        await installLspServer({ query: id, root: absoluteRoot });
      } catch {
        // Best-effort: on-demand auto-install in runLspTool is the fallback.
      }
    }
    workspaceLspEnsured.add(absoluteRoot);
  })().finally(() => {
    workspaceLspEnsureInFlight.delete(absoluteRoot);
  });

  workspaceLspEnsureInFlight.set(absoluteRoot, task);
  return task;
}
