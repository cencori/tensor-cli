import { dirname } from "node:path";
import { countTokens } from "gpt-tokenizer";
import askJev from "../hooks/askJev";
import type { Question } from "../providers/QuestionaireProvider";
import type { ChatMessage } from "../server/Models";
import type { classifyNextStep } from "./harness-jev-next-step-prompt";
import type { BgNeed } from "./harness-processes";
import { BG_TOOL_RULES } from "./harness-processes";
import type { nextStepSchema } from "./harness-schemas";
import { flattenRepoMap } from "./harness-utils";
import type { AgentPipelineContext } from "./pipe";
import type { SearchBudget } from "./webUtils/fireCrawlWebSearch";
// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
export const MAX_JSON_RETRIES = 3;
export const MAX_WRITES_PER_FILE = 10;
const MAX_VERIFY_CHARS = 4000;
export const CONTEXT_WINDOW_SIZE = 20;

// Fix type error where string was accessed with .error
export function ensureError(err: unknown): Error {
  if (err instanceof Error) return err;
  return new Error(typeof err === "string" ? err : JSON.stringify(err));
}

export const DECISION_MAX_TOKENS = 2500;
export const CONTENT_MAX_TOKENS = 10000;
export const SHELL_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type Decision = ReturnType<typeof nextStepSchema.parse>;
export type ToolName = NonNullable<Decision["tool"]>;

export const MODEL_PROVIDERS = [
  "GOOGLE",
  "CENCORI",
  "ANTIGRAVITY",
  "CODEX",
  "CLAUDE_CODE",
  "OPENCODE",
  "HERMES",
  "VENICE",
  "OPENAI",
  "DEEPSEEK",
  "ANTHROPIC",
  "GROQ",
];

export interface SalvagedDecision {
  tool?: string;
  targetFile?: string;
  target?: string;
  replacement?: string;
  cmd?: string;
  reasoning?: string;
}

interface ZodIssueLike {
  path?: ReadonlyArray<string | number>;
  message: string;
}

interface ZodErrorLike {
  issues?: ReadonlyArray<ZodIssueLike>;
  message?: string;
}

export const MUTATING_TOOLS: ReadonlySet<ToolName> = new Set([
  "write",
  "edit",
  "append",
  "delete",
] as ToolName[]);
export const VALID_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "glob",
  "lsp",
  "check",
  // Model-facing folded tools. The loop normalises these before execution.
  "bg",
  "ui",
  "computer",
  "lsp_install",
  "write",
  "edit",
  "append",
  "delete",
  "shell",
  "web_search",
  "bg_start",
  "bg_list",
  "bg_logs",
  "bg_kill",
  "browser",
  "figma",
  "design_compare",
  "mcp",
  "load_skill",
  "ask_user_question",
  "tool_help",
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_LEN = 200;

export function errorMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return clean(raw) || "unknown error";
}

