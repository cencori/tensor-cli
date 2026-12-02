export interface OpenAIModelInfo {
  name: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  description: string;
}

export const DEFAULT_OPENAI_CONTEXT_WINDOW = 128000;
export const DEFAULT_OPENAI_MAX_OUTPUT_TOKENS = 16384;

export const OPENAI_MODELS_CONTEXT_WINDOW: Record<string, OpenAIModelInfo> = {
  // GPT-6
  "gpt-6-astra": {
    name: "gpt-6-astra",
    displayName: "GPT-6 Astra",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "Most capable model for the most demanding work.",
  },
  "gpt-6.1-sol": {
    name: "gpt-6.1-sol",
    displayName: "GPT-6.1 Sol",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "Near-Astra performance for complex work at a lower cost.",
  },
  "gpt-6-luna": {
    name: "gpt-6-luna",
    displayName: "GPT-6 Luna",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "Most efficient model for focused, high-volume tasks.",
  },
  // unverified
  "gpt-6-sol": {
    name: "gpt-6-sol",
    displayName: "GPT-6 Sol",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "Built to power complex coding and agentic workflows.",
  },

  // GPT-5.6
  "gpt-5.6-sol": {
    name: "gpt-5.6-sol",
    displayName: "GPT-5.6 Sol",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "GPT-5.6 flagship model for complex professional work.",
  },
  "gpt-5.6": {
    name: "gpt-5.6",
    displayName: "GPT-5.6",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "Alias for GPT-5.6 Sol.",
  },
  "gpt-5.6-terra": {
    name: "gpt-5.6-terra",
    displayName: "GPT-5.6 Terra",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "GPT-5.6 model that balances intelligence and cost.",
  },
  "gpt-5.6-luna": {
    name: "gpt-5.6-luna",
    displayName: "GPT-5.6 Luna",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "GPT-5.6 model optimized for cost-sensitive workloads.",
  },
  // unverified
  "gpt-5.6-cyber": {
    name: "gpt-5.6-cyber",
    displayName: "GPT-5.6 Cyber",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Cybersecurity model for authorized vulnerability research.",
  },

  // GPT-5.5 / 5.4
  "gpt-5.5": {
    name: "gpt-5.5",
    displayName: "GPT-5.5",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "Intelligence for coding and professional work.",
  },
  // unverified
  "gpt-5.5-pro": {
    name: "gpt-5.5-pro",
    displayName: "GPT-5.5 Pro",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "GPT-5.5 with more compute for smarter, more precise responses.",
  },
  "gpt-5.4": {
    name: "gpt-5.4",
    displayName: "GPT-5.4",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "Affordable model for coding and professional work.",
  },
  "gpt-5.4-pro": {
    name: "gpt-5.4-pro",
    displayName: "GPT-5.4 Pro",
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    description: "GPT-5.4 with more compute for smarter, more precise responses.",
  },
  // unverified
  "gpt-5.4-mini": {
    name: "gpt-5.4-mini",
    displayName: "GPT-5.4 Mini",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Strongest mini model for coding, computer use, and subagents.",
  },
  // unverified
  "gpt-5.4-nano": {
    name: "gpt-5.4-nano",
    displayName: "GPT-5.4 Nano",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Cheapest GPT-5.4-class model for simple high-volume tasks.",
  },

  // GPT-5.3 / 5.2 / 5.1 / 5
  "gpt-5.3-codex": {
    name: "gpt-5.3-codex",
    displayName: "GPT-5.3-Codex",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Agentic coding model.",
  },
  // unverified
  "gpt-5.3-chat-latest": {
    name: "gpt-5.3-chat-latest",
    displayName: "GPT-5.3 Chat",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "GPT-5.3 Instant model used in ChatGPT.",
  },
  "gpt-5.2": {
    name: "gpt-5.2",
    displayName: "GPT-5.2",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Previous flagship model for professional work.",
  },
  "gpt-5.2-pro": {
    name: "gpt-5.2-pro",
    displayName: "GPT-5.2 Pro",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Previous pro model for professional work.",
  },
  "gpt-5.2-codex": {
    name: "gpt-5.2-codex",
    displayName: "GPT-5.2-Codex",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Coding model for long-horizon agentic tasks.",
  },
  "gpt-5.2-chat-latest": {
    name: "gpt-5.2-chat-latest",
    displayName: "GPT-5.2 Chat",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "GPT-5.2 model used in ChatGPT.",
  },
  "gpt-5.1": {
    name: "gpt-5.1",
    displayName: "GPT-5.1",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Model for coding and agentic tasks with configurable reasoning.",
  },
  "gpt-5.1-codex": {
    name: "gpt-5.1-codex",
    displayName: "GPT-5.1-Codex",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "GPT-5.1 optimized for agentic coding in Codex.",
  },
  "gpt-5.1-codex-mini": {
    name: "gpt-5.1-codex-mini",
    displayName: "GPT-5.1-Codex Mini",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Smaller, cheaper GPT-5.1-Codex.",
  },
  "gpt-5.1-codex-max": {
    name: "gpt-5.1-codex-max",
    displayName: "GPT-5.1-Codex-Max",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "GPT-5.1-Codex optimized for long-running tasks.",
  },
  "gpt-5.1-chat-latest": {
    name: "gpt-5.1-chat-latest",
    displayName: "GPT-5.1 Chat",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "GPT-5.1 model used in ChatGPT.",
  },
  "gpt-5": {
    name: "gpt-5",
    displayName: "GPT-5",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Previous reasoning model for coding and agentic tasks.",
  },
  "gpt-5-mini": {
    name: "gpt-5-mini",
    displayName: "GPT-5 Mini",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Strong intelligence for cost-sensitive, low-latency workloads.",
  },
  "gpt-5-nano": {
    name: "gpt-5-nano",
    displayName: "GPT-5 nano",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "Fastest, most cost-efficient GPT-5 model.",
  },
  "gpt-5-pro": {
    name: "gpt-5-pro",
    displayName: "GPT-5 Pro",
    contextWindow: 400000,
    maxOutputTokens: 272000,
    description: "GPT-5 with more compute for smarter responses.",
  },
  "gpt-5-codex": {
    name: "gpt-5-codex",
    displayName: "GPT-5-Codex",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    description: "GPT-5 optimized for agentic coding in Codex.",
  },
  "gpt-5-chat-latest": {
    name: "gpt-5-chat-latest",
    displayName: "GPT-5 Chat",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "GPT-5 model used in ChatGPT.",
  },

  // GPT-4.1 / 4.5 / 4o
  "gpt-4.1": {
    name: "gpt-4.1",
    displayName: "GPT-4.1",
    contextWindow: 1047576,
    maxOutputTokens: 32768,
    description: "Smartest non-reasoning model.",
  },
  "gpt-4.1-mini": {
    name: "gpt-4.1-mini",
    displayName: "GPT-4.1 Mini",
    contextWindow: 1047576,
    maxOutputTokens: 32768,
    description: "Smaller, faster version of GPT-4.1.",
  },
  "gpt-4.1-nano": {
    name: "gpt-4.1-nano",
    displayName: "GPT-4.1 nano",
    contextWindow: 1047576,
    maxOutputTokens: 32768,
    description: "Fastest, most cost-efficient version of GPT-4.1.",
  },
  "gpt-4.5-preview": {
    name: "gpt-4.5-preview",
    displayName: "GPT-4.5 Preview (deprecated)",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "Deprecated large model.",
  },
  "gpt-4o": {
    name: "gpt-4o",
    displayName: "GPT-4o",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "Fast, intelligent, flexible GPT model.",
  },
  "gpt-4o-mini": {
    name: "gpt-4o-mini",
    displayName: "GPT-4o Mini",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "Fast, affordable small model for focused tasks.",
  },
  "chatgpt-4o-latest": {
    name: "chatgpt-4o-latest",
    displayName: "ChatGPT-4o",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "GPT-4o model used in ChatGPT.",
  },
  "gpt-4o-search-preview": {
    name: "gpt-4o-search-preview",
    displayName: "GPT-4o Search Preview",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "GPT model for web search in Chat Completions.",
  },
  "gpt-4o-mini-search-preview": {
    name: "gpt-4o-mini-search-preview",
    displayName: "GPT-4o Mini Search Preview",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "Fast, affordable small model for web search.",
  },

  // o-series reasoning
  "o4-mini": {
    name: "o4-mini",
    displayName: "o4-mini",
    contextWindow: 200000,
    maxOutputTokens: 100000,
    description: "Fast, cost-efficient reasoning model.",
  },
  "o4-mini-deep-research": {
    name: "o4-mini-deep-research",
    displayName: "o4-mini-deep-research",
    contextWindow: 200000,
    maxOutputTokens: 100000,
    description: "Faster, more affordable deep research model.",
  },
  o3: {
    name: "o3",
    displayName: "o3",
    contextWindow: 200000,
    maxOutputTokens: 100000,
    description: "Reasoning model for complex tasks.",
  },
  "o3-pro": {
    name: "o3-pro",
    displayName: "o3-pro",
    contextWindow: 200000,
    maxOutputTokens: 100000,
    description: "o3 with more compute for better responses.",
  },
  "o3-mini": {
    name: "o3-mini",
    displayName: "o3-mini",
    contextWindow: 200000,
    maxOutputTokens: 100000,
    description: "Small alternative to o3.",
  },
  "o3-deep-research": {
    name: "o3-deep-research",
    displayName: "o3-deep-research",
    contextWindow: 200000,
    maxOutputTokens: 100000,
    description: "Most powerful deep research model.",
  },
  o1: {
    name: "o1",
    displayName: "o1",
    contextWindow: 200000,
    maxOutputTokens: 100000,
    description: "Previous full o-series reasoning model.",
  },
  "o1-pro": {
    name: "o1-pro",
    displayName: "o1-pro",
    contextWindow: 200000,
    maxOutputTokens: 100000,
    description: "o1 with more compute for better responses.",
  },
  "o1-mini": {
    name: "o1-mini",
    displayName: "o1-mini",
    contextWindow: 128000,
    maxOutputTokens: 65536,
    description: "Small alternative to o1.",
  },
  "o1-preview": {
    name: "o1-preview",
    displayName: "o1 Preview",
    contextWindow: 128000,
    maxOutputTokens: 32768,
    description: "Preview of the first o-series reasoning model.",
  },
  "codex-mini-latest": {
    name: "codex-mini-latest",
    displayName: "codex-mini-latest",
    contextWindow: 200000,
    maxOutputTokens: 100000,
    description: "Fast reasoning model optimized for the Codex CLI.",
  },
  "computer-use-preview": {
    name: "computer-use-preview",
    displayName: "computer-use-preview",
    contextWindow: 8192,
    maxOutputTokens: 1024,
    description: "Specialized model for the computer use tool.",
  },

  // Open weights
  "gpt-oss-120b": {
    name: "gpt-oss-120b",
    displayName: "gpt-oss-120b",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Most powerful open-weight model; fits on one H100.",
  },
  "gpt-oss-20b": {
    name: "gpt-oss-20b",
    displayName: "gpt-oss-20b",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Medium-sized open-weight model for low latency.",
  },

  // Realtime and audio
  "gpt-realtime-2.1": {
    name: "gpt-realtime-2.1",
    displayName: "GPT-Realtime-2.1",
    contextWindow: 128000,
    maxOutputTokens: 32000,
    description: "Realtime reasoning model with tool use.",
  },
  // unverified
  "gpt-realtime-2.1-mini": {
    name: "gpt-realtime-2.1-mini",
    displayName: "GPT-Realtime-2.1 Mini",
    contextWindow: 128000,
    maxOutputTokens: 32000,
    description: "Smaller realtime reasoning model with tool use.",
  },
  // unverified
  "gpt-realtime-2": {
    name: "gpt-realtime-2",
    displayName: "GPT-Realtime-2",
    contextWindow: 128000,
    maxOutputTokens: 32000,
    description: "Realtime reasoning model with tool use.",
  },
  // unverified
  "gpt-realtime-1.5": {
    name: "gpt-realtime-1.5",
    displayName: "GPT-Realtime-1.5",
    contextWindow: 32000,
    maxOutputTokens: 4096,
    description: "Voice model for audio in, audio out.",
  },
  "gpt-realtime": {
    name: "gpt-realtime",
    displayName: "GPT-Realtime",
    contextWindow: 32000,
    maxOutputTokens: 4096,
    description: "Model for realtime text and audio inputs and outputs.",
  },
  // unverified
  "gpt-realtime-mini": {
    name: "gpt-realtime-mini",
    displayName: "GPT-Realtime Mini (deprecated)",
    contextWindow: 16000,
    maxOutputTokens: 4096,
    description: "Cost-efficient version of GPT-Realtime.",
  },
  "gpt-4o-realtime-preview": {
    name: "gpt-4o-realtime-preview",
    displayName: "GPT-4o Realtime",
    contextWindow: 32000,
    maxOutputTokens: 4096,
    description: "Realtime text and audio model.",
  },
  "gpt-4o-mini-realtime-preview": {
    name: "gpt-4o-mini-realtime-preview",
    displayName: "GPT-4o Mini Realtime",
    contextWindow: 16000,
    maxOutputTokens: 4096,
    description: "Smaller realtime text and audio model.",
  },
  // unverified
  "gpt-audio-1.5": {
    name: "gpt-audio-1.5",
    displayName: "GPT-Audio-1.5",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "Voice model for audio in, audio out with Chat Completions.",
  },
  "gpt-audio": {
    name: "gpt-audio",
    displayName: "GPT-Audio",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "Audio inputs and outputs with Chat Completions.",
  },
  "gpt-audio-mini": {
    name: "gpt-audio-mini",
    displayName: "GPT-Audio Mini",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "Cost-efficient version of GPT-Audio.",
  },
  "gpt-4o-audio-preview": {
    name: "gpt-4o-audio-preview",
    displayName: "GPT-4o Audio",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "GPT-4o with audio inputs and outputs.",
  },
  "gpt-4o-mini-audio-preview": {
    name: "gpt-4o-mini-audio-preview",
    displayName: "GPT-4o Mini Audio",
    contextWindow: 128000,
    maxOutputTokens: 16384,
    description: "Smaller model with audio inputs and outputs.",
  },
  "gpt-4o-transcribe": {
    name: "gpt-4o-transcribe",
    displayName: "GPT-4o Transcribe",
    contextWindow: 16000,
    maxOutputTokens: 2000,
    description: "Speech-to-text model powered by GPT-4o.",
  },
  "gpt-4o-mini-transcribe": {
    name: "gpt-4o-mini-transcribe",
    displayName: "GPT-4o Mini Transcribe",
    contextWindow: 16000,
    maxOutputTokens: 2000,
    description: "Speech-to-text model powered by GPT-4o Mini.",
  },

  // Legacy GPT-4 / 3.5
  "gpt-4-turbo": {
    name: "gpt-4-turbo",
    displayName: "GPT-4 Turbo",
    contextWindow: 128000,
    maxOutputTokens: 4096,
    description: "Older high-intelligence GPT model.",
  },
  "gpt-4-turbo-preview": {
    name: "gpt-4-turbo-preview",
    displayName: "GPT-4 Turbo Preview",
    contextWindow: 128000,
    maxOutputTokens: 4096,
    description: "Older fast GPT model.",
  },
  "gpt-4-1106-preview": {
    name: "gpt-4-1106-preview",
    displayName: "GPT-4 Turbo 1106 Preview",
    contextWindow: 128000,
    maxOutputTokens: 4096,
    description: "Older fast GPT model.",
  },
  "gpt-4-0125-preview": {
    name: "gpt-4-0125-preview",
    displayName: "GPT-4 Turbo 0125 Preview",
    contextWindow: 128000,
    maxOutputTokens: 4096,
    description: "Older fast GPT model.",
  },
  "gpt-4-vision-preview": {
    name: "gpt-4-vision-preview",
    displayName: "GPT-4 Vision Preview",
    contextWindow: 128000,
    maxOutputTokens: 4096,
    description: "Older GPT model with image input.",
  },
  "gpt-4": {
    name: "gpt-4",
    displayName: "GPT-4",
    contextWindow: 8192,
    maxOutputTokens: 8192,
    description: "Older high-intelligence GPT model.",
  },
  "gpt-3.5-turbo": {
    name: "gpt-3.5-turbo",
    displayName: "GPT-3.5 Turbo",
    contextWindow: 16385,
    maxOutputTokens: 4096,
    description: "Legacy GPT model for cheaper chat and non-chat tasks.",
  },
  "gpt-3.5-turbo-instruct": {
    name: "gpt-3.5-turbo-instruct",
    displayName: "GPT-3.5 Turbo Instruct",
    contextWindow: 4096,
    maxOutputTokens: 4096,
    description: "Legacy instruct model for the Completions API.",
  },
  // unverified
  "davinci-002": {
    name: "davinci-002",
    displayName: "davinci-002",
    contextWindow: 16384,
    maxOutputTokens: 4096,
    description: "Replacement for the GPT-3 curie and davinci base models.",
  },
  // unverified
  "babbage-002": {
    name: "babbage-002",
    displayName: "babbage-002",
    contextWindow: 16384,
    maxOutputTokens: 4096,
    description: "Replacement for the GPT-3 ada and babbage base models.",
  },

  // Embeddings (input limit in tokens)
  "text-embedding-3-large": {
    name: "text-embedding-3-large",
    displayName: "text-embedding-3-large",
    contextWindow: 8191,
    maxOutputTokens: 0,
    description: "Most capable embedding model.",
  },
  "text-embedding-3-small": {
    name: "text-embedding-3-small",
    displayName: "text-embedding-3-small",
    contextWindow: 8191,
    maxOutputTokens: 0,
    description: "Small embedding model.",
  },
  "text-embedding-ada-002": {
    name: "text-embedding-ada-002",
    displayName: "text-embedding-ada-002",
    contextWindow: 8191,
    maxOutputTokens: 0,
    description: "Older embedding model.",
  },
};

