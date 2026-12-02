// harness-jev-next-step.ts
import askJev from "../hooks/askJev";

export type NextTool = "read" | "write" | "edit" | "append" | "shell" | "none";

export type GitPhase =
  | "check_repo" // (a)
  | "init_repo" // (b)
  | "create_branch" // (c)
  | "task_work" // file/shell work on task branch
  | "commit" // (d)
  | "merge" // (e) — always confirm
  | "done" // merge approved & succeeded
  | "blocked_on_confirm"
  | "find_branch"
  | "checkout_branch"; // pending or denied gate

export type ConfirmGate = "clear" | "pending" | "denied";

export type ShellRiskTier = "auto" | "confirm" | "blocked" | "n/a";

export interface ClassifyNextStepInput {
  taskDescription: string;
  /** Compact map — prefer paths only, not full file bodies */
  repoMap: string;
  /** Optional short project blurb; omit huge BASECODE dumps when possible */
  repoContext?: string;
  /** e.g. "- Wrote x\n- Ran: git status" */
  progressSummary: string;
  /** Last few context messages, truncated */
  recentContextTail: string;
  step: number;
  maxSteps: number;
  isPlanMode: boolean;
  onTaskBranch: boolean;
  /** Model id Jev should use (cheap classifier) */
  jevModel?: string;
}

export interface ClassifyNextStepResult {
  unavailable: boolean;
  tool: NextTool;
  gitPhase: GitPhase;
  confirmGate: ConfirmGate;
  shellRisk: ShellRiskTier;
  requiresConfirmation: boolean;
  needMoreSteps: boolean;
  /** Whether target file already exists in repoMap (Jev's read of the map) */
  fileExistsInMap: boolean | null;
  /** Whether current context already has enough file contents to edit */
  contentsAlreadyInContext: boolean | null;
  confidence: number;
  /** One short human reason for logs / optional model hint */
  reasoning: string;
  /** If true, skip user-model decision call entirely for this step */
  canSkipDecisionLlm: boolean;
}

const DEFAULT_JEV_MODEL = "jev-latest";

function clip(s: string, max: number): string {
  if (!s) return "";
  return s.length <= max ? s : `${s.slice(0, max)}\n…[truncated]`;
}

/**
 * Replaces the routing half of buildNextStepPrompt with structured Jev questions.
 * Does NOT generate cmd/content/target/replacement — those stay on the user model
 * (or heuristics) when needed.
 */
