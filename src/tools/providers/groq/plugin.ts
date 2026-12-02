import Groq from "groq-sdk";
import { withJitteredRetry } from "../retry";

/**
 * The SDK's own retry ladder is disabled (`maxRetries: 0`) so this client uses
 * the shared jittered retry. Two ladders stacked would multiply the attempts and
 * make a single turn wait far longer than either layer intends.
 */
const groqClient = (apiKey: string): Groq => new Groq({ apiKey, maxRetries: 0 });

// Standard LLaMA 3.1 is usually a safe default for fast agent loops
const DEFAULT_MODEL_ID = "llama-3.1-70b-versatile";
const DEFAULT_TEMPERATURE = 0.2;

interface HarnessMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface GroqModelInfo {
  id: string;
  name: string;
  description: string;
}

export const callGroqDirect = async (
  messages: HarnessMessage[],
  apiKey: string,
  modelId = DEFAULT_MODEL_ID,
  temperature = DEFAULT_TEMPERATURE,
): Promise<string> => {
  const groq = groqClient(apiKey);

  const response = await withJitteredRetry(
    () =>
      groq.chat.completions.create({
        model: modelId,
        messages,
        temperature,
      }),
    { baseDelayMs: 400 },
  );

  return response.choices[0]?.message?.content || "";
};

export async function* streamGroqDirect(
  messages: HarnessMessage[],
  apiKey: string,
  modelId = DEFAULT_MODEL_ID,
  temperature = DEFAULT_TEMPERATURE,
): AsyncGenerator<string> {
  const groq = groqClient(apiKey);

  const stream = await withJitteredRetry(
    () =>
      groq.chat.completions.create({
        model: modelId,
        messages,
        temperature,
        stream: true,
      }),
    { baseDelayMs: 400 },
  );

  for await (const chunk of stream) {
    // Groq streams deltas exactly like OpenAI
    const text = chunk.choices[0]?.delta?.content;
    if (text) yield text;
  }
}
// Dynamically formats IDs like "llama3-70b-8192" or "gemma2-9b-it"
// into clean Cencori names like "Llama 3 70B" or "Gemma 2 9B"
const normalizeGroqModelName = (id: string): string => {
  // 1. Strip out Groq-specific endpoint suffixes
  let name = id.replace(/-(versatile|instant|it|instruct|preview|\d{4,})$/i, "");

  // 2. Separate attached version numbers (e.g., "llama3" -> "llama 3", "gemma2" -> "gemma 2")
  name = name.replace(/([a-zA-Z]+)(\d+(?:\.\d+)?)(?!x)/g, "$1 $2");

  // 3. Replace dashes with spaces
  name = name.replace(/-/g, " ");

  // 4. Title Case the string
  name = name
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");

  // 5. Capitalize the 'B' in parameter counts (e.g., 70b -> 70B, 8x7b -> 8x7B)
  name = name.replace(/\b(\d+(?:x\d+)?)(b)\b/gi, (_, num) => `${num.toLowerCase()}B`);

  // 6. Fix specific vendor casing to ensure exact string matching
  name = name.replace(/Deepseek/g, "DeepSeek");

  return name;
};

export async function fetchGroqModels(apiKey: string): Promise<GroqModelInfo[]> {
  try {
    // Catalogue discovery is on the routing path; bound it instead of inheriting the SDK's
    // one-minute timeout and two retries.
    const groq = new Groq({ apiKey, timeout: 10_000, maxRetries: 1 });

    const response = await groq.models.list();

    const modelsList: GroqModelInfo[] = response.data.map((model) => ({
      id: model.id,
      // Parse the ID dynamically to match the Cencori display names
      name: normalizeGroqModelName(model.id),
      description: `Provided by ${model.owned_by}`,
    }));

    return modelsList;
  } catch (error) {
    console.error("Failed to fetch models:", error);
    return [];
  }
}
