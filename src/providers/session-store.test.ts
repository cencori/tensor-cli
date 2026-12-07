import { describe, expect, test } from "bun:test";
import {
  capStoredMessages,
  capStoredSessions,
  fallbackSessionTitle,
  MAX_STORED_MESSAGES,
  MAX_STORED_SESSIONS,
  normalizeStoredMessage,
  normalizeStoredSession,
  normalizeStoredSessions,
} from "./session-store";

const session = (id: string, createdAt: number, updatedAt = createdAt) => ({
  id,
  createdAt,
  updatedAt,
});

describe("session-store cap", () => {
  test("keeps a store at or below the cap untouched", () => {
    const sessions = Array.from({ length: MAX_STORED_SESSIONS }, (_, i) => session(`s${i}`, i + 1));
    expect(capStoredSessions(sessions)).toBe(sessions);
  });

  test("a new session evicts the oldest one", () => {
    const sessions = Array.from({ length: MAX_STORED_SESSIONS }, (_, i) => session(`s${i}`, i + 1));
    const next = capStoredSessions([session("new", 999), ...sessions]);

    expect(next).toHaveLength(MAX_STORED_SESSIONS);
    expect(next.some((s) => s.id === "s0")).toBe(false);
    expect(next[0]?.id).toBe("new");
    expect(next[1]?.id).toBe("s1");
  });

  test("trims an overfull store down to the cap, oldest first", () => {
    const sessions = Array.from({ length: MAX_STORED_SESSIONS + 5 }, (_, i) =>
      session(`s${i}`, i + 1),
    );
    const next = capStoredSessions(sessions);

    expect(next).toHaveLength(MAX_STORED_SESSIONS);
    expect(next.map((s) => s.id)).toEqual(
      Array.from({ length: MAX_STORED_SESSIONS }, (_, i) => `s${i + 5}`),
    );
  });

  test("legacy entries without createdAt fall back to updatedAt", () => {
    const sessions = [
      session("legacy", 0, 2),
      session("newer", 0, 3),
      ...Array.from({ length: MAX_STORED_SESSIONS - 1 }, (_, i) => session(`s${i}`, i + 10)),
    ];
    const next = capStoredSessions(sessions);

    expect(next.some((s) => s.id === "legacy")).toBe(false);
    expect(next.some((s) => s.id === "newer")).toBe(true);
  });

  test("does not mutate the input array", () => {
    const sessions = Array.from({ length: MAX_STORED_SESSIONS + 1 }, (_, i) =>
      session(`s${i}`, i + 1),
    );
    const before = [...sessions];
    capStoredSessions(sessions);
    expect(sessions).toEqual(before);
  });
});

describe("stored message normalisation", () => {
  test("keeps a current message unchanged", () => {
    expect(
      normalizeStoredMessage({ id: 3, type: "user", msg: "hello", model: "m", attachments: [] }),
    ).toEqual({ id: 3, type: "user", msg: "hello", model: "m", attachments: [] });
  });

  test("accepts a plain string as message text", () => {
    expect(normalizeStoredMessage("hello", 4)).toEqual({ id: 5, msg: "hello" });
  });

  test("maps legacy role/content messages onto type/msg", () => {
    expect(normalizeStoredMessage({ role: "human", content: "question" })).toEqual({
      id: 1,
      type: "user",
      msg: "question",
    });
    expect(normalizeStoredMessage({ role: "assistant", content: "answer" })).toEqual({
      id: 1,
      type: "bot",
      msg: "answer",
    });
    expect(normalizeStoredMessage({ role: "system", content: "note" })).toEqual({
      id: 1,
      type: "notice",
      msg: "note",
    });
  });

  test("joins OpenAI-style content blocks", () => {
    expect(
      normalizeStoredMessage({
        id: 2,
        role: "assistant",
        content: [
          { type: "text", text: "first" },
          { type: "text", text: "second" },
        ],
      }),
    ).toEqual({ id: 2, type: "bot", msg: "first\nsecond" });
  });

  test("repairs a missing or string id", () => {
    expect(normalizeStoredMessage({ role: "user", content: "x" }, 7)?.id).toBe(8);
    expect(normalizeStoredMessage({ id: "9", role: "user", content: "x" })?.id).toBe(9);
    expect(normalizeStoredMessage({ id: 0, role: "user", content: "x" })?.id).toBe(0);
  });

  test("drops only messages with no readable text", () => {
    expect(normalizeStoredMessage({ id: 1 })).toBeNull();
    expect(normalizeStoredMessage(null)).toBeNull();
    expect(normalizeStoredMessage(42)).toBeNull();
  });
});

