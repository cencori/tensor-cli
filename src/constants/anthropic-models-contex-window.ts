export interface AnthropicModelInfo {
  name: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  description: string;
}

export const DEFAULT_ANTHROPIC_CONTEXT_WINDOW = 200000;
export const DEFAULT_ANTHROPIC_MAX_OUTPUT_TOKENS = 8192;

export const ANTHROPIC_MODELS_CONTEXT_WINDOW: Record<string, AnthropicModelInfo> = {
  // Current
  "claude-fable-5-1": {
    name: "claude-fable-5-1",
    displayName: "Claude Fable 5.1",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "For demanding reasoning and long-horizon agentic work.",
  },
  "claude-opus-5-5": {
    name: "claude-opus-5-5",
    displayName: "Claude Opus 5.5",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "For long-running agentic coding and knowledge work.",
  },
  "claude-sonnet-5-5": {
    name: "claude-sonnet-5-5",
    displayName: "Claude Sonnet 5.5",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "The best combination of speed and intelligence.",
  },
  "claude-haiku-4-5": {
    name: "claude-haiku-4-5",
    displayName: "Claude Haiku 4.5",
    contextWindow: 200000,
    maxOutputTokens: 64000,
    description: "The fastest model with near-frontier intelligence.",
  },

  // Legacy (still available)
  "claude-fable-5": {
    name: "claude-fable-5",
    displayName: "Claude Fable 5",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "Previous Fable model for demanding reasoning and agentic work.",
  },
  "claude-opus-5": {
    name: "claude-opus-5",
    displayName: "Claude Opus 5",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "Previous Opus model for complex agentic coding and enterprise work.",
  },
  "claude-sonnet-5": {
    name: "claude-sonnet-5",
    displayName: "Claude Sonnet 5",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "Previous Sonnet model balancing speed and intelligence.",
  },
  "claude-opus-4-8": {
    name: "claude-opus-4-8",
    displayName: "Claude Opus 4.8",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "Legacy Opus model.",
  },
  "claude-opus-4-7": {
    name: "claude-opus-4-7",
    displayName: "Claude Opus 4.7",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "Legacy Opus model.",
  },
  "claude-opus-4-6": {
    name: "claude-opus-4-6",
    displayName: "Claude Opus 4.6",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "Legacy Opus model with 1M context.",
  },
  "claude-sonnet-4-6": {
    name: "claude-sonnet-4-6",
    displayName: "Claude Sonnet 4.6",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "Legacy Sonnet model with 1M context.",
  },
  "claude-opus-4-5": {
    name: "claude-opus-4-5",
    displayName: "Claude Opus 4.5",
    contextWindow: 200000,
    maxOutputTokens: 64000,
    description: "Legacy Opus model.",
  },
  "claude-sonnet-4-5": {
    name: "claude-sonnet-4-5",
    displayName: "Claude Sonnet 4.5",
    contextWindow: 200000,
    maxOutputTokens: 64000,
    description: "Legacy Sonnet model.",
  },

  // Restricted access (unverified IDs)
  "claude-mythos-5-1": {
    name: "claude-mythos-5-1",
    displayName: "Claude Mythos 5.1",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "Mythos-tier model; Project Glasswing partners only.",
  },
  "claude-mythos-5": {
    name: "claude-mythos-5",
    displayName: "Claude Mythos 5",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    description: "Mythos-tier model; Project Glasswing partners only.",
  },

  // Retired
  "claude-opus-4-1": {
    name: "claude-opus-4-1",
    displayName: "Claude Opus 4.1 (retired)",
    contextWindow: 200000,
    maxOutputTokens: 32000,
    description: "Retired Opus model.",
  },
  "claude-opus-4": {
    name: "claude-opus-4",
    displayName: "Claude Opus 4 (retired)",
    contextWindow: 200000,
    maxOutputTokens: 32000,
    description: "Retired Opus model.",
  },
  "claude-sonnet-4": {
    name: "claude-sonnet-4",
    displayName: "Claude Sonnet 4 (retired)",
    contextWindow: 200000,
    maxOutputTokens: 64000,
    description: "Retired Sonnet model.",
  },
  "claude-3-7-sonnet": {
    name: "claude-3-7-sonnet",
    displayName: "Claude Sonnet 3.7 (retired)",
    contextWindow: 200000,
    maxOutputTokens: 64000,
    description: "Retired hybrid reasoning model.",
  },
  "claude-3-5-sonnet": {
    name: "claude-3-5-sonnet",
    displayName: "Claude Sonnet 3.5 (retired)",
    contextWindow: 200000,
    maxOutputTokens: 8192,
    description: "Retired Sonnet model.",
  },
  "claude-3-5-haiku": {
    name: "claude-3-5-haiku",
    displayName: "Claude Haiku 3.5 (retired)",
    contextWindow: 200000,
    maxOutputTokens: 8192,
    description: "Retired Haiku model.",
  },
  "claude-3-opus": {
    name: "claude-3-opus",
    displayName: "Claude Opus 3 (retired)",
    contextWindow: 200000,
    maxOutputTokens: 4096,
    description: "Retired Opus model.",
  },
  "claude-3-sonnet": {
    name: "claude-3-sonnet",
    displayName: "Claude Sonnet 3 (retired)",
    contextWindow: 200000,
    maxOutputTokens: 4096,
    description: "Retired Sonnet model.",
  },
  "claude-3-haiku": {
    name: "claude-3-haiku",
    displayName: "Claude Haiku 3 (retired)",
    contextWindow: 200000,
    maxOutputTokens: 4096,
    description: "Retired Haiku model.",
  },
  "claude-2-1": {
    name: "claude-2-1",
    displayName: "Claude 2.1 (retired)",
    contextWindow: 200000,
    maxOutputTokens: 4096,
    description: "Retired Claude 2 model.",
  },
  "claude-2-0": {
    name: "claude-2-0",
    displayName: "Claude 2.0 (retired)",
    contextWindow: 100000,
    maxOutputTokens: 4096,
    description: "Retired Claude 2 model.",
  },
  "claude-2": {
    name: "claude-2",
    displayName: "Claude 2 (retired)",
    contextWindow: 100000,
    maxOutputTokens: 4096,
    description: "Retired Claude 2 model.",
  },
  "claude-instant-1-2": {
    name: "claude-instant-1-2",
    displayName: "Claude Instant 1.2 (retired)",
    contextWindow: 100000,
    maxOutputTokens: 4096,
    description: "Retired fast, low-cost model.",
  },
};

