import { describe, expect, test } from "bun:test";
import { emptyTokenSnapshot, normalizeTokenSnapshot } from "./token-snapshot";

describe("token snapshot normalisation", () => {
  test("a missing snapshot means reset, not zeroed data", () => {
    expect(normalizeTokenSnapshot(null)).toBeNull();
    expect(normalizeTokenSnapshot(undefined)).toBeNull();
    expect(normalizeTokenSnapshot("12")).toBeNull();
    expect(normalizeTokenSnapshot([])).toBeNull();
    expect(normalizeTokenSnapshot({ unrelated: true })).toBeNull();
  });

  test("keeps the current snapshot shape", () => {
    const snapshot = {
      lastRequest: 1_200,
      lastOutput: 40,
      peakContext: 1_300,
      transcriptContext: 900,
      sessionInput: 4_000,
      sessionOutput: 120,
      requests: 3,
      lastCachedInput: 500,
      lastCachedReported: true,
      lastUsageProvider: "ANTHROPIC",
      sessionCachedInput: 1_500,
      cachedRequests: 2,
      cachedUnavailableRequests: 1,
    };

    expect(normalizeTokenSnapshot(snapshot)).toEqual(snapshot);
  });

  test("accepts legacy aliases for the latest request", () => {
    expect(normalizeTokenSnapshot({ lastInput: 700, lastOutput: 20 })).toMatchObject({
      lastRequest: 700,
      lastOutput: 20,
    });
    expect(normalizeTokenSnapshot({ context: 800 })).toMatchObject({ lastRequest: 800 });
  });

  test("clamps malformed counters to zero and floors fractions", () => {
    const snapshot = normalizeTokenSnapshot({
      lastRequest: -5,
      lastOutput: Number.NaN,
      peakContext: Number.POSITIVE_INFINITY,
      transcriptContext: 12.9,
      sessionInput: "42",
      sessionOutput: "nope",
      requests: -1,
      lastCachedReported: "true",
      lastUsageProvider: 7,
    });

    expect(snapshot).toEqual({
      ...emptyTokenSnapshot(),
      transcriptContext: 12,
      sessionInput: 42,
    });
  });

  test("emptyTokenSnapshot returns independent zeroed objects", () => {
    const first = emptyTokenSnapshot();
    first.requests = 9;

    expect(emptyTokenSnapshot().requests).toBe(0);
  });
});
