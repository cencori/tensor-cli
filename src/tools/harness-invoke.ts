/**
 * Hidden sub-agents.
 *
 * A sub-agent is a saved persona (agents/<name>.md) that runs as its own headless `tensor`
 * process. SubAgentHost keeps the array of running sub-agents, notices when one stops, and
 * hands its output back to the parent orchestrator.
 *
 * Sub-agents are hidden because the host owns a PRIVATE ProcessManager. The orchestrator's own
 * `procs` never sees them, so they cannot appear in /ps, bg_list, the process prompt block, the
 * exit notices, or be touched by bg_kill. Spawning, process-group kill and output capture are
 * the same proven code the bg_* tools use.
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { ChatMessage } from "../server/Models";
import { clipText, isRecord } from "./harness-core";
import { ProcessManager } from "./harness-processes";
import { SUBAGENT_MAX_STEPS, SUBAGENT_RESULT_CHARS } from "./harness-subagents";
import {
  MAX_SUBAGENT_DEPTH,
  SUBAGENT_DEPTH_ENV,
  SUBAGENT_PROMPT_PREFIX,
  SUBAGENT_TIMEOUT_SEC,
} from "./subagent-guard";
/** Set on the child so it knows it is a sub-agent and cannot invoke further agents. */
export const MAX_INVOKES_PER_TASK = 3;
/** Sub-agents allowed to run at the same time. */
export const MAX_RUNNING_SUBAGENTS = 3;

const PERSONA_CHAR_CAP = 12_000;
const BRIEF_CHAR_CAP = 6_000;
const REPORT_LINES = 200; // last lines of the child's output handed to the parent (ProcessManager caps chars)
/** Every sub-agent is required to end with a report under this heading. */
export const SUBAGENT_REPORT_MARKER = "SUB-AGENT REPORT";
/** The report shape every sub-agent is told to use. */
export const SUBAGENT_REPORT_TEMPLATE = [
  SUBAGENT_REPORT_MARKER,
  "Summary: <one or two sentences>",
  "Findings:",
  "- <what you found or did>",
  "Files changed:",
  '- <path> (or "none")',
  "Notes:",
  '- <anything the parent or user must know> (or "none")',
].join("\n");
/** ProcessManager's placeholder for a process that never wrote anything. */
const NO_OUTPUT = "(no output yet)";
const ROSTER_MAX = 30;
const KEEP_FINISHED_RUNS = 20;
const WATCH_MS = 500; // pump cadence while anything is running or unreported
const AGENT_NAME_RE = /^[A-Za-z0-9][\w.-]{0,63}$/;
const INVOKE_VERB_RE =
  /\b(?:invoke|delegate|spawn|launch|hand\s+(?:it\s+)?(?:off|over)|sub-?agents?)\b/i;
/**
 * A generic request to delegate ("use a sub-agent", "delegate this task").
 * The named-agent path is handled separately; this exists so the user can ask
 * for delegation without knowing an agent name, while an ordinary coding task
 * still never exposes the tool.
 */
const EXPLICIT_DELEGATION_RE =
  /\b(?:sub-?agents?|delegate\s+(?:this|it|the\s+task|the\s+work)|hand\s+(?:it\s+)?(?:off|over)|(?:spawn|launch|run|use|ask|start)\s+(?:another|one\s+more|a\s+new|new)\s+(?:sub-?agent|agent|one)?|(?:spawn|launch)\s+(?:another|one\s+more|a\s+new)\b)/i;
/**
 * Model families a user may name when asking for an ad-hoc sub-agent
 * ("spawn a gemini sub-agent", "have deepseek write the tests"). A model name
 * alone is not enough; it must sit next to a delegation verb.
 */
const ADHOC_MODEL_RE =
  /\b(?:gemini|glm|deepseek|qwen|kimi|grok|llama|mistral|claude|gpt(?:-[\w.]+)?|sonnet|opus|haiku|o[1-9](?:-mini)?)\b/i;
const DELEGATION_VERB_RE =
  /\b(?:spawn|launch|invoke|delegate|use|using|with|run|have|let|ask|send)\b/i;

/**
 * Persona for a sub-agent spawned by model without an `agents/*.md` file.
 * It is deliberately generic: the assignment carries the real context.
 */
export const ADHOC_PERSONA = [
  "You are a general-purpose sub-agent. Work autonomously in the parent's working directory.",
  "Read the relevant files before editing, keep changes scoped to the assignment, and verify your work.",
  "You have the normal tool set but cannot start other sub-agents and cannot ask the user questions.",
].join(" ");

export type AgentInfo = { name: string; file: string; summary: string };

