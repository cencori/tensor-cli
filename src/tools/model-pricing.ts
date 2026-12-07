export type ModelPrice = {
  /** USD per 1M input tokens. */
  inputPerMillion: number;
  /** USD per 1M output tokens. */
  outputPerMillion: number;
  /** USD per 1M cached input tokens (if known). */
  cachedInputPerMillion?: number;
};

// USD per 1M tokens. Best-effort table for common models; unknown models return null.
const PRICES: Array<{ match: RegExp; price: ModelPrice }> = [
  // Anthropic
  { match: /claude-opus-4|claude-4-opus|opus-4/i, price: { inputPerMillion: 15, outputPerMillion: 75, cachedInputPerMillion: 1.5 } },
  { match: /claude-sonnet-4|claude-4-sonnet|sonnet-4/i, price: { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3 } },
  { match: /claude-haiku-4|haiku-4/i, price: { inputPerMillion: 0.8, outputPerMillion: 4, cachedInputPerMillion: 0.08 } },
  { match: /claude-3-7-sonnet/i, price: { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3 } },
  { match: /claude-3-5-sonnet/i, price: { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3 } },
  { match: /claude-3-5-haiku/i, price: { inputPerMillion: 0.8, outputPerMillion: 4, cachedInputPerMillion: 0.08 } },
  { match: /claude-3-opus/i, price: { inputPerMillion: 15, outputPerMillion: 75, cachedInputPerMillion: 1.5 } },

  // OpenAI
  { match: /\bgpt-5\.4\b/i, price: { inputPerMillion: 2.5, outputPerMillion: 15, cachedInputPerMillion: 0.25 } },
  { match: /\bgpt-5\b/i, price: { inputPerMillion: 1.25, outputPerMillion: 10, cachedInputPerMillion: 0.125 } },
  { match: /\bgpt-4\.1-mini\b/i, price: { inputPerMillion: 0.4, outputPerMillion: 1.6, cachedInputPerMillion: 0.1 } },
  { match: /\bgpt-4\.1\b/i, price: { inputPerMillion: 2, outputPerMillion: 8, cachedInputPerMillion: 0.5 } },
  { match: /\bgpt-4o-mini\b/i, price: { inputPerMillion: 0.15, outputPerMillion: 0.6, cachedInputPerMillion: 0.075 } },
  { match: /\bgpt-4o\b/i, price: { inputPerMillion: 2.5, outputPerMillion: 10, cachedInputPerMillion: 1.25 } },
  { match: /\bo3-mini\b/i, price: { inputPerMillion: 1.1, outputPerMillion: 4.4, cachedInputPerMillion: 0.55 } },
  { match: /\bo4-mini\b/i, price: { inputPerMillion: 1.1, outputPerMillion: 4.4, cachedInputPerMillion: 0.275 } },
  { match: /\bo3\b/i, price: { inputPerMillion: 2, outputPerMillion: 8, cachedInputPerMillion: 0.5 } },
  { match: /\bo1\b/i, price: { inputPerMillion: 15, outputPerMillion: 60, cachedInputPerMillion: 7.5 } },

  // Google
  { match: /gemini-2\.5-pro/i, price: { inputPerMillion: 1.25, outputPerMillion: 10, cachedInputPerMillion: 0.125 } },
  { match: /gemini-2\.5-flash-lite/i, price: { inputPerMillion: 0.1, outputPerMillion: 0.4, cachedInputPerMillion: 0.01 } },
  { match: /gemini-2\.5-flash/i, price: { inputPerMillion: 0.3, outputPerMillion: 2.5, cachedInputPerMillion: 0.03 } },
  { match: /gemini-2\.0-flash-lite/i, price: { inputPerMillion: 0.075, outputPerMillion: 0.3 } },
  { match: /gemini-2\.0-flash/i, price: { inputPerMillion: 0.1, outputPerMillion: 0.4 } },
  { match: /gemini-1\.5-pro/i, price: { inputPerMillion: 1.25, outputPerMillion: 5 } },
  { match: /gemini-1\.5-flash/i, price: { inputPerMillion: 0.075, outputPerMillion: 0.3 } },

  // DeepSeek
  { match: /deepseek-chat|deepseek-v3/i, price: { inputPerMillion: 0.27, outputPerMillion: 1.1, cachedInputPerMillion: 0.07 } },
  { match: /deepseek-reasoner|deepseek-r1/i, price: { inputPerMillion: 0.55, outputPerMillion: 2.19, cachedInputPerMillion: 0.14 } },

  // Groq-hosted (approx/common public rates)
  { match: /llama-3\.3-70b/i, price: { inputPerMillion: 0.59, outputPerMillion: 0.79 } },
  { match: /llama-3\.1-8b/i, price: { inputPerMillion: 0.05, outputPerMillion: 0.08 } },

  // Mistral
  { match: /mistral-large/i, price: { inputPerMillion: 2, outputPerMillion: 6 } },
  { match: /codestral/i, price: { inputPerMillion: 0.3, outputPerMillion: 0.9 } },
];

export function getModelPrice(modelId?: string | null): ModelPrice | null {
  const id = (modelId ?? "").trim();
  if (!id) return null;
  for (const entry of PRICES) {
    if (entry.match.test(id)) return entry.price;
  }
  return null;
}

export function estimateModelCostUsd(opts: {
  modelId?: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}): number | null {
  const price = getModelPrice(opts.modelId);
  if (!price) return null;
  const uncachedInput = Math.max(0, opts.inputTokens - Math.max(0, opts.cachedInputTokens ?? 0));
  const cachedInput = Math.max(0, Math.min(opts.inputTokens, opts.cachedInputTokens ?? 0));
  const cachedRate = price.cachedInputPerMillion ?? price.inputPerMillion;
  return (
    (uncachedInput / 1_000_000) * price.inputPerMillion +
    (cachedInput / 1_000_000) * cachedRate +
    (Math.max(0, opts.outputTokens) / 1_000_000) * price.outputPerMillion
  );
}

export function formatUsdCost(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "$0.00";
  if (value > 0 && value < 0.01) return "<$0.01";
  if (value < 1) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
}