// Unlisted models: first matching rule wins. Tested against the lowercased name with punctuation as "-".
const FAMILY_FALLBACKS: [RegExp, number, number][] = [
  [/gpt-6/, 1050000, 128000],
  [/gpt-5-4-(mini|nano)/, 400000, 128000],
  [/gpt-5-([5-9]|4)/, 1050000, 128000],
  [/gpt-5.*chat/, 128000, 16384],
  [/gpt-5/, 400000, 128000],
  [/gpt-4-1/, 1047576, 32768],
  [/gpt-4-5/, 128000, 16384],
  [/gpt-4o.*realtime/, 32000, 4096],
  [/gpt-4o|gpt-audio/, 128000, 16384],
  [/gpt-4-(turbo|vision|\d{4}-preview)/, 128000, 4096],
  [/gpt-4/, 8192, 8192],
  [/gpt-3-5/, 16385, 4096],
  [/gpt-oss/, 131072, 131072],
  [/realtime-2/, 128000, 32000],
  [/realtime/, 32000, 4096],
  [/(^|-)o[1-4](-|$)/, 200000, 100000],
  [/text-embedding/, 8191, 0],
];

// Normalised alias -> model. Pass 0: keys, names, display names. Pass 1: display names without "(...)".
const MODEL_INDEX = new Map<string, OpenAIModelInfo>();
for (const pass of [0, 1]) {
  for (const [key, info] of Object.entries(OPENAI_MODELS_CONTEXT_WINDOW)) {
    const aliases =
      pass === 0
        ? [key, info.name, info.displayName]
        : [info.displayName.replace(/\([^)]*\)/g, "")];
    for (const alias of aliases) {
      const id = alias
        .toLowerCase()
        .replace(/(\d)\.(\d)/g, "$1 $2")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
      if (id && !MODEL_INDEX.has(id)) MODEL_INDEX.set(id, info);
    }
  }
}
const INDEX_KEYS_LONGEST_FIRST = [...MODEL_INDEX.keys()].sort((a, b) => b.length - a.length);

