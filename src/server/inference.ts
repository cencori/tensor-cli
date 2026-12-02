/**
 * inference.ts
 *
 * Where the TUI's own model calls go: the "Tensor" models a user gets with their plan, as opposed
 * to a provider key they linked themselves.
 *
 * - Signed in (the normal path): Tensor's backend, the same inference bridge the desktop app uses.
 *   The user's session token authenticates the request; the backend checks their plan and calls
 *   Cencori with Tensor's one platform key, which never leaves the server. Nothing to configure.
 * - Development, opt-in: with TENSOR_DEV=1 and a CENCORI_API_KEY, straight to the Cencori gateway
 *   with that key, skipping sign-in and the plan. A CENCORI_API_KEY alone does nothing: it used to
 *   skip both silently, so a stray key in .env.local let a signed-out TUI run on no plan at all.
 *
 * Tensor's key must never ship inside the TUI: anyone who installs it could read it out of the
 * package (see the desktop's ADR 0001 and docs/integration.md).
 */

import { Cencori } from "cencori";
import { getAccessToken } from "../auth/session";
import {
  classifyError,
  ensureOk,
  type JitteredRetryOptions,
  ProviderHttpError,
  withJitteredRetry,
} from "../tools/providers/retry";

export const SIGNED_OUT_MESSAGE = "You're signed out of Tensor. Run /login to continue.";

const devKey = (): string =>
  process.env.TENSOR_DEV === "1" ? (process.env.CENCORI_API_KEY?.trim() ?? "") : "";

/** True when model calls go straight to the gateway with a developer's own key. */
export const usesDevelopmentKey = (): boolean => devKey() !== "";

const webUrl = (): string =>
  (process.env.CENCORI_WEB_URL?.trim() || "https://cencori.com").replace(/\/+$/, "");

/** Tensor's inference bridge (OpenAI-compatible). Mirrors the desktop's CENCORI_BASE_URL. */
export const bridgeUrl = (): string =>
  (process.env.CENCORI_INFERENCE_URL?.trim() || `${webUrl()}/api/tensor/inference/v1`).replace(
    /\/+$/,
    "",
  );

/** Whether the TUI can reach Tensor models right now: a dev key, or a signed-in session. */
export const canUseTensorModels = async (): Promise<boolean> =>
  usesDevelopmentKey() || (await getAccessToken()) !== null;

/**
 * True when model calls run on the signed-in user's Tensor plan.
 *
 * Development mode is excluded on purpose: it goes straight to the gateway with the developer's
 * own key, so a linked provider key still takes precedence there.
 */
export const usesTensorPlan = async (): Promise<boolean> =>
  !usesDevelopmentKey() && (await getAccessToken()) !== null;

// biome-ignore lint/suspicious/noExplicitAny: messages are provider-agnostic (text or media parts)
type AnyMessage = any;

export type ChatParams = {
  model: string;
  messages: AnyMessage[];
  temperature?: number;
  maxTokens?: number;
  stopSequences?: string[];
  /** Session effort, forwarded to the provider as `reasoning_effort`. */
  reasoningEffort?: "low" | "medium" | "high" | "max" | "ultra";
};

/** The usage fields the SDK and Tensor's bridge can return. Both spellings are accepted. */
export type ChatUsageLike = {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  prompt_cache_hit_tokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  cachedInputTokens?: number;
};

/** The slice of the Cencori SDK the TUI uses, so either backend can stand in for it. */
export type ChatClient = {
  ai: {
    chat(params: ChatParams): Promise<{ content: string; usage?: ChatUsageLike }>;
    chatStream(params: ChatParams): AsyncIterable<{ delta: string }>;
  };
};

/**
 * The Cencori SDK throws a plain `Error` for a failed response and keeps only
 * the status text ("Cencori API error: Too Many Requests"), so the shared
 * classifier cannot see a status code. Retry anything that is not clearly
 * terminal: auth, quota, billing, bad-model and safety failures never recover
 * by waiting.
 */
const CENCORI_TERMINAL_MESSAGE =
  /unauthor|forbidden|invalid.{0,16}(?:api.?key|request|model|parameter)|api.?key|not found|does not exist|insufficient|quota|credit|balance|payment|billing|safety|content policy|bad request|unprocessable|context length/i;

export const shouldRetryCencori = (error: unknown): boolean => {
  const verdict = classifyError(error);
  if (verdict.quotaExhausted) return false;
  if (verdict.retryable) return true;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (!/cencori api error/i.test(message)) return false;
  return !CENCORI_TERMINAL_MESSAGE.test(message);
};

const CENCORI_RETRY: JitteredRetryOptions = {
  baseDelayMs: 400,
  shouldRetry: shouldRetryCencori,
};

