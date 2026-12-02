import { describe, expect, test } from "bun:test";
import {
  cacheHitRatio,
  formatUsageLine,
  normalizeAnthropicUsage,
  normalizeCencoriUsage,
  normalizeGeminiUsage,
  normalizeOpenAiUsage,
} from "./model-usage";

describe("usage normalisation", () => {
  test("OpenAI reads cached tokens from prompt_tokens_details", () => {
    const usage = normalizeOpenAiUsage("OPENAI", {
      prompt_tokens: 1_000,
      completion_tokens: 40,
      prompt_tokens_details: { cached_tokens: 750 },
    });
    expect(usage?.inputTokens).toBe(1_000);
    expect(usage?.cachedInputTokens).toBe(750);
    expect(cacheHitRatio(usage)).toBeCloseTo(0.75);
  });

  test("DeepSeek reads prompt_cache_hit_tokens", () => {
    const usage = normalizeOpenAiUsage("DEEPSEEK", {
      prompt_tokens: 1_000,
      prompt_cache_hit_tokens: 400,
      prompt_cache_miss_tokens: 600,
    });
    expect(usage?.cachedInputTokens).toBe(400);
    expect(usage?.cachedTokensReported).toBe(true);
  });

  test("Anthropic accepts both raw and harness spellings and sums cache tokens", () => {
    const raw = normalizeAnthropicUsage("ANTHROPIC", {
      input_tokens: 100,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 50,
      output_tokens: 20,
    });
    expect(raw?.inputTokens).toBe(1_050);
    expect(raw?.cachedInputTokens).toBe(900);

    const harness = normalizeAnthropicUsage("ANTHROPIC", {
      prompt_tokens: 100,
      completion_tokens: 20,
      cache_read_input_tokens: 900,
    });
    expect(harness?.inputTokens).toBe(1_000);
    expect(harness?.outputTokens).toBe(20);
  });

  test("Gemini reads cachedContentTokenCount", () => {
    const usage = normalizeGeminiUsage("GOOGLE", {
      promptTokenCount: 2_000,
      cachedContentTokenCount: 1_500,
      candidatesTokenCount: 80,
    });
    expect(usage?.cachedInputTokens).toBe(1_500);
    expect(cacheHitRatio(usage)).toBeCloseTo(0.75);
  });

  test("Cencori's camelCase shape has no cached field and is reported unavailable", () => {
    const usage = normalizeCencoriUsage("CENCORI", {
      promptTokens: 500,
      completionTokens: 10,
    });
    expect(usage?.inputTokens).toBe(500);
    expect(usage?.cachedTokensReported).toBe(false);
    expect(cacheHitRatio(usage)).toBeNull();
    expect(formatUsageLine(1, usage)).toContain("cached=unavailable");
  });

  test("a missing usage object is unavailable, never zero", () => {
    expect(normalizeOpenAiUsage("OPENAI", undefined)).toBeUndefined();
    expect(cacheHitRatio(undefined)).toBeNull();
    expect(formatUsageLine(2, undefined)).toContain("cached=unavailable");
  });
});
