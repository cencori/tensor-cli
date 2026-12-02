/**
 * Ralph loop runner.
 *
 * An outer loop over fresh sessions. State lives only in files — the plan
 * checklist, the progress log, the guardrails file and git history — never in
 * the model's context. Each iteration picks ONE unfinished task, runs the full
 * completion/critic flow, commits, updates the files and exits.
 *
 * Completion is decided by the harness gates, never by a marker the agent
 * prints. The read ledger is reset per iteration because the context is fresh.
 */

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DEBUG_TRACE } from "../../tools/harness-core";

export type RalphTask = {
  /** Stable 1-based index in the plan file. */
  id: number;
  text: string;
  done: boolean;
};

export type RalphConfig = {
  maxIterations: number;
  /** Stop after this many iterations without a newly completed task. */
  noProgressLimit: number;
  /** Stop after this many consecutive crashed iterations. */
  consecutiveCrashLimit: number;
  tokenBudget?: number;
  costBudgetUsd?: number;
};

export const DEFAULT_RALPH_CONFIG: RalphConfig = {
  maxIterations: 10,
  noProgressLimit: 3,
  consecutiveCrashLimit: 3,
};

export type RalphIterationResult = {
  taskId: number | null;
  ok: boolean;
  crashed: boolean;
  /** True only when the harness accepted the task (plan updated + checks pass). */
  madeProgress: boolean;
  /** Identity of the check failure, when one occurred. */
  failureSignature?: string | null;
  tokens?: number;
  costUsd?: number;
  note?: string;
};

export type RalphStopReason =
  | "all-tasks-done"
  | "max-iterations"
  | "no-progress"
  | "token-budget"
  | "cost-budget"
  | "consecutive-crashes";

export type RalphState = {
  iterations: number;
  noProgress: number;
  consecutiveCrashes: number;
  totalTokens: number;
  totalCostUsd: number;
  lastFailureSignature: string | null;
};

export const initialRalphState = (): RalphState => ({
  iterations: 0,
  noProgress: 0,
  consecutiveCrashes: 0,
  totalTokens: 0,
  totalCostUsd: 0,
  lastFailureSignature: null,
});

export type RalphStep = {
  state: RalphState;
  stop: RalphStopReason | null;
  /** A standing rule to append when the same check failed twice in a row. */
  guardrail: string | null;
};

/** Apply one iteration's outcome to the loop state and decide whether to stop. */
export function applyIteration(
  previous: RalphState,
  result: RalphIterationResult,
  config: RalphConfig,
  allTasksDone: boolean,
): RalphStep {
  const state: RalphState = {
    iterations: previous.iterations + 1,
    noProgress: result.madeProgress ? 0 : previous.noProgress + 1,
    consecutiveCrashes: result.crashed ? previous.consecutiveCrashes + 1 : 0,
    totalTokens: previous.totalTokens + (result.tokens ?? 0),
    totalCostUsd: previous.totalCostUsd + (result.costUsd ?? 0),
    lastFailureSignature: result.failureSignature ?? previous.lastFailureSignature,
  };

  let guardrail: string | null = null;
  if (result.failureSignature && previous.lastFailureSignature === result.failureSignature) {
    guardrail =
      `Standing rule: the check "${result.failureSignature}" has failed the same way twice. ` +
      `Do not repeat the previous approach; change the implementation or add a focused regression test first.`;
  }

  let stop: RalphStopReason | null = null;
  if (allTasksDone && result.ok) stop = "all-tasks-done";
  else if (config.tokenBudget !== undefined && state.totalTokens >= config.tokenBudget)
    stop = "token-budget";
  else if (config.costBudgetUsd !== undefined && state.totalCostUsd >= config.costBudgetUsd)
    stop = "cost-budget";
  else if (state.consecutiveCrashes >= config.consecutiveCrashLimit) stop = "consecutive-crashes";
  else if (state.noProgress >= config.noProgressLimit) stop = "no-progress";
  else if (state.iterations >= config.maxIterations) stop = "max-iterations";

  if (DEBUG_TRACE) {
    console.error(
      `[integrity] ralph iteration ${state.iterations}: progress=${result.madeProgress} ` +
        `noProgress=${state.noProgress} crashes=${state.consecutiveCrashes}` +
        `${stop ? ` stop=${stop}` : ""}`,
    );
  }

  return { state, stop, guardrail };
}

// ---------------------------------------------------------------------------
// Plan / progress / guardrails files
// ---------------------------------------------------------------------------

const CHECKLIST = /^(\s*(?:[-*]|\d+\.)\s+)\[([ xX✓])\]\s+(.*)$/;

export function parsePlan(markdown: string): RalphTask[] {
  const tasks: RalphTask[] = [];
  for (const line of markdown.split("\n")) {
    const match = CHECKLIST.exec(line);
    if (!match) continue;
    tasks.push({
      id: tasks.length + 1,
      text: (match[3] ?? "").trim(),
      done: /[xX✓]/.test(match[2] ?? ""),
    });
  }
  return tasks;
}

export function pickNextTask(tasks: RalphTask[]): RalphTask | null {
  return tasks.find((t) => !t.done) ?? null;
}

