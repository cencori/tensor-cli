import { describe, expect, test } from "bun:test";
import {
  appendGuardrail,
  applyIteration,
  DEFAULT_RALPH_CONFIG,
  harnessAcceptsTask,
  initialRalphState,
  markTaskDone,
  parsePlan,
  pickNextTask,
  type RalphHost,
  type RalphIterationResult,
  type RalphTask,
  ralphSafetyError,
  runRalphLoop,
} from "./ralph";

const tasks = (done = false): RalphTask[] => [
  { id: 1, text: "first task", done },
  { id: 2, text: "second task", done },
];

const host = (over: Partial<RalphHost> = {}): RalphHost => ({
  readTasks: async () => tasks(),
  gatesPassing: async () => true,
  runIteration: async () => ({
    taskId: 1,
    ok: true,
    crashed: false,
    madeProgress: false,
  }),
  ...over,
});

describe("ralph plan files", () => {
  test("parses checklists and picks the first unfinished task", () => {
    const plan = parsePlan("# Plan\n\n- [x] one\n- [ ] two\n* [ ] three\nnot a task");
    expect(plan).toEqual([
      { id: 1, text: "one", done: true },
      { id: 2, text: "two", done: false },
      { id: 3, text: "three", done: false },
    ]);
    expect(pickNextTask(plan)?.text).toBe("two");
  });

  test("marks exactly one task done", () => {
    const plan = "- [ ] one\n- [ ] two\n";
    expect(markTaskDone(plan, 2)).toBe("- [ ] one\n- [x] two\n");
  });

  test("guardrails are appended once", () => {
    const once = appendGuardrail("# Guardrails\n", "Do not retry the same fix.");
    expect(appendGuardrail(once, "Do not retry the same fix.")).toBe(once);
    expect(once).toContain("Do not retry the same fix.");
  });
});

describe("ralph state machine", () => {
  test("stops on max iterations", async () => {
    const outcome = await runRalphLoop(
      { ...DEFAULT_RALPH_CONFIG, maxIterations: 3, noProgressLimit: 99 },
      host(),
    );
    expect(outcome.reason).toBe("max-iterations");
    expect(outcome.state.iterations).toBe(3);
    expect(outcome.iterations).toHaveLength(3);
  });

  test("stops when no task makes progress for N iterations", async () => {
    const outcome = await runRalphLoop(
      { ...DEFAULT_RALPH_CONFIG, maxIterations: 99, noProgressLimit: 2 },
      host(),
    );
    expect(outcome.reason).toBe("no-progress");
    expect(outcome.state.iterations).toBe(2);
  });

  test("stops when all tasks are done and gates pass", async () => {
    const outcome = await runRalphLoop(
      { ...DEFAULT_RALPH_CONFIG, maxIterations: 99 },
      host({ readTasks: async () => tasks(true) }),
    );
    expect(outcome.reason).toBe("all-tasks-done");
    expect(outcome.iterations).toHaveLength(0);
  });

  test("stops on the token budget and reports it", async () => {
    const outcome = await runRalphLoop(
      { ...DEFAULT_RALPH_CONFIG, maxIterations: 99, tokenBudget: 100 },
      host({
        runIteration: async () => ({
          taskId: 1,
          ok: true,
          crashed: false,
          madeProgress: false,
          tokens: 100,
        }),
      }),
    );
    expect(outcome.reason).toBe("token-budget");
  });

  test("stops after consecutive crashes", async () => {
    const outcome = await runRalphLoop(
      { ...DEFAULT_RALPH_CONFIG, maxIterations: 99, consecutiveCrashLimit: 2 },
      host({
        runIteration: async () => ({
          taskId: 1,
          ok: false,
          crashed: true,
          madeProgress: false,
        }),
      }),
    );
    expect(outcome.reason).toBe("consecutive-crashes");
    expect(outcome.state.consecutiveCrashes).toBe(2);
  });

  test("the same failure twice appends a guardrail", () => {
    const config = { ...DEFAULT_RALPH_CONFIG };
    const first = applyIteration(
      initialRalphState(),
      {
        taskId: 1,
        ok: false,
        crashed: false,
        madeProgress: false,
        failureSignature: "tests:expected 2 received 1",
      },
      config,
      false,
    );
    expect(first.guardrail).toBeNull();
    const second = applyIteration(
      first.state,
      {
        taskId: 1,
        ok: false,
        crashed: false,
        madeProgress: false,
        failureSignature: "tests:expected 2 received 1",
      },
      config,
      false,
    );
    expect(second.guardrail).toContain("failed the same way twice");
  });
});

describe("ralph completion and safety", () => {
  test("a DONE marker does not override failing harness checks", () => {
    expect(
      harnessAcceptsTask({ planMarkedDone: true, checksPass: false, doneMarker: true }),
    ).toEqual({
      accepted: false,
      reason: "the harness checks failed; the DONE marker is advisory only",
    });
    expect(
      harnessAcceptsTask({ planMarkedDone: true, checksPass: true, doneMarker: true }).accepted,
    ).toBe(true);
    expect(
      harnessAcceptsTask({ planMarkedDone: false, checksPass: true, doneMarker: true }).accepted,
    ).toBe(false);
  });

  test("refuses to run directly on main", () => {
    expect(ralphSafetyError({ branch: "main", isWorktree: false })).toContain("worktree");
    expect(ralphSafetyError({ branch: "main", isWorktree: true })).toBeNull();
    expect(ralphSafetyError({ branch: "feature/x", isWorktree: false })).toBeNull();
  });

  test("a fake host can complete a task and stop", async () => {
    let done = false;
    const outcome = await runRalphLoop(
      { ...DEFAULT_RALPH_CONFIG, maxIterations: 5 },
      host({
        readTasks: async () => [{ id: 1, text: "one", done }],
        runIteration: async (): Promise<RalphIterationResult> => {
          done = true;
          return { taskId: 1, ok: true, crashed: false, madeProgress: true };
        },
      }),
    );
    expect(outcome.reason).toBe("all-tasks-done");
    expect(outcome.state.iterations).toBe(1);
  });
});
