import { describe, expect, test } from "bun:test";
import { evaluateTensorPlanModelAccess } from "./tensor-plan-access";

describe("tensor plan model access", () => {
  test("blocks Claude Opus on starter/builder", () => {
    for (const tier of ["starter", "builder"] as const) {
      const result = evaluateTensorPlanModelAccess("claude-opus-4-6", tier, "anthropic");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Pro");
    }
  });

  test("allows Claude Opus on pro/enterprise", () => {
    for (const tier of ["pro", "enterprise"] as const) {
      const result = evaluateTensorPlanModelAccess("claude-opus-4-6", tier, "anthropic");
      expect(result.allowed).toBe(true);
    }
  });

  test("blocks Astra on starter/builder", () => {
    for (const tier of ["starter", "builder"] as const) {
      const result = evaluateTensorPlanModelAccess("gpt-6-astra", tier, "openai");
      expect(result.allowed).toBe(false);
      expect(result.reason?.toLowerCase()).toContain("astra");
    }
  });

  test("allows Astra on pro", () => {
    const result = evaluateTensorPlanModelAccess("gpt-6-astra", "pro", "openai");
    expect(result.allowed).toBe(true);
  });

  test("allows DeepSeek on starter", () => {
    const result = evaluateTensorPlanModelAccess("deepseek-v4-flash", "starter", "deepseek");
    expect(result.allowed).toBe(true);
  });

  test("allows DeepSeek on builder/pro", () => {
    for (const tier of ["builder", "pro"] as const) {
      const result = evaluateTensorPlanModelAccess("deepseek-v3.2", tier, "deepseek");
      expect(result.allowed).toBe(true);
    }
  });

  test("blocks frontier open-weight non-DeepSeek on starter", () => {
    const result = evaluateTensorPlanModelAccess("llama-4-maverick", "starter", "meta");
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("Builder");
  });

  test("allows frontier open-weight on builder", () => {
    const result = evaluateTensorPlanModelAccess("llama-4-maverick", "builder", "meta");
    expect(result.allowed).toBe(true);
  });

  test("does not restrict unknown tier", () => {
    const result = evaluateTensorPlanModelAccess("claude-opus-4-6", "unknown", "anthropic");
    expect(result.allowed).toBe(true);
  });
});