/** Flip one checklist item to done, leaving every other line untouched. */
export function markTaskDone(markdown: string, taskId: number): string {
  let index = 0;
  return markdown
    .split("\n")
    .map((line) => {
      const match = CHECKLIST.exec(line);
      if (!match) return line;
      index++;
      if (index !== taskId) return line;
      return `${match[1]}[x] ${match[3]}`;
    })
    .join("\n");
}

export function appendGuardrail(existing: string, rule: string): string {
  if (existing.includes(rule)) return existing;
  const prefix = existing.trim().length > 0 ? `${existing.replace(/\s+$/, "")}\n` : "";
  return `${prefix}- ${rule}\n`;
}

export function progressEntry(
  iteration: number,
  task: RalphTask | null,
  result: RalphIterationResult,
): string {
  const taskLabel = task ? `task ${task.id}: ${task.text}` : "no task";
  const outcome = result.madeProgress ? "completed" : result.crashed ? "crashed" : "no progress";
  const note = result.note ? ` — ${result.note}` : "";
  return `- iteration ${iteration}: ${taskLabel} — ${outcome}${note}\n`;
}

export function ralphPaths(dir: string) {
  return {
    plan: join(dir, ".ralph", "plan.md"),
    progress: join(dir, ".ralph", "progress.md"),
    guardrails: join(dir, ".ralph", "guardrails.md"),
    log: join(dir, ".ralph", "iterations.log"),
  };
}

export async function readPlanFile(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

export async function writePlanFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

export async function appendRalphLine(filePath: string, line: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await appendFile(filePath, line, "utf8");
}

// ---------------------------------------------------------------------------
// Harness acceptance / safety
// ---------------------------------------------------------------------------

/**
 * The harness — not the model — decides whether a task is complete. A printed
 * DONE marker is advisory only and never overrides a failing check.
 */
export function harnessAcceptsTask(a: {
  planMarkedDone: boolean;
  checksPass: boolean;
  doneMarker: boolean;
}): { accepted: boolean; reason: string } {
  if (!a.planMarkedDone) {
    return { accepted: false, reason: "the plan checklist was not updated for this task" };
  }
  if (!a.checksPass) {
    return {
      accepted: false,
      reason: a.doneMarker
        ? "the harness checks failed; the DONE marker is advisory only"
        : "the harness checks failed",
    };
  }
  return { accepted: true, reason: "" };
}

/**
 * Never commit to main directly. A linked worktree is always safe; a separate
 * branch is an acceptable sandbox only when explicitly allowed.
 */
export function ralphSafetyError(a: {
  branch: string;
  isWorktree: boolean;
  allowSandbox?: boolean;
}): string | null {
  const branch = a.branch.trim();
  if (a.isWorktree || a.allowSandbox) return null;
  if (branch === "main" || branch === "master") {
    return (
      `Refusing to run --ralph on ${branch}. Use a git worktree or a dedicated branch, ` +
      `or pass --allow-sandbox if you understand the risk.`
    );
  }
  return null;
}

export type RalphHost = {
  /** Read the plan checklist for this iteration. */
  readTasks(): Promise<RalphTask[]>;
  /** True when the harness checks pass for the current tree. */
  gatesPassing(): Promise<boolean>;
  /** Run exactly one fresh-session iteration for `task`. */
  runIteration(task: RalphTask): Promise<RalphIterationResult>;
  /** Persist the iteration outcome (progress log, guardrails, commit, ledger reset). */
  onIteration?(
    result: RalphIterationResult,
    state: RalphState,
    guardrail: string | null,
  ): Promise<void>;
};

export type RalphOutcome = {
  reason: RalphStopReason;
  state: RalphState;
  iterations: RalphIterationResult[];
};

/** Outer loop. Pure control flow; every side effect comes from {@link RalphHost}. */
export async function runRalphLoop(config: RalphConfig, host: RalphHost): Promise<RalphOutcome> {
  let state = initialRalphState();
  const iterations: RalphIterationResult[] = [];

  for (;;) {
    const tasks = await host.readTasks();
    const task = pickNextTask(tasks);
    if (!task) {
      const gatesOk = await host.gatesPassing();
      if (gatesOk) {
        if (DEBUG_TRACE) console.error("[integrity] ralph stop: all tasks done");
        return { reason: "all-tasks-done", state, iterations };
      }
    }

    if (config.tokenBudget !== undefined && state.totalTokens >= config.tokenBudget) {
      return { reason: "token-budget", state, iterations };
    }
    if (config.costBudgetUsd !== undefined && state.totalCostUsd >= config.costBudgetUsd) {
      return { reason: "cost-budget", state, iterations };
    }
    if (state.consecutiveCrashes >= config.consecutiveCrashLimit) {
      return { reason: "consecutive-crashes", state, iterations };
    }
    if (state.noProgress >= config.noProgressLimit) {
      return { reason: "no-progress", state, iterations };
    }
    if (state.iterations >= config.maxIterations) {
      return { reason: "max-iterations", state, iterations };
    }

    const result = await host.runIteration(
      task ?? { id: 0, text: "fix failing gates", done: false },
    );
    iterations.push(result);
    const next = applyIteration(
      state,
      result,
      config,
      task !== null && result.madeProgress && (await host.gatesPassing()),
    );
    state = next.state;
    await host.onIteration?.(result, state, next.guardrail);
    if (next.stop) {
      if (DEBUG_TRACE) console.error(`[integrity] ralph stop: ${next.stop}`);
      return { reason: next.stop, state, iterations };
    }
  }
}
