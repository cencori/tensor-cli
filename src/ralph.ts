/**
 * `tensor --ralph` entry point.
 *
 * Thin CLI wrapper around {@link runRalphLoop}: it owns git/worktree safety,
 * the plan/progress/guardrails files, one fresh headless session per iteration,
 * and a commit only when the harness accepts the task.
 */

import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  type CheckResult,
  failureSignature,
  parseCompletionChecks,
  runCheckCommands,
} from "./agent/integrity/completion-checks";
import {
  appendRalphLine,
  DEFAULT_RALPH_CONFIG,
  harnessAcceptsTask,
  parsePlan,
  progressEntry,
  type RalphTask,
  ralphPaths,
  ralphSafetyError,
  readPlanFile,
  runRalphLoop,
  writePlanFile,
} from "./agent/integrity/ralph";
import { runHeadless } from "./headless";
import { orchestrator } from "./tools/harness-orchestrator";

export type RalphCliOpts = {
  model: string;
  decisionModel?: string;
  yes: boolean;
  maxSteps: number;
  noWeb: boolean;
  noMemory: boolean;
  /** Optional seed text when .ralph/plan.md does not exist yet. */
  spec?: string;
  maxIterations?: number;
  noProgressLimit?: number;
};

const git = (args: string[], cwd: string) =>
  Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });

const gitText = (args: string[], cwd: string): string => {
  const result = git(args, cwd);
  return result.exitCode === 0 ? new TextDecoder().decode(result.stdout).trim() : "";
};

const isLinkedWorktree = (cwd: string): boolean => {
  const listing = gitText(["worktree", "list", "--porcelain"], cwd);
  if (!listing) return false;
  let target = cwd;
  try {
    target = realpathSync(cwd);
  } catch {}
  return listing
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .some((path) => {
      try {
        return realpathSync(path) === target;
      } catch {
        return path === target;
      }
    });
};

async function runChecks(cwd: string): Promise<{ pass: boolean; signature: string | null }> {
  const checks = parseCompletionChecks(process.env.BASECODE_COMPLETION_CHECKS);
  if (checks.length === 0) return { pass: true, signature: null };
  const results: CheckResult[] = await runCheckCommands(checks, cwd);
  const failed = results.filter((r) => !r.ok);
  return {
    pass: failed.length === 0,
    signature: failed.length > 0 ? failureSignature(results) : null,
  };
}

async function seedPlan(planPath: string, spec: string | undefined): Promise<void> {
  const existing = await readPlanFile(planPath);
  if (existing.trim()) return;
  const lines = (spec ?? "finish the task")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const first = lines[0] ?? "finish the task";
  await writePlanFile(planPath, `# Ralph plan\n\n- [ ] ${first}\n`);
}

export async function runRalphCli(opts: RalphCliOpts): Promise<number> {
  const cwd = process.cwd();
  const branch = gitText(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  if (!branch) {
    console.error("tensor: --ralph needs a git repository.");
    return 2;
  }
  const safety = ralphSafetyError({
    branch,
    isWorktree: isLinkedWorktree(cwd),
    allowSandbox: process.env.BASECODE_RALPH_ALLOW_SANDBOX === "1",
  });
  if (safety) {
    console.error(`tensor: ${safety}`);
    return 2;
  }

  const paths = ralphPaths(cwd);
  await mkdir(dirname(paths.plan), { recursive: true });
  await seedPlan(paths.plan, opts.spec);

  const config = {
    ...DEFAULT_RALPH_CONFIG,
    maxIterations: opts.maxIterations ?? DEFAULT_RALPH_CONFIG.maxIterations,
    noProgressLimit: opts.noProgressLimit ?? DEFAULT_RALPH_CONFIG.noProgressLimit,
  };

  console.log(
    `ralph: branch ${branch}, max ${config.maxIterations} iterations, plan ${paths.plan}`,
  );

  let currentTask: RalphTask | null = null;

  const outcome = await runRalphLoop(config, {
    readTasks: async () => parsePlan(await readPlanFile(paths.plan)),
    gatesPassing: async () => (await runChecks(cwd)).pass,
    runIteration: async (task) => {
      currentTask = task;
      // Fresh session: the ledger and protected-test registry are per iteration.
      orchestrator.readLedger.reset();
      orchestrator.acceptanceTests.reset();

      const guardrails = await readPlanFile(paths.guardrails);
      const prompt = [
        "You are one iteration of a Ralph loop. Work on exactly ONE task, then stop.",
        "",
        `Plan: ${paths.plan}`,
        `Progress: ${paths.progress}`,
        `Guardrails: ${paths.guardrails}`,
        "",
        `Task #${task.id}: ${task.text}`,
        "",
        "Rules:",
        "1. Read the plan, progress log and guardrails before changing anything.",
        "2. Write an acceptance test/check first; run it and confirm it fails for the right reason.",
        "3. Implement until the configured checks pass.",
        "4. Never weaken or delete an existing test to make it pass.",
        `5. Mark ONLY task #${task.id} done in ${paths.plan} (change "- [ ]" to "- [x]").`,
        "6. Commit your work with git before you stop.",
        "7. A DONE marker is advisory; the harness decides completion.",
        guardrails.trim() ? `\nStanding guardrails:\n${guardrails.trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      const code = await runHeadless({
        task: prompt,
        model: opts.model,
        decisionModel: opts.decisionModel,
        plan: false,
        json: false,
        yes: opts.yes,
        maxSteps: opts.maxSteps,
        noWeb: opts.noWeb,
        noMemory: opts.noMemory,
      });

      const plan = parsePlan(await readPlanFile(paths.plan));
      const planMarkedDone = plan.find((t) => t.id === task.id)?.done === true;
      const checks = await runChecks(cwd);
      const accepted = harnessAcceptsTask({
        planMarkedDone,
        checksPass: checks.pass,
        doneMarker: /\bDONE\b/i.test(orchestrator.lastAnswer),
      });

      return {
        taskId: task.id,
        ok: checks.pass,
        crashed: code !== 0,
        madeProgress: accepted.accepted,
        failureSignature: checks.signature,
        note: accepted.accepted ? undefined : accepted.reason,
      };
    },
    onIteration: async (result, state, guardrail) => {
      await appendRalphLine(paths.progress, progressEntry(state.iterations, currentTask, result));
      if (guardrail) await appendRalphLine(paths.guardrails, `${guardrail}\n`);
      await appendRalphLine(
        paths.log,
        `iteration ${state.iterations}: task=${result.taskId} ok=${result.ok} progress=${result.madeProgress}${result.note ? ` note=${result.note}` : ""}\n`,
      );
      if (result.madeProgress) {
        git(["add", "-A"], cwd);
        const message = `ralph: task #${result.taskId} ${result.note ?? ""}`.trim();
        const commit = git(["commit", "-m", message], cwd);
        if (commit.exitCode !== 0) {
          const err = new TextDecoder().decode(commit.stderr).trim();
          console.error(`ralph: commit failed: ${err || "unknown error"}`);
        }
      }
    },
  });

  console.log(
    `ralph: stopped (${outcome.reason}) after ${outcome.state.iterations} iteration(s); ` +
      `tokens=${outcome.state.totalTokens} cost=$${outcome.state.totalCostUsd.toFixed(2)}`,
  );
  return outcome.reason === "all-tasks-done" ? 0 : 1;
}
