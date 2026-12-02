import { afterAll, describe, expect, test } from "bun:test";
import { createOrchestrator } from "./harness-orchestrator";
import { emptyTokenSnapshot } from "./token-snapshot";

// A fresh instance keeps these fixtures out of the process-wide orchestrator
// other test files import.
const orchestrator = createOrchestrator();
const original = orchestrator.getTokenSnapshot();
afterAll(() => orchestrator.restoreTokenSnapshot(original));

const snapshot = {
  lastRequest: 2_400,
  lastOutput: 90,
  peakContext: 2_600,
  transcriptContext: 2_100,
  sessionInput: 12_000,
  sessionOutput: 480,
  requests: 7,
  lastCachedInput: 1_800,
  lastCachedReported: true,
  lastUsageProvider: "ANTHROPIC",
  sessionCachedInput: 6_000,
  cachedRequests: 4,
  cachedUnavailableRequests: 3,
};

describe("orchestrator token snapshot", () => {
  test("round-trips a saved session's counters", () => {
    orchestrator.restoreTokenSnapshot(snapshot);

    expect(orchestrator.getTokenSnapshot()).toEqual(snapshot);
    expect(orchestrator.getEstimatedTokens()).toMatchObject({
      context: 2_400,
      lastCall: 2_490,
      peakContext: 2_600,
      transcriptContext: 2_100,
      sessionInput: 12_000,
      sessionOutput: 480,
      requests: 7,
      lastCachedInput: 1_800,
      lastCachedReported: true,
      sessionCachedInput: 6_000,
      cachedRequests: 4,
      cachedUnavailableRequests: 3,
    });
  });

  test("a missing snapshot resets instead of inheriting the previous session", () => {
    orchestrator.restoreTokenSnapshot(snapshot);
    orchestrator.restoreTokenSnapshot(null);

    expect(orchestrator.getTokenSnapshot()).toEqual(emptyTokenSnapshot());
  });

  test("the returned snapshot is a copy", () => {
    orchestrator.restoreTokenSnapshot(snapshot);
    const copy = orchestrator.getTokenSnapshot();
    copy.requests = 99;

    expect(orchestrator.getTokenSnapshot().requests).toBe(7);
  });
});
