import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "../server/Models";
import {
  buildSummaryMessage,
  COMPACTION_MARKER,
  CONTEXT_SUMMARIES,
  condenseContext,
  isCondensedSummary,
  planCondense,
} from "./harness-condense";

const msg = (text: string): ChatMessage => ({ role: "user", content: text });

describe("planCondense", () => {
  test("does nothing below the limits", () => {
    expect(planCondense([msg("a"), msg("b")], { maxMessages: 10, maxChars: 100 })).toBeNull();
  });

  test("uses keepChars for the verbatim tail", () => {
    const messages = [msg("a".repeat(500)), msg("b".repeat(500)), msg("c".repeat(500))];

    const tight = planCondense(messages, {
      maxMessages: 10,
      maxChars: 1_000,
      keepChars: 500,
    });
    expect(tight?.fresh).toHaveLength(2);
    expect(tight?.old).toHaveLength(2);
    // The newest message is always kept.
    expect(tight?.old).not.toContain(messages[2]);

    const roomy = planCondense(messages, {
      maxMessages: 10,
      maxChars: 1_000,
      keepChars: 1_100,
    });
    expect(roomy?.fresh).toHaveLength(1);
    expect(roomy?.old).toHaveLength(1);
  });

  test("defaults to half of maxChars when keepChars is absent", () => {
    const messages = [msg("a".repeat(500)), msg("b".repeat(500)), msg("c".repeat(500))];
    const plan = planCondense(messages, { maxMessages: 10, maxChars: 1_000 });
    expect(plan?.fresh).toHaveLength(2);
  });
});

describe("buildSummaryMessage", () => {
  test("wraps the model summary as a marked context message", async () => {
    const messages = [msg("a".repeat(500)), msg("b".repeat(500)), msg("c".repeat(500))];
    const plan = planCondense(messages, {
      maxMessages: 10,
      maxChars: 1_000,
      keepChars: 500,
    });
    if (!plan) throw new Error("expected a condensation plan");

    const summary = await buildSummaryMessage(plan, async () => "- did a thing");

    expect(summary.role).toBe("user");
    expect(summary.content).toContain("did a thing");
    expect(CONTEXT_SUMMARIES.has(summary)).toBe(true);
  });
});

describe("condenseContext", () => {
  test("replaces the older messages with one summary and keeps the newest", async () => {
    const messages = [msg("a".repeat(500)), msg("b".repeat(500)), msg("c".repeat(500))];
    const heavyMeta = new WeakMap<object, { kind: string; file: string }>();
    const executedReads = new Set<string>();
    const events: string[] = [];

    for await (const event of condenseContext({
      messages,
      limits: { maxMessages: 10, maxChars: 1_000, keepChars: 500 },
      chat: async () => "- summary",
      heavyMeta,
      executedReads,
    })) {
      events.push(event.delta);
    }

    expect(messages).toHaveLength(2);
    expect(messages[0]?.content).toContain("Condensed earlier context");
    expect(messages[1]?.content).toBe("c".repeat(500));
    expect(events.join("")).toContain("Condensing");
  });

  test("one condensation clears the breach instead of firing every step", async () => {
    const limits = { maxMessages: 10, maxChars: 1_000, keepChars: 500 };
    const messages = Array.from({ length: 8 }, (_, i) =>
      msg(`${i}`.padEnd(500, "x")),
    );
    expect(planCondense(messages, limits)).not.toBeNull();

    const heavyMeta = new WeakMap<object, { kind: string; file: string }>();
    const executedReads = new Set<string>();
    for await (const _event of condenseContext({
      messages,
      limits,
      chat: async () => "- short summary",
      heavyMeta,
      executedReads,
    })) {
      // drain
    }

    // The target is half the limit, so a single pass leaves headroom and the
    // next step does not condense again.
    expect(planCondense(messages, limits)).toBeNull();
  });

  test("emits the compaction marker and a structured summary", async () => {
    const messages = [msg("a".repeat(500)), msg("b".repeat(500)), msg("c".repeat(500))];
    const events: string[] = [];
    for await (const event of condenseContext({
      messages,
      limits: { maxMessages: 10, maxChars: 1_000, keepChars: 500 },
      chat: async () => "### Goal\\n- g",
      heavyMeta: new WeakMap(),
      executedReads: new Set<string>(),
    })) {
      events.push(event.delta);
    }
    const out = events.join("");
    expect(out).toContain(COMPACTION_MARKER);
    expect(out).toContain("### Goal");
    expect(isCondensedSummary(messages[0]!)).toBe(true);
  });
});
