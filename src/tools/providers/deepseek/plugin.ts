/**
 * DeepSeek provider plugin.
 *
 * DeepSeek exposes an OpenAI-compatible chat-completions API, so this module is
 * a thin `fetch` client rather than an SDK wrapper (the repo bundles no DeepSeek
 * SDK). It mirrors the Venice provider: same SSE framing, same error envelope,
 * same exported surface (`fetch*Models`, `call*Direct`, `stream*Direct`).
 */

import type { Effort } from "../../../agent/effort";
import { getOpenSourceModelInfo } from "../../../constants/open-source-models-context-window";
import { classifyError, ensureOk, ProviderHttpError, withJitteredRetry } from "../retry";

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const CHAT_COMPLETIONS_PATH = "/chat/completions";
const MODELS_PATH = "/models";
const DEFAULT_MODEL_ID = "deepseek-chat";
const DEFAULT_TEMPERATURE = 0.2;
/** A catalogue GET must never delay model routing for minutes on a wedged connection. */
const MODELS_TIMEOUT_MS = 10_000;

interface HarnessToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface HarnessMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: HarnessToolCall[];
}

interface HarnessTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

interface HarnessModelUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  /** DeepSeek's cache-hit counter; `prompt_tokens` includes hit + miss. */
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
}

interface DeepSeekModelInfo {
  id: string;
  name: string;
  description: string;
}

const resolveBaseUrl = (): string =>
  (process.env.DEEPSEEK_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");

const authHeaders = (apiKey: string) => ({
  "Content-Type": "application/json",
  Authorization: `Bearer ${apiKey}`,
});

/**
 * Transient failures (timeouts, 5xx, per-minute 429) are retried with jittered
 * backoff. A real quota/billing error is terminal and is surfaced immediately.
 */
const postChat = (apiKey: string, body: unknown): Promise<Response> =>
  withJitteredRetry(
    async () =>
      ensureOk(
        await fetch(`${resolveBaseUrl()}${CHAT_COMPLETIONS_PATH}`, {
          method: "POST",
          headers: authHeaders(apiKey),
          body: JSON.stringify(body),
        }),
        "DeepSeek",
      ),
    { shouldRetry: (error) => classifyError(error).retryable },
  );

/**
 * DeepSeek exposes three reasoning tiers: `low`, `high` and `max` (plus `none`,
 * which we never send because it disables thinking). `medium` is the local
 * default and maps to the API's default tier, `high`; `ultra` is the local
 * always-deep mode, so it uses the provider's `max`. An older model that does
 * not know the field gets the same request without it.
 */
const deepSeekEffort = (effort?: Effort): "low" | "high" | "max" | undefined => {
  if (!effort) return undefined;
  if (effort === "low") return "low";
  if (effort === "max" || effort === "ultra") return "max";
  return "high";
};

const isReasoningEffortRejected = (error: unknown): boolean =>
  error instanceof ProviderHttpError &&
  error.status === 400 &&
  /reasoning[_ ]effort/i.test(error.body);

const postChatWithEffort = async (
  apiKey: string,
  body: Record<string, unknown>,
  effort?: Effort,
): Promise<Response> => {
  const reasoning = deepSeekEffort(effort);
  try {
    return await postChat(apiKey, reasoning ? { ...body, reasoning_effort: reasoning } : body);
  } catch (error) {
    if (reasoning && isReasoningEffortRejected(error)) return postChat(apiKey, body);
    throw error;
  }
};

// The shared catalog already carries DeepSeek display names ("DeepSeek V4.1
// Flash"); fall back to title-casing unknown ids so new models still look right.
const normalizeDeepSeekModelName = (id: string): string => {
  const known = getOpenSourceModelInfo(id);
  if (known) return known.displayName;

  return id
    .replace(/[-_]/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ")
    .replace(/\bDeepseek\b/g, "DeepSeek");
};

export async function fetchDeepSeekModels(apiKey: string): Promise<DeepSeekModelInfo[]> {
  try {
    const response = await withJitteredRetry(
      async () =>
        ensureOk(
          await fetch(`${resolveBaseUrl()}${MODELS_PATH}`, {
            method: "GET",
            headers: authHeaders(apiKey),
            signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
          }),
          "DeepSeek",
        ),
      { maxRetries: 2, baseDelayMs: 300 },
    );

    const data = (await response.json()) as {
      data?: Array<{ id: string; owned_by?: string }>;
    };
    const models = data.data || [];

    return models.map((model) => ({
      id: model.id,
      name: normalizeDeepSeekModelName(model.id),
      description: `Provided by ${model.owned_by ?? "deepseek"}`,
    }));
  } catch (error) {
    console.error("Failed to fetch DeepSeek models:", error);
    return [];
  }
}

export async function* streamDeepSeekDirect(
  messages: HarnessMessage[],
  apiKey: string,
  modelId = DEFAULT_MODEL_ID,
  temperature = DEFAULT_TEMPERATURE,
  reasoningEffort?: Effort,
): AsyncGenerator<string> {
  const response = await postChatWithEffort(
    apiKey,
    {
      model: modelId,
      messages,
      temperature,
      stream: true,
    },
    reasoningEffort,
  );

  if (!response.body) {
    throw new Error("No response body received from DeepSeek");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(":")) continue;
        if (trimmed === "data: [DONE]") return;
        if (!trimmed.startsWith("data:")) continue;

        try {
          const json = JSON.parse(trimmed.slice(5).trim());
          // `reasoning_content` is the reasoner's private chain of thought; only
          // the user-facing answer belongs in the transcript.
          const content = json.choices?.[0]?.delta?.content;
          if (content) yield content;
        } catch {
          // ignore incomplete JSON chunks
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function callDeepSeekDirect(
  messages: HarnessMessage[],
  apiKey: string,
  modelId = DEFAULT_MODEL_ID,
  temperature = DEFAULT_TEMPERATURE,
  reasoningEffort?: Effort,
): Promise<string> {
  const response = await postChatWithEffort(
    apiKey,
    {
      model: modelId,
      messages,
      temperature,
      stream: false,
    },
    reasoningEffort,
  );

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content ?? "";
}

/**
 * Native-tool variant of {@link callDeepSeekDirect}. DeepSeek uses the same
 * OpenAI-compatible envelope, so the tool array and the returned `tool_calls`
 * need no translation.
 */
export async function callDeepSeekDirectTools(
  messages: HarnessMessage[],
  apiKey: string,
  modelId = DEFAULT_MODEL_ID,
  tools: HarnessTool[] = [],
  temperature = DEFAULT_TEMPERATURE,
  maxTokens?: number,
  reasoningEffort?: Effort,
): Promise<{
  content: string;
  toolCalls: HarnessToolCall[];
  finishReason: string | null;
  usage?: HarnessModelUsage;
}> {
  const body: Record<string, unknown> = {
    model: modelId,
    messages,
    temperature,
    stream: false,
    tools,
    tool_choice: "auto",
  };
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
  const response = await postChatWithEffort(apiKey, body, reasoningEffort);
  const data = (await response.json()) as {
    choices?: Array<{
      message?: { content?: string | null; tool_calls?: HarnessToolCall[] };
      finish_reason?: string | null;
    }>;
    usage?: HarnessModelUsage;
  };
  const choice = data.choices?.[0];
  const message = choice?.message;
  return {
    content: message?.content ?? "",
    toolCalls: Array.isArray(message?.tool_calls) ? message.tool_calls : [],
    finishReason: choice?.finish_reason ?? null,
    ...(data.usage !== undefined ? { usage: data.usage } : {}),
  };
}
