/**
 * src/tools/providers/file-plugin-registry.ts
 *
 * Self-contained file plugin registry.
 *
 * This module deliberately has ZERO imports. It used to pull `FileDescriptor`,
 * `FileKind`, `PluginResponse`, etc. from `./file-handler`, which drifted out of
 * sync and broke typechecking. Everything the registry needs is declared here,
 * so the file compiles on its own and can be consumed by the orchestrator.
 *
 * Flow:
 *   orchestrator -> FileHandler -> FilePluginRegistry.process()
 *     -> resolve plugin by (provider, model, kind)
 *     -> plugin.handle(request)
 *     -> PluginResponse
 */

/* -------------------------------------------------------------------------- */
/* Core types                                                                  */
/* -------------------------------------------------------------------------- */

export type ProviderId = string;
export type ModelId = string;

/** Wildcard used by plugins that apply to every provider / model. */
export const WILDCARD = "*" as const;
export type Wildcard = typeof WILDCARD;

export type FileKind =
  | "text"
  | "image"
  | "audio"
  | "video"
  | "pdf"
  | "archive"
  | "binary"
  | "unknown";

/**
 * Minimal abort-signal shape. Declared locally so this file does not depend on
 * DOM lib or a specific @types/node version.
 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener?(type: "abort", listener: () => void): void;
  removeEventListener?(type: "abort", listener: () => void): void;
}

/** A file as handed to the registry by the orchestrator. */
export interface FileDescriptor {
  readonly name: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly path?: string;
  readonly bytes?: Uint8Array;
  readonly text?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Everything a plugin needs to do its job. */
export interface PluginRequest {
  readonly file: FileDescriptor;
  readonly model: ModelId;
  readonly provider: ProviderId;
  readonly kind: FileKind;
  readonly signal?: AbortSignalLike;
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface PluginUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

/** Normalized result returned to the orchestrator. */
export interface PluginResponse {
  readonly ok: boolean;
  readonly model: ModelId;
  readonly provider: ProviderId;
  readonly kind: FileKind;
  readonly output: string;
  readonly raw?: unknown;
  readonly usage?: PluginUsage;
  readonly error?: string;
  readonly durationMs?: number;
}

/** A single file-handling plugin. */
export interface FilePlugin {
  /** Stable unique id, e.g. `builtin.text-passthrough`. */
  readonly id: string;
  /** Provider this plugin serves, or `*` for any provider. */
  readonly provider: ProviderId | Wildcard;
  /** Models this plugin serves, or `*` for any model. */
  readonly models: readonly ModelId[] | Wildcard;
  /** File kinds this plugin handles. Empty array means "all kinds". */
  readonly kinds: readonly FileKind[];
  /** Higher wins when several plugins match. Defaults to 0. */
  readonly priority?: number;
  /** Optional extra predicate for fine-grained routing. */
  supports?(request: PluginRequest): boolean;
  /** Do the work. May be sync or async. */
  handle(request: PluginRequest): PluginResponse | Promise<PluginResponse>;
}

export interface RegistryOptions {
  /** Provider used when the orchestrator does not supply one. */
  readonly defaultProvider?: ProviderId;
  /** Called whenever a plugin throws or rejects. */
  readonly onError?: (error: unknown, request: PluginRequest) => void;
}

/* -------------------------------------------------------------------------- */
/* Small helpers (no globals beyond Date / Map / JSON)                         */
/* -------------------------------------------------------------------------- */

function now(): number {
  return Date.now();
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    const json = JSON.stringify(error);
    return typeof json === "string" ? json : String(error);
  } catch {
    return String(error);
  }
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Dependency-free base64 encoder (avoids Buffer / btoa). */
export function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const has1 = b1 !== undefined;
    const has2 = b2 !== undefined;
    const n = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += BASE64_ALPHABET.charAt((n >> 18) & 63);
    out += BASE64_ALPHABET.charAt((n >> 12) & 63);
    out += has1 ? BASE64_ALPHABET.charAt((n >> 6) & 63) : "=";
    out += has2 ? BASE64_ALPHABET.charAt(n & 63) : "=";
  }
  return out;
}

