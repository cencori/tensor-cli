import { GoogleGenAI } from "@google/genai";
import type { NativeToolDefinition } from "../../../agent/native/tool-schemas";
import { ensureOk, withJitteredRetry } from "../retry";

const GEMINI_MODELS_ENDPOINT = process.env.GEMINI_MODELS_ENDPOINT;
const DEFAULT_MODEL_ID = "gemini-3-flash-preview";
const DEFAULT_TEMPERATURE = 0.2;

/**
 * Per-attempt ceiling for a model call.
 *
 * @google/genai defaults to five attempts with exponential backoff up to 60s, so a
 * rejected key, an exhausted quota, or a wedged connection could keep a single turn
 * "thinking" for minutes before the user saw anything. The SDK gets one attempt per
 * call instead: `withJitteredRetry` owns the retry ladder so every provider shares
 * the same jitter, the same quota classification, and the same hard deadline.
 */
const GEMINI_REQUEST_TIMEOUT_MS = 45_000;
/** Streaming responses stay open while tokens arrive, so allow a longer body window. */
const GEMINI_STREAM_TIMEOUT_MS = 180_000;
/** A model catalogue is a small GET; it must never delay routing for minutes. */
const GEMINI_MODELS_TIMEOUT_MS = 10_000;

const geminiClient = (apiKey: string, timeoutMs: number): GoogleGenAI =>
  new GoogleGenAI({
    apiKey,
    httpOptions: { timeout: timeoutMs, retryOptions: { attempts: 1 } },
  });

interface HarnessMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface GeminiModelInfo {
  id: string;
  name: string;
  description: string;
}

const toGeminiPayload = (messages: HarnessMessage[]) => {
  const systemInstruction = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

  return { systemInstruction: systemInstruction || undefined, contents };
};

export type GeminiDirectUsage = {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount?: number;
};

const toGeminiUsage = (usage: {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount?: number;
}): GeminiDirectUsage => ({
  ...(usage.promptTokenCount !== undefined ? { promptTokenCount: usage.promptTokenCount } : {}),
  ...(usage.cachedContentTokenCount !== undefined
    ? { cachedContentTokenCount: usage.cachedContentTokenCount }
    : {}),
  ...(usage.candidatesTokenCount !== undefined
    ? { candidatesTokenCount: usage.candidatesTokenCount }
    : {}),
});

export const callGeminiDirectWithUsage = async (
  messages: HarnessMessage[],
  apiKey: string,
  modelId = DEFAULT_MODEL_ID,
  temperature = DEFAULT_TEMPERATURE,
): Promise<{ content: string; usage?: GeminiDirectUsage }> => {
  const ai = geminiClient(apiKey, GEMINI_REQUEST_TIMEOUT_MS);
  const { systemInstruction, contents } = toGeminiPayload(messages);

  const response = await withJitteredRetry(
    () =>
      ai.models.generateContent({
        model: modelId,
        contents,
        config: { systemInstruction, temperature },
      }),
    { baseDelayMs: 400 },
  );

  const usage = response.usageMetadata;
  const content = response.text ?? "";
  if (!content.trim()) {
    const finishReason = response.candidates?.[0]?.finishReason ?? "unknown";
    throw new Error(
      `Gemini returned no text (finishReason: ${finishReason}). Retry, or switch model with /model.`,
    );
  }
  return {
    content,
    ...(usage ? { usage: toGeminiUsage(usage) } : {}),
  };
};

export const callGeminiDirect = async (
  messages: HarnessMessage[],
  apiKey: string,
  modelId = DEFAULT_MODEL_ID,
  temperature = DEFAULT_TEMPERATURE,
): Promise<string> =>
  (await callGeminiDirectWithUsage(messages, apiKey, modelId, temperature)).content;

/**
 * True when the model id can take Gemini's native function-calling path.
 *
 * Gemma models are served by the same API but do not support function calling,
 * so they keep the text protocol instead of failing on a `tools` array.
 */
export const geminiSupportsNativeTools = (modelId: string): boolean =>
  modelId
    .trim()
    .toLowerCase()
    .replace(/^models\//, "")
    .startsWith("gemini-");

/* -------------------------------------------------------------------------- */
/* Native tool calling                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Gemini's native function-calling surface.
 *
 * Gemini 3 does not tolerate the JSON text protocol: a system instruction that
 * describes tools in prose makes the model attempt a function call, and with no
 * `tools` array declared the request ends as `MALFORMED_FUNCTION_CALL` with
 * empty text. Declaring the same tools natively makes the identical prompt
 * produce a real `functionCall` part, so Google joins the native providers
 * instead of the text-only ones.
 *
 * Two Gemini-specific details are load-bearing:
 *
 *  - a tool result is a `functionResponse` part on a `user` turn, not a
 *    `role: "tool"` message;
 *  - Gemini 3 requires the `thoughtSignature` that came with a `functionCall`
 *    to be replayed on that same part, or the next request fails with
 *    "Function call is missing a thought_signature".
 */

interface GeminiToolMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: GeminiToolCall[];
}

export interface GeminiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** Returned with the call and required when the call is replayed. */
  thought_signature?: string;
}

type GeminiPart =
  | { text: string }
  | {
      functionCall: { name: string; args: Record<string, unknown>; id?: string };
      thoughtSignature?: string;
    }
  | {
      functionResponse: { name: string; id?: string; response: Record<string, unknown> };
    };

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

