/**
 * src/tools/providers/image-file-handlers.ts
 *
 * Shared module exposing *separate* image/file handler functions for every
 * provider supported by the tools layer:
 *
 *   - OpenAI
 *   - Google (Gemini / Generative Language API)
 *   - Anthropic (Claude Messages API)
 *   - Groq
 *   - Venice
 *
 * Each provider speaks a different dialect for multimodal content parts, so
 * instead of one giant `if (provider === ...)` switch we expose one handler
 * object per provider, each with its own `handleImage` / `handleFile` methods,
 * plus a registry + dispatcher for callers that only know the provider id.
 *
 * The module is dependency-free (no SDK imports, no `node:buffer`) so it can be
 * bundled for both Node and browser/edge runtimes.
 */

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

export type ProviderId = "openai" | "google" | "anthropic" | "groq" | "venice";

export type MediaKind = "image" | "file";

export type ImageDetail = "auto" | "low" | "high";

/** Raw base64 payload (no `data:` prefix). */
export interface Base64MediaSource {
  kind: "base64";
  data: string;
  mimeType: string;
  filename?: string;
}

/** Remote URL reference. */
export interface UrlMediaSource {
  kind: "url";
  url: string;
  mimeType?: string;
  filename?: string;
}

/** Full `data:<mime>;base64,<payload>` URL. */
export interface DataUrlMediaSource {
  kind: "dataUrl";
  dataUrl: string;
  filename?: string;
}

/** Raw bytes; converted to base64 internally. */
export interface BytesMediaSource {
  kind: "bytes";
  data: Uint8Array;
  mimeType: string;
  filename?: string;
}

export type MediaSource =
  | Base64MediaSource
  | UrlMediaSource
  | DataUrlMediaSource
  | BytesMediaSource;

export interface MediaInput {
  /** Whether this payload is an image or a generic document/file. */
  kind: MediaKind;
  source: MediaSource;
  /** OpenAI-style image detail hint (ignored by providers that don't support it). */
  detail?: ImageDetail;
  /** Optional filename override (used by OpenAI/Venice `file` parts). */
  filename?: string;
  /** Optional mime override (lowest precedence after the source itself). */
  mimeType?: string;
}

export interface HandlerContext {
  provider: ProviderId;
  /** Target model, when known. Some providers gate capabilities on the model. */
  model?: string;
  /** Max bytes allowed for an inlined (base64) payload. */
  maxInlineBytes?: number;
  /** Allow remote URL references when the provider supports them. Default: true. */
  allowRemoteUrls?: boolean;
  /** Provider-specific escape hatches (e.g. Google REST snake_case). */
  options?: Record<string, unknown>;
}

/** Result of running a provider handler. */
export interface NormalizedMedia {
  provider: ProviderId;
  kind: MediaKind;
  mimeType: string;
  filename?: string;
  /** Provider-native content part, ready to splice into the message array. */
  part: Record<string, unknown>;
  /** True when the payload was inlined as base64 rather than referenced by URL. */
  inlined: boolean;
  /** Approximate payload size in bytes, when known. */
  bytes?: number;
}

export interface ProviderMediaCapabilities {
  provider: ProviderId;
  supportsImage: boolean;
  supportsFile: boolean;
  supportsRemoteImageUrl: boolean;
  supportsRemoteFileUrl: boolean;
  /** Default inline size ceiling for this provider. */
  maxInlineBytes: number;
  imageMimeTypes: readonly string[];
  fileMimeTypes: readonly string[];
}

export interface ProviderImageFileHandler {
  readonly provider: ProviderId;
  readonly capabilities: ProviderMediaCapabilities;
  handleImage(input: MediaInput, ctx: HandlerContext): NormalizedMedia;
  handleFile(input: MediaInput, ctx: HandlerContext): NormalizedMedia;
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type MediaHandlerErrorCode =
  | "UNSUPPORTED_MEDIA"
  | "UNSUPPORTED_MIME"
  | "INVALID_MEDIA"
  | "PAYLOAD_TOO_LARGE"
  | "REMOTE_URL_NOT_ALLOWED"
  | "UNKNOWN_PROVIDER";

export class MediaHandlerError extends Error {
  readonly code: MediaHandlerErrorCode;
  readonly provider?: ProviderId;
  readonly kind?: MediaKind;