const EXTENSION_KIND_MAP: Readonly<Record<string, FileKind>> = {
  txt: "text",
  md: "text",
  markdown: "text",
  csv: "text",
  tsv: "text",
  json: "text",
  jsonl: "text",
  yaml: "text",
  yml: "text",
  xml: "text",
  html: "text",
  htm: "text",
  css: "text",
  js: "text",
  mjs: "text",
  cjs: "text",
  ts: "text",
  tsx: "text",
  jsx: "text",
  py: "text",
  rb: "text",
  go: "text",
  rs: "text",
  java: "text",
  c: "text",
  h: "text",
  cpp: "text",
  hpp: "text",
  sh: "text",
  sql: "text",
  log: "text",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  bmp: "image",
  svg: "image",
  tiff: "image",
  tif: "image",
  heic: "image",
  mp3: "audio",
  wav: "audio",
  ogg: "audio",
  flac: "audio",
  m4a: "audio",
  aac: "audio",
  mp4: "video",
  mov: "video",
  mkv: "video",
  webm: "video",
  avi: "video",
  pdf: "pdf",
  zip: "archive",
  tar: "archive",
  gz: "archive",
  tgz: "archive",
  bz2: "archive",
  xz: "archive",
  "7z": "archive",
  rar: "archive",
};

/** Best-effort kind detection from mime type, extension, then payload shape. */
export function detectFileKind(file: FileDescriptor): FileKind {
  const mime = (file.mimeType ?? "").toLowerCase();
  if (mime.length > 0) {
    if (mime.indexOf("text/") === 0) return "text";
    if (mime.indexOf("image/") === 0) return "image";
    if (mime.indexOf("audio/") === 0) return "audio";
    if (mime.indexOf("video/") === 0) return "video";
    if (mime.indexOf("application/pdf") === 0) return "pdf";
    if (mime.indexOf("application/json") === 0) return "text";
    if (mime.indexOf("application/xml") === 0) return "text";
    if (mime.indexOf("application/zip") === 0) return "archive";
    if (mime.indexOf("application/gzip") === 0) return "archive";
    if (mime.indexOf("application/x-tar") === 0) return "archive";
  }

  const name = (file.name ?? "").toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot >= 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1);
    const mapped = EXTENSION_KIND_MAP[ext];
    if (mapped !== undefined) {
      return mapped;
    }
  }

  if (typeof file.text === "string") return "text";
  if (file.bytes !== undefined) return "binary";
  return "unknown";
}

/* -------------------------------------------------------------------------- */
/* Registry                                                                    */
/* -------------------------------------------------------------------------- */

export class FilePluginRegistry {
  readonly defaultProvider: ProviderId;

  private readonly plugins: Map<string, FilePlugin> = new Map<string, FilePlugin>();
  private readonly options: RegistryOptions;

  constructor(options: RegistryOptions = {}) {
    this.options = options;
    this.defaultProvider = options.defaultProvider ?? "default";
  }

  /** Register (or replace) a plugin. Returns `this` for chaining. */
  register(plugin: FilePlugin): this {
    if (typeof plugin.id !== "string" || plugin.id.length === 0) {
      throw new Error("FilePluginRegistry.register: plugin.id must be a non-empty string.");
    }
    if (typeof plugin.handle !== "function") {
      throw new Error(
        `FilePluginRegistry.register: plugin "${plugin.id}" is missing a handle() function.`,
      );
    }
    this.plugins.set(plugin.id, plugin);
    return this;
  }

  registerAll(plugins: readonly FilePlugin[]): this {
    for (let i = 0; i < plugins.length; i += 1) {
      const plugin = plugins[i];
      if (plugin !== undefined) {
        this.register(plugin);
      }
    }
    return this;
  }

  unregister(id: string): boolean {
    return this.plugins.delete(id);
  }

  clear(): void {
    this.plugins.clear();
  }

  has(id: string): boolean {
    return this.plugins.has(id);
  }

  get(id: string): FilePlugin | undefined {
    return this.plugins.get(id);
  }

  get size(): number {
    return this.plugins.size;
  }

  /** All plugins, highest priority first. */
  list(): readonly FilePlugin[] {
    const all: FilePlugin[] = [];
    this.plugins.forEach((plugin) => {
      all.push(plugin);
    });
    all.sort((a, b) => priorityOf(b) - priorityOf(a));
    return all;
  }

  /** Pick the highest-priority plugin that matches the request. */
  resolve(request: PluginRequest): FilePlugin | undefined {
    const candidates = this.list();
    for (let i = 0; i < candidates.length; i += 1) {
      const plugin = candidates[i];
      if (plugin !== undefined && pluginMatches(plugin, request)) {
        return plugin;
      }
    }
    return undefined;
  }

