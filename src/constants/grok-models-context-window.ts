// xAI publishes no separate output cap ("no text output limit"), so maxOutputTokens equals the context window.
export interface GrokModelInfo {
  name: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  description: string;
}

export const DEFAULT_GROK_CONTEXT_WINDOW = 131072;
export const DEFAULT_GROK_MAX_OUTPUT_TOKENS = 131072;

export const GROK_MODELS_CONTEXT_WINDOW: Record<string, GrokModelInfo> = {
  // Current
  "grok-4.7": {
    name: "grok-4.7",
    displayName: "Grok 4.7",
    contextWindow: 500000,
    maxOutputTokens: 500000,
    description: "Flagship model for coding, agentic tasks, and knowledge work.",
  },
  "grok-4.6": {
    name: "grok-4.6",
    displayName: "Grok 4.6",
    contextWindow: 500000,
    maxOutputTokens: 500000,
    description: "Previous flagship for coding and agentic tasks.",
  },
  "grok-4.5": {
    name: "grok-4.5",
    displayName: "Grok 4.5",
    contextWindow: 500000,
    maxOutputTokens: 500000,
    description: "Model for coding, agentic tasks, and knowledge work.",
  },
  "grok-4.3": {
    name: "grok-4.3",
    displayName: "Grok 4.3",
    contextWindow: 1000000,
    maxOutputTokens: 1000000,
    description: "Standard workhorse with configurable reasoning effort.",
  },
  "grok-build-0.1": {
    name: "grok-build-0.1",
    displayName: "Grok Build 0.1",
    contextWindow: 256000,
    maxOutputTokens: 256000,
    description: "Agentic coding model.",
  },

  // Grok 4.20
  "grok-4.20-0309-reasoning": {
    name: "grok-4.20-0309-reasoning",
    displayName: "Grok 4.20 Reasoning",
    contextWindow: 1000000,
    maxOutputTokens: 1000000,
    description: "High-performance reasoning model with agentic tool calling.",
  },
  "grok-4.20-0309-non-reasoning": {
    name: "grok-4.20-0309-non-reasoning",
    displayName: "Grok 4.20 Non-Reasoning",
    contextWindow: 1000000,
    maxOutputTokens: 1000000,
    description: "Fast, low-cost non-reasoning variant of Grok 4.20.",
  },
  "grok-4.20-multi-agent-0309": {
    name: "grok-4.20-multi-agent-0309",
    displayName: "Grok 4.20 Multi-Agent",
    contextWindow: 1000000,
    maxOutputTokens: 1000000,
    description: "Multi-agent research model (beta).",
  },
  "grok-4.20": {
    name: "grok-4.20",
    displayName: "Grok 4.20",
    contextWindow: 1000000,
    maxOutputTokens: 1000000,
    description: "Alias for Grok 4.20 Reasoning.",
  },
  "grok-4.20-reasoning": {
    name: "grok-4.20-reasoning",
    displayName: "Grok 4.20 Reasoning (alias)",
    contextWindow: 1000000,
    maxOutputTokens: 1000000,
    description: "Alias for Grok 4.20 Reasoning.",
  },
  "grok-4.20-non-reasoning": {
    name: "grok-4.20-non-reasoning",
    displayName: "Grok 4.20 Non-Reasoning (alias)",
    contextWindow: 1000000,
    maxOutputTokens: 1000000,
    description: "Alias for Grok 4.20 Non-Reasoning.",
  },
  "grok-4.20-multi-agent": {
    name: "grok-4.20-multi-agent",
    displayName: "Grok 4.20 Multi-Agent (alias)",
    contextWindow: 1000000,
    maxOutputTokens: 1000000,
    description: "Alias for Grok 4.20 Multi-Agent.",
  },

  // Retired May 15, 2026 (requests redirect to grok-4.3 or grok-build-0.1)
  "grok-4-1-fast-reasoning": {
    name: "grok-4-1-fast-reasoning",
    displayName: "Grok 4.1 Fast Reasoning (retired)",
    contextWindow: 2000000,
    maxOutputTokens: 2000000,
    description: "Retired agentic tool-calling model.",
  },
  "grok-4-1-fast-non-reasoning": {
    name: "grok-4-1-fast-non-reasoning",
    displayName: "Grok 4.1 Fast Non-Reasoning (retired)",
    contextWindow: 2000000,
    maxOutputTokens: 2000000,
    description: "Retired non-reasoning variant of Grok 4.1 Fast.",
  },
  "grok-4-fast-reasoning": {
    name: "grok-4-fast-reasoning",
    displayName: "Grok 4 Fast Reasoning (retired)",
    contextWindow: 2000000,
    maxOutputTokens: 2000000,
    description: "Retired cost-efficient reasoning model.",
  },
  "grok-4-fast-non-reasoning": {
    name: "grok-4-fast-non-reasoning",
    displayName: "Grok 4 Fast Non-Reasoning (retired)",
    contextWindow: 2000000,
    maxOutputTokens: 2000000,
    description: "Retired cost-efficient non-reasoning model.",
  },
  "grok-4-0709": {
    name: "grok-4-0709",
    displayName: "Grok 4 (retired)",
    contextWindow: 256000,
    maxOutputTokens: 256000,
    description: "Retired Grok 4 model.",
  },
  "grok-code-fast-1": {
    name: "grok-code-fast-1",
    displayName: "Grok Code Fast 1 (retired)",
    contextWindow: 256000,
    maxOutputTokens: 256000,
    description: "Retired fast coding model.",
  },
  "grok-3": {
    name: "grok-3",
    displayName: "Grok 3 (retired)",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Retired Grok 3 flagship.",
  },

  // Grok 3 / 2 (older; limits recalled, not re-checked)
  "grok-3-mini": {
    name: "grok-3-mini",
    displayName: "Grok 3 Mini",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Smaller reasoning model.",
  },
  "grok-3-fast": {
    name: "grok-3-fast",
    displayName: "Grok 3 Fast",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Faster-serving Grok 3.",
  },
  "grok-3-mini-fast": {
    name: "grok-3-mini-fast",
    displayName: "Grok 3 Mini Fast",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Faster-serving Grok 3 Mini.",
  },
  "grok-2-1212": {
    name: "grok-2-1212",
    displayName: "Grok 2 (1212)",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Grok 2 with improved accuracy and instruction following.",
  },
  "grok-2-vision-1212": {
    name: "grok-2-vision-1212",
    displayName: "Grok 2 Vision (1212)",
    contextWindow: 32768,
    maxOutputTokens: 32768,
    description: "Grok 2 with image understanding.",
  },
  "grok-beta": {
    name: "grok-beta",
    displayName: "Grok Beta",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Early enterprise API beta model.",
  },
  "grok-vision-beta": {
    name: "grok-vision-beta",
    displayName: "Grok Vision Beta",
    contextWindow: 8192,
    maxOutputTokens: 8192,
    description: "Early enterprise API beta model with vision.",
  },
};

