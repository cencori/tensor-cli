/**
 * Provider usage normalisation.
 *
 * Cached-input fields are spelled differently by every provider and API
 * version:
 *
 *   OpenAI-compatible   usage.prompt_tokens_details.cached_tokens
 *   DeepSeek            usage.prompt_cache_hit_tokens
 *   Anthropic           usage.cache_read_input_tokens
 *   Gemini              usageMetadata.cachedContentTokenCount
 *   Cencori SDK         usage.promptTokens (cached tokens are not exposed)
 *
 * A missing field means "this provider did not report it", never "zero". The
 * telemetry layer prints "unavailable" in that case instead of inventing a hit
 * ratio.
 */

export type ModelUsage = {
  provider: string;
  /** Total prompt tokens for the request, when reported. */
  inputTokens?: number;
  /** Subset of `inputTokens` served from the provider's prefix cache. */
  cachedInputTokens?: number;
  outputTokens?: number;
  /** False when the provider gave no cached-token field at all. */
  cachedTokensReported: boolean;
};

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

export function normalizeOpenAiUsage(
  provider: string,
  usage: unknown,
): ModelUsage | undefined {
  const u = record(usage);
  if (!u) return undefined;
  const details = record(u.prompt_tokens_details);
  const input = num(u.prompt_tokens);
  const cached = num(details?.cached_tokens) ?? num(u.prompt_cache_hit_tokens);
  return {
    provider,
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(num(u.completion_tokens) !== undefined
      ? { outputTokens: num(u.completion_tokens) as number }
      : {}),
    cachedTokensReported: cached !== undefined,
  };
}

export function normalizeAnthropicUsage(
  provider: string,
  usage: unknown,
): ModelUsage | undefined {
  const u = record(usage);
  if (!u) return undefined;
  // Raw Anthropic responses use `input_tokens`; the harness reuses its
  // OpenAI-shaped `ChatUsage` (`prompt_tokens`). Accept both.
  const input = num(u.input_tokens) ?? num(u.prompt_tokens);
  const cacheRead = num(u.cache_read_input_tokens);
  const cacheCreate = num(u.cache_creation_input_tokens);
  // Anthropic's input_tokens excludes cache reads and writes, so the total the
  // context window sees is the sum.
  const total =
    input === undefined && cacheRead === undefined && cacheCreate === undefined
      ? undefined
      : (input ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0);
  return {
    provider,
    ...(total !== undefined ? { inputTokens: total } : {}),
    ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
    ...(num(u.output_tokens) !== undefined
      ? { outputTokens: num(u.output_tokens) as number }
      : num(u.completion_tokens) !== undefined
        ? { outputTokens: num(u.completion_tokens) as number }
        : {}),
    cachedTokensReported: cacheRead !== undefined || cacheCreate !== undefined,
  };
}

export function normalizeGeminiUsage(
  provider: string,
  usage: unknown,
): ModelUsage | undefined {
  const u = record(usage);
  if (!u) return undefined;
  const input = num(u.promptTokenCount);
  const cached = num(u.cachedContentTokenCount);
  return {
    provider,
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(num(u.candidatesTokenCount) !== undefined
      ? { outputTokens: num(u.candidatesTokenCount) as number }
      : {}),
    cachedTokensReported: cached !== undefined,
  };
}

/**
 * Cencori answers two shapes: the SDK's camelCase `promptTokens` (no cached
 * field) and Tensor's own bridge, which is OpenAI-compatible and can carry
 * `prompt_tokens_details.cached_tokens`.
 */
export function normalizeCencoriUsage(
  provider: string,
  usage: unknown,
): ModelUsage | undefined {
  const u = record(usage);
  if (!u) return undefined;
  const openAi = normalizeOpenAiUsage(provider, u);
  if (
    openAi &&
    (openAi.inputTokens !== undefined ||
      openAi.outputTokens !== undefined ||
      openAi.cachedTokensReported)
  ) {
    return openAi;
  }
  const details = record(u.prompt_tokens_details);
  const input = num(u.promptTokens) ?? num(u.inputTokens);
  const cached =
    num(u.cachedInputTokens) ?? num(details?.cached_tokens) ?? num(u.prompt_cache_hit_tokens);
  return {
    provider,
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(num(u.completionTokens) !== undefined
      ? { outputTokens: num(u.completionTokens) as number }
      : num(u.outputTokens) !== undefined
        ? { outputTokens: num(u.outputTokens) as number }
        : {}),
    cachedTokensReported: cached !== undefined,
  };
}

/** Cached share of the prompt, or null when the provider did not report both numbers. */
export function cacheHitRatio(usage: ModelUsage | undefined): number | null {
  if (!usage || !usage.cachedTokensReported) return null;
  if (usage.inputTokens === undefined || usage.inputTokens <= 0) return null;
  const cached = usage.cachedInputTokens ?? 0;
  return Math.max(0, Math.min(1, cached / usage.inputTokens));
}

/** One line for the debug log. Never fabricates a cached number. */
export function formatUsageLine(step: number, usage: ModelUsage | undefined): string {
  const provider = usage?.provider ?? "unknown";
  const input = usage?.inputTokens;
  const output = usage?.outputTokens;
  const inputText = input === undefined ? "unavailable" : String(input);
  const outputText = output === undefined ? "unavailable" : String(output);
  if (!usage || !usage.cachedTokensReported) {
    return `[cache] step ${step} ${provider}: input=${inputText} cached=unavailable output=${outputText}`;
  }
  const cached = usage.cachedInputTokens ?? 0;
  const ratio = cacheHitRatio(usage);
  const hit = ratio === null ? "n/a" : `${(ratio * 100).toFixed(1)}%`;
  return `[cache] step ${step} ${provider}: input=${inputText} cached=${cached} hit=${hit} output=${outputText}`;
}