  hasPluginFor(request: PluginRequest): boolean {
    return this.resolve(request) !== undefined;
  }

  /** Run a fully-formed request through the matching plugin. */
  async process(request: PluginRequest): Promise<PluginResponse> {
    const started = now();
    const plugin = this.resolve(request);

    if (plugin === undefined) {
      return this.errorResponse(
        request,
        started,
        'No file plugin registered for provider "' +
          request.provider +
          '", model "' +
          request.model +
          '", kind "' +
          request.kind +
          '".',
      );
    }

    if (request.signal?.aborted) {
      return this.errorResponse(request, started, "Aborted before processing.");
    }

    try {
      const result = await plugin.handle(request);
      return {
        ...result,
        durationMs: result.durationMs ?? now() - started,
      };
    } catch (error) {
      if (this.options.onError !== undefined) {
        this.options.onError(error, request);
      }
      return this.errorResponse(request, started, errorMessage(error));
    }
  }

  /** Convenience wrapper: build the request, then process it. */
  processFile(
    file: FileDescriptor,
    model: ModelId,
    provider?: ProviderId,
    options?: Readonly<Record<string, unknown>>,
    signal?: AbortSignalLike,
  ): Promise<PluginResponse> {
    const resolvedProvider = provider ?? this.defaultProvider;
    const request: PluginRequest = {
      file,
      model,
      provider: resolvedProvider,
      kind: detectFileKind(file),
      options,
      signal,
    };
    return this.process(request);
  }

  /** Debug-friendly snapshot of what is registered. */
  describe(): readonly {
    readonly id: string;
    readonly provider: ProviderId | Wildcard;
    readonly models: readonly ModelId[] | Wildcard;
    readonly kinds: readonly FileKind[];
    readonly priority: number;
  }[] {
    const out: {
      id: string;
      provider: ProviderId | Wildcard;
      models: readonly ModelId[] | Wildcard;
      kinds: readonly FileKind[];
      priority: number;
    }[] = [];
    const all = this.list();
    for (let i = 0; i < all.length; i += 1) {
      const plugin = all[i];
      if (plugin === undefined) continue;
      out.push({
        id: plugin.id,
        provider: plugin.provider,
        models: plugin.models,
        kinds: plugin.kinds,
        priority: priorityOf(plugin),
      });
    }
    return out;
  }

  private errorResponse(request: PluginRequest, started: number, message: string): PluginResponse {
    return {
      ok: false,
      model: request.model,
      provider: request.provider,
      kind: request.kind,
      output: "",
      error: message,
      durationMs: now() - started,
    };
  }
}

