// harness-verify.ts
//
// Pre-write gate. The "doer" has produced file content (write/append); before it
// reaches disk, a "verifier" call, with its own fresh context and the real sources
// in hand, checks it. Cheap deterministic checks run first; the model verifier only
// runs when they pass.
//
// Levels (see chooseVerifyLevel):
//   off    - gate skipped entirely
//   checks - deterministic checks only (free: no model call)  [default]
//   full   - checks, then the model verifier
//   auto   - "full" only for risky writes, "checks" otherwise
//
// Policy:
//   - hard findings (empty, leaked tool markup, invalid JSON, syntax error) that survive
//     the revision budget => "blocked": the content is NOT written.
//   - soft findings (elision placeholders, model-verifier objections) that survive the
//     revision budget => "unverified": written anyway, but flagged to the user/agent.
//   - verifier unavailable (bad output, failed call) => fail open, never a failure.
//
// Place next to harness-core.ts.

import type { ChatMessage } from "../server/Models";
import { clipText, extractFirstJsonObject, isRecord } from "./harness-core";

/** Doer revisions allowed after a failed check. Model-verifier calls <= 1 + this. */
export const VERIFY_MAX_REVISIONS = 1;
/** Auto mode: overwriting an existing file with less than this stays on cheap checks. */
export const VERIFY_MIN_CHARS = 400;
/** Auto mode: any non-doc write at least this long gets the model verifier. */
export const AUTO_FULL_MIN_CHARS = 1_500;
export const VERIFY_CONTENT_CHAR_CAP = 24_000;
export const VERIFY_SOURCE_CHAR_CAP = 12_000;
const VERIFIER_MAX_TOKENS = 600;

export type WriteMode = "write" | "append";

export type Finding = {
  issue: string;
  evidence?: string;
  /** Hard findings block the write if they survive revision; soft ones only flag it. */
  hard?: boolean;
};

export type VerifyOutcome = {
  content: string;
  status: "verified" | "unverified" | "blocked";
  findings: Finding[];
  revisions: number;
  verifierCalls: number;
  verifierUnavailable: boolean;
};