  constructor(
    code: MediaHandlerErrorCode,
    message: string,
    meta: { provider?: ProviderId; kind?: MediaKind } = {},
  ) {
    super(message);
    this.name = "MediaHandlerError";
    this.code = code;
    this.provider = meta.provider;
    this.kind = meta.kind;
  }
}

export class UnsupportedMediaError extends MediaHandlerError {
  constructor(provider: ProviderId, kind: MediaKind, detail?: string) {
    super(
      "UNSUPPORTED_MEDIA",
      `${provider} does not support ${kind} content parts${detail ? `: ${detail}` : ""}`,
      { provider, kind },
    );
    this.name = "UnsupportedMediaError";
  }
}

export class UnsupportedMimeError extends MediaHandlerError {
  constructor(provider: ProviderId, kind: MediaKind, mimeType: string, allowed: readonly string[]) {
    super(
      "UNSUPPORTED_MIME",
      `${provider} does not accept ${kind} mime type "${mimeType}" (allowed: ${allowed.join(", ")})`,
      { provider, kind },
    );
    this.name = "UnsupportedMimeError";
  }
}

export class InvalidMediaError extends MediaHandlerError {
  constructor(message: string, meta: { provider?: ProviderId; kind?: MediaKind } = {}) {
    super("INVALID_MEDIA", message, meta);
    this.name = "InvalidMediaError";
  }
}

export class PayloadTooLargeError extends MediaHandlerError {
  constructor(provider: ProviderId, kind: MediaKind, bytes: number, max: number) {
    super(
      "PAYLOAD_TOO_LARGE",
      `${provider} ${kind} payload is ${bytes} bytes, exceeding the ${max} byte inline limit`,
      { provider, kind },
    );
    this.name = "PayloadTooLargeError";
  }
}

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const DEFAULT_IMAGE_MIME = "image/png";
export const DEFAULT_FILE_MIME = "application/octet-stream";
export const DEFAULT_MAX_INLINE_BYTES = 20 * 1024 * 1024;

const OPENAI_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

const OPENAI_FILE_MIMES = [
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
] as const;

const GOOGLE_IMAGE_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/heic",
  "image/heif",
] as const;

const GOOGLE_FILE_MIMES = [
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "audio/mpeg",
  "audio/wav",
  "video/mp4",
] as const;

const ANTHROPIC_IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

const ANTHROPIC_FILE_MIMES = ["application/pdf", "text/plain"] as const;

const GROQ_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp"] as const;

const VENICE_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

const VENICE_FILE_MIMES = [
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
] as const;

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jpe: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
};

/* -------------------------------------------------------------------------- */
/* Low-level helpers                                                          */
/* -------------------------------------------------------------------------- */

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Encode raw bytes to base64 without relying on `Buffer` or `btoa`. */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;

  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i] as number;
    const hasB1 = i + 1 < len;
    const hasB2 = i + 2 < len;
    const b1 = hasB1 ? (bytes[i + 1] as number) : 0;
    const b2 = hasB2 ? (bytes[i + 2] as number) : 0;

    out += B64_ALPHABET.charAt(b0 >> 2);
    out += B64_ALPHABET.charAt(((b0 & 0x03) << 4) | (b1 >> 4));
    out += hasB1 ? B64_ALPHABET.charAt(((b1 & 0x0f) << 2) | (b2 >> 6)) : "=";
    out += hasB2 ? B64_ALPHABET.charAt(b2 & 0x3f) : "=";
  }

  return out;
}

/** UTF-8 encode a string and base64 it. */
export function utf8ToBase64(text: string): string {
  const encoderCtor = (globalThis as { TextEncoder?: new () => { encode(s: string): Uint8Array } })
    .TextEncoder;

  if (typeof encoderCtor === "function") {
    return bytesToBase64(new encoderCtor().encode(text));
  }

  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }

  return bytesToBase64(Uint8Array.from(bytes));
}

