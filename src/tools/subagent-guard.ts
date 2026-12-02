// No heavy imports: this runs before the orchestrator, the renderer or anything else loads.
export const SUBAGENT_DEPTH_ENV = "TENSOR_SUBAGENT_DEPTH";
export const MAX_SUBAGENT_DEPTH = 1;
export const SUBAGENT_TIMEOUT_SEC = 900;
/** buildSubAgentPrompt must start with this, so the child can tell the host built its prompt. */
export const SUBAGENT_PROMPT_PREFIX = 'You are the sub-agent "';

export const isSubAgentProcess = (): boolean => process.env[SUBAGENT_DEPTH_ENV] !== undefined;

export type Launch = {
  entry: "cli" | "tui";
  headless?: boolean;
  prompt?: string;
  model?: string;
  mode?: string;
  timeoutSec?: number;
  noMemory?: boolean;
};

/** Returns what is wrong with this launch, or null when it looks right. */
export function checkSubAgentLaunch(l: Launch): string | null {
  const raw = process.env[SUBAGENT_DEPTH_ENV];
  const depth = Number(raw);
  if (!Number.isInteger(depth) || depth < 1) return `invalid ${SUBAGENT_DEPTH_ENV}="${raw}"`;
  if (depth > MAX_SUBAGENT_DEPTH)
    return `depth ${depth} is beyond the limit (${MAX_SUBAGENT_DEPTH})`;
  if (l.entry !== "cli") return "started the interactive TUI instead of the headless CLI";
  if (!l.headless) return "no -p prompt, so this is not a headless run";
  if (!l.prompt?.startsWith(SUBAGENT_PROMPT_PREFIX))
    return "prompt was not built by the sub-agent host";
  if (!l.model) return "no -m model";
  if (l.mode !== "build" && l.mode !== "plan") return `unexpected mode "${l.mode}"`;
  if (!l.noMemory) return "missing --no-memory";
  if (!l.timeoutSec || l.timeoutSec > SUBAGENT_TIMEOUT_SEC) {
    return `missing or too long --timeout (max ${SUBAGENT_TIMEOUT_SEC}s)`;
  }
  return null;
}

/** Call first thing in every entry point. A no-op outside a sub-agent. */
export function abortIfSubAgentMisLaunched(l: Launch): void {
  if (!isSubAgentProcess()) return;

  const problem = checkSubAgentLaunch(l);
  if (problem) {
    process.stderr.write(`tensor: sub-agent launch rejected: ${problem}\n`);
    process.exit(2);
  }

  // Hard stop that doesn't depend on the orchestrator or the tool loop.
  // unref'd: it never keeps the process alive, it only fires if something else does.
  setTimeout(
    () => {
      process.stderr.write("tensor: sub-agent watchdog: deadline passed, exiting\n");
      process.exit(124);
    },
    ((l.timeoutSec as number) + 20) * 1000,
  ).unref();
}
