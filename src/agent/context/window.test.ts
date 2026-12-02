import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "../../server/Models";
import { CONTEXT_SUMMARIES } from "../../tools/harness-condense";
import type { AgentCtx, HeavyMeta, ToolLoopState } from "../../tools/harness-core";
import { MAX_CONTEXT_CHARS, MAX_CONTEXT_MESSAGES } from "../state";
import {
  boundedHistory,
  compactHeavyContext,
  contextLimits,
  decisionWindow,
  pushVerifiedContext,
  supersedeHeavyContext,
} from "./window";

type Ctx = {
  contextMessages: ChatMessage[];
  priorMessages: ChatMessage[];
};

const ctxOf = (messages: ChatMessage[], prior: ChatMessage[] = []): AgentCtx =>
  ({ contextMessages: messages, priorMessages: prior }) as unknown as AgentCtx;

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

describe("compactHeavyContext", () => {
  test("keeps the newest heavy message and elides older ones", () => {
    const { state, metas, reads } = stateOf();
    const first: ChatMessage = { role: "user", content: "old file body" };
    const second: ChatMessage = { role: "user", content: "new file body" };
    heavy(
      first,
      { kind: "read", file: "a.ts", label: "a.ts", chars: 30_000, elided: false },
      metas,
    );
    heavy(
      second,
      { kind: "read", file: "b.ts", label: "b.ts", chars: 30_000, elided: false },
      metas,
    );
    reads.add("read:a.ts");
    reads.add("read:b.ts");

    compactHeavyContext(ctxOf([first, second]), state);

    expect(first.content).toContain("elided");
    expect(second.content).toBe("new file body");
    expect(reads.has("read:a.ts")).toBe(false);
    expect(reads.has("read:b.ts")).toBe(true);
  });

  test("leaves light messages alone", () => {
    const { state } = stateOf();
    const msg: ChatMessage = { role: "user", content: "small" };
    compactHeavyContext(ctxOf([msg]), state);
    expect(msg.content).toBe("small");
  });
});

describe("supersedeHeavyContext", () => {
  test("stubs earlier copies of the same file only", () => {
    const { state, metas } = stateOf();
    const same: ChatMessage = { role: "user", content: "old" };
    const other: ChatMessage = { role: "user", content: "other" };
    heavy(same, { kind: "verified", file: "a.ts", label: "a.ts", chars: 10, elided: false }, metas);
    heavy(
      other,
      { kind: "verified", file: "b.ts", label: "b.ts", chars: 10, elided: false },
      metas,
    );

    supersedeHeavyContext(ctxOf([same, other]), state, "a.ts");

    expect(same.content).toContain("superseded");
    expect(other.content).toBe("other");
  });
});

describe("pushVerifiedContext", () => {
  test("supersedes earlier copies and registers the new block", () => {
    const { state, metas } = stateOf();
    const old: ChatMessage = { role: "user", content: "old" };
    heavy(old, { kind: "verified", file: "a.ts", label: "a.ts", chars: 3, elided: false }, metas);
    const ctx = ctxOf([old]);

    pushVerifiedContext(ctx, state, "a.ts", "a.ts", "new body");

    expect(old.content).toContain("superseded");
    expect(ctx.contextMessages).toHaveLength(2);
    const pushed = ctx.contextMessages[1];
    expect(pushed?.content).toContain("new body");
    expect(metas.get(pushed as object)?.kind).toBe("verified");
  });
});

describe("decisionWindow", () => {
  test("keeps the whole live transcript, including earlier turns", () => {
    const long = "x".repeat(10_000);
    const prior: ChatMessage = { role: "user", content: long };
    const fresh: ChatMessage = { role: "user", content: long };
    const out = decisionWindow(ctxOf([prior, fresh], [prior]));
    expect(out).toHaveLength(2);
    expect(out[0]?.content).toBe(long);
    expect(out[1]?.content).toBe(long);
  });

  test("keeps the whole transcript above the compaction watermark", () => {
    const big = "y".repeat(8_000);
    const messages: ChatMessage[] = Array.from({ length: 12 }, () => ({
      role: "user",
      content: big,
    }));
    const ctx = ctxOf(messages);
    ctx.contextCompactAtChars = 20_000;
    const out = decisionWindow(ctx);
    // Trimming is batch compaction's job now; the window never rewrites the
    // prefix one message at a time.
    expect(out).toHaveLength(messages.length);
    expect(out).toBe(messages);
  });

  test("keeps the newest message even when it alone exceeds the budget", () => {
    const ctx = ctxOf([{ role: "user", content: "a".repeat(50_000) }]);
    ctx.contextCompactAtChars = 1_000;
    const out = decisionWindow(ctx);
    expect(out).toHaveLength(1);
    expect(out[0]?.content).toHaveLength(50_000);
  });

  test("is append-only: pushing a step never rewrites earlier messages", () => {
    const first: ChatMessage = { role: "user", content: "one" };
    const second: ChatMessage = { role: "user", content: "two" };
    const ctx = ctxOf([first]);

    expect(decisionWindow(ctx)[0]).toBe(first);
    ctx.contextMessages.push(second);

    const out = decisionWindow(ctx);
    expect(out).toBe(ctx.contextMessages);
    expect(out[0]).toBe(first);
    expect(out[1]).toBe(second);
  });

  test("keeps the condensed summary at the front of a long transcript", () => {
    const summary: ChatMessage = { role: "user", content: "earlier work, summarized" };
    CONTEXT_SUMMARIES.add(summary);
    const tail: ChatMessage = { role: "user", content: "z".repeat(5_000) };
    const ctx = ctxOf([summary, tail]);
    ctx.contextCompactAtChars = 1_000;
    const out = decisionWindow(ctx);
    expect(out[0]).toBe(summary);
    expect(out.at(-1)).toBe(tail);
  });
});

describe("boundedHistory", () => {
  test("returns the transcript unchanged below the budget", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
    ];
    const out = boundedHistory(messages, 100);
    expect(out).toEqual(messages);
    expect(out).not.toBe(messages);
  });

  test("never splits a message", () => {
    const first: ChatMessage = { role: "user", content: "a".repeat(500) };
    const second: ChatMessage = { role: "user", content: "b".repeat(500) };
    const out = boundedHistory([first, second], 700);
    expect(out).toEqual([second]);
  });

  test("always keeps the newest message", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "x".repeat(5_000) }];
    expect(boundedHistory(messages, 10)).toEqual(messages);
  });
});

describe("contextLimits", () => {
  test("uses the per-turn budget when the host provides one", () => {
    const ctx = ctxOf([]);
    ctx.contextBudgetChars = 70_000;
    expect(contextLimits(ctx)).toEqual({
      maxMessages: MAX_CONTEXT_MESSAGES,
      maxChars: 70_000,
    });
  });

  test("falls back to the fixed limits when no budget is set", () => {
    expect(contextLimits(ctxOf([]))).toEqual({
      maxMessages: MAX_CONTEXT_MESSAGES,
      maxChars: MAX_CONTEXT_CHARS,
    });
  });
});