/** Approximate decoded byte length of a base64 string. */
export function estimateBase64Bytes(base64: string): number {
  const clean = base64.replace(/\s+/g, "");
  if (clean.length === 0) return 0;

  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;

  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export function isDataUrl(value: string): boolean {
  return /^data:[^,]*,/i.test(value);
}

export interface ParsedDataUrl {
  mimeType: string;
  base64: string;
  isBase64: boolean;
}

export function parseDataUrl(dataUrl: string): ParsedDataUrl {
  const match = /^data:([^;,]*)((?:;[^,]*)*),(.*)$/is.exec(dataUrl);
  if (!match) {
    throw new InvalidMediaError(`Malformed data URL: "${truncate(dataUrl, 64)}"`);
  }

  const rawMime = (match[1] ?? "").trim();
  const params = match[2] ?? "";
  const payload = match[3] ?? "";
  const mimeType = rawMime.length > 0 ? rawMime.toLowerCase() : DEFAULT_FILE_MIME;
  const isBase64 = /;base64/i.test(params);

  if (isBase64) {
    return { mimeType, base64: payload.replace(/\s+/g, ""), isBase64: true };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(payload);
  } catch {
    decoded = payload;
  }

  return { mimeType, base64: utf8ToBase64(decoded), isBase64: false };
}

/** Strip a `data:` prefix if a caller accidentally passed a full data URL as `data`. */
export function stripDataUrlPrefix(data: string): string {
  if (!isDataUrl(data)) return data.replace(/\s+/g, "");
  return parseDataUrl(data).base64;
}

export function guessMimeTypeFromFilename(filename?: string): string | undefined {
  if (!filename) return undefined;
  const clean = filename.split(/[?#]/)[0] ?? filename;
  const dot = clean.lastIndexOf(".");
  if (dot < 0 || dot === clean.length - 1) return undefined;
  const ext = clean.slice(dot + 1).toLowerCase();
  return MIME_BY_EXTENSION[ext];
}

export function guessMimeTypeFromUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return guessMimeTypeFromFilename(parsed.pathname);
  } catch {
    return guessMimeTypeFromFilename(url);
  }
}

export function isImageMimeType(mimeType: string): boolean {
  return mimeType.toLowerCase().startsWith("image/");
}

export function isPdfMimeType(mimeType: string): boolean {
  return mimeType.toLowerCase() === "application/pdf";
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function pickMimeType(candidates: Array<string | undefined>, fallback: string): string {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim().toLowerCase();
    }
  }
  return fallback;
}

/* -------------------------------------------------------------------------- */
/* Source resolution + validation                                             */
/* -------------------------------------------------------------------------- */

export interface ResolvedSource {
  mimeType: string;
  filename?: string;
  base64?: string;
  url?: string;
  bytes?: number;
  isRemote: boolean;
}

export function resolveMediaSource(input: MediaInput, ctx: HandlerContext): ResolvedSource {
  const source = input.source;
  const fallbackMime = input.kind === "image" ? DEFAULT_IMAGE_MIME : DEFAULT_FILE_MIME;
  const filename = source.filename ?? input.filename;

  switch (source.kind) {
    case "base64": {
      const mimeType = pickMimeType(
        [source.mimeType, input.mimeType, guessMimeTypeFromFilename(filename)],
        fallbackMime,
      );
      const base64 = stripDataUrlPrefix(source.data);
      if (base64.length === 0) {
        throw new InvalidMediaError("Empty base64 payload", {
          provider: ctx.provider,
          kind: input.kind,
        });
      }
      return {
        mimeType,
        filename,
        base64,
        bytes: estimateBase64Bytes(base64),
        isRemote: false,
      };
    }

    case "url": {
      const mimeType = pickMimeType(
        [
          source.mimeType,
          input.mimeType,
          guessMimeTypeFromUrl(source.url),
          guessMimeTypeFromFilename(filename),
        ],
        fallbackMime,
      );
      if (typeof source.url !== "string" || source.url.trim().length === 0) {
        throw new InvalidMediaError("Empty media URL", {
          provider: ctx.provider,
          kind: input.kind,
        });
      }
      return { mimeType, filename, url: source.url.trim(), isRemote: true };
    }

    case "dataUrl": {
      const parsed = parseDataUrl(source.dataUrl);
      const mimeType = pickMimeType(
        [input.mimeType, parsed.mimeType, guessMimeTypeFromFilename(filename)],
        fallbackMime,
      );
      return {
        mimeType,
        filename,
        base64: parsed.base64,
        bytes: estimateBase64Bytes(parsed.base64),
        isRemote: false,
      };
    }

    case "bytes": {
      const mimeType = pickMimeType(
        [source.mimeType, input.mimeType, guessMimeTypeFromFilename(filename)],
        fallbackMime,
      );
      const base64 = bytesToBase64(source.data);
      return {
        mimeType,
        filename,
        base64,
        bytes: source.data.byteLength,
        isRemote: false,
      };
    }

    default: {
      const exhaustive: never = source;
      throw new InvalidMediaError(`Unknown media source kind: ${JSON.stringify(exhaustive)}`, {
        provider: ctx.provider,
        kind: input.kind,
      });
    }
  }
}

