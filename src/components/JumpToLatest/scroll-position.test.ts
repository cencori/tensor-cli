import { describe, expect, test } from "bun:test";
import { isAtLatest, LATEST_TOLERANCE, latestScrollTop } from "./scroll-position";

describe("latestScrollTop", () => {
  test("content shorter than the viewport cannot scroll", () => {
    expect(latestScrollTop(5, 10)).toBe(0);
    expect(latestScrollTop(0, 0)).toBe(0);
  });

  test("scrolls to the last row of longer content", () => {
    expect(latestScrollTop(100, 10)).toBe(90);
  });
});

describe("isAtLatest", () => {
  test("content that fits is always at the latest row", () => {
    expect(isAtLatest(0, 5, 10)).toBe(true);
    // Some scrollbars report a negative offset when there is nothing to scroll.
    expect(isAtLatest(-5, 5, 10)).toBe(true);
  });

  test("the true bottom is at latest", () => {
    expect(isAtLatest(90, 100, 10)).toBe(true);
  });

  test("tolerates a sub-row layout drift", () => {
    expect(isAtLatest(90 - LATEST_TOLERANCE, 100, 10)).toBe(true);
  });

  test("a viewport scrolled away from the bottom is not at latest", () => {
    expect(isAtLatest(80, 100, 10)).toBe(false);
    expect(isAtLatest(0, 100, 10)).toBe(false);
  });

  test("a custom tolerance widens the window", () => {
    expect(isAtLatest(85, 100, 10, 5)).toBe(true);
    expect(isAtLatest(85, 100, 10, 4)).toBe(false);
  });
});
