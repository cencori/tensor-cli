import { describe, expect, test } from "bun:test";
import { clampIndex, scrollTopForIndex } from "./scroll-window";

describe("scrollTopForIndex", () => {
  test("leaves the window alone while the row is visible", () => {
    expect(scrollTopForIndex(0, 0, 5)).toBeNull();
    expect(scrollTopForIndex(0, 4, 5)).toBeNull();
    expect(scrollTopForIndex(10, 12, 5)).toBeNull();
  });

  test("scrolls down just enough to keep the row at the bottom", () => {
    expect(scrollTopForIndex(0, 5, 5)).toBe(1);
    expect(scrollTopForIndex(1, 6, 5)).toBe(2);
    expect(scrollTopForIndex(10, 15, 5)).toBe(11);
  });

  test("scrolls up to put the row at the top", () => {
    expect(scrollTopForIndex(5, 0, 5)).toBe(0);
    expect(scrollTopForIndex(11, 9, 5)).toBe(9);
  });

  test("does nothing before the scrollbox has a viewport", () => {
    expect(scrollTopForIndex(0, 3, 0)).toBeNull();
  });
});

describe("clampIndex", () => {
  test("keeps a shrinking list's selection in range", () => {
    expect(clampIndex(9, 3)).toBe(2);
    expect(clampIndex(2, 3)).toBe(2);
  });

  test("an empty list selects row zero", () => {
    expect(clampIndex(4, 0)).toBe(0);
  });
});