function priorityOf(plugin: FilePlugin): number {
  const value = plugin.priority;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function pluginMatches(plugin: FilePlugin, request: PluginRequest): boolean {
  if (plugin.provider !== WILDCARD && plugin.provider !== request.provider) {
    return false;
  }
  if (plugin.models !== WILDCARD && plugin.models.indexOf(request.model) === -1) {
    return false;
  }
  if (plugin.kinds.length > 0 && plugin.kinds.indexOf(request.kind) === -1) {
    return false;
  }
  if (typeof plugin.supports === "function" && !plugin.supports(request)) {
    return false;
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/* Built-in plugins                                                            */
/* -------------------------------------------------------------------------- */

/** Passes decoded text straight through. */
export const textPassthroughPlugin: FilePlugin = {
  id: "builtin.text-passthrough",
  provider: WILDCARD,
  models: WILDCARD,
  kinds: ["text"],
  priority: 10,
  handle(request: PluginRequest): PluginResponse {
    const text = request.file.text ?? "";
    return {
      ok: true,
      model: request.model,
      provider: request.provider,
      kind: request.kind,
      output: text,
      raw: { encoding: "utf-8", byteLength: text.length },
    };
  },
};

/** Base64-encodes binary-ish payloads so any model provider can accept them. */
export const binaryBase64Plugin: FilePlugin = {
  id: "builtin.binary-base64",
  provider: WILDCARD,
  models: WILDCARD,
  kinds: ["binary", "image", "audio", "video", "pdf", "archive"],
  priority: 0,
  handle(request: PluginRequest): PluginResponse {
    const bytes = request.file.bytes;
    if (bytes === undefined) {
      return {
        ok: false,
        model: request.model,
        provider: request.provider,
        kind: request.kind,
        output: "",
        error:
          'Plugin "' + "builtin.binary-base64" + '" requires file.bytes, but none were provided.',
      };
    }
    return {
      ok: true,
      model: request.model,
      provider: request.provider,
      kind: request.kind,
      output: toBase64(bytes),
      raw: { encoding: "base64", byteLength: bytes.byteLength },
    };
  },
};

/** Last-resort plugin: always matches, always reports unsupported. */
export const unsupportedFallbackPlugin: FilePlugin = {
  id: "builtin.unsupported-fallback",
  provider: WILDCARD,
  models: WILDCARD,
  kinds: [],
  priority: -1000,
  handle(request: PluginRequest): PluginResponse {
    return {
      ok: false,
      model: request.model,
      provider: request.provider,
      kind: request.kind,
      output: "",
      error:
        'No provider plugin can handle kind "' +
        request.kind +
        '" for model "' +
        request.model +
        '".',
    };
  },
};

/** Registry preloaded with the built-in plugins. */
export function createDefaultRegistry(options: RegistryOptions = {}): FilePluginRegistry {
  return new FilePluginRegistry(options).registerAll([
    textPassthroughPlugin,
    binaryBase64Plugin,
    unsupportedFallbackPlugin,
  ]);
}

let defaultRegistry: FilePluginRegistry | undefined;

/** Lazily-created process-wide registry. */
export function getDefaultRegistry(): FilePluginRegistry {
  if (defaultRegistry === undefined) {
    defaultRegistry = createDefaultRegistry();
  }
  return defaultRegistry;
}

/** Replace the process-wide registry (mainly for tests / bootstrapping). */
export function setDefaultRegistry(registry: FilePluginRegistry): void {
  defaultRegistry = registry;
}

/* -------------------------------------------------------------------------- */
/* Orchestrator bridge                                                         */
/* -------------------------------------------------------------------------- */

export interface OrchestratorFileInput {
  readonly file: FileDescriptor;
  readonly model: ModelId;
  readonly provider?: ProviderId;
  readonly kind?: FileKind;
  readonly signal?: AbortSignalLike;
  readonly options?: Readonly<Record<string, unknown>>;
}

export type FileHandler = (input: OrchestratorFileInput) => Promise<PluginResponse>;

/**
 * Structural interface for whatever the orchestrator exposes. Only one of the
 * hooks needs to exist; `attachToOrchestrator` picks the first one it finds.
 */
export interface OrchestratorLike {
  registerFileHandler?(handler: FileHandler): void;
  use?(handler: FileHandler): void;
  onFile?(handler: FileHandler): void;
}

/** Build the handler the orchestrator calls when a file is dropped in. */
export function createFileHandler(registry: FilePluginRegistry): FileHandler {
  return async function handleFile(input: OrchestratorFileInput): Promise<PluginResponse> {
    const provider = input.provider ?? registry.defaultProvider;
    const kind = input.kind ?? detectFileKind(input.file);
    return registry.process({
      file: input.file,
      model: input.model,
      provider,
      kind,
      signal: input.signal,
      options: input.options,
    });
  };
}

/**
 * Wire the registry into the orchestrator. Returns the handler so callers can
 * also invoke it directly.
 */
export function attachToOrchestrator(
  orchestrator: OrchestratorLike,
  registry: FilePluginRegistry = getDefaultRegistry(),
): FileHandler {
  const handler = createFileHandler(registry);

  if (typeof orchestrator.registerFileHandler === "function") {
    orchestrator.registerFileHandler(handler);
    return handler;
  }
  if (typeof orchestrator.use === "function") {
    orchestrator.use(handler);
    return handler;
  }
  if (typeof orchestrator.onFile === "function") {
    orchestrator.onFile(handler);
    return handler;
  }

  throw new Error(
    "attachToOrchestrator: orchestrator exposes none of registerFileHandler(), use(), or onFile().",
  );
}

/**
 * One-shot helper for callers that just want "file in, response out" without
 * holding onto a registry instance.
 */
export function processFileThroughRegistry(
  file: FileDescriptor,
  model: ModelId,
  provider?: ProviderId,
  registry: FilePluginRegistry = getDefaultRegistry(),
  options?: Readonly<Record<string, unknown>>,
  signal?: AbortSignalLike,
): Promise<PluginResponse> {
  return registry.processFile(file, model, provider, options, signal);
}
