/**
 * Antigravity provider.
 *
 * This is a thin transport adapter over the Cloud Code Assist API used by the
 * Antigravity subscription. Authentication, token refresh and project discovery
 * live in `../subscriptions/antigravity.ts`; this file only builds the request
 * envelope and reads the response.
 *
 * Model ids are exposed to Tensor with an `antigravity-` prefix so they never
 * collide with the same Gemini/Claude ids on native providers.
 */

import { ProviderHttpError, parseRetryAfterMs, withJitteredRetry } from "../retry";
import {
  ANTIGRAVITY_API_KEY_SENTINEL,
  ANTIGRAVITY_ENDPOINT,
  ANTIGRAVITY_SYSTEM_INSTRUCTION,
  ANTIGRAVITY_USER_AGENT,
  type AntigravityAuth,
  antigravityAcpEnabled,
  resolveAntigravityAuth,
  toAntigravityModelId,
  toTensorAntigravityModelId,
} from "../subscriptions/antigravity";
import { fetchAntigravityModelsViaAcp } from "./acp";

export interface AntigravityModelInfo {
  id: string;
  name: string;
  description?: string;
}

export interface AntigravityCredentials {
  accessToken: string;
  projectId: string;
}

/** Provider-agnostic message shape, matching the other provider plugins. */
export interface AntigravityMessage {
  role: string;
  content: unknown;
}

type AntigravityPart = { text: string } | { inlineData: { mimeType: string; data: string } };

/**
 * Model ids the signed-in account's catalogue explicitly advertises.
 *
 * Advertised ids can carry a tier-like suffix (for example
 * `gemini-3.8-flash-low`) that must not be stripped as if it were a thinking
 * tier. Discovery populates this set before calls are routed.
 */
const advertisedModelIds = new Set<string>();

/** Drop discovered ids. Used by tests. */
export function clearAdvertisedAntigravityModels(): void {
  advertisedModelIds.clear();
}

function registerAdvertisedModelIds(payload: unknown): void {
  if (!isRecord(payload) || !isRecord(payload.models)) return;
  for (const id of Object.keys(payload.models)) advertisedModelIds.add(id.toLowerCase());
}

const DIRECT_TIMEOUT_MS = 60_000;
const STREAM_TIMEOUT_MS = 180_000;
const MODELS_TIMEOUT_MS = 10_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asText = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * Convert one message's content into Gemini `parts`.
 *
 * String content is the common case. Attachment content is already folded by
 * `foldMediaParts`, so arrays are accepted in Google-native (`inlineData`) and
 * OpenAI-ish (`image_url` data URLs) shapes.
 */
function contentToParts(content: unknown): AntigravityPart[] {
  if (typeof content === "string") return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];

  const parts: AntigravityPart[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part) parts.push({ text: part });
      continue;
    }
    if (!isRecord(part)) continue;

    if (typeof part.text === "string") {
      if (part.text) parts.push({ text: part.text });
      continue;
    }
    if (isRecord(part.inlineData)) {
      const mimeType = asText(part.inlineData.mimeType);
      const data = asText(part.inlineData.data);
      if (mimeType && data) parts.push({ inlineData: { mimeType, data } });
      continue;
    }
    if (isRecord(part.source) && part.source.type === "base64") {
      const mimeType = asText(part.source.media_type);
      const data = asText(part.source.data);
      if (mimeType && data) parts.push({ inlineData: { mimeType, data } });
      continue;
    }
    if (part.type === "image_url" && isRecord(part.image_url)) {
      const url = asText(part.image_url.url);
      const match = /^data:([^;]+);base64,(.+)$/.exec(url);
      if (match?.[1] && match[2]) {
        parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
      }
    }
  }
  return parts;
}

/**
 * Resolve a Tensor-facing model id to the id Cloud Code accepts.
 *
 * Mirrors the official plugin's defaults:
 *  - `antigravity-` is a Tensor-only routing prefix;
 *  - Gemini 3 Pro requires a tier suffix and defaults to `-low`;
 *  - Gemini 3 Flash uses the bare id plus `thinkingLevel`, so a tier suffix is
 *    dropped;
 *  - ids the account actually advertises are sent verbatim.
 */
export function resolveAntigravityModelId(modelId: string): string {
  const base = toAntigravityModelId(modelId);
  const lower = base.toLowerCase();
  if (advertisedModelIds.has(lower)) return base;

  const tier = lower.match(/-(minimal|low|medium|high)$/)?.[1];
  const isGemini3 = /^gemini-3(?:\.\d+)?/.test(lower);
  const isPro = /^gemini-3(?:\.\d+)?-pro/.test(lower);
  const isFlash = /^gemini-3(?:\.\d+)?-flash/.test(lower);

  if (isGemini3 && isPro && !tier) return `${base}-low`;
  if (isGemini3 && isFlash && tier) return base.slice(0, -(tier.length + 1));
  return base;
}

