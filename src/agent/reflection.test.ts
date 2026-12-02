import { describe, expect, test } from "bun:test";
import {
  applyReflectionEffort,
  classifyReflectionDepth,
  DEEP_REFLECTION_SCALE,
  detectReflectionCapability,
  formatReflectionMetrics,
  normalizeToolArgs,
  oneLineConclusion,
  REFLECTION_LIMITS,
  ReflectionBudget,
  RepetitionGuard,
  reasoningSimilarity,
  reflectionDecisionMaxTokens,
  reflectionInstruction,
  reflectionTokenCap,
  replayableThinking,
  shouldEscalateInvestigation,
  shouldReplayThinking,
  truncateToTokens,
} from "./reflection";

const signals = (over: Partial<Parameters<typeof classifyReflectionDepth>[0]> = {}) => ({
  hasResult: true,
  lastTool: "read",
  lastFailed: false,
  lastMutating: false,
  planChanged: false,
  filesTouched: 1,
  exploratoryStreak: 1,
  ambiguous: false,
  destructive: false,
  stepsRemaining: 5,
  ...over,
});

describe("classifyReflectionDepth", () => {
  test("first step has nothing to reflect on", () => {
    expect(classifyReflectionDepth(signals({ hasResult: false }))).toBe("brief");
  });

  test("a clean read-only result skips", () => {
    expect(classifyReflectionDepth(signals())).toBe("skip");
  });

  test("failures, plan changes, ambiguity and risk go deep", () => {
    expect(classifyReflectionDepth(signals({ lastFailed: true }))).toBe("deep");
    expect(classifyReflectionDepth(signals({ planChanged: true }))).toBe("deep");
    expect(classifyReflectionDepth(signals({ ambiguous: true }))).toBe("deep");
    expect(classifyReflectionDepth(signals({ destructive: true }))).toBe("deep");
  });

  test("multi-file work and a long exploratory streak go deep", () => {
    expect(
      classifyReflectionDepth(signals({ filesTouched: REFLECTION_LIMITS.multiFileThreshold })),
    ).toBe("deep");
    expect(
      classifyReflectionDepth(
        signals({ exploratoryStreak: REFLECTION_LIMITS.exploratoryStepsThreshold }),
      ),
    ).toBe("deep");
  });

  test("normal progress is brief", () => {
    expect(classifyReflectionDepth(signals({ lastTool: "shell" }))).toBe("brief");
    expect(classifyReflectionDepth(signals({ lastTool: "read", lastMutating: true }))).toBe("deep");
  });
});

describe("effort mapping", () => {
  test("every effort level uses the deepest local pass", () => {
    const efforts = ["low", "medium", "high", "max", "ultra"] as const;
    const depths = ["skip", "brief", "deep"] as const;

    for (const effort of efforts) {
      for (const depth of depths) {
        expect(applyReflectionEffort(depth, effort)).toBe("deep");
      }
    }
  });

  test("an unknown/missing effort still gets the base deep pass", () => {
    expect(applyReflectionEffort("skip")).toBe("deep");
    expect(applyReflectionEffort("brief")).toBe("deep");
  });
});

describe("ReflectionBudget", () => {
  test("caps each pass at its depth limit", () => {
    const budget = new ReflectionBudget();
    expect(budget.plan("brief").maxTokens).toBe(REFLECTION_LIMITS.briefTokens);
    expect(budget.plan("deep").maxTokens).toBe(REFLECTION_LIMITS.deepTokens);
    expect(budget.plan("skip").maxTokens).toBe(REFLECTION_LIMITS.skipTokens);
  });

  test("the base deep pass is 5x the original limits", () => {
    expect(DEEP_REFLECTION_SCALE).toBe(5);
    expect(REFLECTION_LIMITS.deepTokens).toBe(2_000 * DEEP_REFLECTION_SCALE);
    expect(REFLECTION_LIMITS.turnTokens).toBe(8_000 * DEEP_REFLECTION_SCALE);
    expect(REFLECTION_LIMITS.turnTokens).toBeGreaterThanOrEqual(REFLECTION_LIMITS.deepTokens * 4);
  });

  test("truncates reasoning and records metrics", () => {
    const budget = new ReflectionBudget();
    const long = "word ".repeat(2_000);
    const noted = budget.note("brief", long);
    expect(noted.truncated).toBe(true);
    expect(noted.tokens).toBeLessThanOrEqual(REFLECTION_LIMITS.briefTokens + 2);
    expect(budget.metrics.brief).toBe(1);
    expect(budget.metrics.reasoningTokens).toBe(noted.tokens);
  });

  test("the turn cap forces later deep passes to brief", () => {
    const budget = new ReflectionBudget({
      ...REFLECTION_LIMITS,
      turnTokens: 100,
      deepTokens: 100,
    });
    budget.note("deep", "word ".repeat(200));
    const plan = budget.plan("deep");
    expect(plan.depth).toBe("brief");
    expect(plan.forcedBrief).toBe(true);
    expect(budget.metrics.forcedBrief).toBe(1);
  });
});