export function isOpenAIModel(modelName: string): boolean {
  const id = modelName.trim().split("/").pop() ?? "";
  return /^(gpt|chatgpt|o[1-9]|codex|computer-use|text-embedding|davinci|babbage|omni-moderation|text-moderation|whisper|tts|dall-e|sora)/i.test(
    id,
  );
}

export function getOpenAIModelInfo(modelName: string): OpenAIModelInfo | undefined {
  // "openai/gpt-4o-2024-08-06:free" -> "gpt 4o 2024 08 06"
  const id = (modelName.toLowerCase().trim().split("/").pop() ?? "")
    .replace(/:.*/s, "")
    .replace(/(\d)\.(\d)/g, "$1 $2")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!id) return undefined;

  const exact = MODEL_INDEX.get(id);
  if (exact) return exact;

  // Dated / alias suffixes only, so "gpt-5.9" never resolves to GPT-5
  const key = INDEX_KEYS_LONGEST_FIRST.find(
    (k) => id.startsWith(`${k} `) && /^(\d{4}|latest|preview)(\s|$)/.test(id.slice(k.length + 1)),
  );
  return key ? MODEL_INDEX.get(key) : undefined;
}

export function getOpenAIModelContextWindow(modelName: string): number {
  const info = getOpenAIModelInfo(modelName);
  if (info) return info.contextWindow;

  const slug = modelName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return FAMILY_FALLBACKS.find(([re]) => re.test(slug))?.[1] ?? DEFAULT_OPENAI_CONTEXT_WINDOW;
}

export function getOpenAIModelMaxOutputTokens(modelName: string): number {
  const info = getOpenAIModelInfo(modelName);
  if (info) return info.maxOutputTokens;

  const slug = modelName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return FAMILY_FALLBACKS.find(([re]) => re.test(slug))?.[2] ?? DEFAULT_OPENAI_MAX_OUTPUT_TOKENS;
}