export async function classifyNextStep(
  input: ClassifyNextStepInput,
): Promise<ClassifyNextStepResult> {
  const {
    taskDescription,
    repoMap,
    repoContext = "",
    progressSummary,
    recentContextTail,
    step,
    maxSteps,
    isPlanMode,
    onTaskBranch,
    jevModel = DEFAULT_JEV_MODEL,
  } = input;

  // Keep Jev's state small — this is the whole point vs dumping the full JSON spec.
  const state = [
    `TASK:\n${clip(taskDescription, 1200)}`,
    `STEP: ${step}/${maxSteps}`,
    `PLAN_MODE: ${isPlanMode}`,
    `ON_TASK_BRANCH: ${onTaskBranch}`,
    `PROGRESS:\n${clip(progressSummary, 800) || "(none)"}`,
    `RECENT_CONTEXT:\n${clip(recentContextTail, 1500) || "(none)"}`,
    `REPO_MAP (paths):\n${clip(repoMap, 2500) || "(empty)"}`,
    repoContext ? `REPO_CONTEXT:\n${clip(repoContext, 800)}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const res = await askJev({
      state,
      model: jevModel,
      questions: {
        // --- step0 confirmation gate ---
        confirm_gate: {
          type: "choice",
          instructions:
            "Human approval gate for shell. Pick exactly one. " +
            "denied = a prior shell proposal was followed by [DENIED BY USER]. " +
            "pending = a requires_confirmation shell was proposed and neither [APPROVED BY USER] nor [DENIED BY USER] appeared yet. " +
            "clear = neither of the above.",
          criteria: {
            clear: "No outstanding confirmation; safe to continue.",
            pending: "Waiting on user approve/deny for a previous shell command.",
            denied: "User denied a prior shell command; do not re-propose the same effect.",
          },
        },

        // --- conversational / pure Q&A ---
        is_conversational_only: {
          type: "choice",
          instructions:
            "Is this only a greeting, chat, or question answerable without reading or changing files? " +
            "If repo context already answers a codebase question with no file I/O needed, choose yes.",
          criteria: {
            yes: "No read/write/edit/append/shell needed this turn.",
            no: "Task needs tools or git lifecycle.",
          },
        },

        // --- git lifecycle phase ---
        git_phase: {
          type: "choice",
          instructions:
            "Pick the single next git-lifecycle phase. File work is only allowed in task_work and only when ON_TASK_BRANCH is true. " +
            "Before ever creating a new task branch, always look for an existing branch that already covers this fix/task. " +
            'Matching is by context, not exact string — a branch named "fix/login-timeout" should be picked up for a request about the login timing out, even if the wording differs. ' +
            "If a reasonably close match exists, checkout that branch and continue work there instead of spawning a new one. " +
            "Only create a new branch when nothing existing is a plausible match. " +
            "done only if merge was approved and succeeded. " +
            "blocked_on_confirm if confirm_gate is pending or a denied merge/install blocks progress.",
          criteria: {
            check_repo: "Unknown if workspace is a git repo — run rev-parse style check.",
            init_repo: "Not a git repo yet — init base branch.",
            find_branch:
              "Repo exists but not yet on a task branch — list local (and remote-tracked) branches and check whether any of them already relates to this task/fix by topic, name, or recent commit context. Do this before deciding to create anything.",
            checkout_branch:
              "find_branch located an existing branch that plausibly matches this task — check it out and resume work there. Treat it as the task branch going forward even if its name does not follow the agent/<slug> convention.",
            create_branch:
              "find_branch found no existing branch that reasonably matches this task — create a new agent/<slug> branch from base.",
            task_work: "On task branch (or plan-mode reads); do task file/shell work.",
            commit: "Task file work done; need local commit on task branch.",
            merge: "Committed; need merge back to base (always needs confirmation).",
            done: "Merge approved and succeeded; task complete.",
            blocked_on_confirm: "Must wait or halt due to confirm gate.",
          },
        },
        // --- tool (only meaningful for task_work; still ask always for a single source of truth) ---
        tool: {
          type: "choice",
          instructions:
            "Single next tool. Prefer none when conversational, pending confirm, done, or when only waiting. " +
            "In plan mode only read or none. " +
            "New file not in REPO_MAP → write (no read first). " +
            "Existing file not yet in context → read first. " +
            "Small localized change with contents in context → edit. " +
            "Full rewrite → write. Pure end addition → append. " +
            "Install/test/build/git commands → shell. Never shell to edit file contents.",
          criteria: {
            read: "Read an existing file into context.",
            write: "Create new file or full-file rewrite.",
            edit: "Small exact substring replace; contents already in context.",
            append: "Append only to end of existing/new file.",
            shell: "Run a command (git, test, install, etc.).",
            none: "No tool this step (done, wait, conversational, or cannot proceed).",
          },
        },

        shell_risk: {
          type: "choice",
          instructions:
            "If tool is not shell, choose n/a. Otherwise classify the *intended* command class from the task (not a literal cmd). " +
            "AUTO = read-only or local git/test/build. CONFIRM = install or merge to base. BLOCKED = destructive/unsafe (rm -rf, force push, curl|sh, secrets exfil, etc.).",
          criteria: {
            auto: "Read-only or locally reversible; no network package install; local git only.",
            confirm: "Side-effect needing human sign-off (dependency install, merge to base).",
            blocked: "Must never run; refuse or suggest narrower auto alternative.",
            "n/a": "Tool is not shell.",
          },
        },

        file_in_map: {
          type: "choice",
          instructions:
            "If the next file action targets a path, does that path already appear in REPO_MAP? " +
            "If tool is shell or none, choose unknown.",
          criteria: {
            yes: "Path listed in REPO_MAP.",
            no: "New path / not in map.",
            unknown: "Not a file tool or path unclear.",
          },
        },

        contents_in_context: {
          type: "choice",
          instructions:
            "For a file mutation, are sufficient current contents already present in RECENT_CONTEXT " +
            "(e.g. a prior read or [Verified current contents])? If not a file mutation, unknown.",
          criteria: {
            yes: "Enough contents already in context to edit safely.",
            no: "Need read (or write-from-scratch) before mutating.",
            unknown: "Not applicable.",
          },
        },

        need_more_steps: {
          type: "choice",
          instructions:
            "Will finishing the overall task clearly need more turns after this one under the normal budget? " +
            "Also, if the agent's last message implies it intends to perform more work, choose yes even if it thinks it is done.",
          criteria: {
            yes: "More steps needed after this action or agent prose implies intent to continue.",
            no: "This is likely the last needed action or a terminal wait/done.",
          },
        },

        confidence: {
          type: "score",
          instructions: "How confident are you in the tool + git_phase combination for this step?",
          // The score endpoint requires an ordered list (a numeric-keyed object is
          // rejected with HTTP 422, which used to make every classify call fall
          // back to the user-model router).
          criteria: [
            "Guessing / contradictory signals.",
            "Plausible but ambiguous.",
            "Clear next action.",
          ],
        },
      },
    });

    const a = res.answers;
    const confirmGate = (a.confirm_gate?.choice ?? "clear") as ConfirmGate;
    let gitPhase = (a.git_phase?.choice ?? "task_work") as GitPhase;
    let tool = (a.tool?.choice ?? "none") as NextTool;
    let shellRisk = (a.shell_risk?.choice ?? "n/a") as ShellRiskTier;
    const fileInMapChoice = a.file_in_map?.choice;
    const contentsChoice = a.contents_in_context?.choice;
    const needMore = a.need_more_steps?.choice === "yes";
    const conversational = a.is_conversational_only?.choice === "yes";
    const scoreMax = Math.max(1, Object.keys(a.confidence?.legend ?? {}).length - 1);
    const conf =
      typeof a.confidence?.score === "number"
        ? // A score answer is the expected criteria index (0..N-1), not a percentage.
          Math.max(0, Math.min(1, a.confidence.score / scoreMax))
        : (a.confidence?.confidence ?? a.confirm_gate?.confidence ?? 0.5);

    // --- deterministic overrides (harness law > model) ---
    if (confirmGate === "pending") {
      gitPhase = "blocked_on_confirm";
      tool = "none";
      shellRisk = "n/a";
    } else if (confirmGate === "denied" && tool === "shell" && shellRisk !== "auto") {
      // Don't re-propose confirm/blocked after deny; halt unless Jev already chose a safe auto path
      tool = "none";
      gitPhase = "blocked_on_confirm";
    }

    if (conversational && confirmGate === "clear") {
      tool = "none";
      gitPhase = "done";
    }

    if (isPlanMode && tool !== "read" && tool !== "none") {
      tool = "read";
    }

    if (!onTaskBranch && (tool === "write" || tool === "edit" || tool === "append")) {
      // Force git branch before file mutations
      tool = "shell";
      gitPhase = gitPhase === "task_work" ? "create_branch" : gitPhase;
      shellRisk = "auto";
    }

    if (tool === "shell" && shellRisk === "blocked") {
      tool = "none";
    }

    if (gitPhase === "merge") {
      tool = "shell";
      shellRisk = "confirm";
    }

    if (gitPhase === "done") {
      tool = "none";
    }

    const requiresConfirmation =
      tool === "shell" && (shellRisk === "confirm" || gitPhase === "merge");

    const fileExistsInMap =
      fileInMapChoice === "yes" ? true : fileInMapChoice === "no" ? false : null;
    const contentsAlreadyInContext =
      contentsChoice === "yes" ? true : contentsChoice === "no" ? false : null;

    // Safe to skip user-model decision JSON when no free-form fields are required
    const canSkipDecisionLlm =
      tool === "none" ||
      // read path still needs targetFile from somewhere — only skip if you add path extraction elsewhere
      false;

    const reasoning = buildShortReasoning({
      confirmGate,
      gitPhase,
      tool,
      shellRisk,
      conversational,
      isPlanMode,
    });

    return {
      unavailable: false,
      tool,
      gitPhase,
      confirmGate,
      shellRisk,
      requiresConfirmation,
      needMoreSteps: needMore || confirmGate === "pending",
      fileExistsInMap,
      contentsAlreadyInContext,
      confidence: conf,
      reasoning,
      canSkipDecisionLlm,
    };
  } catch {
    return {
      unavailable: true,
      tool: "none",
      gitPhase: "task_work",
      confirmGate: "clear",
      shellRisk: "n/a",
      requiresConfirmation: false,
      needMoreSteps: false,
      fileExistsInMap: null,
      contentsAlreadyInContext: null,
      confidence: 0,
      reasoning: "Jev unavailable; fall back to user-model router.",
      canSkipDecisionLlm: false,
    };
  }
}

function buildShortReasoning(p: {
  confirmGate: ConfirmGate;
  gitPhase: GitPhase;
  tool: NextTool;
  shellRisk: ShellRiskTier;
  conversational: boolean;
  isPlanMode: boolean;
}): string {
  if (p.confirmGate === "pending") return "Awaiting user decision on pending command.";
  if (p.confirmGate === "denied") return "Prior command denied; not re-proposing same effect.";
  if (p.conversational) return "Conversational only; no tools.";
  if (p.gitPhase === "done") return "Git merge complete; task done.";
  if (p.isPlanMode) return `Plan mode: ${p.tool}.`;
  if (p.tool === "shell") return `Shell (${p.shellRisk}); git phase ${p.gitPhase}.`;
  return `Next: ${p.tool} (git phase ${p.gitPhase}).`;
}

/**
 * Minimal decision prompt for the USER model when Jev already fixed the tool.
 * Replaces buildNextStepPrompt for the decision LLM path.
 */
export function buildPinnedToolDecisionPrompt(args: {
  tool: Exclude<NextTool, "none">;
  gitPhase: GitPhase;
  requiresConfirmation: boolean;
  /** Optional: only paths, truncated */
  repoMapSnippet?: string;
  reasoningHint?: string;
}): string {
  const { tool, gitPhase, requiresConfirmation, repoMapSnippet, reasoningHint } = args;

  const fieldHelp: Record<string, string> = {
    read: "Set targetFile to a workspace-relative path. content/target/replacement/cmd = null.",
    write:
      'Set targetFile. Leave content as "" (system generates it). target/replacement/cmd = null.',
    append: 'Set targetFile. Leave content as "". target/replacement/cmd = null.',
    edit: "Set targetFile, target, replacement — exact literals from verified file contents in context. content/cmd = null.",
    shell:
      "Set cmd to the exact literal command (no $ prefix, no fences). targetFile/content/target/replacement = null. " +
      `requires_confirmation must be ${requiresConfirmation}.`,
  };

  return JSON.stringify(
    {
      role: "field_filler",
      note: "Tool is already chosen upstream. Output ONE raw JSON object only. No XML, no fences, no prose.",
      fixed: {
        tool,
        gitPhase,
        requires_confirmation: tool === "shell" ? requiresConfirmation : false,
      },
      fill: fieldHelp[tool],
      hint: reasoningHint ?? null,
      repoMapSnippet: repoMapSnippet ? clip(repoMapSnippet, 1200) : null,
      outputSchema: {
        tool: tool,
        targetFile: "string|null",
        content: 'string|null — "" for write/append',
        target: "string|null",
        replacement: "string|null",
        cmd: "string|null",
        requires_confirmation: "boolean",
        reasoning: "one short sentence",
        need_more_steps: "boolean",
      },
    },
    null,
    0, // compact — fewer tokens than pretty-print
  );
}