describe("text helpers", () => {
  test("truncateToTokens keeps short text and cuts long text", () => {
    expect(truncateToTokens("short", 100)).toBe("short");
    expect(truncateToTokens("word ".repeat(500), 10).length).toBeLessThan(100);
  });

  test("oneLineConclusion keeps one sentence", () => {
    expect(oneLineConclusion("First thing. Second thing.")).toBe("First thing.");
    expect(oneLineConclusion("   ")).toBe("");
  });

  test("normalizeToolArgs removes cosmetic differences", () => {
    expect(normalizeToolArgs("shell", "  LS   -LA ")).toBe("ls -la");
    expect(normalizeToolArgs("read", "./src/a.ts")).toBe("src/a.ts");
    expect(normalizeToolArgs("grep", "  Foo ")).toBe("foo");
  });

  test("reflectionSimilarity ignores filler words", () => {
    expect(reasoningSimilarity("the file is missing", "the file is missing")).toBe(1);
    expect(reasoningSimilarity("read the config", "write the tests")).toBeLessThan(0.3);
  });
});

describe("RepetitionGuard", () => {
  test("identical calls nudge then stop", () => {
    const guard = new RepetitionGuard();
    expect(guard.note({ tool: "read", args: "a.ts", reasoning: "inspect a" })).toBe("ok");
    expect(guard.note({ tool: "read", args: "a.ts", reasoning: "inspect a" })).toBe("nudge");
    expect(guard.note({ tool: "read", args: "a.ts", reasoning: "inspect a" })).toBe("stop");
    expect(guard.triggers).toBe(2);
  });

  test("near-identical reasoning triggers even with different args", () => {
    const guard = new RepetitionGuard();
    expect(
      guard.note({ tool: "read", args: "a.ts", reasoning: "the config is missing a key" }),
    ).toBe("ok");
    expect(
      guard.note({ tool: "grep", args: "b.ts", reasoning: "the config is missing the key" }),
    ).toBe("nudge");
  });

  test("different work stays ok", () => {
    const guard = new RepetitionGuard();
    expect(guard.note({ tool: "read", args: "a.ts", reasoning: "inspect the parser" })).toBe("ok");
    expect(guard.note({ tool: "write", args: "b.ts", reasoning: "add the new branch" })).toBe("ok");
  });
});

describe("capability and native blocks", () => {
  test("only direct Anthropic is native", () => {
    expect(detectReflectionCapability("ANTHROPIC")).toBe("native");
    expect(detectReflectionCapability("anthropic")).toBe("native");
    expect(detectReflectionCapability("CENCORI")).toBe("fallback");
    expect(detectReflectionCapability("CODEX")).toBe("fallback");
    expect(detectReflectionCapability("CLAUDE_CODE")).toBe("fallback");
    expect(detectReflectionCapability("ANTIGRAVITY")).toBe("fallback");
    expect(detectReflectionCapability("ANTHROPIC", "acp")).toBe("fallback");
  });

  test("only signed or redacted blocks are replayable", () => {
    expect(
      replayableThinking([
        { type: "thinking", thinking: "signed", signature: "sig" },
        { type: "thinking", thinking: "unsigned" },
        { type: "redacted_thinking", data: "opaque" },
        { type: "redacted_thinking", data: "" },
      ]),
    ).toEqual([
      { type: "thinking", thinking: "signed", signature: "sig" },
      { type: "redacted_thinking", data: "opaque" },
    ]);
  });

  test("a pending block is replayed only when the next request enables thinking", () => {
    expect(shouldReplayThinking(true, 2_000)).toBe(true);
    expect(shouldReplayThinking(true, undefined)).toBe(false);
    expect(shouldReplayThinking(false, 2_000)).toBe(false);
  });
});

