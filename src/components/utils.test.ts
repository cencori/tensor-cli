import { describe, expect, test } from "bun:test";
import type { Model } from "../server/Models";
import { formatDuration, formatModelTitle, formatTokenCount, getModelContextWindow } from "./utils";

const model = (partial: Partial<Model>): Model => ({
  id: "",
  object: "model",
  owned_by: "",
  ...partial,
});

describe("formatDuration", () => {
  test("shows sub-second times with one decimal", () => {
    expect(formatDuration(0)).toBe("0.0s");
    expect(formatDuration(420)).toBe("0.4s");
  });

  test("shows whole seconds under a minute", () => {
    expect(formatDuration(1_000)).toBe("1s");
    expect(formatDuration(12_900)).toBe("12s");
    expect(formatDuration(59_900)).toBe("59s");
  });

  test("shows minutes with padded seconds", () => {
    expect(formatDuration(60_000)).toBe("1m 00s");
    expect(formatDuration(65_000)).toBe("1m 05s");
    expect(formatDuration(3_599_000)).toBe("59m 59s");
  });

  test("shows hours with padded minutes", () => {
    expect(formatDuration(3_600_000)).toBe("1h 00m");
    expect(formatDuration(7_380_000)).toBe("2h 03m");
  });

  test("clamps negative or invalid input", () => {
    expect(formatDuration(-100)).toBe("0.0s");
    expect(formatDuration(Number.NaN)).toBe("0.0s");
  });
});

describe("getModelContextWindow", () => {
  test("resolves Codex ACP ids that rename the upstream model", () => {
    expect(
      getModelContextWindow(
        model({
          id: "codex-gpt-5.6-luna[medium]",
          name: "5.6 Luna (medium) (Codex)",
          owned_by: "CODEX",
          provider: "CODEX",
        }),
      ),
    ).toBe(1_050_000);

    expect(
      getModelContextWindow(
        model({
          id: "codex-gpt-5-codex[high]",
          name: "GPT-5 Codex (high) (Codex)",
          owned_by: "CODEX",
          provider: "CODEX",
        }),
      ),
    ).toBe(400_000);
  });

  test("resolves Claude Code ACP ids and display names", () => {
    expect(
      getModelContextWindow(
        model({
          id: "claude-code-claude-sonnet-4-6",
          name: "Claude Sonnet 4.6 (Claude Code)",
          owned_by: "CLAUDE_CODE",
          provider: "CLAUDE_CODE",
        }),
      ),
    ).toBe(1_000_000);

    expect(
      getModelContextWindow(
        model({
          id: "claude-code-claude-opus-4-5",
          name: "Claude Opus 4.5 (Claude Code)",
          owned_by: "CLAUDE_CODE",
          provider: "CLAUDE_CODE",
        }),
      ),
    ).toBe(200_000);
  });

  test("resolves OpenCode and Hermes ACP ids", () => {
    expect(
      getModelContextWindow(
        model({
          id: "opencode-anthropic/claude-sonnet-4-6",
          name: "anthropic/Claude Sonnet 4.6 (OpenCode)",
          owned_by: "OPENCODE",
          provider: "OPENCODE",
        }),
      ),
    ).toBe(1_000_000);

    expect(
      getModelContextWindow(
        model({
          id: "hermes-anthropic:claude-sonnet-4-5",
          name: "Claude Sonnet 4.5 (Hermes)",
          owned_by: "HERMES",
          provider: "HERMES",
        }),
      ),
    ).toBe(200_000);
  });

  test("keeps native model detection working", () => {
    expect(getModelContextWindow(model({ id: "gpt-4o", name: "GPT-4o" }))).toBe(128_000);
  });

  test("falls back to the catalog window for unknown models", () => {
    expect(
      getModelContextWindow(model({ id: "mystery", name: "Mystery", context_window: 42 })),
    ).toBe(42);
  });

  test("prefers the catalog window over the static family table", () => {
    expect(
      getModelContextWindow(
        model({
          id: "claude-3-5-sonnet",
          name: "Claude 3.5 Sonnet",
          owned_by: "anthropic",
          context_window: 2_000_000,
        }),
      ),
    ).toBe(2_000_000);

    // Without a catalog value the table still answers.
    expect(
      getModelContextWindow(
        model({ id: "claude-3-5-sonnet", name: "Claude 3.5 Sonnet", owned_by: "anthropic" }),
      ),
    ).toBe(200_000);
  });
});

describe("formatModelTitle", () => {
  test("adds the session effort to the model title", () => {
    expect(formatModelTitle({ name: "DeepSeek V4.1" }, "high")).toBe("DeepSeek V4.1 · high");
  });

  test("keeps the provider suffix before the effort", () => {
    expect(formatModelTitle({ name: "Gemini 3 Pro", providerLabel: "Google" }, "low")).toBe(
      "Gemini 3 Pro (via Google) · low",
    );
  });

  test("leaves the title unchanged when no effort is given", () => {
    expect(formatModelTitle({ name: "DeepSeek V4.1" })).toBe("DeepSeek V4.1");
  });
});

describe("formatTokenCount", () => {
  test("shows small counts exactly", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(840)).toBe("840");
    expect(formatTokenCount(999)).toBe("999");
  });

  test("compacts thousands and millions", () => {
    expect(formatTokenCount(1_200)).toBe("1.2k");
    expect(formatTokenCount(12_345)).toBe("12.3k");
    expect(formatTokenCount(3_400_000)).toBe("3.4M");
  });

  test("clamps invalid input", () => {
    expect(formatTokenCount(-5)).toBe("0");
    expect(formatTokenCount(Number.NaN)).toBe("0");
  });
});
