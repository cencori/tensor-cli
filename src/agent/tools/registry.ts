/**
 * Built-in tool policy.
 *
 * One table describing what each tool needs and when it may run. The loop and
 * the tool runners consult this instead of scattering `decision.tool === "..."`
 * checks through control flow. Adding a tool means adding one row here.
 */

import { MUTATING_TOOLS, PENDING_BLOCKED_TOOLS, type ToolName } from "../../tools/harness-core";

export type ToolPolicy = {
  /** Changes the workspace (or disk). */
  mutating: boolean;
  /** Requires a resolved `targetFile`. */
  requiresTargetFile: boolean;
  /** Allowed while the session is in plan mode. */
  allowedInPlanMode: boolean;
  /** Held while the agent has unanswered questions. */
  blockedWhileQuestionsPending: boolean;
  /** A written plan is required before the first call. */
  requiresWrittenPlan: boolean;
};

const BASE: Record<string, ToolPolicy> = {
  read: {
    mutating: false,
    requiresTargetFile: true,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  // Search tools: the plan-mode alternative to shelling out to grep/glob.
  // The path is optional — it defaults to the workspace root.
  grep: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  glob: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  // Language-server queries are read-only and never touch disk; only the
  // target file is required. Available in plan mode like read/grep/glob.
  lsp: {
    mutating: false,
    requiresTargetFile: true,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  // Runs the project's own typecheck/tests/lint/build. It executes local
  // scripts, but its purpose is diagnosis, so plan mode may use it.
  check: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  // Installs a curated server into ~/.tensor/lsp. It never touches the
  // workspace and never runs sudo, so it needs no target file or plan, but it
  // is a software install: not part of plan mode, and on hold while questions
  // are pending.
  lsp_install: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: false,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: false,
  },
  write: {
    mutating: true,
    requiresTargetFile: true,
    allowedInPlanMode: false,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: true,
  },
  edit: {
    mutating: true,
    requiresTargetFile: true,
    allowedInPlanMode: false,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: true,
  },
  append: {
    mutating: true,
    requiresTargetFile: true,
    allowedInPlanMode: false,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: true,
  },
  // Removing a file is a workspace mutation. The executor runs an LSP reference
  // check first and refuses unless the call passes `force`.
  delete: {
    mutating: true,
    requiresTargetFile: true,
    allowedInPlanMode: false,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: true,
  },
  shell: {
    mutating: false, // disk effects depend on the command, handled by the risk tier
    requiresTargetFile: false,
    allowedInPlanMode: false,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: false, // only CONFIRM-tier commands need a plan
  },
  web_search: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  // Folded background tool. A valid action is normalised to bg_start / bg_list
  // / bg_logs / bg_kill before policy runs; this row only covers a malformed
  // action, which is safest to deny in plan mode.
  bg: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: false,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: false,
  },
  // Folded UI tool. A valid action becomes browser / figma / design_compare,
  // which each have their own row; an unknown action lands here.
  ui: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: false,
  },
  bg_start: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: false,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: true,
  },
  bg_list: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  bg_logs: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  bg_kill: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: false,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  // Browser control. Read-only inspection is permitted in plan mode; the loop
  // refuses navigation and interaction ops there (see READ_ONLY_BROWSER_OPS).
  browser: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: false,
  },
  // Figma Dev Mode MCP reads are pure network reads plus artifact writes.
  figma: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  // Any configured MCP server. Listing is read-only; `call` can change an
  // external system, so it is blocked with the other side-effecting tools and
  // refused in plan mode (see READ_ONLY_MCP_OPS).
  mcp: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: false,
  },
  // Pulls a saved skill body into context. Read-only and available in plan mode.
  load_skill: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  // Renders the live page to compare against a Figma frame. It navigates a
  // browser, so hold it while questions are pending.
  design_compare: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: true,
    requiresWrittenPlan: false,
  },
  ask_user_question: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
  // Returns deferred tool schemas; pure read, no side effects.
  tool_help: {
    mutating: false,
    requiresTargetFile: false,
    allowedInPlanMode: true,
    blockedWhileQuestionsPending: false,
    requiresWrittenPlan: false,
  },
};

/**
 * Merge the base table with the canonical sets from `harness-core`, so the two
 * cannot drift while the rest of the codebase still imports those sets.
 */
const withCanonicalSets = (name: string, policy: ToolPolicy): ToolPolicy => ({
  ...policy,
  mutating: MUTATING_TOOLS.has(name as ToolName),
  blockedWhileQuestionsPending: PENDING_BLOCKED_TOOLS.has(name),
});

export const TOOL_POLICIES: Readonly<Record<string, ToolPolicy>> = Object.fromEntries(
  Object.entries(BASE).map(([name, policy]) => [name, withCanonicalSets(name, policy)]),
);

export function toolPolicy(name: string): ToolPolicy | undefined {
  return TOOL_POLICIES[name];
}

/** Tools that change the workspace. */
export function isMutatingTool(name: string): boolean {
  return toolPolicy(name)?.mutating === true;
}

/** True when plan mode permits this tool. */
export function isToolAllowedInPlanMode(name: string): boolean {
  return toolPolicy(name)?.allowedInPlanMode === true;
}

/** True when the tool is held while questions are unanswered. */
export function isToolBlockedWhileQuestionsPending(name: string): boolean {
  return toolPolicy(name)?.blockedWhileQuestionsPending === true;
}

/** True when a written plan must exist before the tool may run. */
export function requiresWrittenPlan(name: string): boolean {
  return toolPolicy(name)?.requiresWrittenPlan === true;
}

/** Tools whose first argument must be a workspace file path. */
export function requiresTargetFile(name: string): boolean {
  return toolPolicy(name)?.requiresTargetFile === true;
}