export type InvokeDecision = {
  tool: "invoke_agent";
  /** Saved agent name, or empty when spawning an ad-hoc sub-agent by model. */
  agent: string;
  /** What the sub-agent should do. null hands over the user's request unchanged. */
  task: string | null;
  /** The parent's plan for this delegation, if the model supplied one. */
  plan: string[] | null;
  /** Optional model id to run the sub-agent on (when another model is better suited). */
  model?: string | null;
  /** true: keep working and receive the report when it finishes. Default: wait for it. */
  background: boolean;
  reasoning: string;
  /** Spawn N sub-agents for the same assignment/model (fan-out by count). */
  count?: number;
  /** Mixed fan-out specs. */
  tasks?: Array<{ agent?: string | null; task?: string | null; model?: string | null }>;
};

/** One entry in the array of sub-agents. */
export type SubAgentRun = {
  id: string; // "a1"
  procId: string; // id inside the host's private ProcessManager
  agent: string;
  startedAt: number;
  finishedAt?: number;
  status: "running" | "done" | "failed" | "killed";
  /**
   * Always a report, never empty: the child's structured report when it
   * produced one, otherwise a synthesized summary of what happened and any
   * partial output.
   */
  report: string;
  background: boolean;
  /** The model has already been given this result (as tool output or an injected message). */
  delivered: boolean;
  /** The user has already been shown this result ("sub-agent X is done, here is its report"). */
  shown: boolean;
};

/** Appended to the JSON-corrector message so the model knows this shape is valid. */
export const INVOKE_SCHEMA_HINT =
  ` To hand work to a saved sub-agent instead, output ` +
  `{"tool":"invoke_agent","agent":string,"task":string|null,"plan":string[]|null,"model":string|null,"reasoning":string}. ` +
  `To spawn an ad-hoc sub-agent with no agents/*.md file (e.g. a Gemini, GLM or DeepSeek model), set "agent" to null and "model" to that model id. ` +
  `Optionally set "model" to a better-suited model id; if that model fails due to API key/paywall/access, Tensor retries with the current model. ` +
  `Your plan is passed down to the child; sub-agents always run in the background and report back when done.`;

// ---------------------------------------------------------------------------
// Roster
// ---------------------------------------------------------------------------

function summarize(head: string): string {
  const frontmatter = head.match(/^---\s*\n([\s\S]*?)\n---/);
  const described = frontmatter?.[1]?.match(/^description:\s*(.+)$/im)?.[1];
  const firstLine = head
    .replace(/^---[\s\S]*?\n---/, "")
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  return (described ?? firstLine ?? "").replace(/\s+/g, " ").slice(0, 100);
}

/** Saved sub-agents: agents/*.md in the working directory. Empty when the folder is missing. */
export async function listAgents(cwd: string): Promise<AgentInfo[]> {
  const dir = join(cwd, "agents");
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.toLowerCase().endsWith(".md")).sort();
  } catch {
    return [];
  }
  const out: AgentInfo[] = [];
  for (const file of files.slice(0, ROSTER_MAX)) {
    const name = file.slice(0, -3);
    if (!AGENT_NAME_RE.test(name)) continue;
    let summary = "";
    try {
      summary = summarize((await readFile(join(dir, file), "utf8")).slice(0, 1_500));
    } catch {
      /* an unreadable file is still listed, just without a summary */
    }
    out.push({ name, file: join("agents", file), summary });
  }
  return out;
}

/** Accepts "reviewer", "@reviewer" or "reviewer.md". The result can never leave agents/. */
export function resolveAgent(
  cwd: string,
  raw: string,
): { ok: true; name: string; path: string } | { ok: false; error: string } {
  const name = raw.trim().replace(/^@/, "").replace(/\.md$/i, "");
  if (!AGENT_NAME_RE.test(name)) {
    return { ok: false, error: `"${raw}" is not a valid sub-agent name.` };
  }
  const dir = resolve(cwd, "agents");
  const path = resolve(dir, `${name}.md`);
  if (!path.startsWith(dir + sep) || !existsSync(path)) {
    return { ok: false, error: `No sub-agent named "${name}" (looked for agents/${name}.md).` };
  }
  return { ok: true, name, path };
}

// ---------------------------------------------------------------------------
// Model-facing pieces
// ---------------------------------------------------------------------------