describe("stored session normalisation", () => {
  test("keeps the current array format", () => {
    const sessions = normalizeStoredSessions([
      {
        id: "a",
        title: "Current",
        createdAt: 10,
        updatedAt: 20,
        messages: [{ id: 1, type: "user", msg: "hi" }],
      },
    ]);

    expect(sessions).toEqual([
      {
        id: "a",
        title: "Current",
        createdAt: 10,
        updatedAt: 20,
        messages: [{ id: 1, type: "user", msg: "hi" }],
      },
    ]);
  });

  test("keeps sessions whose id was saved as a number", () => {
    const sessions = normalizeStoredSessions([
      { id: 42, title: "Old", createdAt: 1, updatedAt: 2, messages: [] },
    ]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe("42");
  });

  test("keeps a session with no id and derives a stable legacy id", () => {
    const raw = {
      title: "",
      createdAt: 100,
      updatedAt: 200,
      messages: [{ role: "user", content: "fix the parser" }],
    };
    const first = normalizeStoredSession(raw, 0);
    const second = normalizeStoredSession(raw, 0);

    expect(first?.id).toBe("legacy-100-200-0");
    expect(second?.id).toBe(first?.id);
    expect(first?.title).toBe("fix the parser");
  });

  test("normalises legacy history and role/content messages", () => {
    const session = normalizeStoredSession({
      sessionId: "old-1",
      created_at: "100",
      updated_at: "200",
      history: [
        { role: "human", content: "hello" },
        { role: "assistant", content: "hi" },
      ],
    });

    expect(session?.id).toBe("old-1");
    expect(session?.createdAt).toBe(100);
    expect(session?.updatedAt).toBe(200);
    expect(session?.messages).toEqual([
      { id: 1, type: "user", msg: "hello" },
      { id: 2, type: "bot", msg: "hi" },
    ]);
  });

  test("renumbers duplicate message ids so React keys stay unique", () => {
    const session = normalizeStoredSession({
      id: "a",
      messages: [
        { id: 0, msg: "one" },
        { id: 0, msg: "two" },
        { id: 1, msg: "three" },
      ],
    });

    expect(session?.messages.map((message) => message.id)).toEqual([0, 1, 2]);
  });

  test("keeps a session with unreadable messages but no title", () => {
    const session = normalizeStoredSession({ id: "a", messages: [{ id: 1 }, null] });
    expect(session?.messages).toEqual([]);
    expect(session?.title).toBe("Untitled session");
  });

  test("drops a record with no id, title or messages", () => {
    expect(normalizeStoredSession({})).toBeNull();
    expect(normalizeStoredSession(null)).toBeNull();
  });

  test("keeps a session's token snapshot so context survives a resume", () => {
    const session = normalizeStoredSession({
      id: "a",
      title: "Work",
      createdAt: 1,
      updatedAt: 2,
      messages: [],
      tokenSnapshot: {
        lastRequest: 2_000,
        lastOutput: 50,
        peakContext: 2_050,
        transcriptContext: 1_800,
        sessionInput: 9_000,
        sessionOutput: 300,
        requests: 5,
        lastCachedInput: 1_000,
        lastCachedReported: true,
        lastUsageProvider: "OPENAI",
        sessionCachedInput: 4_000,
        cachedRequests: 3,
        cachedUnavailableRequests: 2,
      },
    });

    expect(session?.tokenSnapshot).toEqual({
      lastRequest: 2_000,
      lastOutput: 50,
      peakContext: 2_050,
      transcriptContext: 1_800,
      sessionInput: 9_000,
      sessionOutput: 300,
      requests: 5,
      lastCachedInput: 1_000,
      lastCachedReported: true,
      lastUsageProvider: "OPENAI",
      sessionCachedInput: 4_000,
      cachedRequests: 3,
      cachedUnavailableRequests: 2,
    });
  });

  test("a legacy session without counters has no token snapshot", () => {
    const session = normalizeStoredSession({ id: "old", messages: [] });
    expect(session?.tokenSnapshot).toBeUndefined();
  });

  test("keeps the plan/build mode captured with a session", () => {
    expect(normalizeStoredSession({ id: "a", messages: [], mode: "build" })?.mode).toBe("build");
    expect(normalizeStoredSession({ id: "a", messages: [], mode: "PLAN" })?.mode).toBe("plan");
    expect(normalizeStoredSession({ id: "a", messages: [], agentMode: "build" })?.mode).toBe(
      "build",
    );
    expect(normalizeStoredSession({ id: "a", messages: [] })?.mode).toBeUndefined();
    expect(
      normalizeStoredSession({ id: "a", messages: [], mode: "sideways" })?.mode,
    ).toBeUndefined();
  });

  test("accepts a { sessions: [...] } wrapper", () => {
    const sessions = normalizeStoredSessions({
      version: 1,
      sessions: [{ id: "a", title: "Wrapped", messages: [] }],
    });

    expect(sessions.map((entry) => entry.id)).toEqual(["a"]);
  });

  test("accepts a map keyed by session id", () => {
    const sessions = normalizeStoredSessions({
      a: { title: "First", messages: [{ role: "user", content: "one" }] },
      b: { title: "Second", messages: [] },
    });

    expect(sessions.map((entry) => entry.id).sort()).toEqual(["a", "b"]);
    expect(sessions.find((entry) => entry.id === "a")?.messages[0]?.msg).toBe("one");
  });

  test("accepts a single legacy session object", () => {
    const sessions = normalizeStoredSessions({
      id: "only",
      title: "Only",
      messages: [{ id: 1, msg: "hello" }],
    });

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe("only");
  });

  test("returns nothing for a non-session payload", () => {
    expect(normalizeStoredSessions(null)).toEqual([]);
    expect(normalizeStoredSessions("nope")).toEqual([]);
    expect(normalizeStoredSessions(42)).toEqual([]);
    expect(normalizeStoredSessions({ version: 1 })).toEqual([]);
  });

  test("keeps the newest copy when ids collide", () => {
    const sessions = normalizeStoredSessions([
      { id: "a", title: "Old", updatedAt: 10, messages: [] },
      { id: "a", title: "New", updatedAt: 20, messages: [] },
    ]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.title).toBe("New");
  });

  test("caps stored messages to the newest entries", () => {
    const messages = Array.from({ length: MAX_STORED_MESSAGES + 5 }, (_, i) => ({
      id: i + 1,
      type: "user",
      msg: `m${i}`,
    }));
    const session = normalizeStoredSession({ id: "a", messages });

    expect(session?.messages).toHaveLength(MAX_STORED_MESSAGES);
    expect(session?.messages[0]?.msg).toBe("m5");
  });

  test("keeps attachments on the first message", () => {
    const session = normalizeStoredSession({
      id: "a",
      messages: [
        {
          id: 1,
          msg: "see file",
          attachments: [{ id: "a1", name: "f", path: "/f", kind: "file" }],
        },
      ],
    });

    expect(session?.messages[0]?.attachments).toEqual([
      { id: "a1", name: "f", path: "/f", kind: "file" },
    ]);
  });
});

describe("stored message cap and title fallback", () => {
  test("capStoredMessages keeps the newest entries", () => {
    const messages = Array.from({ length: MAX_STORED_MESSAGES + 2 }, (_, i) => i);
    expect(capStoredMessages(messages)).toEqual(
      Array.from({ length: MAX_STORED_MESSAGES }, (_, i) => i + 2),
    );
  });

  test("fallbackSessionTitle uses the first user message", () => {
    expect(
      fallbackSessionTitle([
        { id: 1, type: "bot", msg: "ignored" },
        { id: 2, type: "user", msg: "  fix   the parser  " },
      ]),
    ).toBe("fix the parser");
  });

  test("fallbackSessionTitle uses the supplied default when there is no user message", () => {
    expect(fallbackSessionTitle([{ id: 1, type: "bot", msg: "hi" }])).toBe("Untitled session");
    expect(fallbackSessionTitle([], "New session")).toBe("New session");
  });
});

describe("compaction metadata normalization", () => {
  test("preserves optional compaction metadata", () => {
    const session = normalizeStoredSession({
      id: "c1",
      messages: [{ id: 1, type: "bot", msg: "**Context compacted**\n\n### Goal\n- g" }],
      compaction: { at: 123, summaryMessageId: 1, keptRecentVisible: 2 },
    });
    expect(session?.compaction).toEqual({ at: 123, summaryMessageId: 1, keptRecentVisible: 2 });
  });

  test("drops invalid compaction metadata", () => {
    const session = normalizeStoredSession({
      id: "c2",
      messages: [{ id: 1, type: "user", msg: "hi" }],
      compaction: { at: "nope" },
    });
    expect(session?.compaction).toBeUndefined();
  });
});

describe("fan-out session fields", () => {
  test("normalizes and preserves child/worktree/pending approval/sidebar fields", () => {
    const session = normalizeStoredSession({
      id: "child1",
      parentId: "parent1",
      title: "child",
      state: "waiting_for_approval",
      pendingApproval: { summary: "Allow command?" },
      worktree: { path: "/tmp/wt", branch: "tensor/child1" },
      sidebarOpen: false,
      messages: [{ id: 1, type: "user", msg: "hi" }],
      updatedAt: 10,
      createdAt: 1,
    });
    expect(session?.parentId).toBe("parent1");
    expect(session?.state).toBe("waiting_for_approval");
    expect(session?.pendingApproval?.summary).toBe("Allow command?");
    expect(session?.worktree).toEqual({ path: "/tmp/wt", branch: "tensor/child1" });
    expect(session?.sidebarOpen).toBe(false);
  });
});
