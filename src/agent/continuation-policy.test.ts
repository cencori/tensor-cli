import { describe, expect, test } from "bun:test";
import { continuationJevEnabled } from "./continuation-policy";

describe("continuationJevEnabled", () => {
  test("is off by default so a finished answer ends the turn", () => {
    expect(continuationJevEnabled(undefined)).toBe(false);
    expect(continuationJevEnabled("")).toBe(false);
    expect(continuationJevEnabled("0")).toBe(false);
    expect(continuationJevEnabled("false")).toBe(false);
  });

  test("is opt-in through BASECODE_CONTINUATION_JEV", () => {
    for (const value of ["1", "true", "TRUE", "on", "yes", " yes "]) {
      expect(continuationJevEnabled(value)).toBe(true);
    }
  });
});
