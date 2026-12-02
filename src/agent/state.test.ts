import { describe, expect, test } from "bun:test";
import { DEFAULT_MAX_STEPS, HARD_MAX_STEPS, LoopState, MAX_EXTRA_STEPS } from "./state";

const make = (opts: Partial<{ maxSteps: number; onTaskBranch: boolean }> = {}) =>
  new LoopState({ maxSteps: 0, onTaskBranch: false, ...opts });

describe("LoopState", () => {
  test("uses the default step budget when the host leaves it unset", () => {
    expect(make().budget).toBe(DEFAULT_MAX_STEPS);
    expect(make({ maxSteps: -1 }).budget).toBe(DEFAULT_MAX_STEPS);
    expect(make({ maxSteps: 20 }).budget).toBe(20);
  });

  test("granted steps raise the budget but never exceed the hard cap", () => {
    const s = make();
    s.grantSteps();
    expect(s.budget).toBe(DEFAULT_MAX_STEPS + 1);
    s.grantSteps(100);
    expect(s.extraSteps).toBe(MAX_EXTRA_STEPS);
    expect(s.budget).toBe(HARD_MAX_STEPS);
  });

  test("steps remaining is inclusive of the current step", () => {
    const s = make({ maxSteps: 7 });
    expect(s.stepsRemaining(1)).toBe(7);
    expect(s.stepsRemaining(7)).toBe(1);
    expect(s.stepsRemaining(8)).toBe(0);
  });

  test("repeats are detected on the third identical call only", () => {
    const s = make();
    expect(s.isRepeat("A")).toBe(false);
    expect(s.isRepeat("A")).toBe(false);
    expect(s.isRepeat("A")).toBe(true);
    expect(s.isRepeat("B")).toBe(false);
  });

  test("a different call resets the repeat counter", () => {
    const s = make();
    s.isRepeat("A");
    s.isRepeat("A");
    s.isRepeat("B");
    expect(s.isRepeat("A")).toBe(false);
  });

  test("json failures exhaust after the retry budget", () => {
    const s = make();
    expect(s.noteJsonFailure()).toBe(false);
    expect(s.noteJsonFailure()).toBe(false);
    expect(s.noteJsonFailure()).toBe(false);
    expect(s.noteJsonFailure()).toBe(true);
    s.resetJsonFailures();
    expect(s.noteJsonFailure()).toBe(false);
  });

  test("plan nudges are spent after two attempts", () => {
    const s = make();
    expect(s.notePlanNudge()).toBe(true);
    expect(s.notePlanNudge()).toBe(true);
    expect(s.notePlanNudge()).toBe(false);
  });

  test("plan-follow nudges are bounded so a blocked plan can still end", () => {
    const s = make();
    expect(s.notePlanFollowNudge()).toBe(true);
    expect(s.notePlanFollowNudge()).toBe(true);
    expect(s.notePlanFollowNudge()).toBe(false);
  });

  test("a real tool call refreshes the plan-follow budget", () => {
    const s = make();
    s.notePlanFollowNudge();
    s.notePlanFollowNudge();
    expect(s.notePlanFollowNudge()).toBe(false);

    s.notePlanProgress();
    expect(s.notePlanFollowNudge()).toBe(true);
  });

  test("prose is bounded", () => {
    const s = make();
    s.noteProse("x".repeat(5_000));
    expect(s.lastAgentProse.length).toBe(1_000);
    s.noteProse(null);
    expect(s.lastAgentProse).toBe("");
  });
});