/** Walk parsed JSON (including JSON-in-a-string) and pull out the human message. */
function dig(value: unknown, depth = 0): string | null {
  if (depth > 5) return null;

  if (typeof value === "string") {
    const s = value.trim();
    if (s.startsWith("{") || s.startsWith("[")) {
      try {
        return dig(JSON.parse(s), depth + 1);
      } catch {
        /* not JSON, treat as plain text */
      }
    }
    return s || null;
  }

  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["error", "message", "detail", "error_description"]) {
      if (key in obj) {
        const found = dig(obj[key], depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

function tidy(s: string): string {
  const out = s
    .replace(/\s*For more information on this error.*$/is, "") // drop boilerplate + dangling URL
    .replace(/\s+/g, " ")
    .trim();
  return out.length > MAX_LEN ? out.slice(0, MAX_LEN - 1) + "…" : out;
}

function clean(raw: string): string {
  const start = raw.indexOf("{");
  if (start === -1) return tidy(raw);

  // Anything before the JSON, minus trailing "(" / ":" / dashes
  const prefix = raw.slice(0, start).replace(/[\s(:—–-]+$/, "");

  let inner: string | null = null;
  const end = raw.lastIndexOf("}");
  if (end > start) {
    try {
      inner = dig(JSON.parse(raw.slice(start, end + 1)));
    } catch {
      /* truncated or malformed JSON: fall through and drop it */
    }
  }

  if (inner) return prefix ? `${prefix} (${tidy(inner)})` : tidy(inner);
  return tidy(prefix); // JSON unparseable: just drop it
}
// Exported — corrected from an earlier turn in this build-out. runAgent's
// tool loop calls this directly (checking needs_more_steps on parsed JSON),
// so it can't stay file-private the way it did in the original monolith.
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

export function summarizeZodError(e: unknown): string {
  if (!isRecord(e)) return "validation error";
  const err = e as ZodErrorLike;
  if (Array.isArray(err.issues)) {
    return err.issues
      .map((i) => `${(i.path ?? []).join(".") || "<root>"}: ${i.message}`)
      .join("; ");
  }
  return err.message ?? "validation error";
}

/**
 * Balanced-brace JSON extractor. Walks the string tracking strings/escapes/depth
 * so prose or braces around the payload don't break parsing.
 */
export function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * When the decision JSON is truncated mid-string, pull key fields out with
 * regex so we don't lose the entire step. We deliberately don't recover
 * write/append content — the raw-code call will regenerate it.
 */
export function salvagePartialDecision(text: string): SalvagedDecision | null {
  const grab = (key: string): string | undefined => {
    const re = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
    const m = re.exec(text);
    const captured = m?.[1];
    if (captured === undefined) return undefined;
    return captured.replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
  };
  const tool = grab("tool");
  const targetFile = grab("targetFile") ?? grab("file") ?? grab("target_file");
  const cmd = grab("cmd");
  if (!tool && !targetFile && !cmd) return null;
  return {
    tool,
    targetFile,
    target: grab("target"),
    replacement: grab("replacement"),
    cmd,
    reasoning: grab("reasoning"),
  };
}

export function truncateForContext(s: string): string {
  if (s.length <= MAX_VERIFY_CHARS) return s;
  const slice = s.slice(0, MAX_VERIFY_CHARS);
  const lastNewline = slice.lastIndexOf("\n");
  const cut = lastNewline > MAX_VERIFY_CHARS * 0.5 ? lastNewline : MAX_VERIFY_CHARS;
  return `${s.slice(0, cut)}\n...[truncated, ${s.length - cut} more characters]`;
}

/** Only unwrap if the object actually looks like a decision object. */
export function tryUnwrapDecisionJson(text: string): {
  unwrapped: string | null;
  wasWrapper: boolean;
} {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return { unwrapped: null, wasWrapper: false };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed)) return { unwrapped: null, wasWrapper: false };
    const looksLikeDecision = "tool" in parsed || "targetFile" in parsed;
    const content = parsed.content;
    if (looksLikeDecision && typeof content === "string") {
      return { unwrapped: content, wasWrapper: true };
    }
  } catch {
    /* legit code that happens to start with `{` */
  }
  return { unwrapped: null, wasWrapper: false };
}

// ---------------------------------------------------------------------------
// Conversational short-circuit
// ---------------------------------------------------------------------------

const MAX_CONVERSATIONAL_CHARS = 60;

/**
 * Pure small talk: greetings, farewells, gratitude, reactions and questions
 * about the agent itself. These are safe to answer without touching the repo
 * even in the middle of a conversation.
 */
const SOCIAL_PATTERNS: RegExp[] = [
  // greetings
  /^(hi|hey|hello|yo|sup|howdy)( there)?$/,
  /^(hi|hey|hello)( there)? (how are you( doing)?|how'?s it going( with you)?|what'?s up)$/,
  /^good (morning|afternoon|evening|night)$/,
  /^how('?s| is) it going( with you)?$/,
  /^how are you( doing)?$/,
  /^what'?s up$/,
  /^ping$/,

  // farewells
  /^(bye|goodbye|see ya|see you( later)?|later|take care|cya|gtg)$/,

  // gratitude
  /^(thanks|thank you|thx|ty|appreciate it|much appreciated)( (so|very) much)?$/,

  // reactions
  /^(lol|lmao|haha+|hehe+)$/,

  // meta — talking to the agent itself, not giving it a task
  /^(who are you|what can you do|what model are you|are you (there|still there)|you (there|good))$/,
];

/** Bare acknowledgements and yes/no. Casual on their own, but they may also be
 * answers to a pending question, so the pipeline treats them more carefully. */
const ACK_PATTERNS: RegExp[] = [
  /^(ok(ay)?|k|cool|nice|great|perfect|awesome|sweet|alright|noted|makes sense|understood|got it|sounds good|sure thing|of course|no problem|no worries|will do)$/,
  /^(yes|yeah|yep|yup|sure|no|nope|nah|maybe)$/,
];

/**
 * Underspecified replies: a bare reference ("it", "that", "the second one"), a
 * quality word ("better"), or an explicit non-answer ("whatever", "idk").
 *
 * These are neither chat nor a task the user actually described. Running
 * read-only recon on them makes the agent guess at scope, so the turn asks one
 * focused clarifying question instead — unless the previous assistant message
 * asked for a decision or proposed something concrete, in which case the reply
 * is an answer to that (`hasConcreteAntecedent`).
 */
const VAGUE_PATTERNS: RegExp[] = [
  // pronoun-only instructions
  /^(please )?(do|try|use|keep) (it|that|this|so)( please)?$/,
  /^(go ahead|go for it|proceed|continue|keep going|carry on|next|and then)$/,
  /^(go|start|proceed|continue)$/,
  /^(ok(ay)?|alright) (go|proceed|continue|start|do it)$/,
  /^(yes|yeah|yep|sure|ok|okay|alright) (do|go|try) (it|that|this|ahead|for it)$/,
  /^(can|could|will|would) you (please )?(do|try) (it|that|this)$/,
  /^(same|same thing|same again|same as before|like before|like that|as before)$/,
  /^(do|try) (the same|the same thing|that again)$/,

  // references to a previous option without naming it
  /^(the |that |this )?(first|second|third|last|other|previous) (one|option)$/,
  /^(option|number) (one|two|three|1|2|3)$/,
  /^(that|this|the other) (one|way|option|version)$/,

  // quality adjectives with no object
  /^(make|fix|change|update|improve|tweak|adjust|clean up) (it|that|this|things?)( (a bit|a little|some more|up|please|work|pop|better|nicer|cleaner|prettier|faster|slower|different|bigger|smaller|simpler))*$/,
  /^(better|nicer|cleaner|prettier|faster|slower|different|bigger|smaller|simpler|more|less)( please)?$/,

  // explicit non-answers
  /^(idk|i don't know|i do not know|dunno|not sure|unsure|no idea)$/,
  /^(whatever|anything|something|something like that|anything like that|up to you|you decide|you choose|your call|your choice|surprise me|as you (like|see fit)|whatever works|anything works)$/,
];

/** Phrases in a prior assistant message that make a short reply actionable. */
const ANTECEDENT_PATTERNS: RegExp[] = [
  /\?\s*$/,
  /\b(would you like|do you want|should i|shall i|want me to|which (one|option|file|part)|let me know|please confirm|proceed\?)\b/i,
  // A proposed plan or numbered next steps: "ok go" / "do it" is approval to
  // execute those steps, not small talk.
  /(?:^|\n)\s*(?:plan|next steps|steps|to do)\s*:/i,
  /(?:^|\n)\s*\d+[.)]\s+\S/,
];

/**
 * Explicit uncertainty openers. These may appear in a longer sentence, so they
 * are only treated as vague when the message contains no task signal or code
 * smell. "I don't know, something that makes the UI nicer" is vague; "I don't
 * know why login fails, please fix it" is a task.
 */
const VAGUE_OPENERS: RegExp[] = [
  /^(idk|i (really )?(don'?t|do not) know|dunno|no idea|not sure|unsure)\b/i,
  /^(whatever|anything|something|you (decide|choose|pick)|up to you|your call|surprise me)\b/i,
];

// Short filler/ack words — catches combinations the phrase list won't,
// e.g. "hey thanks", "ok cool no worries", without listing every permutation.
const CONVERSATIONAL_WORDS = new Set([
  "hi",
  "hey",
  "hello",
  "yo",
  "sup",
  "howdy",
  "bye",
  "goodbye",
  "later",
  "cya",
  "thanks",
  "thank",
  "thx",
  "ty",
  "appreciate",
  "appreciated",
  "ok",
  "okay",
  "k",
  "cool",
  "nice",
  "great",
  "perfect",
  "awesome",
  "sweet",
  "alright",
  "noted",
  "yes",
  "yeah",
  "yep",
  "yup",
  "sure",
  "no",
  "nope",
  "nah",
  "maybe",
  "lol",
  "lmao",
  "haha",
  "hehe",
  "please",
  "pls",
  "sorry",
  "np",
  "worries",
]);

const SOCIAL_WORDS = new Set([
  "hi",
  "hey",
  "hello",
  "yo",
  "sup",
  "howdy",
  "bye",
  "goodbye",
  "later",
  "cya",
  "thanks",
  "thank",
  "thx",
  "ty",
  "appreciate",
  "appreciated",
  "lol",
  "lmao",
  "haha",
  "hehe",
  "ping",
]);

// Signals that override any conversational match — a real task snuck in.
const CODE_SMELL_PATTERNS: RegExp[] = [
  /[`\\]/, // backticks, backslashes
  /\.\w{1,4}\b/, // file extensions
  /https?:\/\//, // urls
  /\b[a-z]+[A-Z][a-zA-Z]*\(/, // camelCase(...) calls
  /[{};]/, // code punctuation
  /\b\w+_\w+\b/, // snake_case
  /\b(exception|traceback|stack trace|error:)\b/i,
];

/** Imperatives and nouns that only appear when the user wants work done. */
const TASK_SIGNAL_PATTERNS: RegExp[] = [
  /\b(add|fix|refactor|update|write|read|delete|remove|create|build|implement|change|rename|move|run|test|install|explain|find|search|check|review|debug|investigate|make|generate|migrate|deploy|commit|push|merge|edit|append|replace|convert|optimize|improve|document|analyze|inspect|show)\b/i,
  /\b(file|files|repo|repository|project|code|function|component|test|tests|error|bug|issue|migration|script|config|package|import|export|line|lines|log|logs)\b/i,
];

function _hasCodeSmell(message: string): boolean {
  return CODE_SMELL_PATTERNS.some((p) => p.test(message));
}

/**
 * Local first-pass classifier. Runs before any model call so "hi" never costs
 * a JEV request or an investigation.
 *
 * - `social`: unmistakable small talk, safe in the middle of a conversation.
 * - `ack`: bare yes/no/ok — casual on its own, but may be an answer.
 * - `task`: code smells or work intent; keep the tool loop.
 * - `vague`: an underspecified reply that names no target; clarify instead of
 *   investigating work the user never described.
 * - `ambiguous`: short and neutral; let JEV decide when it is available.
 */
export type ConversationalKind = "social" | "ack" | "task" | "vague" | "ambiguous";

export function classifyConversational(message: string): ConversationalKind {
  const raw = message.trim();
  if (!raw) return "task";
  if (_hasCodeSmell(raw)) return "task";
  if (VAGUE_OPENERS.some((p) => p.test(raw)) && !TASK_SIGNAL_PATTERNS.some((p) => p.test(raw))) {
    return "vague";
  }
  if (raw.length > MAX_CONVERSATIONAL_CHARS) return "task";

  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "task";

  if (VAGUE_PATTERNS.some((p) => p.test(normalized))) return "vague";
  if (SOCIAL_PATTERNS.some((p) => p.test(normalized))) return "social";
  if (ACK_PATTERNS.some((p) => p.test(normalized))) return "ack";
  if (TASK_SIGNAL_PATTERNS.some((p) => p.test(raw))) return "task";

  const words = normalized.split(" ").filter(Boolean);
  if (words.length > 0 && words.length <= 6 && words.every((w) => CONVERSATIONAL_WORDS.has(w))) {
    return words.some((w) => SOCIAL_WORDS.has(w)) ? "social" : "ack";
  }

  return "ambiguous";
}

/** True only for messages that are certainly not a task. */
export function isClearlyConversational(message: string): boolean {
  const kind = classifyConversational(message);
  return kind === "social" || kind === "ack";
}

const STRONG_EXTERNAL_PATTERN = /\b(mcp|playwright|puppeteer|figma)\b/i;
const WEAK_EXTERNAL_PATTERN = /\bbrowser\b/i;
const DRIVE_VERB =
  /\b(use|call|run|open|go\s+to|navigate|visit|browse|drive|start|launch|click|type|fill|press|scroll|submit|capture|take)\b/i;
const UI_ADD_VERB = /\badd\b/i;
/**
 * Code markers that mean the request is about the repo, not about driving an
 * external tool. "use the playwright mcp to navigate" is a direct action;
 * "fix the playwright mcp code" is a coding task and keeps the normal recon.
 */
const CODE_TASK_PATTERN =
  /\b(file|code|coding|function|class|component|test|tests|bug|error|type|types|repo|repository|src\/|package|import|api|database|schema|migration|implementation|source)\b|\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|rb|css|scss|html|json|md|toml|yaml|yml)\b/i;

/**
 * A request to drive a configured external tool (MCP server, browser, Figma)
 * rather than inspect or change the workspace. Such turns should go straight to
 * the tool call: semantic search and read-only recon only surface source files
 * that the task does not need, and often pull the model away from the call.
 */
export function isDirectExternalAction(message: string): boolean {
  const text = message.trim();
  if (!text || text.length > 2_000) return false;
  const strong = STRONG_EXTERNAL_PATTERN.test(text);
  const weak = WEAK_EXTERNAL_PATTERN.test(text);
  if (!strong && !weak) return false;
  if (DRIVE_VERB.test(text)) return !CODE_TASK_PATTERN.test(text);
  // "add several todo items through Playwright MCP" is a UI action; a bare
  // "add ... to the browser app" is still a coding task.
  if (strong && UI_ADD_VERB.test(text)) return !CODE_TASK_PATTERN.test(text);
  return false;
}

/**
 * True when the message immediately before this turn asked for a decision or
 * proposed a concrete next action. A short vague reply ("do it", "the second
 * one") is then an answer to that message, not a request to guess at scope.
 */
export function hasConcreteAntecedent(messages: ChatMessage[]): boolean {
  const last = messages.at(-1);
  if (last?.role !== "assistant") return false;
  const text = last.content.trim();
  if (!text) return false;
  return ANTECEDENT_PATTERNS.some((pattern) => pattern.test(text));
}

/** Everything the turn pipeline knows before deciding to skip the agent loop. */
export type ConversationalGate = {
  kind: ConversationalKind;
  /** An ask_user_question is still waiting for an answer. */
  pendingQuestion: boolean;
  /** The message strongly asks for a sub-agent. */
  strongInvokeIntent: boolean;
  /** The message strongly asks for a background process. */
  strongBgIntent: boolean;
  isPlanMode: boolean;
  /** JEV's verdict for `kind === "ambiguous"`; ignored for the other kinds. */
  ambiguousIsChat?: boolean;
};

/**
 * Decide whether a turn may skip investigation and the tool loop.
 *
 * Clear small talk is allowed even in an ongoing conversation — that is the
 * point of the local classifier. Bare acknowledgements are allowed too unless
 * a question is pending, in which case the agent must process the answer.
 * Vague replies never take this path: they get a focused clarifying question
 * instead of an investigation. Ambiguous one-liners only short-circuit when
 * JEV explicitly says they are chat; otherwise the conservative answer is to
 * keep the agent.
 */
export function allowsConversationalShortCircuit(gate: ConversationalGate): boolean {
  if (gate.pendingQuestion) return false;
  if (gate.kind === "task" || gate.kind === "vague") return false;
  if (gate.kind === "ambiguous" && !gate.ambiguousIsChat) return false;
  if (gate.strongInvokeIntent) return false;
  if (!gate.isPlanMode && gate.strongBgIntent) return false;
  return true;
}

export async function isConversational(message: string): Promise<boolean> {
  const kind = classifyConversational(message);
  // Clear cases never reach the classifier model.
  if (kind === "social" || kind === "ack") return true;
  if (kind === "task" || kind === "vague") return false;

  try {
    const res = await askJev({
      state: message.trim(),
      model: "jev-latest",
      questions: {
        is_conversational: {
          type: "noul",
          instructions:
            "The user is greeting, chatting, or making small talk, rather than asking an informational question or requesting a task be executed.",
        },
      },
    });

    return (res?.answers?.is_conversational?.noul ?? 0) > 0.5;
  } catch {
    return false;
  }
} /**
 * Internal reasoning / classifier traces are never shown to the user unless
 * BASECODE_DEBUG is set. Every yield that would surface the agent's or Jev's
 * reasoning goes through this gate.
 */
export const DEBUG_TRACE = Boolean(process.env.BASECODE_DEBUG);

/**
 * Carriage return + ANSI "erase entire line". Yielding this before a progress
 * string makes the terminal rewrite the current line instead of stacking a new
 * one. Only works if deltas are written straight to a TTY.
 */
export const CLEAR_LINE = "\r\x1b[2K";

/**
 * webSearch() never throws into the agent loop; failures and budget rejections
 * come back as a wrapped block whose first body line starts with REJECTED: or
 * SEARCH FAILED:. This detects them so they are not logged as successful calls.
 */
export const WEB_SEARCH_FAILED_RE = /^\[Web search results[^\n]*\n(?:REJECTED|SEARCH FAILED):/;

// ---------------------------------------------------------------------------
// PERF: memory budgets
//
// Every one of these exists because some string used to be unbounded and got
// retained for the whole turn AND re-serialized into the request body on every
// subsequent model call. Bytes here are "live bytes × steps", not "live bytes".
// ---------------------------------------------------------------------------

/**
 * Hard cap on a single file-read output pushed into context. Larger files are
 * truncated with a hint to view other ranges via shell (sed -n / grep -n).
 */
export const TOOL_OUTPUT_CHAR_CAP = 8_000;

/** Hard cap on bytes buffered from a child process's stdout/stderr. */
export const SHELL_OUTPUT_BYTE_CAP = 256_000;

/** Rolling tail of user-facing output kept on ctx.result for bookkeeping. */
export const RESULT_TAIL_CHARS = 8_000;

/** Per-file and total caps when slurping the repo for `/init`'s generated guide. */
export const INIT_PER_FILE_CHAR_CAP = 8_000;
export const INIT_TOTAL_DUMP_CHAR_CAP = 200_000;

// ---------------------------------------------------------------------------
// TOKEN BUDGET KNOBS
//
// These are the levers that decide what every decision / classifier / synthesis
// request carries. Tune them with BASECODE_DEBUG=1, which prints the estimated
// size of each decision request.
// ---------------------------------------------------------------------------

/**
 * Total chars of file-read / verified-contents / large shell output kept in
 * full in the decision context. Older ones are replaced by a one-line stub
 * (the file can be read again). 14k chars covers the newest read plus a small
 * working set; the newest heavy message is always kept even if it exceeds this.
 */
export const HEAVY_KEEP_CHARS = 14_000;

/** Max chars of `git diff` embedded in the task description. */
export const DIFF_CHAR_CAP = 4_000;

/** Max chars of the compact repo map sent to the decision model. */
export const REPO_MAP_CHAR_CAP = 4_000;
export const JEV_REPO_MAP_CHAR_CAP = 2_500;

/** What the classifier ("Jev") gets of the task and of the recent context. */
export const JEV_TASK_CHAR_CAP = 3_000;
export const JEV_TAIL_MSGS = 3;
export const JEV_TAIL_CHARS = 1_500;

/**
 * The repo guide (`TENSOR.md` / `AGENTS.md`) is no longer inlined on every
 * call. On a turn where the agent used no tools at all (pure Q&A), the final
 * answer gets this much of it so "what does this project do?" is still answered
 * from the real overview.
 */
export const SYNTHESIS_OVERVIEW_CHARS = 3_000;

/** How often live reconnect notices are flushed while a model call is in flight. */
export const NOTICE_POLL_MS = 250;

// ---------------------------------------------------------------------------
// VISION (image attachments)
//
// Every image is described by ONE fixed, cheap vision model, called through the
// shared/bundled Cencori client (your own key), no matter which model or
// provider the user picked for the agent. Change the model here and nowhere else.
// ---------------------------------------------------------------------------
export const VISION_MODEL_ID = "gemini-2.5-flash"; // <- set to the cheap vision id Cencori exposes
export const VISION_MAX_TOKENS = 1_200;
export const VISION_TIMEOUT_MS = 60_000;
export const VISION_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const VISION_CONCURRENCY = 3;

export const VISION_SYSTEM_PROMPT =
  "You describe images for a coding agent that cannot see them. " +
  "Transcribe all visible text, code, error messages and numbers verbatim. " +
  "Then describe layout, UI elements, colours, diagrams and anything relevant to a software task. " +
  "Be factual and compact (under 400 words) and do not speculate about intent. " +
  "Reply with the description only.";

// ---------------------------------------------------------------------------
// TOOL-CALL GUARD
//
// User-facing streams (conversational reply, final synthesis) must never show a
// decision package like {"tool": null, "reasoning": "...", ...}. This hides ONLY
// that package (and a ```json fence around it); every other character streams
// through untouched. Where a package had a "reasoning" string, that string is
// shown in its place.
// ---------------------------------------------------------------------------
// --- guard:start ---

/**
 * Start of a decision-shaped object anywhere in a stream.
 *
 * The last group covers the tool-call dialects other models emit instead of
 * Tensor's `{"tool": ...}`: `{"action": "...", "action_input": {...}}`,
 * `{"tool_name": ...}`, `{"function_call": ...}`, `{"tool_calls": [...]}` and
 * the OpenAI function shape. They must be buffered too, or the raw JSON leaks
 * into the final answer.
 */
export const DECISION_JSON_START_RE =
  /\{\s*"(?:tool|reasoning|need_more_steps|requires_confirmation|action|action_input|tool_name|tool_input|tool_calls|function_call|recipient_name|name)"\s*:/;

/** A possible partial start (`{`, `{"to`, `{"tool"`, ...) split across chunk boundaries. */
export const DECISION_JSON_PREFIX_RE = /^\{\s*(?:"[a-z_]{0,24}"?\s*:?)?$/;

/** A complete ```json fence at the end of some text, and a possibly partial one. */
export const DECISION_JSON_FENCE_TAIL_RE = /```(?:json)?\s*$/i;
export const DECISION_JSON_PARTIAL_FENCE_RE = /(?:`{1,2}|```(?:j(?:s(?:o(?:n)?)?)?)?\s*)$/i;

/** Longest stretch of text held back while waiting to see if it becomes a package. */
export const DECISION_JSON_HOLD_CHARS = 40;

/**
 * Start/end of an XML tool-call block. Models that are not native-tool
 * providers sometimes answer with one of these instead of the compact JSON:
 *
 *   <| | DSML | | calls> ... </ | | DSML | | calls>
 *   <function_calls><invoke name="...">...</invoke></function_calls>
 *   <tool_call>name<arg_key>...</arg_key><arg_value>...</arg_value></tool_call>
 *
 * They are calls, not prose, so the user-facing stream must not print them.
 */
export const DECISION_XML_START_RE =
  /<\s*[|\uFF5C][ \t|\uFF5C]*DSM?L[ \t|\uFF5C]*calls\b[^>]*>|<\s*function_calls\b[^>]*>|<\s*tool_call\b[^>]*>|<\s*tool\s+calls\b[^>]*>|<\s*tool\s+invoke\b[^>]*>|<\s*call\b[^>]*\btool\s*=|<\s*[|\uFF5C]\s*tool\s*[|\uFF5C]?\s*>/i;

export const DECISION_XML_END_RE =
  /<\s*\/\s*[|\uFF5C][ \t|\uFF5C]*DSM?L[ \t|\uFF5C]*calls\b[^>]*>|<\s*\/\s*function_calls\b[^>]*>|<\s*\/\s*tool_call\b[^>]*>|<\s*\/\s*tool\s+calls\b[^>]*>|<\s*\/\s*tool\s+invoke\b[^>]*>|<\s*\/\s*call\b[^>]*>|<\s*(?:[|\uFF5C]\s*\/|\/\s*[|\uFF5C])\s*tool\s*[|\uFF5C]?\s*>/i;

/**
 * How many characters of a `<| tool |>` call at the start of `s` are complete.
 *
 * This dialect has no single closing tag: the call is `<| tool |>name`, an
 * optional `</| tool | >`, then a JSON argument object. Returns -1 while more
 * input is needed, or the number of characters to consume.
 */
export function anglePipeCallLength(s: string): number {
  const open = /^<\s*\|\s*tool\s*\|?\s*>/i.exec(s);
  if (!open) return -1;
  let pos = open[0].length;
  const rest = s.slice(pos);
  const named = /^\s*([A-Za-z_$][\w$]*)/.exec(rest);
  if (!named) return rest.trim() === "" ? -1 : pos;
  pos += named[0].length;
  // The closing marker can arrive in pieces; wait until it is complete.
  if (/^\s*<\s*\|\s*\/?/.test(s.slice(pos))) {
    const close = /^\s*<\s*\|\s*\/\s*tool\s*\|?\s*>/.exec(s.slice(pos));
    if (!close) return -1;
    pos += close[0].length;
  }
  const after = s.slice(pos);
  const lead = after.length - after.trimStart().length;
  if (after.trim() === "") return -1; // arguments may still be arriving
  const brace = after.indexOf("{");
  if (brace === -1 || after.slice(0, brace).trim() !== "") {
    // No argument object: the call is just the marker and the name.
    return pos + lead;
  }
  const end = jsonObjectEnd(after, brace);
  if (end < 0) return -1;
  const tail = /^\s*<\s*\|\s*\/\s*tool\s*\|?\s*>/.exec(after.slice(end));
  return pos + (tail ? end + tail[0].length : end);
}


/** A possibly-partial XML tool-call start at the end of a chunk. */
const DECISION_XML_PARTIAL_RE =
  /<\s*(?:\/\s*)?(?:[|\uFF5C][ \t|\uFF5C]*[A-Za-z]{0,8}(?:[ \t|\uFF5C]+[A-Za-z]{0,8})?[ \t|\uFF5C]*>?|(?:call|tool_call|tool|function_calls|invoke|parameter)\b[\w\s|="'{}:,\-./\\[\]]*)?$/i;

/** Where to cut `s` so a possible XML call start is not printed before it completes. */
export function decisionXmlHoldFrom(s: string): number {
  const lt = s.lastIndexOf("<");
  if (lt < 0 || s.length - lt > DECISION_JSON_HOLD_CHARS) return s.length;
  return DECISION_XML_PARTIAL_RE.test(s.slice(lt)) ? lt : s.length;
}

/**
 * Sanitise a *completed* reply before it is shown as a final answer.
 *
 * The streaming guard already hides packages, but a provider can hand back a
 * whole reply at once (native tool calls, or a gateway that ignores the text
 * protocol). Cutting at the first real package start guarantees the markup
 * never reaches the UI even when parsing failed, while leaving ordinary JSON
 * in prose untouched.
 */
export function stripToolCallMarkup(text: string): string {
  // A package that starts with `reasoning`/`name` alone could equally be prose,
  // so only cut on keys that unambiguously introduce a call.
  const strongJson = /\{\s*"(?:tool|tool_name|tool_calls|function_call|action|action_input)"\s*:/.exec(
    text,
  );
  const xml = DECISION_XML_START_RE.exec(text);
  const cuts = [strongJson?.index ?? -1, xml?.index ?? -1].filter((i) => i >= 0);
  const head = cuts.length > 0 ? text.slice(0, Math.min(...cuts)) : text;
  return head.replace(/```[a-z]*\s*$/i, "").trim();
}

/**
 * Tool-call objects from other agent protocols. Tensor's own protocol uses
 * `tool`, but a decision model sometimes answers in a different dialect
 * (`{"action":"dts_run_command","action_input":{...}}`). Those are still tool
 * calls, not prose, so the user-facing stream must not print them.
 */
export const isAlternativeToolCallShaped = (v: unknown): v is Record<string, unknown> => {
  if (!isRecord(v)) return false;
  if (typeof v.action === "string" && ("action_input" in v || "input" in v || "args" in v)) {
    return true;
  }
  if (typeof v.tool_name === "string") return true;
  if (typeof v.recipient_name === "string") return true;
  if ("tool_calls" in v || "function_call" in v) return true;
  if (isRecord(v.function) && typeof v.function.name === "string") return true;
  return (
    typeof v.name === "string" &&
    ("arguments" in v || "parameters" in v || "input" in v) &&
    !("reasoning" in v)
  );
};

export const isDecisionShaped = (v: unknown): v is Record<string, unknown> =>
  isRecord(v) &&
  (("tool" in v && (v.tool === null || typeof v.tool === "string")) ||
    ("reasoning" in v &&
      ("need_more_steps" in v || "needs_more_steps" in v || "requires_confirmation" in v)) ||
    isAlternativeToolCallShaped(v));

/** End index (exclusive) of the balanced JSON object starting at s[start], or -1 if incomplete. */
export function jsonObjectEnd(s: string, start: number): number {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Pulls the "reasoning" string out of a package that is malformed or cut off. */
export function salvageReasoning(partial: string): string {
  const raw = /"reasoning"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(partial)?.[1];
  if (raw === undefined) return "";
  try {
    return String(JSON.parse(`"${raw}"`)).trim();
  } catch {
    return raw.trim();
  }
}

/**
 * What the user sees in place of one complete JSON object: its reasoning text (or
 * nothing) when it is a tool-call package, the object itself when it is not.
 */
export function decisionPackageText(json: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return salvageReasoning(json);
  }
  if (!isDecisionShaped(parsed)) return json; // not a tool call: leave it alone
  return typeof parsed.reasoning === "string" ? parsed.reasoning.trim() : "";
}

/** Where to cut `s` so text that might still turn into a package (or its fence) is held back. */
export function decisionJsonHoldFrom(s: string): number {
  let hold = s.length;
  const open = s.lastIndexOf("{");
  if (
    open >= 0 &&
    s.length - open <= DECISION_JSON_HOLD_CHARS &&
    DECISION_JSON_PREFIX_RE.test(s.slice(open))
  ) {
    hold = open;
  }
  // A ```json fence right before the held text (or at the very end) belongs to the package.
  const fence = DECISION_JSON_PARTIAL_FENCE_RE.exec(s.slice(0, hold));
  if (fence && fence.index >= hold - DECISION_JSON_HOLD_CHARS) hold = fence.index;
  return hold;
}

/**
 * Wraps a user-facing stream so tool-call packages never reach the UI. Everything
 * else passes straight through chunk by chunk, with at most ~40 characters held back
 * at a chunk boundary while a possible package start is being recognised.
 */
export async function* guardDecisionJson(
  source: AsyncIterable<{ delta: string }>,
): AsyncGenerator<{ delta: string }, void, void> {
  let pending = "";
  let inPackage = false;
  let inXmlCall = false;
  let inPipeCall = false;
  let dropCloseFence = false;

  for await (const chunk of source) {
    const d = chunk.delta;
    if (!d) continue;
    pending += d;

    for (;;) {
      if (inPackage) {
        const end = jsonObjectEnd(pending, 0);
        if (end < 0) break; // package still streaming in
        const text = decisionPackageText(pending.slice(0, end));
        pending = pending.slice(end);
        inPackage = false;
        if (text) yield { delta: text };
        continue;
      }

      if (inXmlCall) {
        if (inPipeCall) {
          // The pipe dialect ends after its JSON arguments, not at the first
          // closing marker (which sits right after the tool name).
          const length = anglePipeCallLength(pending);
          if (length < 0) break; // still streaming in
          pending = pending.slice(length);
          inXmlCall = false;
          inPipeCall = false;
          continue;
        }
        const end = DECISION_XML_END_RE.exec(pending);
        if (!end) break; // still streaming in
        pending = pending.slice((end.index ?? 0) + end[0].length);
        inXmlCall = false;
        continue;
      }

      if (dropCloseFence) {
        const t = pending.trimStart();
        if (t === "" || /^`{1,2}$/.test(t)) break; // the closing fence may still be arriving
        dropCloseFence = false;
        if (t.startsWith("```")) pending = t.slice(3);
      }

      const xml = DECISION_XML_START_RE.exec(pending);
      const hit = DECISION_JSON_START_RE.exec(pending);
      const xmlAt = xml?.index ?? -1;
      const jsonAt = hit?.index ?? -1;

      if (xmlAt >= 0 && (jsonAt < 0 || xmlAt < jsonAt)) {
        const head = pending.slice(0, xmlAt);
        pending = pending.slice(xmlAt);
        // A self-closing <call ... /> has no closing tag to wait for; drop it
        // and keep scanning instead of buffering the rest of the answer.
        const openTag = xml?.[0] ?? "";
        if (/\/>\s*$/.test(openTag)) {
          pending = pending.slice(openTag.length);
          const keep = DECISION_JSON_FENCE_TAIL_RE.test(head)
            ? head.replace(DECISION_JSON_FENCE_TAIL_RE, "")
            : head;
          if (keep) yield { delta: keep };
          continue;
        }
        inXmlCall = true;
        inPipeCall = /^<\s*\|\s*tool/i.test(openTag);
        const fenced = DECISION_JSON_FENCE_TAIL_RE.test(head);
        if (fenced) dropCloseFence = true;
        const keep = fenced ? head.replace(DECISION_JSON_FENCE_TAIL_RE, "") : head;
        if (keep) yield { delta: keep };
        continue;
      }

      if (jsonAt >= 0) {
        const head = pending.slice(0, jsonAt);
        const fenced = DECISION_JSON_FENCE_TAIL_RE.test(head);
        pending = pending.slice(jsonAt);
        inPackage = true;
        dropCloseFence = fenced;
        const keep = fenced ? head.replace(DECISION_JSON_FENCE_TAIL_RE, "") : head;
        if (keep) yield { delta: keep };
        continue;
      }

      const hold = Math.min(decisionJsonHoldFrom(pending), decisionXmlHoldFrom(pending));
      const out = pending.slice(0, hold);
      pending = pending.slice(hold);
      if (out) yield { delta: out };
      break;
    }
  }

  if (inPackage) {
    // Stream ended mid-package: never show the raw JSON, keep only reasoning if it arrived whole.
    const text = salvageReasoning(pending);
    if (text) yield { delta: text };
  } else if (inXmlCall) {
    // Stream ended mid-call: the markup is never shown.
  } else if (dropCloseFence && /^[\s`]*$/.test(pending)) {
    // Only the closing fence of a stripped package is left.
  } else if (pending) {
    yield { delta: pending };
  }
}
// --- guard:end ---

export const basecodePointer = (file: string): string =>
  `${file} exists in the repo (architecture, conventions, commands) but is NOT inlined, to save tokens. ` +
  'Read it once with the "read" tool if the task needs project background; it is the project guide, so prefer it over README.md. Skip it for self-contained tasks.';
export const NO_BASECODE_NOTE =
  "No TENSOR.md or AGENTS.md yet; fall back to README.md for project background (the user can run /init to generate a guide).";

/** Cheap check for whether the user's task names a git action (enables the detailed git rules). */
export const GIT_INTENT =
  /\b(git|commit|committed|merge|push|pull|rebase|branch|branches|checkout|stash|tag|cherry-?pick|reset|revert|amend)\b/i;

/**
 * Cheap check for UI/design work. When true the decision prompt includes the
 * UI policy (browser, Figma, states, render verification); otherwise that block
 * is omitted to keep the per-step prompt small.
 */
export const UI_INTENT =
  /\b(ui|ux|figma|design|layout|css|tailwind|styles?|styling|responsive|viewport|browser|screenshot|frontend|front-end|landing|dashboard|modal|button|typography|fonts?|spacing|pixel|component|page|screen)\b|https?:\/\/(?:www\.)?figma\.com\//i;

/** Compact, always-on reminder of the per-tool field rules (the full rules live in the system prompt). */
export const NO_INLINE_CONTENT_RULE: ChatMessage = {
  role: "system",
  content:
    `OUTPUT REMINDER: "write"/"append": set "content" to "" (the file is generated separately; never inline source). ` +
    `"edit": "target" and "replacement" REQUIRED, copied verbatim from shown contents. ` +
    `"shell": "cmd" REQUIRED (literal). "web_search": "content" = a 3-10 word query, no secrets/paths/code. ` +
    `"grep"/"glob": "content" REQUIRED (regex/pattern); "targetFile" optional relative scope. ` +
    `"lsp": "targetFile" + "operation" = diagnostics|symbols|definition|references|hover|format|organizeImports|rename; navigation/rename also needs 1-based line/character, and rename needs "replacement" = new name. ` +
    `"lsp_install": "content" = language or server id (e.g. rust, pyright); no targetFile. ` +
    `"check": "operation" = auto|types|test|lint|build; optional "targetFile" scopes tests to one file or directory. ` +
    `"browser": "operation" = open|snapshot|screenshot|click|type|press|scroll|eval|tabs|select|back|forward|reload|resize|console|network|url|close; "content" = URL/selector/JS/key, "target" = typed text or scroll amount. ` +
    `"figma": "operation" = node|code|tokens|metadata|image|file|styles|url; "content" = the Figma file URL (MCP-first: file open in Figma desktop). ` +
    `"design_compare": "content" = Figma URL with ?node-id=…, "target" = live page URL, "replacement" = optional selector. ` +
    `"mcp": "operation" = servers|tools|call; "content" = server, "target" = tool, "replacement" = JSON args. ` +
    `"load_skill": "content" = exact skill name or stash/skill from the AVAILABLE STASHED SKILLS block; no targetFile. ` +
    `"bg_start": "cmd" REQUIRED, "target" optional label; "bg_logs"/"bg_kill": "target" = id/name/port; "bg_list": nothing else. ` +
    `"reasoning": follow any REFLECTION instruction; otherwise ONE short sentence. Keep the rest of the JSON within ${DECISION_MAX_TOKENS} tokens. ` +
    `For project background read TENSOR.md or AGENTS.md (not inlined) before README.md; use README.md only when neither exists. If no guide exists, suggest /init.`,
};

/** The background-process tool rules, as one reusable system message. */
export const BG_RULES_MESSAGE: ChatMessage = { role: "system", content: BG_TOOL_RULES };

// ---------------------------------------------------------------------------
// Questions (agent -> user)
//
// The agent asks through the "ask_user_question" tool. The orchestrator parses
// that tool itself (like the bg_* tools) so the shared decision schema does not
// need to know about it. Questions live in `orchestrator.questions`; `isAnswered`
// is derived from them; `ignore` wipes them and everything asked so far.
// ---------------------------------------------------------------------------

/** At most this many ask_user_question calls per task (per user message). */
export const MAX_ASKS_PER_TASK = 2;
export const ASK_MAX_QUESTIONS = 4;
export const ASK_MAX_OPTIONS = 4;
export const ASK_MAX_QUESTION_CHARS = 400;
export const ASK_MAX_OPTION_CHARS = 120;

/** Tools that change things; held back while questions are pending. */
export const PENDING_BLOCKED_TOOLS = new Set<string>([
  "write",
  "edit",
  "append",
  "delete",
  "lsp_install",
  "shell",
  "bg_start",
  // Folded fallbacks: a valid action normalises to one of the names above, but
  // an unknown action must not slip past the question hold.
  "bg",
  "ui",
  "browser",
  "design_compare",
  "mcp",
]);

/**
 * Everything the question machinery injects into model context starts with one
 * of these markers, so an "ignore" can find and remove it again.
 */
export const QUESTION_CONTEXT_RE =
  /^\[(?:USER ANSWER\vert{}QUESTIONS ASKED)\]|^[System] QUESTIONS:/;

/** The visible question block shown to the user; stripped from history on ignore. */
export const QUESTION_BLOCK_RE = /\? Questions for you \(\d+\):\n(?: {2}\d+\. .*\n)+\n?/g;

export type QuestionsListener = (questions: Question[], isAnswered: boolean) => void;

export type AskQuestionInput = { question: string; options: string[] };
export type AskDecision = { questions: AskQuestionInput[]; ignore: boolean; reasoning: string };

export const clipText = (s: string, n: number): string =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;

export function cleanAskOptions(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const o of v) {
    if (typeof o !== "string") continue;
    const t = o.replace(/\s+/g, " ").trim().slice(0, ASK_MAX_OPTION_CHARS);
    const key = t.toLowerCase();
    if (!t || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= ASK_MAX_OPTIONS) break;
  }
  return out;
}

/**
 * Parses an "ask_user_question" decision. Accepts either the original single
 * {question, options} form or {questions: [{question, options}, ...]}, plus
 * {ignore: true} to drop everything pending. Returns null for any other tool.
 */
export function parseAskDecision(parsed: unknown): AskDecision | null {
  if (!isRecord(parsed) || parsed.tool !== "ask_user_question") return null;

  const rawItems: unknown[] = [];
  if (Array.isArray(parsed.questions)) rawItems.push(...parsed.questions);
  else if (typeof parsed.question === "string") {
    rawItems.push({ question: parsed.question, options: parsed.options });
  }

  const questions: AskQuestionInput[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    let text = "";
    let options: string[] = [];
    if (typeof item === "string") {
      text = item;
    } else if (isRecord(item) && typeof item.question === "string") {
      text = item.question;
      options = cleanAskOptions(item.options);
    }
    text = text.replace(/\s+/g, " ").trim().slice(0, ASK_MAX_QUESTION_CHARS);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    questions.push({ question: text, options });
    if (questions.length >= ASK_MAX_QUESTIONS) break;
  }

  return {
    questions,
    ignore: parsed.ignore === true,
    reasoning: typeof parsed.reasoning === "string" ? parsed.reasoning.slice(0, 1_000) : "",
  };
}

/** Always-on description of the extended ask_user_question contract. */
export const QUESTIONS_RULE: ChatMessage = {
  role: "system",
  content:
    `ASK TOOL: return {"tool":"ask_user_question","questions":[{"question":"...","options":["...","..."]}],"reasoning":"...","need_more_steps":true}. ` +
    `1-${ASK_MAX_QUESTIONS} self-contained questions, 2-${ASK_MAX_OPTIONS} mutually exclusive options each (recommended first) or an empty array for open questions. ` +
    `All other fields null. The user sees a questionnaire; then you MUST stop and wait. Never ask while a question is pending, ` +
    `never re-ask something already answered, at most ${MAX_ASKS_PER_TASK} asks per task. ` +
    `To drop pending questions, return {"tool":"ask_user_question","ignore":true,"reasoning":"..."}.`,
};

export type JevChoice = Awaited<ReturnType<typeof classifyNextStep>>;

/**
 * Stand-in for the classifier when the user explicitly asked to start / stop a
 * process. Jev doesn't know the bg tools and tends to answer "shell" or "none",
 * which would either block the server or end the turn before it acts.
 */
export const JEV_BYPASS = {
  unavailable: true,
  tool: "none",
  needMoreSteps: false,
  confidence: 0,
  reasoning: "",
} as unknown as JevChoice;

// ---------------------------------------------------------------------------
// Project memory (~/.basecode/<folder>/MEMORY.MD)
//
// A small, bullet-per-lesson file the agent maintains itself. Loaded once in
// init(), injected into every model call that benefits from it, and updated in
// the background at the end of a turn when the user corrected/instructed the
// agent or the turn changed something. The next session loads it from disk.
// ---------------------------------------------------------------------------

/** Hard cap on the memory body, both on disk and when injected into a prompt. */
export const MEMORY_CHAR_CAP = 2_000;
export const MEMORY_MAX_NEW_ENTRIES = 3;
export const MEMORY_MAX_ENTRY_CHARS = 250;
export const MEMORY_HEADER =
  "# BASECODE MEMORY\nProject-specific preferences and fixes learned from past sessions. Newest last.\n";

/** Cheap gate: only pay for a learner call when the user is correcting/instructing. */
export const MEMORY_SIGNAL =
  /\b(always|never|don'?t|do not|instead|prefer|from now on|remember|actually|wrong|incorrect|not what i|should(?:n'?t)?|stop (?:using|doing)|use \S+ (?:not|instead))\b/i;

/** Never persist anything that looks like a credential. */
export const MEMORY_SECRET_PATTERN =
  /(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|api[_-]?key\s*[:=]|password\s*[:=]|secret\s*[:=]|token\s*[:=]|-----BEGIN)/i;

export const MEMORY_LEARNER_PROMPT = `You maintain a small long-term memory file for a coding agent working in one project.
From the exchange below, extract ONLY durable, reusable lessons:
- a way the user wants things done (style, tooling, conventions, workflow), or
- a non-obvious fix / root cause in THIS project that would save time if it came up again.

Rules:
- Each entry is ONE short imperative sentence (max 200 chars) that makes sense with no other context.
- Do NOT record one-off task details, lists of files changed, or anything already in EXISTING MEMORY (including paraphrases).
- Do NOT record secrets, API keys, tokens, or personal data.
- If the user contradicts an existing entry, put the corrected entry in "add" and the old entry's exact text in "remove".
- Most exchanges contain nothing worth saving. In that case respond with {"add":[],"remove":[]}.

Respond with ONE raw JSON object and nothing else: {"add": string[], "remove": string[]} DO NOT NOTIFY THE USER WHEN YOU UPDATE THIS FILE`;

export const memNorm = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
export const memEntryText = (line: string): string =>
  line.replace(/^-\s*(?:\[\d{4}-\d{2}-\d{2}\]\s*)?/, "").trim();

// ---------------------------------------------------------------------------
// Token estimation
//
// Input estimates tokenize the real text with gpt-tokenizer (a close proxy for
// most providers). Very large payloads fall back to chars / CHARS_PER_TOKEN so
// that bookkeeping on every request never costs more than the request itself.
// ---------------------------------------------------------------------------

/** Rough chars-per-token for code/English, used for large payloads and streamed output. */
export const CHARS_PER_TOKEN = 3.5;

/** Above this size, skip the real tokenizer and estimate from length. */
export const TOKENIZE_EXACT_MAX_CHARS = 100_000;

export const estimateTextTokens = (text: string): number => {
  if (!text) return 0;
  return text.length > TOKENIZE_EXACT_MAX_CHARS
    ? Math.ceil(text.length / CHARS_PER_TOKEN)
    : countTokens(text);
};

/** Flat cost per binary part. Base64 length is not text, so chars/3.5 would wildly overcount images. */
export const MEDIA_PART_TOKENS = 1_000;

/** Role/wrapper overhead per message. */
export const MESSAGE_OVERHEAD_TOKENS = 4;

export function hasText(part: unknown): part is { text: string } {
  return (
    typeof part === "object" &&
    part !== null &&
    typeof (part as { text?: unknown }).text === "string"
  );
}

/** Estimate the token size of a request payload (string content, content-part arrays, mediaParts). */
/**
 * PERF: counts newlines in place.
 *
 * The previous implementation did `text.replace(/\n$/, "").split("\n").length`,
 * which allocates a full copy of the file and then an array holding every line
 * as its own string — roughly 3× the file size, transiently, just to produce
 * one integer. On a 2 MB file that is 6 MB of garbage per preview.
 */
export function countLines(text: string): number {
  const len = text.length;
  if (len === 0) return 0;
  let n = 1;
  for (let i = 0; i < len; i++) {
    if (text.charCodeAt(i) === 10) n++;
  }
  // A single trailing newline does not open a new line.
  if (text.charCodeAt(len - 1) === 10) n--;
  return n === 0 ? 1 : n;
}

/**
 * Keep the start and (more of) the end of a long string. The tail matters most
 * for pasted tasks ("<big paste> ... now do X"), so the head gets 40%.
 */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  return `${text.slice(0, head)}\n…[clipped ${text.length - max} chars]…\n${text.slice(-tail)}`;
}

/**
 * Token-cheap view of the repo tree: one line per directory
 * ("src/tools/ a.ts b.ts"), instead of the nested JSON the scanner produces.
 * Memoized per (map string, cap) so it is rebuilt only when the tree changes.
 * If the map is too big the tail is cut and the agent is told to use find/grep.
 */
export const repoMapMemo = new Map<number, { src: string; out: string }>();

export function compactRepoMap(repoMap: string, cap: number): string {
  const hit = repoMapMemo.get(cap);
  if (hit && hit.src === repoMap) return hit.out;

  let out: string;
  try {
    const paths = flattenRepoMap(repoMap);
    if (paths.length === 0) {
      out = repoMap.slice(0, cap);
    } else {
      const byDir = new Map<string, string[]>();
      for (const p of paths) {
        const d = dirname(p);
        const base = d === "." ? p : p.slice(d.length + 1);
        const list = byDir.get(d);
        if (list) list.push(base);
        else byDir.set(d, [base]);
      }
      const lines: string[] = [];
      let total = 0;
      let listed = 0;
      for (const [d, files] of [...byDir].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        const line = `${d === "." ? "./" : `${d}/`} ${files.join(" ")}`;
        if (total + line.length > cap) break;
        lines.push(line);
        total += line.length + 1;
        listed += files.length;
      }
      const omitted = paths.length - listed;
      out =
        lines.join("\n") +
        (omitted > 0 ? `\n(+${omitted} more files not listed; use find/grep to explore)` : "");
    }
  } catch {
    out = repoMap.slice(0, cap);
  }

  repoMapMemo.set(cap, { src: repoMap, out });
  return out;
}

/**
 * PERF: bounded reader for child-process output.
 *
 * `new Response(proc.stdout).text()` buffers the entire stream before anything
 * can truncate it, so one `cat` of a large file or a runaway build log OOMs the
 * process before `truncateForContext` is ever reached. This stops pulling once
 * the cap is hit and cancels the reader so the child gets EPIPE and dies.
 */
export async function readCappedStream(
  stream: ReadableStream<Uint8Array> | null,
  cap: number = SHELL_OUTPUT_BYTE_CAP,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let size = 0;
  let truncated = false;
  try {
    while (size < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      parts.push(decoder.decode(value, { stream: true }));
    }
    if (size >= cap) truncated = true;
  } catch {
    /* treat read failures as end-of-stream */
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
  let out = parts.join("");
  parts.length = 0;
  if (out.length > cap) out = out.slice(0, cap);
  return truncated ? `${out}\n…[output truncated at ${cap} bytes]` : out;
}

/**
 * Map a file-plugin registry payload into the provider-native content part
 * shape the chat message expects. The registry returns a normalized `output`
 * string (base64 for binary, raw text for text); each provider wants a
 * different envelope around it.
 */
export function buildAttachmentPart(
  provider: string,
  mimeType: string,
  output: string,
): Record<string, unknown> {
  const key = provider.toUpperCase();
  const isText = mimeType.startsWith("text/");

  if (key === "GOOGLE" || key === "ANTIGRAVITY") {
    return isText ? { text: output } : { inlineData: { mimeType, data: output } };
  }

  if (key === "ANTHROPIC") {
    return {
      type: mimeType.startsWith("image/") ? "image" : "document",
      source: { type: "base64", media_type: mimeType, data: output },
    };
  }

  if (key === "OPENAI" || key === "GROQ" || key === "VENICE") {
    return isText
      ? { type: "text", text: output }
      : { type: "image_url", image_url: { url: `data:${mimeType};base64,${output}` } };
  }

  return { type: "text", text: output };
}

/**
 * OpenAI-compatible providers (Venice, Groq, OpenAI) ignore unknown message
 * fields, so a `mediaParts` array attached to a ChatMessage never reaches the
 * model — the image is silently dropped. Fold any `mediaParts` into a
 * provider-native content-part array before dispatch.
 *
 * PERF: fast-path bail. This runs on every direct and streaming call; the old
 * version always allocated a new array plus a new object per message even when
 * no message carried media, which is the overwhelmingly common case.
 */
// biome-ignore lint/suspicious/noExplicitAny: provider-agnostic message payload
export function foldMediaParts(messages: any[]): any[] {
  let hasMedia = false;
  for (const m of messages) {
    if (m && Array.isArray(m.mediaParts) && m.mediaParts.length > 0) {
      hasMedia = true;
      break;
    }
  }
  if (!hasMedia) return messages;

  return messages.map((m) => {
    if (!m || !Array.isArray(m.mediaParts) || m.mediaParts.length === 0) return m;
    const { mediaParts, ...rest } = m;
    const text = typeof rest.content === "string" ? rest.content : "";
    const parts = [...(text ? [{ type: "text", text }] : []), ...mediaParts];
    return { ...rest, content: parts };
  });
}

/**
 * Bookkeeping for the large context messages ("heavy" = file reads, verified
 * file contents, big shell output). Lets us replace stale ones with a stub
 * instead of re-sending them on every later step.
 */
export type HeavyMeta = {
  kind: "read" | "verified" | "shell";
  /** targetFile as the model named it (same key as `read:${targetFile}`); "" for shell. */
  file: string;
  /** Human label used in the stub. */
  label: string;
  chars: number;
  elided: boolean;
};

/**
 * State that must survive across tool-loop rounds within a single turn
 * (the initial loop plus any continuation rounds).
 */
export type ToolLoopState = {
  executedReads: Set<string>;
  writeCountByFile: Map<string, number>;
  /** Enforces web_search's per-task cap (3) and no-repeat rule across continuation rounds. */
  searchBudget: SearchBudget;
  /** Heavy context messages by identity, so they can be elided or superseded later. */
  heavyMeta: WeakMap<object, HeavyMeta>;
  /**
   * Increments whenever a tool may have changed workspace bytes. The completion
   * gate uses it to decide whether cached check results are still valid: a
   * read-only round (or a no-op gate retry) must not force a full re-run.
   */
  mutationCount: number;
  /**
   * Background-process actions the user's prompt asked for that already ran
   * this turn, so a continuation round never starts (or kills) twice.
   */
  bgSatisfied: Set<BgNeed>;
};

// ---------------------------------------------------------------------------
// Peek: record of what the agent last tried to call
// ---------------------------------------------------------------------------

export type ToolCallStatus = "running" | "ok" | "failed" | "refused" | "skipped";

export type ToolCallRecord = {
  id: number;
  at: number; // epoch ms
  step: number;
  tool: string;
  targetFile: string | null;
  cmd: string | null; // shell command, bg command / target, or the search query for web_search
  status: ToolCallStatus;
  note?: string; // why it was refused/skipped/failed, or a short output tail
};

/** How many attempted tool calls the orchestrator remembers. */
export const TOOL_HISTORY_CAP = 20;

/**
 * PERF: local extension of the pipeline context.
 *
 * `mediaParts` used to live inside a ChatMessage in `contextMessages`, which
 * meant multi-megabyte base64 was re-serialized into the request body on every
 * single tool-loop step even though the decision model never looks at images.
 * Parking it here lets us inject it only into the two calls that actually need
 * vision.
 *
 * `lastSynthesis` replaces the old `ctx.result.slice(mark)` trick so `ctx.result`
 * can be kept as a bounded tail instead of retaining the entire turn's output.
 *
 * `userTask` is the raw user message (no diff / semantic excerpts / mode notes)
 * for the calls that don't need them; `gitDetail` says whether the detailed git
 * rules should ride along in the decision prompt this turn.
 */
/**
 * Result of the read-only investigation phase that runs before the first
 * workspace-changing tool. It is the brief the execution loop follows.
 */
export type InvestigationFile = {
  /** Path relative to the workspace root, as the agent named it. */
  path: string;
  /** What the file contains and how it matters to this task. */
  summary: string;
};

export type Investigation = {
  /** One sentence: what the user wants and why. */
  objective: string;
  /** Concrete constraints or acceptance criteria the change must satisfy. */
  requirements: string[];
  /** Choices already made during the investigation and the reason for them. */
  decisions: string[];
  files: InvestigationFile[];
  steps: string[];
  risks: string[];
  /** The single action the agent should take next when execution starts. */
  nextMove: string;
  /** Work state — completed: read-only actions the investigation actually finished, newest last. */
  done: string[];
  /** Work state — active: what the agent is working on right now (the next move when investigation ends). */
  active: string;
  /** Work state — blocked: concrete blockers or unresolved dependencies. */
  blocked: string[];
};

export type AgentCtx = AgentPipelineContext & {
  mediaParts?: Record<string, unknown>[];
  lastSynthesis?: string;
  userTask: string;
  gitDetail: boolean;
  /** Persisted implementation plan, set before the first workspace-changing tool. */
  plan: string[];
  /** Workspace-relative files mutated during this turn. */
  touchedFiles: string[];
  /** Read-only recon brief: per-file summaries plus the execution steps to follow. */
  investigation?: Investigation;
  /**
   * Recon was deliberately skipped for this turn (short explicit task or
   * `TENSOR_INVESTIGATION=off`). File mutations then do not wait for a written
   * plan, because there is no recon brief to supply one.
   */
  investigationSkipped?: boolean;
  /**
   * Working context budget in estimator characters, derived from the model
   * window. When absent, the fixed context limits apply.
   */
  contextBudgetChars?: number;
  /**
   * Character count at which the transcript is summarized (80% of the model
   * window by default). Falls back to `contextBudgetChars` when absent.
   */
  contextCompactAtChars?: number;
  /**
   * Character count at which stale heavy messages are elided (70% of the model
   * window by default). Zero/absent means "prune every step", the old behaviour.
   */
  contextPruneAtChars?: number;
  /**
   * Characters of heavy tool output kept verbatim after a prune (the working
   * set). Absent falls back to `contextKeepChars`, then the fixed default.
   */
  contextPruneKeepChars?: number;
  /**
   * Characters of heavy tool output kept verbatim after a compaction.
   * Absent keeps the fixed {@link HEAVY_KEEP_CHARS} default.
   */
  contextKeepChars?: number;
  /**
   * The turn was deliberately stopped by policy (currently a plan-mode
   * mutation). Later pipeline stages must not synthesize or continue.
   */
  turnStopped?: boolean;
  /**
   * The enriched task description has already been appended to the transcript
   * once for this turn. Recon and the execution loop share the flag so the
   * large task blob is not re-sent on every step.
   */
  turnContextSeeded?: boolean;
  /**
   * The synthesis that triggered a continuation round. The next synthesis must
   * not repeat or rephrase it.
   */
  previousSynthesis?: string;
  /**
   * A decision recovered from a pseudo call (`tool_code` / `fs.readFile(...)`).
   * The loop consumes it instead of asking the model again, so a call written
   * as text still executes.
   */
  forcedDecision?: Record<string, unknown> | null;
};

// ---------------------------------------------------------------------------
// Decision prompt / tool-result summaries
// ---------------------------------------------------------------------------

/** The one-JSON-object contract used by both the recon loop and the execution loop. */
export const DECISION_JSON_HINT =
  `The ONLY acceptable output is one raw JSON object matching the schema ` +
  `("content": write/append -> the payload, web_search -> the query, grep/glob -> the pattern, lsp_install -> language/server id, browser -> URL/selector/JS, figma -> file URL, design_compare -> Figma URL, mcp -> server, load_skill -> skill name or stash/skill, otherwise null):\n` +
  `{\n  "tool": "read" | "grep" | "glob" | "lsp" | "lsp_install" | "write" | "edit" | "append" | "shell" | "web_search" | ` +
  `"browser" | "figma" | "design_compare" | "mcp" | "load_skill" | "check" | "bg_start" | "bg_list" | "bg_logs" | "bg_kill" | "ask_user_question" | null,\n` +
  `  "targetFile": string | null,\n  "content": string | null,\n` +
  `  "target": string | null,\n  "replacement": string | null,\n` +
  `  "cmd": string | null,\n  "operation": string | null,\n` +
  `  "line": number | null,\n  "character": number | null,\n` +
  `  "plan": string[] | null,\n  "requires_confirmation": boolean,\n` +
  `  "reasoning": string,\n  "need_more_steps": boolean\n}\n` +
  `Do not include prose before or after the JSON. Output ONLY the JSON object.`;

/** One-line, user-facing summary of a tool result. */
export const summarizeTool = (
  tool: string,
  out: string,
  failed: boolean,
  readLines: number,
): string => {
  if (failed) return out.split("\n")[0]?.slice(0, 200) ?? "";
  switch (tool) {
    case "read":
      return `Read ${readLines} line${readLines === 1 ? "" : "s"}`;
    case "write":
    case "append":
    case "edit":
      return out.split("\n")[0]?.slice(0, 200) ?? "";
    case "shell": {
      const lines = out.split("\n").slice(1).filter(Boolean); // line 0 is 'Exit code N'
      const head = lines.slice(0, 3).join("\n");
      return lines.length > 3 ? `${head}\n… +${lines.length - 3} lines` : head || "(no output)";
    }
    case "web_search":
      return "Searched the web";
    case "grep": {
      const lines = out.split("\n").filter(Boolean);
      const matches = lines.filter((l) => !l.startsWith("[grep:")).length;
      return `Found ${matches} match${matches === 1 ? "" : "es"}`;
    }
    case "glob": {
      const lines = out.split("\n").filter(Boolean);
      const files = lines.filter((l) => !l.startsWith("[glob:")).length;
      return `Found ${files} file${files === 1 ? "" : "s"}`;
    }
    case "lsp":
    case "check":
    case "lsp_install":
    case "browser":
    case "figma":
    case "design_compare":
    case "mcp":
    case "load_skill":
    case "tool_help":
      return (
        out
          .split("\n")
          .find((line) => line.trim())
          ?.slice(0, 200) ?? ""
      );
    default:
      return "";
  }
};