export function toDataUrl(resolved: ResolvedSource): string {
  if (!resolved.base64) {
    throw new InvalidMediaError("Cannot build a data URL from a remote-only source");
  }
  return `data:${resolved.mimeType};base64,${resolved.base64}`;
}

function assertMimeAllowed(
  provider: ProviderId,
  kind: MediaKind,
  mimeType: string,
  allowed: readonly string[],
): void {
  if (allowed.length === 0) return;
  const normalized = mimeType.toLowerCase();
  if (!allowed.includes(normalized)) {
    throw new UnsupportedMimeError(provider, kind, normalized, allowed);
  }
}

function assertInlineSize(
  provider: ProviderId,
  kind: MediaKind,
  resolved: ResolvedSource,
  ctx: HandlerContext,
  defaultMax: number,
): void {
  if (resolved.isRemote) return;
  const max = ctx.maxInlineBytes ?? defaultMax;
  if (typeof resolved.bytes === "number" && resolved.bytes > max) {
    throw new PayloadTooLargeError(provider, kind, resolved.bytes, max);
  }
}

function assertRemoteAllowed(
  provider: ProviderId,
  kind: MediaKind,
  resolved: ResolvedSource,
  ctx: HandlerContext,
): void {
  if (!resolved.isRemote) return;
  if (ctx.allowRemoteUrls === false) {
    throw new MediaHandlerError(
      "REMOTE_URL_NOT_ALLOWED",
      `${provider} handler was called with allowRemoteUrls=false but received a remote URL`,
      { provider, kind },
    );
  }
}

function requireInline(
  provider: ProviderId,
  kind: MediaKind,
  resolved: ResolvedSource,
  reason: string,
): void {
  if (resolved.isRemote) {
    throw new UnsupportedMediaError(provider, kind, reason);
  }
}

function readOption<T>(ctx: HandlerContext, key: string, fallback: T): T {
  const value = ctx.options?.[key];
  return value === undefined ? fallback : (value as T);
}

/* -------------------------------------------------------------------------- */
/* OpenAI                                                                     */
/* -------------------------------------------------------------------------- */

export const OPENAI_CAPABILITIES: ProviderMediaCapabilities = {
  provider: "openai",
  supportsImage: true,
  supportsFile: true,
  supportsRemoteImageUrl: true,
  supportsRemoteFileUrl: false,
  maxInlineBytes: DEFAULT_MAX_INLINE_BYTES,
  imageMimeTypes: OPENAI_IMAGE_MIMES,
  fileMimeTypes: OPENAI_FILE_MIMES,
};

export function handleOpenAIImage(input: MediaInput, ctx: HandlerContext): NormalizedMedia {
  const provider: ProviderId = "openai";
  const resolved = resolveMediaSource(input, ctx);

  assertMimeAllowed(provider, "image", resolved.mimeType, OPENAI_IMAGE_MIMES);
  assertRemoteAllowed(provider, "image", resolved, ctx);
  assertInlineSize(provider, "image", resolved, ctx, OPENAI_CAPABILITIES.maxInlineBytes);

  const url = resolved.isRemote ? (resolved.url as string) : toDataUrl(resolved);
  const detail = input.detail ?? readOption<ImageDetail | undefined>(ctx, "detail", undefined);

  const imageUrl: Record<string, unknown> = { url };
  if (detail) imageUrl.detail = detail;

  return {
    provider,
    kind: "image",
    mimeType: resolved.mimeType,
    filename: resolved.filename,
    inlined: !resolved.isRemote,
    bytes: resolved.bytes,
    part: { type: "image_url", image_url: imageUrl },
  };
}