/**
 * Build the wrapped request body Antigravity expects.
 *
 * The outer envelope (`project`, `model`, `requestType`, `userAgent`,
 * `requestId`) is what the official Hub sends; the inner `request` is an ordinary
 * Gemini generateContent payload.
 */
export function buildAntigravityRequest(
  messages: readonly AntigravityMessage[],
  credentials: AntigravityCredentials,
  modelId: string,
  temperature = 0.2,
  maxTokens = 5_700,
  requestId = `agent-${crypto.randomUUID()}`,
): Record<string, unknown> {
  const systemText = messages
    .filter((message) => message.role === "system")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : contentToParts(message.content)
            .map((part) => ("text" in part ? part.text : ""))
            .join(""),
    )
    .filter(Boolean)
    .join("\n\n");

  const contents = messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: contentToParts(message.content),
    }))
    .filter((content) => content.parts.length > 0);

  return {
    project: credentials.projectId,
    model: resolveAntigravityModelId(modelId),
    requestType: "agent",
    userAgent: "antigravity",
    requestId,
    request: {
      contents,
      systemInstruction: {
        role: "user",
        parts: [
          {
            text: systemText
              ? `${ANTIGRAVITY_SYSTEM_INSTRUCTION}\n\n${systemText}`
              : ANTIGRAVITY_SYSTEM_INSTRUCTION,
          },
        ],
      },
      generationConfig: {
        temperature,
        maxOutputTokens: maxTokens,
      },
    },
  };
}

/** Pull visible text out of a generateContent / streamGenerateContent payload. */
export function extractAntigravityText(payload: unknown): string {
  if (Array.isArray(payload)) {
    return payload.map((entry) => extractAntigravityText(entry)).join("");
  }
  if (!isRecord(payload)) return "";

  // Streamed responses are wrapped as { response: { candidates: [...] } };
  // direct responses are usually already unwrapped.
  const root = isRecord(payload.response) ? payload.response : payload;
  const pieces: string[] = [];

  if (Array.isArray(root.candidates)) {
    for (const candidate of root.candidates) {
      if (!isRecord(candidate) || !isRecord(candidate.content)) continue;
      const parts = candidate.content.parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (!isRecord(part) || part.thought === true) continue;
        const text = asText(part.text);
        if (text) pieces.push(text);
      }
    }
  }

  // Anthropic-native fallback, plus an unwrapped `text` field some proxies emit.
  if (pieces.length === 0 && Array.isArray(root.content)) {
    for (const block of root.content) {
      if (!isRecord(block) || block.type !== "text") continue;
      const text = asText(block.text);
      if (text) pieces.push(text);
    }
  }
  if (pieces.length === 0 && Array.isArray(root.choices)) {
    for (const choice of root.choices) {
      if (!isRecord(choice)) continue;
      const delta = isRecord(choice.delta) ? choice.delta : undefined;
      const message = isRecord(choice.message) ? choice.message : undefined;
      const text = asText(delta?.content) || asText(message?.content);
      if (text) pieces.push(text);
    }
  }
  if (pieces.length === 0 && typeof root.text === "string") pieces.push(root.text);

  return pieces.join("");
}

/** Parse one SSE line into zero or more text deltas. */
function textFromSseLine(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return [];
  const data = trimmed.slice(5).trim();
  if (!data || data === "[DONE]") return [];
  try {
    const text = extractAntigravityText(JSON.parse(data));
    return text ? [text] : [];
  } catch {
    // A malformed line must not end an otherwise healthy stream.
    return [];
  }
}

/**
 * Incremental SSE parser.
 *
 * Network chunks split at arbitrary byte boundaries, so lines are buffered until
 * a newline arrives. `flush()` handles a final unterminated line.
 */
export class AntigravitySseParser {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer += chunk;
    const out: string[] = [];
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      out.push(...textFromSseLine(line));
      newline = this.buffer.indexOf("\n");
    }
    return out;
  }

  flush(): string[] {
    if (!this.buffer) return [];
    const line = this.buffer;
    this.buffer = "";
    return textFromSseLine(line);
  }
}

const headersFor = (accessToken: string, streaming: boolean): Record<string, string> => ({
  Authorization: `Bearer ${accessToken}`,
  "Content-Type": "application/json",
  "User-Agent": ANTIGRAVITY_USER_AGENT,
  ...(streaming ? { Accept: "text/event-stream" } : {}),
});

async function httpError(response: Response, action: string): Promise<Error> {
  let detail = "";
  try {
    detail = (await response.text()).trim().slice(0, 300);
  } catch {
    // Keep the status line when the body cannot be read.
  }
  return new ProviderHttpError(
    "Antigravity",
    response.status,
    detail,
    parseRetryAfterMs(response.headers.get("retry-after")),
    `Antigravity ${action} failed (${response.status} ${response.statusText})${
      detail ? ` - ${detail}` : ""
    }`,
  );
}