export function formatFindings(findings: readonly Finding[]): string {
  return findings
    .map((f, i) => `${i + 1}. ${f.issue}${f.evidence ? ` (${f.evidence})` : ""}`)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Deterministic checks
// ---------------------------------------------------------------------------

const TOOL_TAG_RE = /<tool_call\b|<function=|<parameter=|<tool_use\b|<file_path>/i;
// An elision is a comment ON ITS OWN LINE like "// ... rest of file unchanged". Anchored to the
// line start so prose, trailing comments and markdown headings ("## Existing code") don't match.
const ELISION_RE =
  /^[ \t]*(?:\/\/|#|\/\*|<!--)[ \t]*(?:\.{3}|…)[ \t]*(?:rest|existing|remaining|other|previous|unchanged|same)\b|^[ \t]*(?:\/\/|#|\/\*)[ \t]*(?:rest of|remaining|existing)[ \t]+(?:the[ \t]+)?(?:code|file|implementation|content)\b/im;
const LOADERS: Record<string, "js" | "jsx" | "ts" | "tsx"> = {
  ".ts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
};

function extOf(file: string): string {
  const dot = file.lastIndexOf(".");
  return dot > file.lastIndexOf("/") ? file.slice(dot).toLowerCase() : "";
}

type TranspilerCtor = new (o: { loader: string }) => { transformSync(code: string): string };

/** Syntax check through Bun's own transpiler. Skipped (null) when not running under Bun. */
function syntaxError(file: string, content: string): string | null {
  const loader = LOADERS[extOf(file)];
  if (!loader) return null;
  const Transpiler = (globalThis as { Bun?: { Transpiler?: TranspilerCtor } }).Bun?.Transpiler;
  if (!Transpiler) return null;
  try {
    new Transpiler({ loader }).transformSync(content);
    return null;
  } catch (e: unknown) {
    const errs = (e as { errors?: unknown[] }).errors;
    const msg =
      Array.isArray(errs) && errs.length > 0
        ? errs
            .slice(0, 3)
            .map((x) => (x as { message?: string }).message ?? String(x))
            .join("; ")
        : e instanceof Error
          ? e.message
          : String(e);
    return clipText(msg, 300);
  }
}

export function deterministicChecks(file: string, content: string, mode: WriteMode): Finding[] {
  if (content.trim() === "") return [{ issue: "content is empty", hard: true }];
  const out: Finding[] = [];
  const ext = extOf(file);

  if (TOOL_TAG_RE.test(content)) {
    out.push({ issue: "content contains leaked tool-call markup", hard: true });
  }
  if (/^```/.test(content.trimStart()) && ext !== ".md" && ext !== ".mdx") {
    out.push({ issue: "content starts with a markdown code fence", hard: true });
  }

  // Appended text is a fragment, so whole-file checks only apply to writes.
  if (mode === "write") {
    // Docs legitimately talk about "existing code" and "remaining work"; only check code.
    const elision = DOC_EXT.has(ext) ? null : ELISION_RE.exec(content);
    if (elision) {
      out.push({
        issue:
          "content contains an elision placeholder (e.g. 'rest of file unchanged'); a write must contain the complete file",
        evidence: clipText(elision[0].trim(), 80),
      });
    }
    if (ext === ".json" && !/(^|\/)(tsconfig|jsconfig)[^/]*\.json$/.test(file)) {
      try {
        JSON.parse(content);
      } catch (e: unknown) {
        out.push({
          issue: "invalid JSON",
          evidence: clipText(e instanceof Error ? e.message : String(e), 200),
          hard: true,
        });
      }
    }
    const se = syntaxError(file, content);
    if (se) out.push({ issue: "syntax error", evidence: se, hard: true });
  }
  return out;
}

// ---------------------------------------------------------------------------
// How much checking a write gets
// ---------------------------------------------------------------------------

export type VerifyMode = "off" | "checks" | "full" | "auto";
export type VerifyLevel = "checks" | "full";

/** BASECODE_VERIFY=off|0|false, checks, full|1, anything else (or unset) = auto. */
export function parseVerifyMode(v: string | undefined): VerifyMode {
  const x = (v ?? "").trim().toLowerCase();
  if (x === "off" || x === "0" || x === "false") return "off";
  if (x === "checks") return "checks";
  if (x === "full" || x === "1" || x === "true") return "full";
  return "auto";
}

const DOC_EXT = new Set([".md", ".mdx", ".txt", ".rst"]);

/**
 * Decide how much checking one write gets. Forced modes win; in auto mode the model
 * verifier only runs where an unnoticed mistake is expensive:
 *   - the write shrinks an existing file to under half its size (likely dropped code),
 *   - a whole-file overwrite of an existing non-doc file,
 *   - a long non-doc write.
 * Everything else (small appends, docs, short new files) gets the free checks only.
 */
export function chooseVerifyLevel(a: {
  mode: Exclude<VerifyMode, "off">;
  file: string;
  tool: WriteMode;
  content: string;
  /** Current on-disk contents ("" for a new file). */
  currentFile: string;
}): VerifyLevel {
  if (a.mode === "checks" || a.mode === "full") return a.mode;
  const shrinks =
    a.tool === "write" &&
    a.currentFile.length >= 400 &&
    a.content.length < a.currentFile.length * 0.5;
  if (shrinks) return "full";
  if (DOC_EXT.has(extOf(a.file))) return "checks";
  const overwrite = a.tool === "write" && a.currentFile.trim() !== "";
  if (overwrite && a.content.length >= VERIFY_MIN_CHARS) return "full";
  if (a.content.length >= AUTO_FULL_MIN_CHARS) return "full";
  return "checks";
}

// ---------------------------------------------------------------------------
// Model verifier
// ---------------------------------------------------------------------------

const VERIFIER_SYSTEM =
  `You are a strict reviewer. You did NOT write the proposed content below; your only job is to find concrete, checkable problems in it. Do not praise it.\n` +
  `Check ONLY these:\n` +
  `1. It does what the TASK and INTENT ask. Missing or contradicted requirements count.\n` +
  `2. It does not reference imports, functions, files, fields or APIs that appear in neither the SOURCES nor the standard library / well-known packages.\n` +
  `3. For a whole-file REPLACE: it does not silently drop existing behaviour from CURRENT FILE that the task did not ask to remove.\n` +
  `4. It is complete: no TODO stubs standing in for required logic, no "rest unchanged" elisions, no truncated ending.\n` +
  `Do NOT fail for style, naming, formatting or optional improvements. If you cannot tell from the SOURCES, pass.\n` +
  `Respond with ONLY one JSON object: {"pass": boolean, "failures": [{"issue": string, "evidence": string}]}. ` +
  `"failures" is empty when pass is true. Each evidence is a short quote or location from the content.`;

type ModelVerdict = { available: boolean; failures: Finding[] };

async function modelVerify(
  a: Pick<
    Parameters<typeof verifyBeforeWrite>[0],
    "file" | "mode" | "task" | "intent" | "currentFile" | "sources" | "chat"
  >,
  content: string,
): Promise<ModelVerdict> {
  const target =
    a.mode === "append"
      ? "the content below will be APPENDED to the end of the file"
      : a.currentFile
        ? "the content below will REPLACE the whole file"
        : "this is a NEW file";
  const sources = a.sources.map((s, i) => `[Source ${i + 1}]\n${clipText(s, 5_000)}`).join("\n\n");

  const user =
    `TASK (the user's request):\n${clipText(a.task, 1_500)}\n\n` +
    `INTENT of this step:\n${clipText(a.intent, 500)}\n\n` +
    `TARGET FILE: ${a.file} (${target})\n\n` +
    (a.currentFile
      ? `CURRENT FILE ON DISK:\n${clipText(a.currentFile, VERIFY_SOURCE_CHAR_CAP / 2)}\n\n`
      : "") +
    (sources ? `SOURCES (files the agent read):\n${sources}\n\n` : "") +
    `PROPOSED CONTENT:\n${clipText(content, VERIFY_CONTENT_CHAR_CAP)}`;

  let raw = "";
  try {
    raw = await a.chat(
      [
        { role: "system", content: VERIFIER_SYSTEM },
        { role: "user", content: user },
      ],
      VERIFIER_MAX_TOKENS,
    );
  } catch {
    return { available: false, failures: [] };
  }

  const json = extractFirstJsonObject(raw);
  if (!json) return { available: false, failures: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { available: false, failures: [] };
  }
  if (!isRecord(parsed) || typeof parsed.pass !== "boolean") {
    return { available: false, failures: [] };
  }
  if (parsed.pass) return { available: true, failures: [] };

  const failures: Finding[] = (Array.isArray(parsed.failures) ? parsed.failures : [])
    .filter(isRecord)
    .map((f) => ({
      issue: String(f.issue ?? "")
        .trim()
        .slice(0, 300),
      evidence: f.evidence ? String(f.evidence).trim().slice(0, 300) : undefined,
    }))
    .filter((f) => f.issue !== "")
    .slice(0, 5);

  // A rejection with no concrete failure gives the doer nothing to fix: treat as a pass.
  return { available: true, failures };
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

export async function verifyBeforeWrite(a: {
  /** Display path of the target file (used for extension checks and prompts). */
  file: string;
  mode: WriteMode;
  content: string;
  task: string;
  intent: string;
  /** Current on-disk contents ("" for a new file). */
  currentFile: string;
  /** Other raw material the agent read (already capped by the caller). */
  sources: string[];
  /** "checks" = deterministic only; "full" = also the model verifier. */
  level: VerifyLevel;
  /** Model-verifier call. Returns the raw reply text. */
  chat: (messages: ChatMessage[], maxTokens: number) => Promise<string>;
  /** Doer revision call: returns corrected content, or "" on failure. */
  revise: (draft: string, findings: Finding[]) => Promise<string>;
  isCancelled?: () => boolean;
  log?: (line: string) => void;
}): Promise<VerifyOutcome> {
  let content = a.content;
  let revisions = 0;
  let verifierCalls = 0;
  let verifierUnavailable = false;
  let findings: Finding[] = [];
  // Latest draft that had no hard finding, kept so a bad revision can't make things worse.
  let cleanDraft: string | null = null;
  let cleanDraftFindings: Finding[] = [];

  const result = (c: string, status: VerifyOutcome["status"], f: Finding[]): VerifyOutcome => ({
    content: c,
    status,
    findings: f,
    revisions,
    verifierCalls,
    verifierUnavailable,
  });

  for (;;) {
    const det = deterministicChecks(a.file, content, a.mode);
    findings = det;

    if (a.level === "full" && det.length === 0 && !a.isCancelled?.()) {
      verifierCalls++;
      const v = await modelVerify(a, content);
      if (v.available) findings = v.failures;
      else verifierUnavailable = true;
    }

    if (!findings.some((f) => f.hard)) {
      cleanDraft = content;
      cleanDraftFindings = findings;
    }
    if (findings.length === 0) return result(content, "verified", []);
    if (revisions >= VERIFY_MAX_REVISIONS || a.isCancelled?.()) break;

    revisions++;
    const first = findings[0];
    a.log?.(
      `Revising ${a.file}: ${first?.issue ?? "failed check"}${first?.evidence ? ` [${first.evidence}]` : ""}`,
    );
    let revised = "";
    try {
      revised = await a.revise(content, findings);
    } catch {
      /* a failed revision just ends the loop */
    }
    if (revised.trim() === "" || revised === content) break;
    content = revised;
  }

  if (findings.some((f) => f.hard)) {
    if (cleanDraft !== null) return result(cleanDraft, "unverified", cleanDraftFindings);
    return result(content, "blocked", findings);
  }
  return result(content, "unverified", findings);
}
