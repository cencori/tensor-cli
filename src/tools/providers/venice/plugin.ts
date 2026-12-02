import { classifyError, ensureOk, withJitteredRetry } from "../retry";

const DEFAULT_TEMPERATURE = 0.2;
/** A catalogue GET must never delay model routing for minutes on a wedged connection. */
const MODELS_TIMEOUT_MS = 10_000;

type VeniceContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface HarnessMessage {
  role: "system" | "user" | "assistant";
  content: string | VeniceContentPart[];
}

interface VeniceModelInfo {
  id: string;
  name: string;
  description: string;
}

const VENICE_CHAT_URL = "https://api.venice.ai/api/v1/chat/completions";

/**
 * Transient failures (timeouts, 5xx, per-minute 429) are retried with jittered
 * backoff. A real quota/billing error is terminal and is surfaced immediately.
 */
const postChat = (apiKey: string, body: unknown): Promise<Response> =>
  withJitteredRetry(
    async () =>
      ensureOk(
        await fetch(VENICE_CHAT_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
        }),
        "Venice",
      ),
    { shouldRetry: (error) => classifyError(error).retryable },
  );

export async function fetchVeniceModels(apiKey: string): Promise<VeniceModelInfo[]> {
  try {
    const response = await withJitteredRetry(
      async () =>
        ensureOk(
          await fetch("https://api.venice.ai/api/v1/models", {
            method: "GET",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
          }),
          "Venice",
        ),
      { maxRetries: 2, baseDelayMs: 300 },
    );

    const data = (await response.json()) as {
      data?: Array<{ id: string; name?: string; description?: string }>;
    };
    const models = data.data || [];

    const modelsList: VeniceModelInfo[] = models.map((m) => ({
      id: m.id,
      name: normalizeVeniceModelName(m.id, m.name),
      description: m.description || "Venice AI model",
    }));

    return modelsList;
  } catch (error) {
    console.error("Failed to fetch Venice models:", error);
    return [];
  }
}

function normalizeVeniceModelName(id: string, name?: string): string {
  if (name) return name;

  // Fallback: title-case the ID
  return id
    .replace(/[-_]/g, " ")
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

export async function* streamVeniceDirect(
  messages: HarnessMessage[],
  apiKey: string,
  modelId: string,
  temperature = DEFAULT_TEMPERATURE,
): AsyncGenerator<string> {
  const response = await postChat(apiKey, {
    model: modelId,
    messages,
    temperature,
    stream: true,
  });

  if (!response.body) {
    throw new Error("No response body received from Venice AI");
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

        if (trimmed.startsWith("data: ")) {
          try {
            const json = JSON.parse(trimmed.slice(6));
            const content = json.choices?.[0]?.delta?.content;
            if (content) yield content;
          } catch {
            // ignore incomplete JSON chunks
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function callVeniceDirect(
  messages: HarnessMessage[],
  apiKey: string,
  modelId: string,
  temperature = DEFAULT_TEMPERATURE,
): Promise<string> {
  const response = await postChat(apiKey, {
    model: modelId,
    messages,
    temperature,
    stream: false,
  });

  const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return data.choices?.[0]?.message?.content ?? "";
}
