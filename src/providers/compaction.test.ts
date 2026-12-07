import { describe, expect, test } from "bun:test";
import { COMPACTION_MARKER } from "../tools/harness-condense";
import {
  applyCompactionToTranscript,
  markMessagesExcludedBeforeCompaction,
} from "./compaction";

describe("compaction transcript helpers", () => {
  test("applyCompactionToTranscript excludes old messages and appends summary", () => {
    const messages = [
      { id: 1, type: "user" as const, msg: "u1" },
      { id: 2, type: "bot" as const, msg: "b1" },
      { id: 3, type: "user" as const, msg: "u2" },
      { id: 4, type: "bot" as const, msg: "b2" },
    ];
    const result = applyCompactionToTranscript({
      messages,
      summaryText: "### Goal\n- done",
      keepRecentVisible: 2,
      id: 99,
    });
    expect(result.messages).toHaveLength(5);
    expect(result.messages[0]?.excludeFromContext).toBe(true);
    expect(result.messages[1]?.excludeFromContext).toBe(true);
    expect(result.messages[2]?.excludeFromContext).toBeUndefined();
    expect(result.messages[4]?.msg).toContain(COMPACTION_MARKER);
  });

  test("markMessagesExcludedBeforeCompaction marks only messages before marker", () => {
    const messages = [
      { id: 1, type: "user" as const, msg: "u1" },
      { id: 2, type: "bot" as const, msg: `${COMPACTION_MARKER}\n\n### Goal` },
      { id: 3, type: "user" as const, msg: "u2" },
    ];
    const next = markMessagesExcludedBeforeCompaction(messages);
    expect(next[0]?.excludeFromContext).toBe(true);
    expect(next[1]?.excludeFromContext).toBeUndefined();
    expect(next[2]?.excludeFromContext).toBeUndefined();
  });
});