// Unlisted models: first matching rule wins. Tested against the lowercased name with punctuation as "-".
const FAMILY_FALLBACKS: [RegExp, number, number][] = [
  [/claude-(fable|mythos)/, 1000000, 128000],
  [/claude-(opus|sonnet)-([5-9]|4-[6-9])(-|$)/, 1000000, 128000],
  [/claude-haiku-/, 200000, 64000],
  [/claude-(opus|sonnet)-4/, 200000, 64000],
  [/claude-3-7/, 200000, 64000],
  [/claude-3-5/, 200000, 8192],
  [/claude-3/, 200000, 4096],
  [/claude-2-1/, 200000, 4096],
  [/claude-(2|instant)/, 100000, 4096],
];

// Normalised alias -> model. Pass 0: keys, names, display names. Pass 1: display names without "(...)".
const MODEL_INDEX = new Map<string, AnthropicModelInfo>();
for (const pass of [0, 1]) {
  for (const [key, info] of Object.entries(ANTHROPIC_MODELS_CONTEXT_WINDOW)) {
    const aliases =
      pass === 0 ? [key, info.name, info.displayName] : [info.displayName.replace(/\([^)]*\)/g, "")];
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

export function isAnthropicModel(modelName: string): boolean {
  return /claude/i.test(modelName);
}

export function getAnthropicModelInfo(modelName: string): AnthropicModelInfo | undefined {
  // "us.anthropic.claude-sonnet-4-5-20250929-v1:0" -> "claude sonnet 4 5 20250929 v1"
  const id = (modelName.toLowerCase().trim().split("/").pop() ?? "")
    .replace(/:.*/s, "")
    .replace(/^(?:(?:us|eu|apac|global|jp|au)\.)?anthropic\./, "")
    .replace(/(\d)\.(\d)/g, "$1 $2")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!id) return undefined;

  const exact = MODEL_INDEX.get(id);
  if (exact) return exact;

  // Dated / alias suffixes only, so "claude-opus-4-9" never resolves to Opus 4
  const key = INDEX_KEYS_LONGEST_FIRST.find(
    (k) =>
      id.startsWith(`${k} `) &&
      /^(\d{8}|0|latest|preview|v\d+|1m|thinking)(\s|$)/.test(id.slice(k.length + 1)),
  );
  return key ? MODEL_INDEX.get(key) : undefined;
}

export function getAnthropicModelContextWindow(modelName: string): number {
  const info = getAnthropicModelInfo(modelName);
  if (info) return info.contextWindow;

  const slug = modelName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return (
    FAMILY_FALLBACKS.find(([re]) => re.test(slug))?.[1] ?? DEFAULT_ANTHROPIC_CONTEXT_WINDOW
  );
}

export function getAnthropicModelMaxOutputTokens(modelName: string): number {
  const info = getAnthropicModelInfo(modelName);
  if (info) return info.maxOutputTokens;

  const slug = modelName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return (
    FAMILY_FALLBACKS.find(([re]) => re.test(slug))?.[2] ?? DEFAULT_ANTHROPIC_MAX_OUTPUT_TOKENS
  );
}