/** Parses the invoke_agent tool call. Lenient about which field carries the name. */
export function parseInvokeDecision(parsed: unknown): InvokeDecision | null {
  if (!isRecord(parsed)) return null;
  if (parsed.tool !== "invoke_agent" && parsed.tool !== "invoke") return null;
  const str = (v: unknown): string | null =>
    typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  // The plan may arrive as an array or as a numbered block, exactly like the
  // normal step schema, and it is capped to the same eight steps.
  const plan = Array.isArray(parsed.plan)
    ? parsed.plan
    : typeof parsed.plan === "string"
      ? parsed.plan.split(/\n+/)
      : null;
  const count = typeof (parsed as any).count === "number" && Number.isFinite((parsed as any).count)
    ? Math.max(1, Math.min(20, Math.floor((parsed as any).count)))
    : undefined;
  const tasks = Array.isArray((parsed as any).tasks)
    ? (parsed as any).tasks
        .filter((t: any) => t && typeof t === "object")
        .slice(0, 20)
        .map((t: any) => ({ agent: str(t.agent), task: str(t.task) ?? str(t.content), model: str(t.model) ?? str(t.modelId) ?? str(t.model_id) }))
    : undefined;
  return {
    tool: "invoke_agent",
    agent: str(parsed.agent) ?? str(parsed.target) ?? str(parsed.targetFile) ?? "",
    task: str(parsed.task) ?? str(parsed.content),
    plan: plan
      ? plan
          .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          .map((s) => s.replace(/^\s*(?:\d+[.)]|[-*])\s*/, "").trim())
          .filter(Boolean)
          .slice(0, 8)
      : null,
    model: str(parsed.model) ?? str(parsed.modelId) ?? str(parsed.model_id),
    background: parsed.background === true,
    reasoning: typeof parsed.reasoning === "string" ? parsed.reasoning : "",
    ...(count ? { count } : {}),
    ...(tasks && tasks.length > 0 ? { tasks } : {}),
  };
}