const closeIterator = async (iterator: AsyncIterator<unknown>): Promise<void> => {
  try {
    await iterator.return?.(undefined);
  } catch {
    // A generator that already failed has nothing left to release.
  }
};

/**
 * Retry the *initial* request of a streaming call, then hand the stream over
 * untouched. Cencori's `chatStream` is an async generator, so the request only
 * runs on the first `next()`; priming it inside the retry keeps a failed
 * request retryable. Once a chunk has been emitted a failure is mid-stream and
 * must surface instead of replaying output.
 */
async function* streamWithRetry(
  open: () => AsyncIterable<{ delta: string }>,
  options: JitteredRetryOptions,
): AsyncGenerator<{ delta: string }> {
  const { iterator, first } = await withJitteredRetry(async () => {
    const iterator = open()[Symbol.asyncIterator]();
    try {
      return { iterator, first: await iterator.next() };
    } catch (error) {
      await closeIterator(iterator);
      throw error;
    }
  }, options);

  try {
    if (!first.done) yield first.value;
    while (true) {
      const step = await iterator.next();
      if (step.done) return;
      yield step.value;
    }
  } finally {
    await closeIterator(iterator);
  }
}

/**
 * Wrap a raw Cencori SDK client so every model call uses the shared jittered
 * retry. Tensor's signed-in client already retries inside `post`; only the
 * direct SDK clients (a linked Cencori key, or the TENSOR_DEV key) need this.
 */
const hasText = (value: unknown): boolean => typeof value === "string" && value.trim().length > 0;

export const retryingCencoriClient = (client: ChatClient): ChatClient => ({
  ai: {
    chat: (params) =>
      withJitteredRetry(async () => {
        const res = await client.ai.chat(params);
        if (!hasText((res as { content?: unknown }).content)) {
          throw new Error("Cencori API error: empty response");
        }
        return res;
      }, CENCORI_RETRY),
    chatStream: (params) =>
      streamWithRetry(() => {
        const stream = client.ai.chatStream(params);
        return {
          async *[Symbol.asyncIterator]() {
            let yielded = false;
            for await (const chunk of stream) {
              const delta = (chunk as { delta?: unknown }).delta;
              if (typeof delta === "string" && delta.length > 0) {
                yielded = true;
                yield { delta };
              }
            }
            if (!yielded) {
              throw new Error("Cencori API error: empty stream");
            }
          },
        };
      }, CENCORI_RETRY),
  },
});

const REQUEST_TIMEOUT_MS = 120_000;

async function token(): Promise<string> {
  const accessToken = await getAccessToken();
  if (!accessToken) throw new Error(SIGNED_OUT_MESSAGE);
  return accessToken;
}

function errorMessage(status: number, payload: unknown): string {
  const record = (payload ?? {}) as { error?: unknown; message?: unknown; code?: unknown };
  const raw =
    typeof record.error === "string"
      ? record.error
      : typeof (record.error as { message?: unknown })?.message === "string"
        ? (record.error as { message: string }).message
        : typeof record.message === "string"
          ? record.message
          : "";
  if (status === 401) return raw || SIGNED_OUT_MESSAGE;
  if (status === 402 || status === 403) {
    return raw || "Your Tensor plan doesn't cover this. Upgrade or wait for the reset.";
  }
  if (status === 429) return raw || "Tensor is rate limiting requests. Wait a moment and retry.";
  return raw || `Tensor returned HTTP ${status}.`;
}

function requestBody(params: ChatParams, stream: boolean): string {
  return JSON.stringify({
    model: params.model,
    messages: params.messages,
    stream,
    ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
    ...(params.maxTokens !== undefined ? { max_tokens: params.maxTokens } : {}),
    ...(params.stopSequences?.length ? { stop: params.stopSequences } : {}),
    ...(params.reasoningEffort ? { reasoning_effort: params.reasoningEffort } : {}),
  });
}