// Unlisted models: first matching rule wins. Tested against the lowercased name with punctuation as "-".
const FAMILY_FALLBACKS: [RegExp, number][] = [
  [/grok-4-(1-)?fast/, 2000000],
  [/grok-4-(3|20)/, 1000000],
  [/grok-4-[5-9]/, 500000],
  [/grok-build/, 256000],
  [/grok-(4|code)/, 256000],
  [/grok-2-vision/, 32768],
  [/grok-vision/, 8192],
  [/grok-(3|2|beta)/, 131072],
];

// Normalised alias -> model. Pass 0: keys, names, display names. Pass 1: display names without "(...)".
const MODEL_INDEX = new Map<string, GrokModelInfo>();
for (const pass of [0, 1]) {
  for (const [key, info] of Object.entries(GROK_MODELS_CONTEXT_WINDOW)) {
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

export function isGrokModel(modelName: string): boolean {
  return /^grok/i.test(modelName.trim().split("/").pop() ?? "");
}

export function getGrokModelInfo(modelName: string): GrokModelInfo | undefined {
  // "x-ai/grok-4.20-beta-0309-reasoning" -> "grok 4 20 beta 0309 reasoning"
  const id = (modelName.toLowerCase().trim().split("/").pop() ?? "")
    .replace(/:.*/s, "")
    .replace(/(\d)\.(\d)/g, "$1 $2")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!id) return undefined;

  const exact = MODEL_INDEX.get(id);
  if (exact) return exact;

  // Dated / alias suffixes only, so "grok-4.9" never resolves to Grok 4
  const key = INDEX_KEYS_LONGEST_FIRST.find(
    (k) =>
      id.startsWith(`${k} `) &&
      /^(\d{4}|latest|beta|experimental)(\s|$)/.test(id.slice(k.length + 1)),
  );
  return key ? MODEL_INDEX.get(key) : undefined;
}

export function getGrokModelContextWindow(modelName: string): number {
  const info = getGrokModelInfo(modelName);
  if (info) return info.contextWindow;

  const slug = modelName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return FAMILY_FALLBACKS.find(([re]) => re.test(slug))?.[1] ?? DEFAULT_GROK_CONTEXT_WINDOW;
}

export function getGrokModelMaxOutputTokens(modelName: string): number {
  const info = getGrokModelInfo(modelName);
  if (info) return info.maxOutputTokens;

  const slug = modelName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return FAMILY_FALLBACKS.find(([re]) => re.test(slug))?.[1] ?? DEFAULT_GROK_MAX_OUTPUT_TOKENS;
}
