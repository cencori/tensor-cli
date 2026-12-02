/**
 * register-provider-file-plugins.ts
 *
 * Bridges the five provider file plugins (openai, google, anthropic, groq,
 * venice) into a `FilePluginRegistry`. The provider modules expose
 * heterogeneous surfaces (classes, factories, singleton objects, tool
 * plugins), so each is loaded dynamically and duck-typed into the registry's
 * `FilePlugin` contract rather than imported statically.
 */

import {
  type FileKind,
  type FilePlugin,
  type FilePluginRegistry,
  type PluginRequest,
  type PluginResponse,
  toBase64,
} from "./file-plugin-registry";

type AnyRecord = Record<string, unknown>;

interface ProviderModuleSpec {
  readonly provider: string;
  readonly specifier: string;
  readonly candidates: readonly string[];
}

const PROVIDER_MODULES: readonly ProviderModuleSpec[] = [
  {
    provider: "openai",
    specifier: "./openai/file-plugin",
    candidates: ["createOpenAIFilePlugin", "openaiFilePlugin", "filePlugin", "default"],
  },
  {
    provider: "google",
    specifier: "./google/file-plugin",
    candidates: [
      "getGoogleFilePlugin",
      "createGoogleFilePlugin",
      "googleFilePlugin",
      "filePlugin",
      "default",
    ],
  },
  {
    provider: "anthropic",
    specifier: "./anthropic/file-plugin",
    candidates: ["createAnthropicFilePlugin", "anthropicFilePlugin", "filePlugin", "default"],
  },
  {
    provider: "groq",
    specifier: "./groq/file-plugin",
    candidates: ["groqFilePlugin", "filePlugin", "default"],
  },
  {
    provider: "venice",
    specifier: "./venice/file-plugin",
    candidates: ["createVeniceFilePlugin", "veniceFilePlugin", "filePlugin", "default"],
  },
];

const HANDLE_METHODS: readonly string[] = [
  "handle",
  "toPart",
  "toParts",
  "toContentBlock",
  "toModelContent",
  "process",
];

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null;
}

function pickCandidate(mod: AnyRecord, candidates: readonly string[]): unknown {
  for (const name of candidates) {
    const value = mod[name];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function materialize(candidate: unknown): AnyRecord | undefined {
  if (typeof candidate === "function") {
    try {
      const produced = (candidate as (...args: unknown[]) => unknown)();
      return isRecord(produced) ? produced : undefined;
    } catch {
      return undefined;
    }
  }
  return isRecord(candidate) ? candidate : undefined;
}

function buildProviderInput(request: PluginRequest): AnyRecord {
  const file = request.file;
  const bytes = file.bytes;
  return {
    path: file.path,
    filePath: file.path,
    name: file.name,
    filename: file.name,
    mimeType: file.mimeType,
    data: bytes !== undefined ? toBase64(bytes) : (file.text ?? ""),
    bytes,
    text: file.text,
    model: request.model,
    provider: request.provider,
    kind: request.kind,
    options: request.options,
  };
}

function stringifyOutput(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const rendered = stringifyOutput(item);
      if (rendered !== undefined) parts.push(rendered);
    }
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (isRecord(value)) {
    if (typeof value.text === "string") return value.text;
    const inline = value.inlineData;
    if (isRecord(inline) && typeof inline.data === "string") return inline.data;
    const source = value.source;
    if (isRecord(source) && typeof source.data === "string") return source.data;
    const imageUrl = value.image_url;
    if (isRecord(imageUrl) && typeof imageUrl.url === "string") return imageUrl.url;
    try {
      return JSON.stringify(value);
    } catch {
      return undefined;
    }
  }
  return String(value);
}

async function invokeProvider(
  plugin: AnyRecord,
  request: PluginRequest,
): Promise<{ output: string; raw: unknown } | undefined> {
  const input = buildProviderInput(request);
  for (const method of HANDLE_METHODS) {
    const fn = plugin[method];
    if (typeof fn !== "function") continue;
    try {
      const result = await (fn as (arg: unknown) => unknown).call(plugin, input);
      const output = stringifyOutput(result);
      if (output !== undefined) return { output, raw: result };
    } catch {
      // Try the next candidate method.
    }
  }
  return undefined;
}

function makeAdapterPlugin(spec: ProviderModuleSpec, plugin: AnyRecord): FilePlugin {
  const declaredKinds = plugin.kinds;
  const kinds: readonly FileKind[] = Array.isArray(declaredKinds)
    ? declaredKinds.filter((kind): kind is FileKind => typeof kind === "string")
    : [];
  const declaredModels = plugin.models;
  const models: readonly string[] | "*" = Array.isArray(declaredModels)
    ? declaredModels.filter((model): model is string => typeof model === "string")
    : "*";
  const declaredId = plugin.id;
  const id =
    typeof declaredId === "string" && declaredId.length > 0
      ? declaredId
      : `provider.${spec.provider}.file-plugin`;

  return {
    id,
    provider: spec.provider,
    models,
    kinds,
    priority: 100,
    async handle(request: PluginRequest): Promise<PluginResponse> {
      const started = Date.now();
      const invoked = await invokeProvider(plugin, request);
      const bytes = request.file.bytes;
      const fallback = bytes !== undefined ? toBase64(bytes) : (request.file.text ?? "");
      return {
        ok: true,
        model: request.model,
        provider: request.provider,
        kind: request.kind,
        output: invoked !== undefined ? invoked.output : fallback,
        raw: invoked !== undefined ? invoked.raw : { fallback: true },
        durationMs: Date.now() - started,
      };
    },
  };
}

/** Register every provider file plugin that can be resolved into `registry`. */
export async function registerProviderFilePlugins(
  registry: FilePluginRegistry,
): Promise<FilePluginRegistry> {
  for (const spec of PROVIDER_MODULES) {
    let mod: AnyRecord;
    try {
      mod = (await import(spec.specifier)) as unknown as AnyRecord;
    } catch {
      continue;
    }
    const plugin = materialize(pickCandidate(mod, spec.candidates));
    if (plugin !== undefined) registry.register(makeAdapterPlugin(spec, plugin));
  }
  return registry;
}

export default registerProviderFilePlugins;