describe("escalation and metrics", () => {
  test("broad exploration escalates only when an agent is available", () => {
    expect(
      shouldEscalateInvestigation({
        filesTouched: 6,
        exploratoryStreak: 1,
        semanticMiss: false,
        agentsAvailable: true,
        alreadyEscalated: false,
      }),
    ).toBe(true);
    expect(
      shouldEscalateInvestigation({
        filesTouched: 6,
        exploratoryStreak: 1,
        semanticMiss: false,
        agentsAvailable: false,
        alreadyEscalated: false,
      }),
    ).toBe(false);
    expect(
      shouldEscalateInvestigation({
        filesTouched: 1,
        exploratoryStreak: REFLECTION_LIMITS.exploratoryStepsThreshold,
        semanticMiss: false,
        agentsAvailable: true,
        alreadyEscalated: true,
      }),
    ).toBe(false);
  });

  test("deep decisions get more output room than the default", () => {
    expect(reflectionDecisionMaxTokens("deep")).toBeGreaterThan(
      reflectionDecisionMaxTokens("brief"),
    );
    expect(reflectionDecisionMaxTokens("deep")).toBeGreaterThanOrEqual(
      reflectionTokenCap("deep") + 2_500,
    );
    expect(reflectionTokenCap("deep")).toBe(REFLECTION_LIMITS.deepTokens);
  });

  test("instructions stay delta-oriented and bounded", () => {
    const plan = new ReflectionBudget().plan("brief");
    const text = reflectionInstruction("brief", "read the parser", plan);
    expect(text).toContain("Previous conclusion");
    expect(text).toContain("tokens");
  });

  test("the deep instruction asks for assumptions, trade-offs and risks", () => {
    const plan = new ReflectionBudget().plan("deep");
    const text = reflectionInstruction("deep", "", plan);
    expect(text).toContain("assumptions");
    expect(text).toContain("trade-offs");
    expect(text).toContain("side effects");
    expect(text).toContain(String(REFLECTION_LIMITS.deepTokens));
  });

  test("observations are evidence the model must re-evaluate, not a canned order", () => {
    const plan = new ReflectionBudget().plan("deep");
    const text = reflectionInstruction("deep", "", plan, [
      "The edit on a.ts reported completion, but the file is unchanged.",
    ]);
    expect(text).toContain("The harness checked your last action");
    expect(text).toContain("The edit on a.ts reported completion");
    expect(text).toContain("Re-evaluate");
    expect(text).toContain("authoritative");
    // The observation is not turned into a fixed imperative.
    expect(text).not.toContain("Make the actual change");
  });

  test("brief and skip reflections also carry observations", () => {
    const budget = new ReflectionBudget();
    for (const depth of ["brief", "skip"] as const) {
      const text = reflectionInstruction(depth, "", budget.plan(depth), [
        "a shell call wrote nothing",
      ]);
      expect(text).toContain("a shell call wrote nothing");
      expect(text).toContain("Re-evaluate");
    }
  });

  test("no observation block is added when the harness has no evidence", () => {
    const plan = new ReflectionBudget().plan("deep");
    expect(reflectionInstruction("deep", "", plan, [])).not.toContain("harness checked");
  });

  test("metrics line names every counter", () => {
    const line = formatReflectionMetrics({
      steps: 2,
      reasoningTokens: 10,
      skip: 1,
      brief: 1,
      deep: 0,
      guardTriggers: 0,
      forcedBrief: 0,
      totalTokens: 100,
    });
    expect(line).toContain("steps=2");
    expect(line).toContain("total_tokens=100");
  });
});
