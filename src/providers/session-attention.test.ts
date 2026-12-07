import { describe, expect, test } from "bun:test";
import {
  canCreateChildSession,
  nextWaitingSessionId,
  sessionNeedsAttention,
} from "./session-attention";

const s = (p: any) => ({ title: "t", createdAt: 0, updatedAt: 0, ...p });

describe("session attention rollup", () => {
  test("parent rolls up when descendant is waiting_for_approval", () => {
    const sessions = [
      s({ id: "p", state: "running" }),
      s({ id: "c", parentId: "p", state: "waiting_for_approval", pendingApproval: { summary: "Allow rm?" } }),
    ];
    expect(sessionNeedsAttention(sessions as any, "p")).toBe(true);
    expect(sessionNeedsAttention(sessions as any, "c")).toBe(true);
  });

  test("clears when child is no longer waiting", () => {
    const sessions = [
      s({ id: "p", state: "running" }),
      s({ id: "c", parentId: "p", state: "running" }),
    ];
    expect(sessionNeedsAttention(sessions as any, "p")).toBe(false);
  });

  test("jump to next waiting across tabs/children", () => {
    const sessions = [
      s({ id: "p1" }),
      s({ id: "p2" }),
      s({ id: "c2", parentId: "p2", state: "waiting_for_approval" }),
      s({ id: "p3" }),
    ];
    expect(nextWaitingSessionId(sessions as any, ["p1", "p2", "p3"], "p1")).toBe("p2");
    expect(nextWaitingSessionId(sessions as any, ["p1", "p2", "p3"], "p2")).toBe("p2");
  });
});

describe("session fan-out depth cap", () => {
  test("allows one child level by default and blocks grandchildren", () => {
    const sessions = [s({ id: "p" }), s({ id: "c", parentId: "p" })];
    expect(canCreateChildSession(sessions as any, "p").ok).toBe(true);
    expect(canCreateChildSession(sessions as any, "c").ok).toBe(false);
  });
});

import { canCloseParentSession } from "./session-attention";

describe("parent close guard", () => {
  test("blocks closing parent when a child is running", () => {
    const sessions = [
      { id: "p", title: "p", createdAt: 0, updatedAt: 0 },
      { id: "c1", parentId: "p", title: "c1", createdAt: 0, updatedAt: 0, state: "running" as const },
    ];
    expect(canCloseParentSession(sessions, "p", ["c1"]).ok).toBe(false);
    expect(canCloseParentSession(sessions, "p", []).ok).toBe(true);
  });
});

describe("waiting clears on lifecycle transitions", () => {
  test("stopped/completed sessions do not count as waiting", () => {
    const sessions = [
      { id: "p", title: "p", createdAt: 0, updatedAt: 0 },
      { id: "c", parentId: "p", title: "c", createdAt: 0, updatedAt: 0, state: "stopped" as const },
    ];
    expect(sessionNeedsAttention(sessions as any, "p")).toBe(false);
  });

  test("answered approval (pending cleared) does not count as waiting", () => {
    const sessions = [
      { id: "p", title: "p", createdAt: 0, updatedAt: 0, state: "running" as const },
      { id: "c", parentId: "p", title: "c", createdAt: 0, updatedAt: 0, state: "running" as const },
    ];
    expect(sessionNeedsAttention(sessions as any, "p")).toBe(false);
  });
});