const parseArgs = (raw: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

export const toGeminiToolPayload = (messages: GeminiToolMessage[]) => {
  const systemInstruction = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

  const contents: GeminiContent[] = [];
  const append = (role: GeminiContent["role"], parts: GeminiPart[]): void => {
    if (parts.length === 0) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };

  for (const message of messages) {
    if (message.role === "system") continue;

    if (message.role === "assistant") {
      const parts: GeminiPart[] = [];
      if (message.content.trim()) parts.push({ text: message.content });
      for (const call of message.tool_calls ?? []) {
        parts.push({
          functionCall: {
            name: call.function.name,
            args: parseArgs(call.function.arguments),
            ...(call.id ? { id: call.id } : {}),
          },
          ...(call.thought_signature ? { thoughtSignature: call.thought_signature } : {}),
        });
      }
      append("model", parts);
      continue;
    }

    if (message.role === "tool") {
      append("user", [
        {
          functionResponse: {
            name: message.name ?? "tool",
            ...(message.tool_call_id ? { id: message.tool_call_id } : {}),
            response: { output: message.content },
          },
        },
      ]);
      continue;
    }

    append("user", [{ text: message.content }]);
  }

  return { systemInstruction: systemInstruction || undefined, contents };
};

export interface GeminiCandidateLike {
  finishReason?: string | null;
  content?: {
    parts?: Array<{
      text?: string;
      functionCall?: { name?: string; args?: Record<string, unknown>; id?: string };
      thoughtSignature?: string;
    }>;
  };
}

/**
 * Turn one Gemini candidate into the harness result.
 *
 * An empty reply is a provider failure, not a final answer. Letting it end the
 * turn is what produced the old fake "Context window: ..." reply.
 */
export const fromGeminiCandidate = (
  candidate: GeminiCandidateLike | undefined,
  usage?: GeminiDirectUsage,
): {
  content: string;
  toolCalls: GeminiToolCall[];
  finishReason: string | null;
  usage?: GeminiDirectUsage;
} => {
  const parts = candidate?.content?.parts ?? [];
  const content = parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("");
  const toolCalls: GeminiToolCall[] = parts.flatMap((part, index) => {
    const call = part.functionCall;
    if (!call?.name) return [];
    return [
      {
        id: call.id ?? `gemini_${index + 1}`,
        type: "function" as const,
        function: {
          name: call.name,
          arguments: JSON.stringify(call.args ?? {}),
        },
        ...(part.thoughtSignature ? { thought_signature: part.thoughtSignature } : {}),
      },
    ];
  });
  const rawFinish = candidate?.finishReason ?? null;

  if (!content.trim() && toolCalls.length === 0) {
    throw new Error(
      `Gemini returned no text and no tool call (finishReason: ${rawFinish ?? "unknown"}). ` +
        "Retry, or switch model with /model.",
    );
  }

  return {
    content,
    toolCalls,
    finishReason: rawFinish === "MAX_TOKENS" ? "length" : (rawFinish?.toLowerCase() ?? null),
    ...(usage ? { usage } : {}),
  };
};

export const callGeminiDirectTools = async (
  messages: GeminiToolMessage[],
  apiKey: string,
  modelId: string,
  tools: NativeToolDefinition[],
  temperature: number,
): Promise<{
  content: string;
  toolCalls: GeminiToolCall[];
  finishReason: string | null;
  usage?: GeminiDirectUsage;
}> => {
  const ai = geminiClient(apiKey, GEMINI_REQUEST_TIMEOUT_MS);
  const { systemInstruction, contents } = toGeminiToolPayload(messages);
  const functionDeclarations = tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    parametersJsonSchema: tool.function.parameters,
  }));

  const response = await withJitteredRetry(
    () =>
      ai.models.generateContent({
        model: modelId,
        contents,
        config: {
          systemInstruction,
          temperature,
          tools: [{ functionDeclarations }],
        },
      }),
    { baseDelayMs: 400 },
  );

  const usage = response.usageMetadata;
  return fromGeminiCandidate(response.candidates?.[0], usage ? toGeminiUsage(usage) : undefined);
};

export async function* streamGeminiDirect(
  messages: HarnessMessage[],
  apiKey: string,
  modelId = DEFAULT_MODEL_ID,
  temperature = DEFAULT_TEMPERATURE,
): AsyncGenerator<string> {
  const ai = geminiClient(apiKey, GEMINI_STREAM_TIMEOUT_MS);
  const { systemInstruction, contents } = toGeminiPayload(messages);

  const stream = await withJitteredRetry(
    () =>
      ai.models.generateContentStream({
        model: modelId,
        contents,
        config: { systemInstruction, temperature, maxOutputTokens: 8192 },
      }),
    { baseDelayMs: 400 },
  );

  for await (const chunk of stream) {
    if (chunk.text) yield chunk.text;
  }
}

export async function fetchGeminiModels(apiKey: string): Promise<GeminiModelInfo[]> {
  try {
    const response = await withJitteredRetry(
      async () =>
        ensureOk(
          await fetch(`${GEMINI_MODELS_ENDPOINT}?key=${apiKey}`, {
            signal: AbortSignal.timeout(GEMINI_MODELS_TIMEOUT_MS),
          }),
          "Gemini",
        ),
      { maxRetries: 2, baseDelayMs: 300 },
    );

    const data = await response.json();

    // The API returns an object with a "models" array,
    // mapped directly to the shape the UI expects.
    const modelsList: GeminiModelInfo[] = (
      (data as { models?: Array<{ name: string; displayName: string; description: string }> })
        ?.models ?? []
    ).map((model) => ({
      id: model.name, // e.g., "models/gemini-1.5-flash"
      name: model.displayName, // e.g., "Gemini 1.5 Flash"
      description: model.description,
    }));

    return modelsList;
  } catch (error) {
    console.error("Failed to fetch models:", error);
    return [];
  }
}
