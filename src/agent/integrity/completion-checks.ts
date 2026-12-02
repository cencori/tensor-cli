/**
 * Completion-check helpers used by the Ralph loop.
 *
 * The interactive turn no longer runs a post-turn check gate: the agent ends
 * when it stops calling tools. `ralph` still needs a pass/fail signal and a
 * stable failure signature to decide whether to continue, so the check runner
 * and its configuration live here.
 *
 * Configured checks run in parallel, so wall time is the slowest check, not the
 * sum.
 */

import { DEBUG_TRACE, errorMessage } from "../../tools/harness-core";

export type CheckCommand = { name: string; command: string };

export type CheckResult = {
  name: string;
  command: string;
  ok: boolean;
  output: string;
  durationMs?: number;
};

/** Default checks. Override with BASECODE_COMPLETION_CHECKS. */
export const DEFAULT_COMPLETION_CHECKS: CheckCommand[] = [
  { name: "tests", command: "bun test" },
  { name: "typecheck", command: "bun run typecheck" },
];

/**
 * BASECODE_COMPLETION_CHECKS format: `name=command; name=command` (newlines
 * also separate). An empty value disables checks.
 */
export function parseCompletionChecks(value: string | undefined): CheckCommand[] {
  if (value === undefined) return DEFAULT_COMPLETION_CHECKS;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "off") return [];
  return trimmed
    .split(/[;\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq === -1) return { name: part, command: part };
      return { name: part.slice(0, eq).trim(), command: part.slice(eq + 1).trim() };
    })
    .filter((c) => c.command.length > 0);
}

function meaningfulLines(output: string): string[] {
  return output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .filter((l) => !/^(?:\$|>|bun test v|Ran \d+ tests|Start at)/.test(l));
}

/** Stable-ish identity of a failure, used to spot the same failure twice. */
export function failureSignature(results: CheckResult[]): string {
  return results
    .filter((r) => !r.ok)
    .map((r) => {
      const line = meaningfulLines(r.output)[0] ?? "failed";
      return `${r.name}:${line.replace(/\d+(?:\.\d+)?\s*(?:ms|s)\b/g, "<time>").slice(0, 160)}`;
    })
    .join(" | ");
}

/** Per-check wall-clock limit. A hung check must not stall the loop forever. */
export const COMPLETION_CHECK_TIMEOUT_MS = 120_000;

/**
 * Resolve the per-check timeout, allowing an explicit override for slow
 * machines or unusually heavy projects:
 *   BASECODE_COMPLETION_TIMEOUT_MS=180000
 * Invalid/empty values fall back to the default.
 */
export function completionCheckTimeoutMs(
  value = process.env.BASECODE_COMPLETION_TIMEOUT_MS,
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : COMPLETION_CHECK_TIMEOUT_MS;
}

export async function runCompletionCheck(
  check: CheckCommand,
  cwd: string,
  timeoutMs = completionCheckTimeoutMs(),
): Promise<CheckResult> {
  const started = Date.now();
  try {
    const proc = Bun.spawn(["bash", "-lc", check.command], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {}
    }, timeoutMs);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    const raw = [stdout, stderr].filter(Boolean).join("\n").trim();
    const timeoutNote = timedOut ? `[timed out after ${timeoutMs}ms]` : "";
    const output = [raw, timeoutNote].filter(Boolean).join("\n") || "(no output)";
    return {
      name: check.name,
      command: check.command,
      ok: !timedOut && exitCode === 0,
      output: output.slice(0, 20_000),
      durationMs: Date.now() - started,
    };
  } catch (e: unknown) {
    return {
      name: check.name,
      command: check.command,
      ok: false,
      output: errorMessage(e),
      durationMs: Date.now() - started,
    };
  }
}

/** Run every check concurrently; preserve configuration order in the result. */
export async function runCheckCommands(
  checks: CheckCommand[],
  cwd: string,
  timeoutMs = completionCheckTimeoutMs(),
): Promise<CheckResult[]> {
  const results = await Promise.all(
    checks.map((check) => runCompletionCheck(check, cwd, timeoutMs)),
  );
  if (DEBUG_TRACE) {
    console.error(
      `[integrity] completion checks: ${results
        .map((r) => `${r.name}=${r.ok ? "pass" : "fail"}`)
        .join(" ")}`,
    );
  }
  return results;
}