async function post(path: string, body: string, signal?: AbortSignal): Promise<Response> {
  try {
    return await withJitteredRetry(
      async () =>
        ensureOk(
          await fetch(`${bridgeUrl()}/${path}`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${await token()}`,
              "Content-Type": "application/json",
            },
            // A fresh deadline per attempt: a retry must get its own budget, not
            // inherit whatever is left of the previous attempt's.
            body,
            signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          }),
          "Tensor",
        ),
      { signal },
    );
  } catch (error) {
    if (error instanceof ProviderHttpError) {
      let payload: unknown = null;
      try {
        payload = JSON.parse(error.body);
      } catch {
        payload = null;
      }
      throw new Error(errorMessage(error.status, payload));
    }
    throw error;
  }
}

function completionText(payload: unknown): string {
  const choice = (payload as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const rec = part as { text?: unknown; content?: unknown };
          if (typeof rec.text === "string") return rec.text;
          if (typeof rec.content === "string") return rec.content;
        }
        return "";
      })
      .join("");
  }
  return "";
}

/** Keep the usage object whole; the orchestrator normalises the provider spellings. */
function completionUsage(payload: unknown): ChatUsageLike | undefined {
  const usage = (payload as { usage?: unknown })?.usage;
  return usage && typeof usage === "object" ? (usage as ChatUsageLike) : undefined;
}

/** OpenAI-style SSE: `data: {...}` events separated by blank lines, ending with `[DONE]`. */
async function* readDeltas(response: Response): AsyncGenerator<{ delta: string }> {
  if ((response.headers.get("content-type") ?? "").includes("application/json")) {
    const text = completionText(await response.json().catch(() => null));
    if (text) yield { delta: text };
    return;
  }
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let yieldedAny = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer = (buffer + decoder.decode(value, { stream: !done })).replaceAll("\r\n", "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        if (data === "[DONE]") {
          if (!yieldedAny) throw new Error("Tensor returned an empty response stream.");
          return;
        }
        let payload: unknown;
        try {
          payload = JSON.parse(data);
        } catch {
          continue;
        }
        const record = payload as {
          error?: unknown;
          choices?: { delta?: { content?: unknown }; message?: { content?: unknown } }[];
        };
        if (record.error) throw new Error(errorMessage(500, payload));
        const delta = record.choices?.[0]?.delta?.content ?? record.choices?.[0]?.message?.content;
        if (typeof delta === "string" && delta) {
          yieldedAny = true;
          yield { delta };
        } else if (Array.isArray(delta)) {
          const text = completionText({ choices: [{ message: { content: delta } }] });
          if (text) {
            yieldedAny = true;
            yield { delta: text };
          }
        }
      }
      if (done) {
        if (!yieldedAny) throw new Error("Tensor returned an empty response stream.");
        return;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/** Tensor's backend, signed in as the user. */
const tensorClient: ChatClient = {
  ai: {
    async chat(params) {
      const response = await post("chat/completions", requestBody(params, false));
      const payload = await response.json().catch(() => null);
      const content = completionText(payload);
      if (!content.trim()) {
        throw new Error("Tensor returned an empty response. Retry, or switch model/provider.");
      }
      return { content, usage: completionUsage(payload) };
    },
    async *chatStream(params) {
      const response = await post("chat/completions", requestBody(params, true));
      yield* readDeltas(response);
    },
  },
};

let devClient: ChatClient | null = null;

/** The client for Tensor models: the gateway with a dev key, otherwise Tensor's backend. */
export const tensorModels = (): ChatClient => {
  const key = devKey();
  if (!key) return tensorClient;
  devClient ??= retryingCencoriClient(new Cencori({ apiKey: key }) as unknown as ChatClient);
  return devClient;
};

/**
 * A one-line helper answer (a suggested prompt). Signed in, these go to the backend's `helpers`
 * route: it runs between turns, which the chat route would refuse, and holds the call to one cheap
 * model. With a dev key they go to the gateway on that model directly.
 */
export async function askHelper(
  messages: { role: "system" | "user" | "assistant"; content: string }[],
  model: string,
  maxTokens: number,
): Promise<string> {
  if (usesDevelopmentKey()) {
    // tensorModels() is the retrying SDK client, so this call already retries.
    return (await tensorModels().ai.chat({ model, messages, maxTokens })).content;
  }
  const response = await post("helpers", JSON.stringify({ messages }), AbortSignal.timeout(15_000));
  return completionText(await response.json().catch(() => null));
}

/** The model catalog for the picker, from whichever backend serves Tensor models. */
export async function fetchModelCatalog(): Promise<unknown[]> {
  const dev = devKey();
  const url = dev
    ? `${process.env.CENCORI_BASE_URL?.trim() || "https://api.cencori.com/v1"}/models`
    : `${bridgeUrl()}/models?available=true`;
  const auth = dev || (await getAccessToken());
  if (!auth) throw new Error(SIGNED_OUT_MESSAGE);
  try {
    const response = await withJitteredRetry(
      async () =>
        ensureOk(
          await fetch(url, {
            headers: { Authorization: `Bearer ${auth}` },
            signal: AbortSignal.timeout(20_000),
          }),
          "Tensor",
        ),
      { maxRetries: 2, baseDelayMs: 300 },
    );
    const payload: unknown = await response.json().catch(() => null);
    const data = (payload as { data?: unknown })?.data;
    return Array.isArray(data) ? data : [];
  } catch (error) {
    if (error instanceof ProviderHttpError) {
      let payload: unknown = null;
      try {
        payload = JSON.parse(error.body);
      } catch {
        payload = null;
      }
      throw new Error(errorMessage(error.status, payload));
    }
    throw error;
  }
}
