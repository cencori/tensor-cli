import { describe, expect, test } from "bun:test";
import {
  CONTEXT_BUDGET_RATIO,
  contextBudget,
  contextPercent,
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  MAX_CONTEXT_BUDGET_TOKENS,
  MIN_CONTEXT_BUDGET_TOKENS,
} from "./budget";

describe("contextBudget", () => {
  test("uses half of a known model window", () => {
    const budget = contextBudget(200_000);
    expect(budget.modelWindow).toBe(200_000);
    expect(budget.budgetTokens).toBe(200_000 * CONTEXT_BUDGET_RATIO);
    expect(budget.budgetChars).toBe(Math.floor(budget.budgetTokens * 3.5));
  });

  test("caps a huge model window at the hard ceiling", () => {
    expect(contextBudget(1_000_000).budgetTokens).toBe(MAX_CONTEXT_BUDGET_TOKENS);
  });

  test("floors a tiny model window at the minimum", () => {
    expect(contextBudget(8_000).budgetTokens).toBe(MIN_CONTEXT_BUDGET_TOKENS);
  });

  test("falls back to the default for an unknown window", () => {
    expect(contextBudget(null).budgetTokens).toBe(DEFAULT_CONTEXT_BUDGET_TOKENS);
    expect(contextBudget(undefined).budgetTokens).toBe(DEFAULT_CONTEXT_BUDGET_TOKENS);
    expect(contextBudget(0).modelWindow).toBeNull();
    expect(contextBudget(Number.NaN).modelWindow).toBeNull();
  });
});

describe("contextPercent", () => {
  test("normalizes against the working budget, not the model window", () => {
    // 7k tokens is 0.7% of 1M but 7% of the 100k working budget.
    expect(contextPercent(7_000, 100_000)).toBeCloseTo(7, 5);
  });

  test("clamps to 0..100 and rejects invalid input", () => {
    expect(contextPercent(150_000, 100_000)).toBe(100);
    expect(contextPercent(-1, 100_000)).toBe(0);
    expect(contextPercent(Number.NaN, 100_000)).toBeNull();
    expect(contextPercent(1_000, 0)).toBeNull();
  });
});
