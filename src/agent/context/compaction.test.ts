import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "../../server/Models";
import type { AgentCtx, HeavyMeta, ToolLoopState } from "../../tools/harness-core";
import { contextBudget } from "./budget";
import { compactHeavyContext, contextLimits, decisionWindow } from "./window";

type CtxOverrides = {
  contextMessages?: ChatMessage[];
  contextBudgetChars?: number;
  contextCompactAtChars?: number;
  contextPruneAtChars?: number;
  contextPruneKeepChars?: number;
};

const ctxWith = (overrides: CtxOverrides = {}): AgentCtx =>
  ({
    contextMessages: [],
    priorMessages: [],
    ...overrides,
  }) as unknown as AgentCtx;

const stateOf = (): {
  state: ToolLoopState;
  metas: WeakMap<object, HeavyMeta>;
  reads: Set<string>;
} => {
  const metas = new WeakMap<object, HeavyMeta>();
  const reads = new Set<string>();
  return {
    metas,
    reads,
    state: {
      executedReads: reads,
      writeCountByFile: new Map(),
      searchBudget: {} as ToolLoopState["searchBudget"],
      heavyMeta: metas,
      mutationCount: 0,
      bgSatisfied: new Set(),
    } as ToolLoopState,
  };
};

const heavy = (msg: ChatMessage, meta: HeavyMeta, metas: WeakMap<object, HeavyMeta>) =>
  metas.set(msg, meta);

const readMeta = (file: string, chars: number): HeavyMeta => ({
  kind: "read",
  file,
  label: file,
  chars,
  elided: false,
});

describe("contextBudget watermarks", () => {
  test("follows a 200k window without a fixed ceiling", () => {
    const budget = contextBudget(200_000);
    expect(budget.budgetTokens).toBe(200_000);
    expect(budget.compactAtTokens).toBe(160_000);
    expect(budget.pruneAtTokens).toBe(140_000);
    expect(budget.pruneKeepTokens).toBe(100_000);
    expect(budget.keepTokens).toBe(30_000);
  });

  test("follows a 1M window", () => {
    const budget = contextBudget(1_000_000);
    expect(budget.budgetTokens).toBe(1_000_000);
    expect(budget.compactAtTokens).toBe(800_000);
    expect(budget.pruneAtTokens).toBe(700_000);
    expect(budget.pruneKeepTokens).toBe(500_000);
    expect(budget.keepTokens).toBe(150_000);
  });

  test("honours a window above the old 1M ceiling", () => {
    expect(contextBudget(2_000_000).budgetTokens).toBe(2_000_000);
  });

  test("floors tiny windows and keeps a useful tail", () => {
    const budget = contextBudget(32_000);
    expect(budget.compactAtTokens).toBe(25_600);
    expect(budget.pruneAtTokens).toBe(22_400);
    expect(budget.pruneKeepTokens).toBe(16_000);
    expect(budget.keepTokens).toBe(4_800);
  });

  test("falls back to the conservative default for an unknown window", () => {
    expect(contextBudget(null).budgetTokens).toBe(100_000);
    expect(contextBudget(null).compactAtTokens).toBe(80_000);
  });

  test("an explicit maxTokens still caps when a caller asks for it", () => {
    expect(contextBudget(2_000_000, { maxTokens: 1_000_000 }).budgetTokens).toBe(1_000_000);
  });
});

describe("contextLimits scaling", () => {
  test("uses the compaction watermark and scales the message cap", () => {
    const ctx = ctxWith({ contextBudgetChars: 700_000, contextCompactAtChars: 560_000 });
    expect(contextLimits(ctx)).toEqual({
      maxMessages: 140,
      maxChars: 560_000,
    });
  });

  test("keeps the message floor for small budgets", () => {
    const ctx = ctxWith({ contextBudgetChars: 70_000 });
    expect(contextLimits(ctx).maxMessages).toBe(120);
  });
});

describe("decisionWindow full history", () => {
  test("sends every message below the compaction watermark", () => {
    const messages: ChatMessage[] = Array.from({ length: 30 }, (_, i) => ({
      role: "user",
      content: `message ${i}`,
    }));
    const ctx = ctxWith({
      contextMessages: messages,
      contextBudgetChars: 700_000,
      contextCompactAtChars: 560_000,
    });
    expect(decisionWindow(ctx)).toEqual(messages);
  });

  test("does not trim one message at a time; batch compaction owns the cut", () => {
    const big = "z".repeat(10_000);
    const messages: ChatMessage[] = Array.from({ length: 10 }, () => ({
      role: "user",
      content: big,
    }));
    // Even far above the watermark the window is the live transcript. Dropping
    // the oldest message here would move the prefix on every step.
    const tight = ctxWith({ contextMessages: messages, contextCompactAtChars: 25_000 });
    expect(decisionWindow(tight)).toHaveLength(10);
    expect(decisionWindow(tight)).toBe(messages);

    expect(
      decisionWindow(ctxWith({ contextMessages: messages, contextCompactAtChars: 100_000 })),
    ).toHaveLength(10);
  });
});

describe("compactHeavyContext watermark", () => {
  test("does nothing below the prune trigger", () => {
    const { state, metas } = stateOf();
    const first: ChatMessage = { role: "user", content: "a".repeat(3_000) };
    const second: ChatMessage = { role: "user", content: "b".repeat(3_000) };
    heavy(first, readMeta("a.ts", 3_000), metas);
    heavy(second, readMeta("b.ts", 3_000), metas);
    const ctx = ctxWith({ contextMessages: [first, second], contextPruneAtChars: 100_000 });

    compactHeavyContext(ctx, state);

    expect(first.content).toBe("a".repeat(3_000));
    expect(second.content).toBe("b".repeat(3_000));
  });

  test("elides older reads above the trigger and keeps the newest verbatim", () => {
    const { state, metas } = stateOf();
    const first: ChatMessage = { role: "user", content: "a".repeat(3_000) };
    const second: ChatMessage = { role: "user", content: "b".repeat(3_000) };
    heavy(first, readMeta("a.ts", 3_000), metas);
    heavy(second, readMeta("b.ts", 3_000), metas);
    const ctx = ctxWith({
      contextMessages: [first, second],
      contextPruneAtChars: 1,
      contextPruneKeepChars: 3_500,
    });

    compactHeavyContext(ctx, state);

    expect(first.content).toContain("elided");
    expect(second.content).toBe("b".repeat(3_000));
  });

  test("pruneKeepChars controls how much of the working set survives", () => {
    const make = () => {
      const { state, metas } = stateOf();
      const messages: ChatMessage[] = [1, 2, 3].map((n) => ({
        role: "user",
        content: `${n}`.repeat(3_000),
      }));
      messages.forEach((m, i) => {
        heavy(m, readMeta(`f${i}.ts`, 3_000), metas);
      });
      return { state, messages };
    };

    const tight = make();
    compactHeavyContext(
      ctxWith({
        contextMessages: tight.messages,
        contextPruneAtChars: 1,
        contextPruneKeepChars: 3_500,
      }),
      tight.state,
    );
    expect(tight.messages.filter((m) => !String(m.content).includes("elided"))).toHaveLength(1);

    const roomy = make();
    compactHeavyContext(
      ctxWith({
        contextMessages: roomy.messages,
        contextPruneAtChars: 1,
        contextPruneKeepChars: 7_000,
      }),
      roomy.state,
    );
    expect(roomy.messages.filter((m) => !String(m.content).includes("elided"))).toHaveLength(2);
  });
});
