import { describe, expect, test } from "bun:test";
import {
  MAX_VISIBLE_TABS,
  neighborAfterClose,
  orderSessionTabs,
  sessionTabWindow,
  truncateTabTitle,
} from "./session-tabs";

const session = (id: string, createdAt: number) => ({
  id,
  title: `Session ${id}`,
  createdAt,
});

const ids = <T extends { id: string }>(sessions: T[]) => sessions.map((s) => s.id);

describe("session tab ordering", () => {
  test("orders oldest first and breaks ties by id", () => {
    const ordered = orderSessionTabs([session("b", 2), session("a", 2), session("c", 1)]);

    expect(ids(ordered)).toEqual(["c", "a", "b"]);
  });

  test("does not mutate the input array", () => {
    const input = [session("b", 2), session("a", 1)];
    const before = [...input];
    orderSessionTabs(input);
    expect(input).toEqual(before);
  });
});

describe("session tab window", () => {
  test("returns every tab when the strip fits", () => {
    const ordered = orderSessionTabs(
      Array.from({ length: MAX_VISIBLE_TABS }, (_, i) => session(`s${i}`, i)),
    );
    const window = sessionTabWindow(ordered, "s2");

    expect(ids(window.visible)).toEqual(["s0", "s1", "s2", "s3", "s4"]);
    expect(window.hasLeft).toBe(false);
    expect(window.hasRight).toBe(false);
  });

  test("keeps the active tab in the middle of a long strip", () => {
    const ordered = orderSessionTabs(Array.from({ length: 10 }, (_, i) => session(`s${i}`, i)));
    const window = sessionTabWindow(ordered, "s5");

    expect(ids(window.visible)).toEqual(["s3", "s4", "s5", "s6", "s7"]);
    expect(window.hasLeft).toBe(true);
    expect(window.hasRight).toBe(true);
  });

  test("clamps the window at both ends", () => {
    const ordered = orderSessionTabs(Array.from({ length: 10 }, (_, i) => session(`s${i}`, i)));

    expect(ids(sessionTabWindow(ordered, "s0").visible)).toEqual(["s0", "s1", "s2", "s3", "s4"]);
    expect(ids(sessionTabWindow(ordered, "s9").visible)).toEqual(["s5", "s6", "s7", "s8", "s9"]);
  });

  test("shows the newest tabs when there is no active tab", () => {
    const ordered = orderSessionTabs(Array.from({ length: 8 }, (_, i) => session(`s${i}`, i)));
    const window = sessionTabWindow(ordered, null);

    expect(ids(window.visible)).toEqual(["s3", "s4", "s5", "s6", "s7"]);
    expect(window.hasLeft).toBe(true);
    expect(window.hasRight).toBe(false);
  });

  test("handles an empty strip", () => {
    expect(sessionTabWindow([], "anything")).toEqual({
      visible: [],
      hasLeft: false,
      hasRight: false,
    });
  });
});

describe("session tab close neighbour", () => {
  test("prefers the tab to the right", () => {
    expect(neighborAfterClose([session("a", 1), session("b", 2), session("c", 3)], "b")?.id).toBe(
      "c",
    );
  });

  test("falls back to the tab to the left", () => {
    expect(neighborAfterClose([session("a", 1), session("b", 2)], "b")?.id).toBe("a");
  });

  test("returns null when the closed tab was the only one", () => {
    expect(neighborAfterClose([session("a", 1)], "a")).toBeNull();
  });

  test("returns null for an unknown id", () => {
    expect(neighborAfterClose([session("a", 1)], "missing")).toBeNull();
  });
});

describe("session tab titles", () => {
  test("collapses whitespace and shortens long titles", () => {
    expect(truncateTabTitle("  fix   the\nparser  ")).toBe("fix the parser");
    expect(truncateTabTitle("a".repeat(30))).toBe(`${"a".repeat(17)}…`);
  });

  test("falls back to a placeholder for an empty title", () => {
    expect(truncateTabTitle("   ")).toBe("Untitled");
  });
});
