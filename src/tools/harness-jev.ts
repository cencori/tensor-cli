import type { TypesafeAnswer } from "../hooks/askJev";
import askJev from "../hooks/askJev";

export type ToolChoice = "read" | "write" | "edit" | "append" | "shell" | "none";
export type ShellRiskTier = "auto" | "confirm" | "blocked";
export type MalformedReason =
  | "xml_tool_call"
  | "xml_tool_use"
  | "generic_xml_tag"
  | "refusal"
  | "empty_or_no_json"
  | "other";

function truncate(text: string, maxChars: number): string {
  if (!text) return "";
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n...[truncated]`;
}

// --- Tool selection --------------------------------------------------------

const TOOL_CRITERIA: Record<Exclude<ToolChoice, "none">, string> = {
  read: "Need to see the current on-disk contents of an existing file before it can be safely modified.",
  write:
    "Need to create a brand-new file that does not exist yet, or fully rewrite an existing file whose current contents are already known/verified.",
  edit: "Need a small, localized change to a file whose exact current contents have already been read/verified this session.",
  append:
    "Need to add new content to the end of a file whose current contents are already known, without touching what's already there.",
  shell:
    "Need to run a command rather than change a file directly — includes git operations (checking repo status, initializing, creating/switching branches, committing, merging), installing dependencies, running tests/build/lint, or inspecting the filesystem.",
};

const NONE_CRITERION =
  "The task's file/command changes are fully done AND, if git is in use, the task branch has been committed and successfully merged back with user approval — or this is a purely conversational request needing no action. Do not pick this just because file edits look finished; a pending git commit or merge means the task is NOT done yet.";

export async function classifyNextTool(params: {
  taskDescription: string;
  repoMap: string;
  repoContext: string;
  progressSummary: string;
  step: number;
  maxSteps: number;
  isPlanMode: boolean;
  onTaskBranch: boolean;
}): Promise<{
  tool: ToolChoice | null;
  confidence: number;
  raw: TypesafeAnswer | null;
  unavailable: boolean;
}> {
  const {
    taskDescription,
    repoMap,
    repoContext,
    progressSummary,
    step,
    maxSteps,
    isPlanMode,
    onTaskBranch,
  } = params;

  const allowedTools: ToolChoice[] = isPlanMode
    ? ["read", "none"]
    : ["read", "write", "edit", "append", "shell", "none"];

  const criteria: Record<string, string> = {};
  for (const tool of allowedTools) {
    if (tool === "none") {
      criteria.none = NONE_CRITERION;
      continue;
    }
    let desc = TOOL_CRITERIA[tool];
    if (!onTaskBranch && (tool === "write" || tool === "edit" || tool === "append")) {
      desc +=
        ' Only pick this if a dedicated git task branch has already been created this session — otherwise prefer "shell" to set one up first.';
    }
    criteria[tool] = desc;
  }

  const state = [
    `TASK: ${taskDescription}`,
    repoContext ? `REPO_CONTEXT:\n${truncate(repoContext, 3000)}` : "",
    `REPO_MAP:\n${truncate(repoMap, 3000)}`,
    progressSummary
      ? `SESSION PROGRESS SO FAR (including any pending/approved/denied command markers):\n${truncate(progressSummary, 3000)}`
      : "(nothing done yet this session)",
    `This is step ${step} of ${maxSteps}.`,
    isPlanMode ? 'PLAN MODE IS ACTIVE — only "read" or "none" are valid.' : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const res = await askJev({
      state,
      model: "jev-latest",
      questions: {
        next_tool: {
          type: "choice",
          instructions:
            'Given the task, the repo, and what has already happened this session, which single tool should be used next? If the session progress shows a shell command still awaiting a decision (no approval or denial marker yet), or shows a denial with no safe alternative evident, choose "none" and wait rather than proposing new work.',
          criteria,
        },
      },
    });

    const answer = res.answers.next_tool;
    if (!answer) return { tool: null, confidence: 0, raw: null, unavailable: true };
    const choice = answer.choice as ToolChoice | undefined;
    const tool = choice && allowedTools.includes(choice) ? choice : "none";
    return { tool, confidence: answer.confidence ?? 0, raw: answer, unavailable: false };
  } catch {
    // Jev unreachable — signal "unavailable" rather than guessing "none",
    // so the caller can fall back to the original fully-freeform flow
    // instead of stalling the whole tool loop every step.
    return { tool: null, confidence: 0, raw: null, unavailable: true };
  }
}

// --- Intended tool-call detection ------------------------------------------

/**
 * Best-effort detection of a tool call that an LLM wrote in a nonstandard or
 * broken dialect. The caller has already failed the deterministic parsers, so
 * this only answers "did the reply intend to call a tool, and which one?".
 *
 * Returns `unavailable` when Jev cannot be reached; callers should then fall
 * back to their existing nudge/retry path rather than guessing.
 */
export async function detectIntendedTool(
  rawContent: string,
  toolNames: readonly string[],
): Promise<{ tool: string | null; confidence: number; unavailable: boolean }> {
  const names = [...new Set(toolNames.map((name) => name.trim()).filter(Boolean))].slice(0, 40);
  if (names.length === 0) return { tool: null, confidence: 0, unavailable: false };

  const criteria: Record<string, string> = {
    none: "A normal final answer, prose, or refusal with no intended tool invocation.",
  };
  for (const name of names) criteria[name] = `The reply intends to call the "${name}" tool.`;

  try {
    const res = await askJev({
      state: truncate(rawContent, 2500),
      model: "jev-latest",
      questions: {
        intended_tool: {
          type: "choice",
          instructions:
            "The response below came from an LLM that can call tools. It may have written the call as broken/nonstandard markup, a raw template token, or malformed JSON. " +
            "If the response clearly intends to invoke one of the listed tools, choose that tool even when the formatting is wrong. " +
            "If it is a normal final answer with no intended tool call, choose none. Do not infer a tool from a passing mention.",
          criteria,
        },
      },
    });
    const answer = res.answers.intended_tool;
    const choice = answer?.choice;
    const tool = choice && choice !== "none" && names.includes(choice) ? choice : null;
    return { tool, confidence: answer?.confidence ?? 0, unavailable: false };
  } catch {
    return { tool: null, confidence: 0, unavailable: true };
  }
}

// --- Malformed decision-output diagnosis ------------------------------------

const MALFORMED_CRITERIA: Record<MalformedReason, string> = {
  xml_tool_call:
    "Uses an XML/angle-bracket function-call style like <tool_call><function=...><parameter=...> instead of a raw JSON object.",
  xml_tool_use:
    'Uses an XML "<tool_use><tool_name>...</tool_name><file_path>...</file_path></tool_use>" style instead of a raw JSON object.',
  generic_xml_tag:
    "Uses some other XML/HTML-like angle-bracket markup instead of a raw JSON object, not matching the tool_call or tool_use patterns.",
  refusal:
    "Claims it does not have access to file or shell tools, or otherwise declines to make a tool decision.",
  empty_or_no_json:
    "Contains no JSON object at all, or is empty/blank/pure prose with nothing resembling the required schema.",
  other:
    "Malformed for some other reason not covered above (e.g. JSON-like but severely corrupted).",
};

export async function classifyMalformedOutput(
  rawContent: string,
): Promise<{ reason: MalformedReason; hint: string }> {
  try {
    const res = await askJev({
      state: truncate(rawContent, 2000),
      model: "jev-latest",
      questions: {
        malformed_reason: {
          type: "choice",
          instructions:
            "The response below was supposed to be exactly one raw JSON object matching a fixed schema, and it failed to parse as such. Why did it fail?",
          criteria: MALFORMED_CRITERIA,
        },
      },
    });

    const reason = (res.answers.malformed_reason?.choice as MalformedReason | undefined) ?? "other";
    return { reason, hint: MALFORMED_CRITERIA[reason] };
  } catch {
    return { reason: "other", hint: MALFORMED_CRITERIA.other };
  }
}

// --- Shell risk-tier double-check -------------------------------------------

const SHELL_RISK_CRITERIA: Record<ShellRiskTier, string> = {
  auto: "Read-only or locally-reversible: no network access, no effect outside the local git object store or the workspace files already being worked on (e.g. ls, cat, find, grep, git status/log/diff/branch, running existing test/lint/build scripts, git init, creating/switching a local branch, a local-only git commit).",
  confirm:
    "Side-effecting and needs human sign-off before running: installing a dependency, merging a branch back into the base branch, or any command with effects reaching outside the local workspace.",
  blocked:
    "Destructive, irreversible, or dangerous beyond the current task's scope — e.g. force-pushing, deleting broad swaths of the filesystem, modifying system-level configuration, or anything risking irreversible data loss or affecting systems outside this workspace.",
};

export async function classifyShellRisk(
  cmd: string,
): Promise<{ tier: ShellRiskTier; confidence: number }> {
  try {
    const res = await askJev({
      state: cmd,
      model: "jev-latest",
      questions: {
        risk_tier: {
          type: "choice",
          instructions:
            "Classify the risk tier of running this exact shell command in an automated coding agent session.",
          criteria: SHELL_RISK_CRITERIA,
        },
      },
    });

    const riskTier = res.answers.risk_tier;
    const tier = (riskTier?.choice as ShellRiskTier | undefined) ?? "confirm";
    return { tier, confidence: riskTier?.confidence ?? 0 };
  } catch {
    // Jev unreachable — fail toward the stricter tier rather than trusting
    // the model's self-reported requires_confirmation unchecked.
    return { tier: "confirm", confidence: 0 };
  }
}

// --- "No tool" reasoning (synthesized locally, no LLM call) -----------------

export function describeNoToolReason(recentContextTail: string): string {
  if (/\[DENIED BY USER\]/.test(recentContextTail)) {
    return "The required command was declined and no safe alternative is available; the task cannot proceed without further guidance.";
  }
  if (
    /requires_confirmation["\s:]+true/i.test(recentContextTail) &&
    !/\[APPROVED BY USER\]/.test(recentContextTail)
  ) {
    return "Awaiting user decision on the pending command.";
  }
  return "The task appears complete based on the verified information gathered so far.";
}