export async function callAntigravityDirect(
  messages: readonly AntigravityMessage[],
  credentials: AntigravityCredentials,
  modelId: string,
  temperature = 0.2,
  maxTokens = 5_000,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const response = await withJitteredRetry(
    async () => {
      const res = await fetchImpl(`${ANTIGRAVITY_ENDPOINT}/v1internal:generateContent`, {
        method: "POST",
        headers: headersFor(credentials.accessToken, false),
        body: JSON.stringify(
          buildAntigravityRequest(messages, credentials, modelId, temperature, maxTokens),
        ),
        signal: AbortSignal.timeout(DIRECT_TIMEOUT_MS),
      });
      if (!res.ok) throw await httpError(res, "generateContent");
      return res;
    },
    { baseDelayMs: 400 },
  );
  return extractAntigravityText(await response.json());
}

export async function* streamAntigravityDirect(
  messages: readonly AntigravityMessage[],
  credentials: AntigravityCredentials,
  modelId: string,
  temperature = 0.2,
  maxTokens = 5_700,
  fetchImpl: typeof fetch = fetch,
): AsyncGenerator<string, void, unknown> {
  const response = await withJitteredRetry(
    async () => {
      const res = await fetchImpl(
        `${ANTIGRAVITY_ENDPOINT}/v1internal:streamGenerateContent?alt=sse`,
        {
          method: "POST",
          headers: headersFor(credentials.accessToken, true),
          body: JSON.stringify(
            buildAntigravityRequest(messages, credentials, modelId, temperature, maxTokens),
          ),
          signal: AbortSignal.timeout(STREAM_TIMEOUT_MS),
        },
      );
      if (!res.ok) throw await httpError(res, "streamGenerateContent");
      return res;
    },
    { baseDelayMs: 400 },
  );
  if (!response.body) {
    const text = extractAntigravityText(await response.json());
    if (text) yield text;
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = new AntigravitySseParser();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const delta of parser.push(decoder.decode(value, { stream: true }))) {
        yield delta;
      }
    }
    for (const delta of parser.push(decoder.decode())) yield delta;
    for (const delta of parser.flush()) yield delta;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Convert Antigravity's account-specific model catalogue into Tensor model ids.
 *
 * Google returns `{ models: { "gemini-3-pro-low": { displayName, ... } } }`.
 * Internal, image-generation and disabled entries are filtered out exactly the
 * way the official plugin does.
 */
export function toAntigravityModelInfo(payload: unknown): AntigravityModelInfo[] {
  registerAdvertisedModelIds(payload);
  const models = isRecord(payload) && isRecord(payload.models) ? payload.models : {};
  const result: AntigravityModelInfo[] = [];
  for (const [id, entry] of Object.entries(models)) {
    if (!isRecord(entry)) continue;
    if (!/^(gemini-|claude-|gpt-oss-)/.test(id)) continue;
    if (/image|imagen|-(disabled|tiered)$/.test(id)) continue;
    if (entry.disabled === true || entry.selectable === false) continue;
    const displayName = asText(entry.displayName) || id;
    result.push({
      id: toTensorAntigravityModelId(id),
      name: `${displayName} (Antigravity)`,
      description: asText(entry.description) || undefined,
    });
  }
  return result;
}

/** Fetch the raw catalogue (throws on failure, unlike the provider fetcher below). */
export async function fetchAntigravityModelCatalog(
  auth: AntigravityAuth,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  const response = await fetchImpl(`${ANTIGRAVITY_ENDPOINT}/v1internal:fetchAvailableModels`, {
    method: "POST",
    headers: headersFor(auth.accessToken, false),
    body: JSON.stringify({ project: auth.projectId }),
    signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
  });
  if (!response.ok) throw await httpError(response, "fetchAvailableModels");
  return response.json();
}

/**
 * Catalogue fetcher used by provider routing.
 *
 * The `apiKey` is the OAuth sentinel (or a stored token); auth is resolved from
 * the environment/account store either way. Errors are logged and return an
 * empty catalogue, matching every other provider fetcher.
 */
export async function fetchAntigravityModels(apiKey = ""): Promise<AntigravityModelInfo[]> {
  // The ACP server reports the signed-in account's real catalogue, including
  // models that vary by tier. Prefer it; Cloud Code discovery is the fallback.
  if (antigravityAcpEnabled()) {
    try {
      const models = await fetchAntigravityModelsViaAcp(process.cwd());
      if (models.length > 0) return models;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[antigravity] ACP catalogue unavailable: ${msg}`);
    }
  }

  try {
    const auth = await resolveAntigravityAuth(
      apiKey && apiKey !== ANTIGRAVITY_API_KEY_SENTINEL ? { accessToken: apiKey } : {},
    );
    return toAntigravityModelInfo(await fetchAntigravityModelCatalog(auth));
  } catch (error) {
    console.error("Failed to fetch Antigravity models:", error);
    return [];
  }
}