export function handleOpenAIFile(input: MediaInput, ctx: HandlerContext): NormalizedMedia {
  const provider: ProviderId = "openai";
  const resolved = resolveMediaSource(input, ctx);

  assertMimeAllowed(provider, "file", resolved.mimeType, OPENAI_FILE_MIMES);
  requireInline(
    provider,
    "file",
    resolved,
    "OpenAI `file` parts require inline base64 `file_data` (remote URLs are not accepted)",
  );
  assertInlineSize(provider, "file", resolved, ctx, OPENAI_CAPABILITIES.maxInlineBytes);

  const filename = resolved.filename ?? `upload.${extensionForMime(resolved.mimeType)}`;

  return {
    provider,
    kind: "file",
    mimeType: resolved.mimeType,
    filename,
    inlined: true,
    bytes: resolved.bytes,
    part: {
      type: "file",
      file: {
        filename,
        file_data: toDataUrl(resolved),
      },
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Google (Gemini)                                                            */
/* -------------------------------------------------------------------------- */

export const GOOGLE_CAPABILITIES: ProviderMediaCapabilities = {
  provider: "google",
  supportsImage: true,
  supportsFile: true,
  supportsRemoteImageUrl: false,
  supportsRemoteFileUrl: false,
  maxInlineBytes: DEFAULT_MAX_INLINE_BYTES,
  imageMimeTypes: GOOGLE_IMAGE_MIMES,
  fileMimeTypes: GOOGLE_FILE_MIMES,
};

/** Google only accepts `fileData.fileUri` for Files API / GCS URIs. */
export function isGoogleFileUri(url: string): boolean {
  return (
    url.startsWith("gs://") ||
    url.startsWith("files/") ||
    url.startsWith("https://generativelanguage.googleapis.com/")
  );
}

function buildGooglePart(resolved: ResolvedSource, ctx: HandlerContext): Record<string, unknown> {
  const snakeCase = readOption<boolean>(ctx, "useSnakeCase", false);

  if (resolved.isRemote) {
    if (!isGoogleFileUri(resolved.url as string)) {
      throw new UnsupportedMediaError(
        "google",
        "file",
        "Google accepts remote references only for Files API / gs:// URIs; inline the payload instead",
      );
    }
    return snakeCase
      ? { file_data: { mime_type: resolved.mimeType, file_uri: resolved.url } }
      : { fileData: { mimeType: resolved.mimeType, fileUri: resolved.url } };
  }

  if (!resolved.base64) {
    throw new InvalidMediaError("Google inline parts require base64 data", { provider: "google" });
  }

  return snakeCase
    ? { inline_data: { mime_type: resolved.mimeType, data: resolved.base64 } }
    : { inlineData: { mimeType: resolved.mimeType, data: resolved.base64 } };
}

export function handleGoogleImage(input: MediaInput, ctx: HandlerContext): NormalizedMedia {
  const provider: ProviderId = "google";
  const resolved = resolveMediaSource(input, ctx);

  assertMimeAllowed(provider, "image", resolved.mimeType, GOOGLE_IMAGE_MIMES);
  assertRemoteAllowed(provider, "image", resolved, ctx);
  assertInlineSize(provider, "image", resolved, ctx, GOOGLE_CAPABILITIES.maxInlineBytes);

  return {
    provider,
    kind: "image",
    mimeType: resolved.mimeType,
    filename: resolved.filename,
    inlined: !resolved.isRemote,
    bytes: resolved.bytes,
    part: buildGooglePart(resolved, ctx),
  };
}

export function handleGoogleFile(input: MediaInput, ctx: HandlerContext): NormalizedMedia {
  const provider: ProviderId = "google";
  const resolved = resolveMediaSource(input, ctx);

  assertMimeAllowed(provider, "file", resolved.mimeType, GOOGLE_FILE_MIMES);
  assertRemoteAllowed(provider, "file", resolved, ctx);
  assertInlineSize(provider, "file", resolved, ctx, GOOGLE_CAPABILITIES.maxInlineBytes);

  return {
    provider,
    kind: "file",
    mimeType: resolved.mimeType,
    filename: resolved.filename,
    inlined: !resolved.isRemote,
    bytes: resolved.bytes,
    part: buildGooglePart(resolved, ctx),
  };
}

/* -------------------------------------------------------------------------- */
/* Anthropic                                                                  */
/* -------------------------------------------------------------------------- */

export const ANTHROPIC_CAPABILITIES: ProviderMediaCapabilities = {
  provider: "anthropic",
  supportsImage: true,
  supportsFile: true,
  supportsRemoteImageUrl: true,
  // Document blocks accept base64, inline text, or a Files API `file_id` — not a URL.
  supportsRemoteFileUrl: false,
  maxInlineBytes: 5 * 1024 * 1024,
  imageMimeTypes: ANTHROPIC_IMAGE_MIMES,
  fileMimeTypes: ANTHROPIC_FILE_MIMES,
};

export function handleAnthropicImage(input: MediaInput, ctx: HandlerContext): NormalizedMedia {
  const provider: ProviderId = "anthropic";
  const resolved = resolveMediaSource(input, ctx);

  assertMimeAllowed(provider, "image", resolved.mimeType, ANTHROPIC_IMAGE_MIMES);
  assertRemoteAllowed(provider, "image", resolved, ctx);
  assertInlineSize(provider, "image", resolved, ctx, ANTHROPIC_CAPABILITIES.maxInlineBytes);

  const source = resolved.isRemote
    ? { type: "url", url: resolved.url as string }
    : { type: "base64", media_type: resolved.mimeType, data: resolved.base64 as string };

  return {
    provider,
    kind: "image",
    mimeType: resolved.mimeType,
    filename: resolved.filename,
    inlined: !resolved.isRemote,
    bytes: resolved.bytes,
    part: { type: "image", source },
  };
}

export function handleAnthropicFile(input: MediaInput, ctx: HandlerContext): NormalizedMedia {
  const provider: ProviderId = "anthropic";
  const resolved = resolveMediaSource(input, ctx);

  assertMimeAllowed(provider, "file", resolved.mimeType, ANTHROPIC_FILE_MIMES);
  requireInline(
    provider,
    "file",
    resolved,
    "Anthropic document blocks require inline base64 or an uploaded file_id; remote URLs are not supported",
  );
  assertInlineSize(provider, "file", resolved, ctx, ANTHROPIC_CAPABILITIES.maxInlineBytes);

  const source = { type: "base64", media_type: resolved.mimeType, data: resolved.base64 as string };

  const part: Record<string, unknown> = { type: "document", source };

  if (readOption<boolean>(ctx, "includeTitle", false)) {
    part.title = resolved.filename ?? "document";
  }
  if (readOption<boolean>(ctx, "enableCitations", false)) {
    part.citations = { enabled: true };
  }

  return {
    provider,
    kind: "file",
    mimeType: resolved.mimeType,
    filename: resolved.filename,
    inlined: !resolved.isRemote,
    bytes: resolved.bytes,
    part,
  };
}

/* -------------------------------------------------------------------------- */
/* Groq                                                                       */
/* -------------------------------------------------------------------------- */

export const GROQ_CAPABILITIES: ProviderMediaCapabilities = {
  provider: "groq",
  supportsImage: true,
  supportsFile: false,
  supportsRemoteImageUrl: false,
  supportsRemoteFileUrl: false,
  maxInlineBytes: 4 * 1024 * 1024,
  imageMimeTypes: GROQ_IMAGE_MIMES,
  fileMimeTypes: [],
};

export function handleGroqImage(input: MediaInput, ctx: HandlerContext): NormalizedMedia {
  const provider: ProviderId = "groq";
  const resolved = resolveMediaSource(input, ctx);

  assertMimeAllowed(provider, "image", resolved.mimeType, GROQ_IMAGE_MIMES);
  requireInline(
    provider,
    "image",
    resolved,
    "Groq vision models require base64 data URLs; remote image URLs are not fetched",
  );
  assertInlineSize(provider, "image", resolved, ctx, GROQ_CAPABILITIES.maxInlineBytes);

  const detail = input.detail ?? readOption<ImageDetail | undefined>(ctx, "detail", undefined);
  const imageUrl: Record<string, unknown> = { url: toDataUrl(resolved) };
  if (detail) imageUrl.detail = detail;

  return {
    provider,
    kind: "image",
    mimeType: resolved.mimeType,
    filename: resolved.filename,
    inlined: true,
    bytes: resolved.bytes,
    part: { type: "image_url", image_url: imageUrl },
  };
}

export function handleGroqFile(_input: MediaInput, _ctx: HandlerContext): NormalizedMedia {
  throw new UnsupportedMediaError(
    "groq",
    "file",
    "Groq's chat completions API exposes no document/file content part",
  );
}

/* -------------------------------------------------------------------------- */
/* Venice                                                                     */
/* -------------------------------------------------------------------------- */

export const VENICE_CAPABILITIES: ProviderMediaCapabilities = {
  provider: "venice",
  supportsImage: true,
  supportsFile: true,
  supportsRemoteImageUrl: true,
  supportsRemoteFileUrl: false,
  maxInlineBytes: DEFAULT_MAX_INLINE_BYTES,
  imageMimeTypes: VENICE_IMAGE_MIMES,
  fileMimeTypes: VENICE_FILE_MIMES,
};

export function handleVeniceImage(input: MediaInput, ctx: HandlerContext): NormalizedMedia {
  const provider: ProviderId = "venice";
  const resolved = resolveMediaSource(input, ctx);

  assertMimeAllowed(provider, "image", resolved.mimeType, VENICE_IMAGE_MIMES);
  assertRemoteAllowed(provider, "image", resolved, ctx);
  assertInlineSize(provider, "image", resolved, ctx, VENICE_CAPABILITIES.maxInlineBytes);

  const url = resolved.isRemote ? (resolved.url as string) : toDataUrl(resolved);
  const detail = input.detail ?? readOption<ImageDetail | undefined>(ctx, "detail", undefined);

  const imageUrl: Record<string, unknown> = { url };
  if (detail) imageUrl.detail = detail;

  return {
    provider,
    kind: "image",
    mimeType: resolved.mimeType,
    filename: resolved.filename,
    inlined: !resolved.isRemote,
    bytes: resolved.bytes,
    part: { type: "image_url", image_url: imageUrl },
  };
}

export function handleVeniceFile(input: MediaInput, ctx: HandlerContext): NormalizedMedia {
  const provider: ProviderId = "venice";
  const resolved = resolveMediaSource(input, ctx);

  assertMimeAllowed(provider, "file", resolved.mimeType, VENICE_FILE_MIMES);
  requireInline(
    provider,
    "file",
    resolved,
    "Venice `file` parts mirror the OpenAI schema and require inline base64 `file_data`",
  );
  assertInlineSize(provider, "file", resolved, ctx, VENICE_CAPABILITIES.maxInlineBytes);

  const filename = resolved.filename ?? `upload.${extensionForMime(resolved.mimeType)}`;

  return {
    provider,
    kind: "file",
    mimeType: resolved.mimeType,
    filename,
    inlined: true,
    bytes: resolved.bytes,
    part: {
      type: "file",
      file: {
        filename,
        file_data: toDataUrl(resolved),
      },
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Handler objects                                                            */
/* -------------------------------------------------------------------------- */

export const openAIImageFileHandler: ProviderImageFileHandler = {
  provider: "openai",
  capabilities: OPENAI_CAPABILITIES,
  handleImage: handleOpenAIImage,
  handleFile: handleOpenAIFile,
};

export const googleImageFileHandler: ProviderImageFileHandler = {
  provider: "google",
  capabilities: GOOGLE_CAPABILITIES,
  handleImage: handleGoogleImage,
  handleFile: handleGoogleFile,
};

export const anthropicImageFileHandler: ProviderImageFileHandler = {
  provider: "anthropic",
  capabilities: ANTHROPIC_CAPABILITIES,
  handleImage: handleAnthropicImage,
  handleFile: handleAnthropicFile,
};

export const groqImageFileHandler: ProviderImageFileHandler = {
  provider: "groq",
  capabilities: GROQ_CAPABILITIES,
  handleImage: handleGroqImage,
  handleFile: handleGroqFile,
};

export const veniceImageFileHandler: ProviderImageFileHandler = {
  provider: "venice",
  capabilities: VENICE_CAPABILITIES,
  handleImage: handleVeniceImage,
  handleFile: handleVeniceFile,
};

/* -------------------------------------------------------------------------- */
/* Registry + dispatcher                                                      */
/* -------------------------------------------------------------------------- */

export const PROVIDER_IMAGE_FILE_HANDLERS: Record<ProviderId, ProviderImageFileHandler> = {
  openai: openAIImageFileHandler,
  google: googleImageFileHandler,
  anthropic: anthropicImageFileHandler,
  groq: groqImageFileHandler,
  venice: veniceImageFileHandler,
};

export const PROVIDER_MEDIA_CAPABILITIES: Record<ProviderId, ProviderMediaCapabilities> = {
  openai: OPENAI_CAPABILITIES,
  google: GOOGLE_CAPABILITIES,
  anthropic: ANTHROPIC_CAPABILITIES,
  groq: GROQ_CAPABILITIES,
  venice: VENICE_CAPABILITIES,
};

const PROVIDER_ALIASES: Record<string, ProviderId> = {
  openai: "openai",
  "open-ai": "openai",
  open_ai: "openai",
  azure: "openai",
  "azure-openai": "openai",
  google: "google",
  gemini: "google",
  "google-gemini": "google",
  "google-ai": "google",
  anthropic: "anthropic",
  claude: "anthropic",
  groq: "groq",
  "groq-cloud": "groq",
  venice: "venice",
  "venice-ai": "venice",
};

/** Normalize loose provider strings ("gemini", "claude", "open-ai") to a ProviderId. */
export function normalizeProviderId(raw: string): ProviderId {
  const key = raw.trim().toLowerCase();
  const resolved = PROVIDER_ALIASES[key];
  if (!resolved) {
    throw new MediaHandlerError("UNKNOWN_PROVIDER", `Unknown provider: "${raw}"`);
  }
  return resolved;
}

export function getProviderImageFileHandler(
  provider: ProviderId | string,
): ProviderImageFileHandler {
  const id = typeof provider === "string" ? normalizeProviderId(provider) : provider;
  const handler = PROVIDER_IMAGE_FILE_HANDLERS[id];
  if (!handler) {
    throw new MediaHandlerError("UNKNOWN_PROVIDER", `No image/file handler registered for "${id}"`);
  }
  return handler;
}

export function getProviderMediaCapabilities(
  provider: ProviderId | string,
): ProviderMediaCapabilities {
  return getProviderImageFileHandler(provider).capabilities;
}

/** Route a single media input to the correct provider handler. */
export function handleMedia(
  provider: ProviderId | string,
  input: MediaInput,
  ctx?: Partial<HandlerContext>,
): NormalizedMedia {
  const handler = getProviderImageFileHandler(provider);
  const context: HandlerContext = {
    provider: handler.provider,
    maxInlineBytes: handler.capabilities.maxInlineBytes,
    ...ctx,
  };

  return input.kind === "image"
    ? handler.handleImage(input, context)
    : handler.handleFile(input, context);
}

export function handleImage(
  provider: ProviderId | string,
  input: Omit<MediaInput, "kind">,
  ctx?: Partial<HandlerContext>,
): NormalizedMedia {
  return handleMedia(provider, { ...input, kind: "image" }, ctx);
}

export function handleFile(
  provider: ProviderId | string,
  input: Omit<MediaInput, "kind">,
  ctx?: Partial<HandlerContext>,
): NormalizedMedia {
  return handleMedia(provider, { ...input, kind: "file" }, ctx);
}

/** Map a batch of media inputs into provider-native content parts. */
export function buildMediaParts(
  provider: ProviderId | string,
  inputs: readonly MediaInput[],
  ctx?: Partial<HandlerContext>,
): Array<Record<string, unknown>> {
  return inputs.map((input) => handleMedia(provider, input, ctx).part);
}

/** True when the provider can accept the given kind at all. */
export function providerSupportsMedia(provider: ProviderId | string, kind: MediaKind): boolean {
  const caps = getProviderMediaCapabilities(provider);
  return kind === "image" ? caps.supportsImage : caps.supportsFile;
}

/** Assert capability up-front so callers fail fast before building a request. */
export function assertProviderSupportsMedia(provider: ProviderId | string, kind: MediaKind): void {
  const handler = getProviderImageFileHandler(provider);
  const caps = handler.capabilities;
  const supported = kind === "image" ? caps.supportsImage : caps.supportsFile;
  if (!supported) {
    throw new UnsupportedMediaError(handler.provider, kind);
  }
}

/* -------------------------------------------------------------------------- */
/* Misc                                                                       */
/* -------------------------------------------------------------------------- */

function extensionForMime(mimeType: string): string {
  const normalized = mimeType.toLowerCase();
  for (const [ext, mime] of Object.entries(MIME_BY_EXTENSION)) {
    if (mime === normalized) return ext;
  }
  return "bin";
}

export default PROVIDER_IMAGE_FILE_HANDLERS;