/** System note describing saved and ad-hoc sub-agent delegation. */
export function invokeRulesMessage(agents: AgentInfo[]): ChatMessage {
  const list = agents.map((a) => `- ${a.name}${a.summary ? `: ${a.summary}` : ""}`).join("\n");
  return {
    role: "system",
    content:
      `SUB-AGENTS: you can hand work to a saved sub-agent or spawn an ad-hoc one on a specific model. ` +
      `It works on its own, out of the user's sight, in this same directory, and only its final report comes back to you.\n` +
      `To delegate, return {"tool":"invoke_agent","agent":"<name or null>","task":"<handoff brief>","model":"<optional model id>","reasoning":"..."}. ` +
      `To fan out multiple sub-agents in one call, add "count":N (same task/model) or "tasks":[{"task":"...","model":"...","agent":null}, ...] for mixed assignments. ` +
      `For an ad-hoc sub-agent (no agents/*.md file), omit "agent" and set "model" (e.g. a Gemini, GLM or DeepSeek model id). ` +
      `Format "task" as a handoff brief with these sections: Objective; Requirements; Decisions; Work State (Completed, Active, Blocked); Next Move; Relevant Files; Important Context. ` +
      `Leave "task" null to pass the user's request through unchanged. Set "model" only when another model is clearly better suited; ` +
      `if that model fails due to API key/paywall/access, Tensor retries with the current model and you must report what was tried, why it failed, and what was done.\n` +
      `It always runs in the background: this call returns immediately, and when it finishes its report ` +
      `(always produced, even when it fails or finds nothing) is shown to the user and added to your context ` +
      `automatically. Never poll for it and never claim its result before it arrives; use the report in your ` +
      `answer once it does.\n` +
      `Your current plan is passed down with the brief. Once delegated, the child owns that task: do not do it ` +
      `yourself, do not edit the same files, and do not repeat its work.\n` +
      `Invoke only when the user asks for it or the work clearly fits an agent's description, and never invoke ` +
      `the same agent twice for the same work.` +
      (list
        ? `\nAvailable sub-agents:\n${list}`
        : `\nNo saved sub-agents exist; use ad-hoc delegation by model.`),
  };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Did the user ask for a sub-agent? "@name" always counts; a bare name only counts next to an
 * invoke-style verb, so "what does the reviewer module do" does not trigger it. A generic
 * "use a sub-agent" / "delegate this task" counts too, because the user should not have to know
 * an agent's exact name to ask for delegation. Naming a model ("use deepseek for this") counts
 * as an ad-hoc delegation request even when no saved agents exist.
 */
export function detectInvokeIntent(
  task: string,
  agents: AgentInfo[],
): { strong: boolean; names: string[] } | null {
  const mentioned = (name: string, at: boolean): boolean =>
    new RegExp(`${at ? "@" : "(?:^|[^\\w@-])@?"}${escapeRe(name)}(?![\\w-])`, "i").test(task);

  const tagged = agents.filter((a) => mentioned(a.name, true)).map((a) => a.name);
  if (tagged.length > 0) return { strong: true, names: tagged };

  if (INVOKE_VERB_RE.test(task)) {
    const named = agents.filter((a) => mentioned(a.name, false)).map((a) => a.name);
    if (named.length > 0) return { strong: true, names: named };
  }

  if (EXPLICIT_DELEGATION_RE.test(task)) return { strong: true, names: [] };

  // "spawn a gemini sub-agent", "have deepseek write the tests", "use glm for
  // this" — ad-hoc delegation by model works even with no saved agents.
  if (ADHOC_MODEL_RE.test(task) && DELEGATION_VERB_RE.test(task)) {
    return { strong: true, names: [] };
  }

  return null;
}

const statusSummary = (run: Pick<SubAgentRun, "agent" | "status">): string => {
  switch (run.status) {
    case "done":
      return `${run.agent} finished.`;
    case "failed":
      return `${run.agent} failed before completing the assignment.`;
    case "killed":
      return `${run.agent} was stopped before completing the assignment.`;
    default:
      return `${run.agent} is still running.`;
  }
};

/**
 * Guarantee that a finished run carries a report.
 *
 * The prompt asks for a structured report, but the host cannot trust a child
 * process to follow it. A done run with no output, a crashed child, and a
 * killed child must still hand the parent a report that says what happened and
 * what (if anything) was found.
 */
export function ensureSubAgentReport(
  run: Pick<SubAgentRun, "agent" | "status">,
  raw: string,
): string {
  const text = raw.trim();
  const marker = text.toUpperCase().indexOf(SUBAGENT_REPORT_MARKER);
  let body = text;
  if (marker >= 0) {
    const report = text.slice(marker).trim();
    // A bare heading is not a report; fall through and synthesize one.
    if (report.length > SUBAGENT_REPORT_MARKER.length + 4) return report;
    body = report.slice(SUBAGENT_REPORT_MARKER.length).trim();
  }
  if (body === NO_OUTPUT) body = "";

  return [
    SUBAGENT_REPORT_MARKER,
    `Summary: ${statusSummary(run)}`,
    "Findings:",
    body || "- No findings were reported.",
    "Files changed:",
    "- none reported",
    "Notes:",
    body
      ? "- The sub-agent did not use the requested report format; its raw output is shown under Findings."
      : "- The sub-agent produced no output.",
  ].join("\n");
}

/** The report text, capped so one verbose child cannot flood the parent's transcript. */
const reportText = (r: SubAgentRun): string => {
  const text = r.report.trim() || ensureSubAgentReport(r, "");
  if (text.length <= SUBAGENT_RESULT_CHARS) return text;
  return `${text.slice(0, SUBAGENT_RESULT_CHARS)}\n…[report truncated at ${SUBAGENT_RESULT_CHARS} chars]`;
};

/** A finished run as hidden context for the parent model (not shown verbatim to user). */
export function formatFinished(r: SubAgentRun): string {
  const secs = Math.max(0, Math.round(((r.finishedAt ?? Date.now()) - r.startedAt) / 1000));
  const verb = r.status === "done" ? "finished" : r.status;
  return (
    `[Sub-agent "${r.agent}" (${r.id}) ${verb} after ${secs}s]\n` +
    `${reportText(r)}\n\n` +
    `INSTRUCTIONS FOR PARENT: Use this hidden report to answer follow-up questions. ` +
    `Do not dump the full report to the user. Give a short summary and ask if they have more questions. ` +
    `If the user asks for more work related to this same task, prefer re-asking the same sub-agent ("${r.agent}") with the right context; ` +
    `if that agent is unavailable, spawn a new sub-agent with this report as context.`
  );
}

/** Detect auth/paywall/access failures from sub-agent start or report text. */
export function isSubAgentAccessFailure(text: string): boolean {
  const s = text.toLowerCase();
  return (
    /\b(api[_ ]?key|missing key|invalid key|no key|not configured)\b/.test(s) ||
    /\b(unauthorized|authentication|auth failed|access denied|forbidden)\b/.test(s) ||
    /\b(paywall|payment required|billing|insufficient (?:credits|balance|quota|funds)|quota exceeded|plan limit|upgrade)\b/.test(
      s,
    ) ||
    /\b(402|401|403|404)\b/.test(s) ||
    /\b(?:unknown|invalid|unsupported)\s+model\b/.test(s) ||
    /\bmodel\b[^\n]*\b(?:not found|does not exist|no such)\b/.test(s)
  );
}

function shortSubAgentSummary(r: SubAgentRun, max = 320): string {
  const text = (r.report || "").trim().replace(/\s+/g, " ");
  if (!text) return r.status === "done" ? "No findings reported." : "No report was left.";
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/** User-facing completion notice (short). Full report stays in hidden model context. */
export function formatReportForUser(r: SubAgentRun): string {
  const secs = Math.max(0, Math.round(((r.finishedAt ?? Date.now()) - r.startedAt) / 1000));
  if (r.status === "done") {
    return (
      `\nSub-agent "${r.agent}" finished (${secs}s).\n` +
      `Summary: ${shortSubAgentSummary(r)}\n\n` +
      `Do you have follow-up questions? I can answer from its findings, or ask the same sub-agent to continue / spawn one with the right context.\n`
    );
  }
  const head = r.status === "failed" ? `failed after ${secs}s` : `was stopped after ${secs}s`;
  return `\nSub-agent "${r.agent}" ${head}.\nSummary: ${shortSubAgentSummary(r)}\n`;
}

// ---------------------------------------------------------------------------
// Building the command
// ---------------------------------------------------------------------------

export function buildSubAgentPrompt(a: {
  name: string;
  persona: string;
  userTask: string;
  assignment: string | null;
  /** The parent's persisted plan, handed down so the child continues it instead of re-planning. */
  parentPlan?: string[] | null;
  /** Where the persona came from; defaults to agents/<name>.md. */
  personaLabel?: string;
}): string {
  const personaSource = a.personaLabel ?? `agents/${a.name}.md`;
  const sections = [
    `${SUBAGENT_PROMPT_PREFIX} "${a.name}", started by a parent agent. ` +
      `Do only the assignment below, in this working directory. ` +
      `Nobody can answer questions during this run, so take the safest reasonable assumption and state it. ` +
      `You cannot invoke other agents.\n\n` +
      `A FINAL REPORT IS COMPULSORY. Even if you finish nothing, find nothing, are blocked, or hit an error, ` +
      `you must still end with the report below. Write it as the last thing you output, using exactly this shape:\n\n` +
      SUBAGENT_REPORT_TEMPLATE,
    `===== YOUR PERSONA (${personaSource}) =====\n${clipText(a.persona, PERSONA_CHAR_CAP).trim()}`,
    `===== ORIGINAL USER REQUEST =====\n${clipText(a.userTask, BRIEF_CHAR_CAP)}`,
  ];

  // The plan is the parent's artifact, so it travels with the delegation instead
  // of being printed to the user as a separate message.
  const plan = (a.parentPlan ?? []).map((s) => s.trim()).filter(Boolean);
  if (plan.length > 0) {
    sections.push(
      `===== PARENT PLAN =====\n${plan.map((s, i) => `${i + 1}. ${s}`).join("\n")}\n\n` +
        `The parent already owns this plan. Carry out only the part your assignment covers, ` +
        `do not repeat steps it has completed, and report which plan steps you finished.`,
    );
  }

  sections.push(
    `===== HANDOFF BRIEF (YOUR ASSIGNMENT) =====\n${
      a.assignment
        ? clipText(a.assignment, BRIEF_CHAR_CAP)
        : "Carry out the original user request above."
    }`,
  );

  return sections.join("\n\n");
}

/** POSIX single-quote escaping. Nothing user-controlled is ever interpolated unquoted. */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Shell command that relaunches this program's headless CLI.
 *  1. TENSOR_BIN, if set, is used verbatim (e.g. `bun run /abs/path/src/cli.ts`).
 *  2. Running from source (.ts): Bun plus src/cli.ts, which sits one folder above this file.
 *  3. Otherwise (built dist/cli.js, installed binary): the current Bun plus its entry script.
 * It deliberately does not use `bun dev:cli`: that only resolves inside this repo, and sub-agents
 * run in whatever project directory the user launched tensor from.
 */

const tensorCommand = (): string => {
  const cliTs = join(import.meta.dir, "..", "cli.ts");
  const fromSource = import.meta.path.endsWith(".ts") && existsSync(cliTs);
  const override = process.env.TENSOR_BIN?.trim();
  if (override && !fromSource) return override;
  const entry = fromSource ? cliTs : process.argv[1];
  return [process.execPath, entry]
    .filter((s): s is string => !!s)
    .map(shq)
    .join(" ");
};
export type SubAgentRunOpts = {
  cwd: string;
  /** Saved agent name. Ignored when `persona` is supplied (ad-hoc sub-agent). */
  agent: string;
  /** Ad-hoc label and persona; when set, no agents/*.md file is required. */
  name?: string;
  persona?: string;
  userTask: string;
  assignment: string | null;
  /** Parent's persisted plan, handed to the child so it continues the same plan. */
  parentPlan?: string[];
  modelId: string;
  decisionModelId?: string;
  /** Parent is in plan mode: the child is forced to read-only plan mode too. */
  plan: boolean;
  /** Parent already auto-approves commands (headless --yes). Never widened, only inherited. */
  yes: boolean;
  noWeb: boolean;
  /** Parent's own depth; the child gets depth + 1. */
  depth: number;
};

/** Resolves the agent and builds the shell command that runs it. */
export async function prepareSubAgentRun(
  o: SubAgentRunOpts,
): Promise<{ ok: true; name: string; label: string; cmd: string } | { ok: false; error: string }> {
  let name: string;
  let persona: string;

  if (o.persona !== undefined) {
    // Ad-hoc sub-agent: no agents/*.md file. The label is cosmetic, so a bad
    // name falls back to "adhoc" instead of failing the spawn.
    const raw = (o.name ?? o.agent ?? "").trim().replace(/^@/, "").replace(/\.md$/i, "");
    name = AGENT_NAME_RE.test(raw) ? raw : "adhoc";
    persona = o.persona.trim();
    if (!persona) return { ok: false, error: "Ad-hoc sub-agent persona is empty." };
  } else {
    const found = resolveAgent(o.cwd, o.agent);
    if (!found.ok) return found;
    name = found.name;
    persona = (await Bun.file(found.path).text()).trim();
    if (!persona) return { ok: false, error: `agents/${found.name}.md is empty.` };
  }

  const promptText = buildSubAgentPrompt({
    name,
    persona,
    userTask: o.userTask,
    assignment: o.assignment,
    parentPlan: o.parentPlan,
    personaLabel: o.persona !== undefined ? "ad-hoc persona" : undefined,
  });

  const flags = [
    `-p ${shq(promptText)}`,
    `-m ${shq(o.modelId)}`,
    o.plan ? "plan" : "build",
    o.decisionModelId &&
      o.decisionModelId !== o.modelId &&
      `--decision-model ${shq(o.decisionModelId)}`,
    o.yes && !o.plan && "--yes",
    o.noWeb && "--no-web",
    // The child is a focused worker, not a second full turn. Without this it
    // inherits the headless default (100 steps) and can outspend the parent.
    `--max-steps ${SUBAGENT_MAX_STEPS}`,
    // Otherwise the memory learner records the persona text as if the user had said it.
    "--no-memory",
    `--timeout ${SUBAGENT_TIMEOUT_SEC}`,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    ok: true,
    name,
    label: name,
    cmd: `env ${SUBAGENT_DEPTH_ENV}=${o.depth + 1} ${tensorCommand()} ${flags}`,
  };
}

// ---------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------

export type StartOpts = Omit<SubAgentRunOpts, "cwd" | "depth"> & {
  cwd?: string;
  background: boolean;
};

export class SubAgentHost {
  /** 0 for a normal run; a child runs at depth 1 and cannot start further sub-agents. */
  readonly depth = Number(process.env[SUBAGENT_DEPTH_ENV] ?? 0) || 0;

  /** Private registry: separate from the orchestrator's, so sub-agents stay hidden. */
  private readonly procs = new ProcessManager();
  /** The array of sub-agents. Running ones have status "running". */
  private readonly runs: SubAgentRun[] = [];
  private readonly listeners = new Set<(run: SubAgentRun) => void>();
  /** Fires once per run, after it has been claimed (buffered for the model + marked shown). */
  private readonly reportListeners = new Set<(run: SubAgentRun) => void>();
  /** Reports claimed by the pump but not yet consumed by the parent model. */
  private readonly pendingContext: string[] = [];
  private watcher: ReturnType<typeof setInterval> | undefined;
  private seq = 0;
  private startedInTask = 0;

  get enabled(): boolean {
    return this.depth < MAX_SUBAGENT_DEPTH;
  }

  /** Sub-agents started since the last beginTask(). */
  get startedThisTask(): number {
    return this.startedInTask;
  }

  /** Call once per user task: resets the per-task budget. */
  beginTask(): void {
    this.startedInTask = 0;
  }

  /** The saved sub-agents; empty inside a sub-agent so nothing is advertised there. */
  listAgents(cwd: string = process.cwd()): Promise<AgentInfo[]> {
    return this.enabled ? listAgents(cwd) : Promise.resolve([]);
  }

  /** Every sub-agent this session (newest last). Hidden by default; a TUI may show it. */
  list(): readonly SubAgentRun[] {
    return this.runs;
  }

  running(): SubAgentRun[] {
    return this.runs.filter((r) => r.status === "running");
  }

  /** Subscribe to "a sub-agent just stopped". Fires once per run, with its output in `report`. */
  onFinished(fn: (run: SubAgentRun) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /**
   * Subscribe to "a finished sub-agent has been claimed". Fires once per run, after the report
   * is buffered for the parent model and marked shown, so a UI can display it immediately —
   * no new turn needed. This is the pump's output; `onFinished` is the raw detection event.
   */
  onReport(fn: (run: SubAgentRun) => void): () => void {
    this.reportListeners.add(fn);
    return () => {
      this.reportListeners.delete(fn);
    };
  }

  /** Reports already shown to the user that the parent model has not consumed yet. */
  takePendingContext(): string[] {
    return this.pendingContext.splice(0);
  }

  /** Run the pump once by hand: detect exits and hand every finished run to onReport. */
  deliverNow(): void {
    this.sweep();
    this.deliverFinished();
  }

  async start(
    o: StartOpts,
  ): Promise<{ ok: true; run: SubAgentRun } | { ok: false; error: string }> {
    const fail = (error: string) => ({ ok: false as const, error });
    const cwd = o.cwd ?? process.cwd();

    if (!this.enabled) return fail("Sub-agents cannot invoke other sub-agents.");
    if (this.startedInTask >= MAX_INVOKES_PER_TASK) {
      return fail(`The sub-agent budget for this task (${MAX_INVOKES_PER_TASK}) is spent.`);
    }
    const live = this.running().length;
    if (live >= MAX_RUNNING_SUBAGENTS) {
      return fail(`${live} sub-agents are already running. Wait for one to finish.`);
    }

    try {
      const prepared = await prepareSubAgentRun({ ...o, cwd, depth: this.depth });
      if (!prepared.ok) return fail(prepared.error);

      // graceMs 0: don't hold the parent for the "is it up yet" startup window servers need.
      // A child that dies instantly is simply picked up by the next sweep as a failed run.
      const r = await this.procs.start({
        cmd: prepared.cmd,
        label: prepared.label,
        cwd,
        graceMs: 0,
      });
      this.ensureWatcher();
      if (r.kind === "duplicate") {
        return fail(`"${prepared.name}" is already working on exactly this task.`);
      }

      const run: SubAgentRun = {
        id: `a${++this.seq}`,
        procId: r.id,
        agent: prepared.name,
        startedAt: Date.now(),
        status: "running",
        report: "",
        background: o.background,
        delivered: false,
        shown: false,
      };
      this.runs.push(run);
      this.startedInTask++;
      this.sweep(); // an instant crash is recorded right away
      this.ensureWatcher();
      return { ok: true, run };
    } catch (e: unknown) {
      return fail(`Could not start the sub-agent: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Waits for a run to finish and hands back its result. If the user interrupts, the child is stopped. */
  async wait(run: SubAgentRun, isCancelled: () => boolean = () => false): Promise<SubAgentRun> {
    const exited = await this.procs.wait(run.procId, { isCancelled });
    if (!exited) await this.procs.kill(run.procId); // interrupted: stop the child and let it settle
    this.sweep();
    run.delivered = true; // the caller gets the result directly, so it must not be injected again
    run.shown = true; // and the parent writes the answer from it, so no separate report is needed
    return run;
  }

  /**
   * Blocks until at least one running sub-agent has stopped, the timeout passes, or the caller
   * cancels; then returns the runs that settled (and only those). Sub-agents always run in the
   * background, so this is how a step waits on them instead of spinning while they work, and
   * how the host gets reaped: sweep() kills a child that outlives its own deadline, so the wait
   * always terminates.
   */
  async waitForAny(
    timeoutMs: number,
    isCancelled: () => boolean = () => false,
  ): Promise<SubAgentRun[]> {
    const SLICE_MS = 200; // short enough to react to a cancel, long enough to stay cheap
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      this.sweep();
      if (this.runs.some((r) => r.status !== "running" && !r.delivered)) return this.takeFinished();
      if (this.running().length === 0) return [];
      if (isCancelled() || Date.now() >= deadline) return [];
      await new Promise<void>((done) => {
        // Keep this timer ref'd: waitForAny is awaited by a headless parent, and
        // the child process plus its pipes are unref'd. Without a ref'd handle a
        // run that is only waiting on a sub-agent would exit 0 silently instead
        // of waiting for the report.
        setTimeout(done, SLICE_MS);
      });
    }
  }

  /** Finished runs the parent has not seen yet. Marks them seen, so each is delivered once. */
  takeFinished(): SubAgentRun[] {
    this.sweep();
    const fresh = this.runs.filter((r) => r.status !== "running" && !r.delivered);
    for (const r of fresh) r.delivered = true;
    return fresh;
  }

  hasUnshown(): boolean {
    this.sweep();
    return this.runs.some((r) => r.status !== "running" && !r.shown);
  }

  /**
   * The pump's claim step. For every finished run the user has not been shown yet: buffer its
   * text for the parent model (once), mark it shown + delivered so prune() can free it, and
   * notify the onReport listeners. It runs from the watcher, so a report reaches the UI the
   * moment the child stops — no new turn required.
   */
  private deliverFinished(): void {
    for (const r of this.runs) {
      if (r.status === "running" || r.shown) continue;
      if (!r.delivered) this.pendingContext.push(formatFinished(r));
      r.shown = true;
      r.delivered = true;
      for (const fn of this.reportListeners) {
        try {
          fn(r);
        } catch {
          /* a bad listener must not break the agent */
        }
      }
    }
  }

  /** Model-facing note while some sub-agents are still working. Empty otherwise. */
  statusNote(): ChatMessage[] {
    const live = this.running();
    if (live.length === 0) return [];
    const list = live
      .map((r) => `${r.id} ${r.agent} (${Math.round((Date.now() - r.startedAt) / 1_000)}s)`)
      .join(", ");
    return [
      {
        role: "system",
        content:
          `SUB-AGENTS STILL WORKING (started by you, hidden from the user): ${list}. ` +
          `Their reports are added to your context automatically when they finish. ` +
          `Do not poll, do not wait for them, and do not claim their results before they arrive.`,
      },
    ];
  }

  async kill(id: string): Promise<void> {
    const run = this.runs.find((r) => r.id === id);
    if (run?.status === "running") await this.procs.kill(run.procId);
    this.sweep();
  }

  /** Live output snapshot for a sub-agent run (for transcript mirroring). */
  peek(id: string, lines = 120): { status: SubAgentRun["status"]; output: string; agent: string } | null {
    this.sweep();
    const run = this.runs.find((r) => r.id === id);
    if (!run) return null;
    const proc = this.procs.peek(run.procId, lines);
    return { status: run.status, output: proc?.output ?? run.report ?? "", agent: run.agent };
  }

  /** Kill running spawned sub-agent processes by saved agent name. */
  async killByAgentName(name: string): Promise<number> {
    const targets = this.runs.filter((r) => r.status === "running" && r.agent === name);
    await Promise.all(targets.map((r) => this.procs.kill(r.procId).catch(() => {})));
    this.sweep();
    return targets.length;
  }

  /** Call from the orchestrator's shutdown(). */
  async killAll(): Promise<void> {
    await this.procs.killAll();
    this.sweep();
    this.stopWatcher();
  }

  // ------------------------------------------------------------- internals

  /**
   * The detection step: looks at every running sub-agent, and for each one whose process has
   * stopped, records its status and output and tells the listeners. Cheap and idempotent, so it
   * runs from the watcher, from takeFinished() and from wait().
   */
  private sweep(): void {
    for (const run of this.runs) {
      if (run.status !== "running") continue;
      const p = this.procs.peek(run.procId, REPORT_LINES);
      if (p?.status === "running") {
        // Still alive. Reap it only once it has outlived its own hard deadline, so a wedged
        // child can never hold the parent open forever. The run drops out of running() here.
        const ageMs = Date.now() - run.startedAt;
        if (ageMs > (SUBAGENT_TIMEOUT_SEC + 30) * 1_000) {
          void this.procs.kill(run.procId).catch(() => {});
          run.finishedAt = Date.now();
          run.status = "killed";
          run.report = ensureSubAgentReport(
            run,
            `Stopped after ${Math.round(ageMs / 1_000)}s without finishing (deadline). ` +
              `Partial output:\n${p.output}`,
          );
          for (const fn of this.listeners) {
            try {
              fn(run);
            } catch {
              /* a bad listener must not break the agent */
            }
          }
        }
        continue;
      }
      run.finishedAt = p?.endedAt ?? Date.now();
      if (!p) {
        run.status = "failed";
        run.report = ensureSubAgentReport(
          run,
          "The sub-agent's record was lost before its result was read.",
        );
      } else if (p.status === "exited") {
        run.status = "done";
        run.report = ensureSubAgentReport(run, p.output);
      } else if (p.status === "killed") {
        run.status = "killed";
        run.report = ensureSubAgentReport(run, "Stopped before it finished.");
      } else {
        run.status = "failed";
        run.report = ensureSubAgentReport(
          run,
          `Exited with code ${p.exitCode ?? p.signal}${p.exitCode === 124 ? " (timed out)" : ""}.\n` +
            p.output,
        );
      }
      for (const fn of this.listeners) {
        try {
          fn(run);
        } catch {
          /* a bad listener must not break the agent */
        }
      }
    }
    this.prune();
  }

  /**
   * The pump. Runs while any sub-agent is working OR any finished report has not been claimed
   * yet, so a child's report is delivered within WATCH_MS of it stopping. Stops when there is
   * nothing left to do, so an idle host costs nothing.
   */
  private ensureWatcher(): void {
    if (this.watcher) return;
    const timer = setInterval(() => {
      this.sweep(); // detect exits
      this.deliverFinished(); // claim + buffer for the model + notify the UI
      if (this.running().length === 0 && !this.hasUnshown()) this.stopWatcher();
    }, WATCH_MS);
    (timer as unknown as { unref?: () => void }).unref?.(); // never keep the app alive
    this.watcher = timer;
  }

  private stopWatcher(): void {
    if (!this.watcher) return;
    clearInterval(this.watcher);
    this.watcher = undefined;
  }

  private prune(): void {
    const done = this.runs.filter((r) => r.status !== "running" && r.delivered && r.shown);
    for (const r of done.slice(0, Math.max(0, done.length - KEEP_FINISHED_RUNS))) {
      this.runs.splice(this.runs.indexOf(r), 1);
    }
  }
}
