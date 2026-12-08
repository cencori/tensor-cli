/**
 * The agent tool loop.
 *
 * One cycle, nothing else:
 *
 *   system prompt -> model -> tool calls -> tool results -> model -> ...
 *
 * The turn ends when the model returns no tool calls. The only message the
 * loop ever injects on its own is the output-token-limit continuation, which
 * matches OpenCode's behaviour (and is capped at two).
 *
 * Providers that accept a `tools` array use native tool calling. Text-only
 * backends (ACP subscriptions) get the same tools described in the system
 * prompt and reply with one JSON object per step, which keeps them agentic
 * without the old decision-loop scaffolding.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { FileDiff } from "../components/DiffView";
import type { ChatMessage, ChatToolCall, ThinkingBlock } from "../server/Models";
import { isReadOnlyBrowserOp } from "../tools/browser";
import {
  PREMATURE_COMPLETION_FOLLOW_UP,
  prematureCompletionFollowUp,
} from "../tools/completion-guard";
import { readFileContent } from "../tools/fileHandler";
import { condenseContext } from "../tools/harness-condense";
import {
  type AgentCtx,
  type AskDecision,
  CLEAR_LINE,
  errorMessage,
  stripToolCallMarkup,
  type ToolCallRecord,
  type ToolCallStatus,
  type ToolLoopState,
  type ToolName,
  DEBUG_TRACE,
} from "../tools/harness-core";
import { detectIntendedTool } from "../tools/harness-jev";
import {
  detectInvokeIntent,
  formatFinished,
  type InvokeDecision,
  parseInvokeDecision,
  type SubAgentHost,
} from "../tools/harness-invoke";
import { type BgDecision, type ProcessManager, parseBgDecision } from "../tools/harness-processes";
import { isReadOnlyMcpOp } from "../tools/mcp";
import type { ModelUsage } from "../tools/model-usage";
import { isDeferredTool, parseToolHelpNames, renderToolHelp } from "../tools/tool-registry";
import { hasPseudoToolCall } from "../tools/toolMarkers";
import { assemblePrompt, type PromptDrift, PromptDriftTracker } from "./context/prompt-builder";
import { contextLimits } from "./context/window";
import { hashContent } from "./integrity/read-ledger";
import { type MappedNativeCall, mapNativeCall } from "./native/map-call";
import { resolveNativeTarget } from "./native/target";
import {
  isPlanModeNativeTool,
  type NativeToolDefinition,
  nativeToolDefinitions,
} from "./native/tool-schemas";
import type { PermissionDecision, PermissionRequest } from "./policy/permissions";
import { isReadOnlyShellCommand } from "./policy/read-only-shell";
import { STEERING_LABEL, steeringNotice } from "./steering";
import { parseXmlToolCalls, recoverMalformedToolCall } from "./step";
import { callSignature, type GuardAfter, ToolCallGuard } from "./tool-call-guard";
import { type ExecuteResult, executeBuiltinTool } from "./tools/execute";
import { lintDiagnosticsForFile } from "./tools/lint";
import {
  isMutatingLspOperation,
  lspDiagnosticsForEdit,
  runLspTool,
  warmLspForFile,
} from "./tools/lsp";
import { isMutatingTool } from "./tools/registry";

/** Hard stop for a turn that never stops calling tools. */
export const MAX_TOOL_ITERATIONS = 100;

/** OpenCode's exact continuation message; the only self-injected nudge. */
export const OUTPUT_LIMIT_NUDGE =
  "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces.";

const MALFORMED_TOOL_CALL_NOTE =
  "System note: Your previous reply contained tool-call markup in text instead of a proper tool call. " +
  "Do not emit <tool_call>, <function_calls>, <tool calls>, <|tool|>, or JSON tool objects as prose. " +
  "Use the tool-calling interface/protocol only. Do not fabricate tool results.";

/** Two continuations, matching OpenCode's bound. */
export const MAX_OUTPUT_CONTINUATIONS = 2;

/** A single assistant reply is not a tool cycle beyond this. */
const MAX_TOOL_CALLS_PER_REPLY = 16;

export interface LoopHost {
  readonly localDir: string;
  readonly maxSteps: number;
  readonly headless: boolean;
  readonly autoApprove: boolean;
  readonly noWeb: boolean;
  readonly lastProviderError: string | null;
  readonly isAnswered: boolean;
  readonly subagents: SubAgentHost;
  readonly procs: ProcessManager;
  /** Optional: pull a saved skill body into context when the agent asks for it. */
  loadSkill?(name: string): Promise<string>;
  /** Optional: publish the live transcript size for the context meter. */
  noteContextTokens?(messages: ChatMessage[]): void;
  /** Optional: diagnostics only — reports where the cached prefix stopped matching. */
  notePromptDrift?(step: number, drift: PromptDrift): void;
  /** Optional: diagnostics only — one provider usage line per model step. */
  noteStepUsage?(step: number, usage: ModelUsage | undefined): void;
  /** Live plan/build state, re-read every iteration. */
  isPlanMode?(): boolean;
  /** Corrections the user queued while this turn is running. Drained per step. */
  takeSteering?(): string[];

  /** Short system prompt for native tool calling. */
  buildNativePrompt?(gitDetail: boolean, planMode?: boolean): string;
  memoryMessages(): ChatMessage[];
  applyPendingIgnore(messages?: ChatMessage[]): Generator<{ delta: string }, void, void>;
  drainConnectionNotices(): Generator<{ delta: string }, void, void>;

  routedChat(
    modelId: string,
    messages: ChatMessage[],
    temperature: number,
    maxTokens: number,
    opts?: { captureThinking?: boolean; thinkingBudget?: number; reuseAcpSession?: boolean },
  ): Promise<{ content: string; thinking?: ThinkingBlock[]; usage?: ModelUsage }>;
  /**
   * Like routedChat, but yields UI-only deltas (ACP tool progress markers) as
   * they arrive. The returned content never includes those markers, so it is
   * safe to parse for decisions.
   */
  routedChatStream?(
    modelId: string,
    messages: ChatMessage[],
    temperature: number,
    maxTokens: number,
    opts?: { captureThinking?: boolean; thinkingBudget?: number; reuseAcpSession?: boolean },
  ): AsyncGenerator<
    { delta: string },
    { content: string; thinking?: ThinkingBlock[]; usage?: ModelUsage },
    void
  >;
  routedChatWithTools?(
    modelId: string,
    messages: ChatMessage[],
    tools: NativeToolDefinition[],
    opts?: { temperature?: number; maxTokens?: number; thinkingBudget?: number },
  ): Promise<{
    content: string;
    toolCalls: ChatToolCall[];
    thinking?: ThinkingBlock[];
    finishReason?: string | null;
    usage?: ModelUsage;
  }>;

  markRepoMapDirty(): void;
  /** Manual /compaction request from UI; consume once. */
  consumeCompactionRequest?(): boolean;
  captureSnapshot(filePath: string, displayPath: string): unknown;
  recordMutationDiff(callId: number, snap: unknown): void;
  captureShellSnapshot?(command: string): unknown;
  recordShellDiff?(callId: number, snap: unknown): FileDiff[];

  recordToolCall(
    step: number,
    d: { tool: string; targetFile?: string | null; cmd?: string | null },
  ): ToolCallRecord;
  settleToolCall(rec: ToolCallRecord | null, status: ToolCallStatus, note?: string): void;
  emitTool(rec: ToolCallRecord, arg: string, summary?: string): string;
  authorize(req: PermissionRequest): Promise<PermissionDecision>;

  runAskTool(
    ctx: AgentCtx,
    step: number,
    ask: AskDecision,
  ): AsyncGenerator<{ delta: string }, { stop: boolean }, void>;
  runInvokeTool(
    ctx: AgentCtx,
    step: number,
    inv: InvokeDecision,
    decisionModelId: string,
    isRepeat: (signature: string) => boolean,
  ): AsyncGenerator<{ delta: string }, { ok: boolean; stop: boolean }, void>;
  runBgTool(
    ctx: AgentCtx,
    state: ToolLoopState,
    step: number,
    bg: BgDecision,
    isRepeat: (signature: string) => boolean,
  ): AsyncGenerator<{ delta: string }, { ok: boolean; stop: boolean }, void>;

  /** Persist fetched deferred schemas for the session. */
  registerToolSchemas?(names: string[]): void;
  listOpenSessions?(): Array<{
    id: string;
    title: string;
    model: string | null;
    isGenerating: boolean;
    queuedHandoffs: number;
    isActive: boolean;
  }>;
  handoffToSession?(
    targetSessionId: string,
    task: string,
    reason?: string,
    isolated?: boolean,
  ): { ok: true; queued: boolean; targetTitle: string } | { ok: false; error: string };
  readSessionMessages?(
    sessionId: string,
    opts?: { limit?: number; handoffId?: string },
  ): Promise<{ ok: true; title: string; messages: string } | { ok: false; error: string }>;
}

/**
 * True when a tool call may have changed workspace bytes.
 *
 * Used by the mutation tracker; kept beside the loop because it is the loop
 * that decides which calls get a snapshot.
 */
export function toolMayMutateWorkspace(
  tool: ToolName,
  call: { cmd?: string | null; operation?: string | null },
  mutationSucceeded: boolean,
): boolean {
  if (mutationSucceeded) return true;
  if (tool === "shell") return !!call.cmd && !isReadOnlyShellCommand(call.cmd);
  if (tool === "mcp") return !isReadOnlyMcpOp(call.operation);
  return false;
}

/** Bound post-mutation diagnostics so a wedged server cannot stall the turn. */
const POST_EDIT_DIAGNOSTIC_TIMEOUT_MS = 2_500;
/** Shell commands can touch many files; diagnose the first few. */
const MAX_SHELL_DIAGNOSTICS = 8;

const noteTouchedFile = (ctx: AgentCtx, displayPath: string): void => {
  const p = displayPath.trim();
  if (p && !ctx.touchedFiles.includes(p)) ctx.touchedFiles.push(p);
};

const notePostEditDiagnostics = async (
  ctx: AgentCtx,
  root: string,
  filePath: string,
  displayPath: string,
  diagCache?: Map<string, string | null>,
): Promise<void> => {
  let key = filePath;
  try {
    if (existsSync(filePath)) key = `${filePath}:${hashContent(await readFile(filePath, "utf8"))}`;
  } catch {}
  if (diagCache?.has(key)) {
    const cached = diagCache.get(key);
    if (!cached) return;
    ctx.contextMessages.push({
      role: "user",
      content:
        `[System] LSP diagnostics for ${displayPath} after the edit:\n${cached}\n` +
        "Fix these before claiming the change is complete.",
    });
    return;
  }
  const diagnostics = await Promise.race([
    lspDiagnosticsForEdit(root, filePath, displayPath).catch(() => null),
    new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), POST_EDIT_DIAGNOSTIC_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
  diagCache?.set(key, diagnostics);
  if (!diagnostics) return;
  ctx.contextMessages.push({
    role: "user",
    content:
      `[System] LSP diagnostics for ${displayPath} after the edit:\n${diagnostics}\n` +
      "Fix these before claiming the change is complete.",
  });
};

const collectTouchedFileDiagnostics = async (
  ctx: AgentCtx,
  root: string,
  diagCache?: Map<string, string | null>,
): Promise<string | null> => {
  const files = ctx.touchedFiles.slice(0, MAX_SHELL_DIAGNOSTICS);
  if (files.length === 0) return null;
  const results: string[] = [];
  for (const displayPath of files) {
    const abs = join(root, displayPath);
    let key = abs;
    try {
      if (existsSync(abs)) key = `${abs}:${hashContent(await readFile(abs, "utf8"))}`;
    } catch {}
    if (diagCache?.has(key)) {
      const cached = diagCache.get(key);
      if (cached) results.push(cached);
      continue;
    }

    const withTimeout = async <T>(
      p: Promise<T>,
      ms: number,
    ): Promise<{ value: T | null; timedOut: boolean }> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const value = await Promise.race([
          p.catch(() => null),
          new Promise<{ __timeout: true }>((resolve) => {
            timer = setTimeout(() => resolve({ __timeout: true }), ms);
            timer.unref?.();
          }),
        ]);
        if (value && typeof value === "object" && "__timeout" in (value as any)) {
          return { value: null, timedOut: true };
        }
        return { value: value as T | null, timedOut: false };
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const [lspResult, lintResult] = await Promise.all([
      withTimeout(lspDiagnosticsForEdit(root, abs, displayPath), POST_EDIT_DIAGNOSTIC_TIMEOUT_MS),
      withTimeout(
        lintDiagnosticsForFile({ root, file: abs, displayPath }),
        POST_EDIT_DIAGNOSTIC_TIMEOUT_MS,
      ),
    ]);

    const parts = [lspResult.value, lintResult.value].filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    // Avoid obvious duplication when linter and LSP report the same text.
    const unique: string[] = [];
    for (const part of parts) {
      if (!unique.some((u) => u === part || u.includes(part) || part.includes(u)))
        unique.push(part);
    }
    const unverified: string[] = [];
    if (lspResult.timedOut) unverified.push("LSP diagnostics timed out");
    if (lintResult.timedOut) unverified.push("lint check timed out");
    if (unverified.length > 0 && unique.length === 0) {
      unique.push(`[Diagnostics unverified for ${displayPath}: ${unverified.join(", ")}]`);
    } else if (unverified.length > 0) {
      unique.push(
        `[Diagnostics partially unverified for ${displayPath}: ${unverified.join(", ")}]`,
      );
    }

    const combined = unique.length > 0 ? unique.join("\n\n") : null;
    diagCache?.set(key, combined);
    if (combined) results.push(combined);
  }
  return results.length > 0 ? results.join("\n\n") : null;
};

const lspPlanPreflight = async (
  ctx: AgentCtx,
  localDir: string,
  filePath: string,
  displayPath: string,
  planPreflightCache?: Set<string>,
): Promise<string | null> => {
  if (!ctx.isPlanMode) return null;
  const key = `${displayPath}:${existsSync(filePath) ? hashContent(await readFile(filePath, "utf8").catch(() => "")) : ""}`;
  if (planPreflightCache?.has(key)) return null;
  try {
    const out = await Promise.race([
      runLspTool({ root: localDir, file: filePath, displayPath, operation: "symbols" }),
      new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve(""), POST_EDIT_DIAGNOSTIC_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    const text = (out ?? "").trim();
    if (!text || text.startsWith("LSP failed") || text.startsWith("No LSP server")) return null;
    planPreflightCache?.add(key);
    return text.length > 3000 ? `${text.slice(0, 3000)}\n...[truncated]` : text;
  } catch {
    return null;
  }
};

const verifyPlanEvidence = (answer: string, localDir: string): string | null => {
  const matches =
    answer.match(
      /(?:^|[\s`"'(])((?:\.\/)?(?:[A-Za-z0-9_@.-]+\/)*[A-Za-z0-9_@.-]+\.[A-Za-z0-9]+)(?=[\s`"'):,.]|$)/gm,
    ) ?? [];
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const m of matches) {
    const p = m.trim().replace(/^[\s`"'(]+/, "");
    if (
      !p ||
      seen.has(p) ||
      p.startsWith("http") ||
      p.includes("*") ||
      p.startsWith("node:") ||
      p.endsWith(".com") ||
      p.endsWith(".org") ||
      p.endsWith(".io")
    ) {
      continue;
    }
    seen.add(p);
    const abs = isAbsolute(p) ? p : join(localDir, p);
    if (!existsSync(abs)) missing.push(p);
    if (missing.length >= 8) break;
  }
  if (missing.length === 0) return null;
  return (
    `[System] Plan verification: these referenced paths were not found in the workspace: ${missing.join(", ")}. ` +
    "Verify file paths with glob/grep/read before finalizing the plan."
  );
};

type CallOutcome = "ok" | "next-step" | "stop";

const toolResult = (callId: string, name: string, text: string, label?: string): ChatMessage => ({
  role: "tool",
  tool_call_id: callId,
  name,
  content: label ? `[${label}]:\n${text}` : text,
});

/**
 * Tool output for the text protocol.
 *
 * `role: "tool"` and assistant `tool_calls` are an OpenAI-shaped contract: the
 * request declares a `tools` array and the provider pairs the call with its
 * result. A text-only backend never receives that array, so replaying the wire
 * shape gives it a result for a call it has no way to recognise. A gateway model
 * can then repeat the same call until the step limit, which leaves the turn
 * looking wedged. The text protocol gets a plain user message instead, labelled
 * with the call it answers.
 */
const textToolResult = (name: string, text: string, label?: string): ChatMessage => ({
  role: "user",
  content: `[Tool Output — ${label ?? name}]:\n${text}`,
});

/**
 * Cheap gate before asking Jev: only replies that carry tool-call-ish syntax
 * are worth a network round trip. Normal final answers skip this entirely.
 */
function looksLikeUnparsedToolCall(text: string, toolNames: readonly string[]): boolean {
  const raw = text ?? "";
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (hasPseudoToolCall(raw)) return true;
  const lower = raw.toLowerCase();
  const mentionsTool = toolNames.some((name) => lower.includes(name.toLowerCase()));

  // Bare JSON object that looks like a tool payload (model emitted args without wrapper).
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const keys = Object.keys(obj as Record<string, unknown>);
        const has = (k: string) => keys.includes(k);
        const looksLikeInvoke = (has("agent") || has("model") || has("task") || has("prompt")) && (has("task") || has("prompt") || has("description"));
        const looksLikeShell = has("command") && !has("tool");
        const looksLikeFs = has("path") && (has("content") || has("oldString") || has("newString") || has("query") || keys.length === 1);
        const looksLikeToolObj = has("tool") || has("name") || has("function") || has("tool_name");
        if (looksLikeInvoke || looksLikeShell || looksLikeFs || looksLikeToolObj) return true;
      }
    } catch {
      // fall through
    }
  }

  if (!mentionsTool) return false;
  return (
    /(?:"|')?\b(?:args?|arguments|input|parameters|params)\b(?:"|')?\s*[:=]\s*\{/i.test(raw) ||
    /<\|[^|\n]{1,60}\|>/.test(raw) ||
    /"?tool(?:_call|_use)?"?\s*[:=]/i.test(raw)
  );
}

/**
 * Recover an unparsed tool call from a model reply.
 *
 * The deterministic scan runs first (no network). If it cannot find a call but
 * the text still looks like one, Jev classifies the intended tool and the scan
 * runs again with that name pinned, so a preceding word that happens to be a
 * tool name cannot hijack the result.
 */
async function recoverUnparsedToolCalls(
  text: string,
  toolNames: readonly string[],
): Promise<Array<{ name: string; args: Record<string, unknown> }>> {
  if (!looksLikeUnparsedToolCall(text, toolNames)) return [];
  const local = recoverMalformedToolCall(text, { toolNames });
  if (local) return [local];
  const detected = await detectIntendedTool(text, toolNames);
  if (!detected.tool) return [];
  const recovered = recoverMalformedToolCall(text, {
    toolNames,
    preferredName: detected.tool,
  });
  return recovered ? [recovered] : [];
}

/** Build the compact protocol prompt used by text-only providers. */
export function buildTextToolPrompt(tools: NativeToolDefinition[], planMode = false): string {
  const list = tools
    .map((tool) => {
      const params = tool.function.parameters;
      const required = new Set(params.required ?? []);
      const args = Object.keys(params.properties)
        .map((key) => `${key}${required.has(key) ? "" : "?"}`)
        .join(", ");
      const summary = tool.function.description.split(/\.\s/)[0] ?? tool.function.description;
      return `- ${tool.function.name}(${args}): ${summary}`;
    })
    .join("\n");
  return [
    "You are a coding agent. Use the tools to inspect and change the workspace.",
    "For project background, read TENSOR.md or AGENTS.md before README.md; use README.md only if neither exists.",
    "",
    "Tool protocol (strict):",
    '- To call a tool, reply with exactly one JSON object and nothing else: {"tool":"<name>","args":{...}}',
    "- Use only the tool names listed below. Do not invent tools, arguments, or tool results.",
    "- Do not emit XML/DSML/angle-bracket tool markup, markdown fences, or prose around the JSON.",
    "- Do not fabricate file contents, command output, search results, or observations. If you need information, call a tool.",
    "- After a tool result, use it as ground truth. If a tool fails, read the error and change the approach; do not repeat the same failing call.",
    ...(planMode
      ? [
          "",
          "Plan mode (active):",
          "- Do not mutate the workspace. Use read-only tools to research, then answer with a grounded implementation plan.",
          "- If the user explicitly requested delegation or a session handoff, use `invoke_agent` or `handoff_task` as requested. Delegation/handoff is allowed in plan mode; do not replace it with local exploration when the user asked for a sub-agent.",
          "- Use LSP heavily: lsp symbols to map files, lsp definition/references to trace callers and impact, lsp hover for types/signatures, lsp diagnostics for current errors. Do not guess types, signatures, or call sites.",
          "- Ground every plan step in evidence: concrete files, symbols, and observed diagnostics/callers. The final answer is the plan (3-6 steps, files/symbols, verification, risks, open questions), no mutations.",
        ]
      : []),
    "",
    "Working with files — LSP first:",
    "- When the target is a symbol, definition, reference, type, signature, rename or type error, start with lsp, not read/grep. It returns exact locations and compiler diagnostics instead of whole files.",
    "- lsp symbols outlines a file; lsp definition/references/implementation/typeDefinition locate a symbol, callers, implementations and type (pass 1-based line and character); lsp hover gives its type or signature; lsp workspaceSymbol searches the workspace by name.",
    planMode
      ? "- Before proposing a signature or symbol rename in the plan, run lsp references to find every caller and include that impact. Use grep only for plain text, comments, or files no language server covers."
      : "- Before changing a signature or renaming a symbol, run lsp references to find every caller, then lsp rename to update them together. Use grep only for plain text, comments, or files no language server covers.",
    planMode
      ? "- Run lsp diagnostics on relevant files during research so the plan accounts for existing errors and type constraints."
      : "- After every write/edit/delete, LSP diagnostics are attached automatically. Before claiming a fix is done, fix diagnostics reported for touched files.",
    "",
    "Diagnosing efficiently:",
    "- Start from the exact symptom (error text, failing test, stack trace). Do not read the whole repo.",
    "- Run lsp diagnostics on the failing file first: it is the fast, file-local type check. Use check(kind?, path?) for the project's own typecheck, tests, lint or build.",
    "- If no project check is configured, use lsp diagnostics or one narrow shell command. Do not run the whole suite to find one error.",
    "- Use grep/glob to locate a plain string or file, then lsp definition/references for symbols, and read only the relevant range (read mode range/symbol/outline, or shell sed -n 'START,ENDp').",
    "- Prefer edit mode symbol/range/multi and delete tool over full-file rewrites and shell rm; they cost fewer tokens and are checked.",
    "- Fix the root cause, then re-run the same check. Do not repeat a failing command without changing something.",
    "",
    planMode
      ? "- When you have enough evidence, produce the implementation plan as your final answer and make no tool calls."
      : "- Before ending the turn, verify the user's requested goal is fully satisfied. If work remains, continue using tools; do not stop with promises, TODOs, or 'I'll do this next' unless you are blocked.",
    planMode
      ? "- If blocked, state the concrete blocker, what you tried, and what evidence is still needed."
      : "- If blocked, state the concrete blocker, what you tried, and what is needed next.",
    ...(planMode
      ? []
      : ["- When the task is done, reply with a normal text answer and no JSON tool object."]),
    "",
    "Tools:",
    list,
  ].join("\n");
}

/** Parse the one-object text protocol. Returns null for a final answer. */
export function parseTextToolCall(
  text: string,
): { name: string; args: Record<string, unknown> } | null {
  const raw = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const name = typeof record.tool === "string" ? record.tool.trim() : "";
  if (!name) return null;
  const args =
    record.args && typeof record.args === "object" && !Array.isArray(record.args)
      ? (record.args as Record<string, unknown>)
      : (() => {
          const { tool: _tool, args: _args, ...rest } = record;
          return rest;
        })();
  return { name, args };
}

/**
 * Prose that precedes an inline call, so the call markup itself is never
 * rendered. A reply that is only a call returns "".
 */
export function proseBeforeToolCall(text: string): string {
  const json = text.indexOf("{");
  const xml = text.search(
    /<\s*[|\uFF5C][ \t|\uFF5C]*DSM?L\b|<\s*function_calls\b|<\s*tool_call\b|<\s*tool\s+calls\b|<\s*tool\s+invoke\b|<\s*call\b[^>]*\btool\s*=|<\s*[|\uFF5C]\s*tool\s*[|\uFF5C]?\s*>/i,
  );
  const cuts = [json, xml].filter((index) => index >= 0);
  if (cuts.length === 0) return text.trim();
  const head = text.slice(0, Math.min(...cuts));
  // A ```xml fence immediately before the call belongs to the call, not the prose.
  return head.replace(/```[a-z]*\s*$/i, "").trim();
}

export async function* runToolLoop(
  host: LoopHost,
  ctx: AgentCtx,
  state: ToolLoopState,
  decisionModelId: string,
  isPlanMode: boolean,
  native = true,
): AsyncGenerator<{ delta: string }, void, void> {
  const localDir = host.localDir;
  const { searchBudget } = state;
  const maxIterations = host.maxSteps > 0 ? host.maxSteps : MAX_TOOL_ITERATIONS;

  const roster = await host.subagents.listAgents();
  // A saved agent is not an invitation to delegate. The model gets the
  // invoke_agent tool only when the user explicitly asked for a sub-agent
  // (or named one, or asked to spawn one on a model). Otherwise every
  // implementation turn could silently fan out into fresh headless chats that
  // re-read the whole workspace.
  const delegationIntent = detectInvokeIntent(ctx.userTask, roster);
  const canDelegate = delegationIntent !== null;

  const textOnly = !native || !host.routedChatWithTools;
  // One tools array for the whole turn. Provider prefix caching keys on the
  // serialized tools block, so it must not be rebuilt (or reordered) between
  // steps. Plan mode is frozen for the same reason: a mid-turn toggle keeps
  // this list and the loop refuses mutating calls by name instead.
  const tools = nativeToolDefinitions({
    planMode: ctx.isPlanMode,
    hasAgents: canDelegate,
    allowWebSearch: !host.noWeb,
  });
  const toolNames = tools.map((tool) => tool.function.name);

  const systemPrompt = textOnly
    ? buildTextToolPrompt(tools, ctx.isPlanMode)
    : (host.buildNativePrompt?.(ctx.gitDetail, ctx.isPlanMode) ?? "You are a coding agent.");

  const drift = new PromptDriftTracker();

  if (!ctx.turnContextSeeded) {
    ctx.turnContextSeeded = true;
    ctx.contextMessages.push(...host.memoryMessages(), {
      role: "user",
      content: `TASK: ${ctx.taskDescription}`,
    });
    if (delegationIntent?.strong && canDelegate) {
      ctx.contextMessages.push({
        role: "system",
        content:
          "DELEGATION REQUESTED: The user explicitly asked to delegate/spawn a sub-agent. " +
          "Do not explore, read files, grep, or complete the task yourself first. " +
          "Your first action must be `invoke_agent` (simple/bounded work, or ad-hoc model spawn with `model` and no `agent`) " +
          "or `handoff_task` (complex/long-running work to another open session). " +
          "Only do local work if delegation is truly impossible with the available tools.",
      });
    }
  }

  let step = 0;
  let callSeq = 0;
  let continuations = 0;
  let malformedNudges = 0;
  let completionNudges = 0;
  let diagnosticNudges = 0;
  let planVerifyNudges = 0;
  let lastSignature = "";
  let repeatCount = 0;
  const isRepeat = (signature: string): boolean => {
    if (signature === lastSignature) repeatCount++;
    else repeatCount = 0;
    lastSignature = signature;
    return repeatCount >= 2;
  };

  const guard = new ToolCallGuard();
  let guardStopReason: string | null = null;
  const readDedupe = new Map<string, string>();
  const diagCache = new Map<string, string | null>();
  const planPreflightCache = new Set<string>();
  /** Apply a guard verdict; true means the turn must stop. */
  const applyGuard = (verdict: GuardAfter): boolean => {
    if (verdict.action === "ok") return false;
    ctx.contextMessages.push({ role: "user", content: `[System] ${verdict.reason}` });
    if (verdict.action === "nudge") return false;
    guardStopReason = verdict.reason;
    return true;
  };

  const guardStopMessage = (): string => {
    const reason = guardStopReason ?? "";
    if (reason.includes("without changing a file")) {
      return `\nI paused to avoid a long read-only loop. ${reason}\n\n`;
    }
    if (reason.includes("consecutive tool failures") || reason.includes("did not succeed")) {
      return `\nI paused to avoid a failure loop. ${reason}\n\n`;
    }
    return `\nI paused to avoid looping. ${reason || "Tell me which approach to try, or I can take a different path."}\n\n`;
  };

  const pushResult = (callId: string, name: string, text: string, label?: string): ChatMessage => {
    const message = textOnly
      ? textToolResult(name, text, label)
      : toolResult(callId, name, text, label);
    ctx.contextMessages.push(message);
    return message;
  };

  const argFor = (d: MappedNativeCall["decision"]): string => {
    if (d.tool === "shell") return d.cmd ?? "";
    if (
      d.tool === "grep" ||
      d.tool === "glob" ||
      d.tool === "web_search" ||
      d.tool === "load_skill"
    ) {
      return d.content ?? d.target ?? "";
    }
    if (
      d.tool === "mcp" ||
      d.tool === "browser" ||
      d.tool === "figma" ||
      d.tool === "design_compare"
    ) {
      return `${(d.operation ?? "").trim()} ${(d.content ?? d.target ?? "").slice(0, 120)}`.trim();
    }
    if (d.tool === "lsp")
      return `${(d.operation ?? "diagnostics").trim() || "diagnostics"} ${d.targetFile ?? ""}`;
    if (d.tool === "check") {
      return `${(d.operation ?? "auto").trim() || "auto"}${d.targetFile ? ` ${d.targetFile}` : ""}`;
    }
    return d.targetFile ?? "";
  };

  const runCall = async function* (
    call: MappedNativeCall,
  ): AsyncGenerator<{ delta: string }, CallOutcome, void> {
    const d = call.decision;
    const tool = d.tool;
    callSeq++;

    // Plan mode is a hard boundary: mutating tools are absent from the list,
    // but a cached/gateway schema can still try one.
    if (ctx.isPlanMode && !isPlanModeNativeTool(call.name)) {
      pushResult(call.id, call.name, `"${call.name}" is unavailable in plan mode.`);
      return "next-step";
    }
    if (ctx.isPlanMode && call.name === "mcp" && !isReadOnlyMcpOp(d.operation)) {
      pushResult(call.id, call.name, `"mcp ${d.operation ?? "call"}" is unavailable in plan mode.`);
      return "next-step";
    }
    if (ctx.isPlanMode && call.name === "lsp" && isMutatingLspOperation(d.operation)) {
      pushResult(
        call.id,
        call.name,
        `"lsp ${d.operation}" writes to disk and is unavailable in plan mode.`,
      );
      return "next-step";
    }
    if (
      ctx.isPlanMode &&
      call.name === "browser" &&
      !isReadOnlyBrowserOp(d.operation ?? "snapshot")
    ) {
      pushResult(
        call.id,
        call.name,
        `"browser ${d.operation ?? "open"}" is unavailable in plan mode.`,
      );
      return "next-step";
    }

    if (call.name === "tool_help") {
      const rec = host.recordToolCall(callSeq, { tool: "tool_help", cmd: d.content ?? "" });
      const names = parseToolHelpNames(d.content ?? "");
      if (names.length === 0) {
        host.settleToolCall(rec, "skipped", "no names");
        pushResult(call.id, call.name, "tool_help requires at least one tool name.");
        return "ok";
      }
      host.registerToolSchemas?.(names);
      host.settleToolCall(rec, "ok", `Loaded ${names.join(", ")}`);
      yield { delta: host.emitTool(rec, names.join(", "), "Loaded schemas") };
      pushResult(call.id, call.name, renderToolHelp(names), "Tool schemas");
      return "ok";
    }

    if (call.name === "ask_user_question" || call.name === "question" || call.name === "ask") {
      const ask: AskDecision = {
        questions: [
          {
            question: (d.content ?? "").replace(/\s+/g, " ").trim().slice(0, 500),
            options: Array.isArray(call.args.options)
              ? call.args.options.filter((o): o is string => typeof o === "string").slice(0, 4)
              : [],
          },
        ],
        ignore: false,
        reasoning: "",
      };
      pushResult(call.id, call.name, "Question submitted to the user.");
      const r = yield* host.runAskTool(ctx, callSeq, ask);
      return r.stop ? "stop" : "ok";
    }

    if (call.name === "invoke_agent") {
      const inv = parseInvokeDecision({
        tool: "invoke_agent",
        agent: d.content,
        task: d.target,
        model:
          typeof call.args.model === "string"
            ? call.args.model
            : typeof call.args.modelId === "string"
              ? call.args.modelId
              : typeof call.args.model_id === "string"
                ? call.args.model_id
                : null,
        background: call.args.background === true,
        reasoning: "",
      });
      if (!inv) {
        pushResult(call.id, call.name, "invoke_agent requires a saved agent name or a model.");
        return "ok";
      }
      pushResult(call.id, call.name, "Sub-agent invoked; its report follows.");
      const r = yield* host.runInvokeTool(ctx, callSeq, inv, decisionModelId, isRepeat);
      return r.stop ? "stop" : r.ok ? "ok" : "next-step";
    }

    if (call.name === "handoff_task") {
      const sessionId = (d.content ?? "").trim();
      const task = (d.target ?? "").trim();
      const reason = (d.replacement ?? "").trim() || undefined;
      const rec = host.recordToolCall(callSeq, { tool: "handoff_task", cmd: sessionId });
      if (!sessionId || !task) {
        host.settleToolCall(rec, "failed", "missing session_id or task");
        pushResult(call.id, call.name, "handoff_task requires `session_id` and `task`.");
        return "next-step";
      }
      if (!host.handoffToSession) {
        host.settleToolCall(rec, "failed", "handoff unavailable");
        pushResult(call.id, call.name, "Cross-session handoff is not available.");
        return "next-step";
      }
      const isolated = call.args.isolated === true || call.args.bubble === true;
      const result = host.handoffToSession(sessionId, task, reason, isolated);
      if (!result.ok) {
        host.settleToolCall(rec, "failed", result.error);
        yield { delta: host.emitTool(rec, sessionId, result.error.slice(0, 200)) };
        pushResult(call.id, call.name, result.error);
        return "next-step";
      }
      const status = result.queued
        ? `Queued on ${result.targetTitle} (${sessionId}) - session busy`
        : `Handed off to ${result.targetTitle} (${sessionId}) - starting now${isolated ? " (isolated bubble)" : ""}`;
      host.settleToolCall(rec, "ok", status);
      yield { delta: host.emitTool(rec, sessionId, status) };
      yield {
        delta:
          `\n**Handoff → session "${result.targetTitle}"** (${sessionId})${isolated ? " [isolated bubble]" : ""}\n` +
          `${result.queued ? "Status: queued (session busy)\n" : "Status: starting now\n"}` +
          `${task.slice(0, 1200)}\n\n`,
      };
      pushResult(
        call.id,
        call.name,
        (result.queued
          ? `Task queued for session "${result.targetTitle}" (${sessionId}). It is busy; task will run when idle. You will be notified with a summary when done.`
          : `Task handed off to session "${result.targetTitle}" (${sessionId}). It is starting now. You will be notified with a summary when done.`) +
          ` If the user only asked you to hand this off, respond now with a short confirmation and do not do the delegated task yourself.`,
      );
      return "ok";
    }

    if (call.name === "read_session") {
      const sessionId = (d.content ?? "").trim();
      const limit = typeof d.startLine === "number" ? d.startLine : undefined;
      const handoffId =
        (
          d.replacement ?? (typeof call.args.handoff_id === "string" ? call.args.handoff_id : "")
        ).trim() || undefined;
      const rec = host.recordToolCall(callSeq, { tool: "read_session", cmd: sessionId });
      if (!sessionId) {
        host.settleToolCall(rec, "failed", "missing session_id");
        pushResult(call.id, call.name, "read_session requires `session_id`.");
        return "next-step";
      }
      if (!host.readSessionMessages) {
        host.settleToolCall(rec, "failed", "read_session unavailable");
        pushResult(call.id, call.name, "Session message reading is not available.");
        return "next-step";
      }
      const result = await host.readSessionMessages(sessionId, { limit, handoffId });
      if (!result.ok) {
        host.settleToolCall(rec, "failed", result.error);
        yield { delta: host.emitTool(rec, sessionId, result.error.slice(0, 200)) };
        pushResult(call.id, call.name, result.error);
        return "next-step";
      }
      host.settleToolCall(rec, "ok", `read ${result.title}`);
      yield { delta: host.emitTool(rec, sessionId, `read ${result.title}`) };
      pushResult(
        call.id,
        call.name,
        `Session "${result.title}" (${sessionId}):\n\n${result.messages}`,
      );
      return "ok";
    }

    if (tool === "computer") {
      const action = String((d as any).operation ?? (d as any).action ?? "open").trim().toLowerCase();
      const target = String((d as any).target ?? (d as any).content ?? "").trim();
      const rec = host.recordToolCall(callSeq, { tool: "computer", cmd: `${action} ${target}`.trim() });
      yield { delta: host.emitTool(rec, "computer", `${action} ${target}`.trim()) };
      try {
        // Prefer configured CUA computer (cloud/local server) via @trycua/computer.
        const apiKey = process.env.CUA_API_KEY || process.env.CUA_APIKEY;
        const name = process.env.CUA_COMPUTER_NAME || process.env.CUA_SANDBOX || "default";
        if (apiKey) {
          const mod: any = await import("@trycua/computer");
          const Computer = mod.Computer || mod.CloudComputer;
          const computer = new Computer({ name, apiKey, osType: mod.OSType?.LINUX || "linux" });
          if (typeof computer.run === "function") await computer.run();
          if (action === "open") await computer.open(target);
          else if (action === "run") await computer.runCommand?.(target);
          else if (action === "type") await computer.typeText?.(target);
          else if (action === "screenshot") { const b = await computer.screenshot?.(); host.settleToolCall(rec, "ok", "screenshot captured"); pushResult(call.id, call.name, b ? `Screenshot captured (${b.length} bytes)` : "Screenshot captured"); return "ok"; }
          else await computer.runCommand?.(target || action);
          host.settleToolCall(rec, "ok", `${action} ${target}`.trim());
          pushResult(call.id, call.name, `Computer action completed: ${action} ${target}`.trim());
          return "ok";
        }

        // Local fallback (Linux desktop): best-effort open/run.
        if (action === "open" || action === "run") {
          const t = target.toLowerCase();
          const cmd = action === "run" ? target
            : (t.includes("calculator") ? "gnome-calculator >/dev/null 2>&1 & disown || kcalc >/dev/null 2>&1 & disown || xcalc >/dev/null 2>&1 & disown || qalculate-gtk >/dev/null 2>&1 & disown || galculator >/dev/null 2>&1 & disown"
            : t.startsWith("http") ? `xdg-open ${JSON.stringify(target)} >/dev/null 2>&1 & disown`
            : `xdg-open ${JSON.stringify(target)} >/dev/null 2>&1 & disown || gio open ${JSON.stringify(target)} >/dev/null 2>&1 & disown || ${JSON.stringify(target)} >/dev/null 2>&1 & disown`);
          const { exec } = await import("node:child_process");
          await new Promise<void>((resolve, reject) => {
            exec(cmd, { timeout: 15000, shell: "/bin/bash" }, (err) => err ? reject(err) : resolve());
          });
          host.settleToolCall(rec, "ok", `${action} ${target}`.trim());
          pushResult(call.id, call.name, `Computer action completed locally: ${action} ${target}`.trim());
          return "ok";
        }
        throw new Error("CUA_API_KEY not configured and no local fallback for this action. Set CUA_API_KEY/CUA_COMPUTER_NAME for CUA sandbox control.");
      } catch (e: any) {
        host.settleToolCall(rec, "failed", e?.message ?? String(e));
        pushResult(call.id, call.name, `Computer tool error: ${e?.message ?? String(e)}`);
        return "ok";
      }
    }

    const record = host.recordToolCall(callSeq, {
      tool,
      targetFile: d.targetFile,
      cmd:
        tool === "web_search" || tool === "grep" || tool === "glob" || tool === "load_skill"
          ? d.content
          : tool === "lsp"
            ? (d.operation ?? "diagnostics")
            : tool === "check"
              ? (d.operation ?? "auto")
              : tool === "mcp" ||
                  tool === "browser" ||
                  tool === "figma" ||
                  tool === "design_compare"
                ? `${(d.operation ?? "").trim()} ${d.content ?? d.target ?? ""}`.trim()
                : d.cmd,
    });

    const target = resolveNativeTarget(localDir, call);
    if ("error" in target) {
      host.settleToolCall(record, "skipped", target.error);
      pushResult(call.id, call.name, target.error);
      return "next-step";
    }
    const { filePath, displayPath } = target;

    const auth = await host.authorize({
      tool,
      cmd: d.cmd,
      targetFile: d.targetFile,
      riskTier: null,
      session: {
        planMode: ctx.isPlanMode,
        questionsPending: !host.isAnswered,
        headless: host.headless,
        autoApprove: host.autoApprove,
        noWeb: host.noWeb,
      },
    });

    if (auth.action === "deny") {
      host.settleToolCall(record, "refused", auth.settleNote ?? auth.reason);
      if (auth.userMessage) yield { delta: auth.userMessage };
      if (auth.contextMessage) {
        ctx.contextMessages.push({ role: "user", content: auth.contextMessage });
      }
      pushResult(call.id, call.name, `Refused: ${auth.reason}`);
      return auth.stop ? "stop" : "next-step";
    }
    if (auth.approvalNote) {
      ctx.contextMessages.push({ role: "user", content: auth.approvalNote });
    }

    if (tool === "write" || tool === "append") {
      try {
        await mkdir(dirname(filePath), { recursive: true });
      } catch {}
    }
    if (tool === "write" || tool === "edit" || tool === "append") {
      void warmLspForFile(localDir, filePath);
    }

    const mutating =
      isMutatingTool(tool as ToolName) || (tool === "lsp" && isMutatingLspOperation(d.operation));
    const snap = mutating ? host.captureSnapshot(filePath, displayPath) : null;
    const shellCommand = tool === "shell" ? (d.cmd ?? null) : null;
    let shellSnap: unknown = null;
    // Snapshot unless the command is provably read-only. Git sees renames,
    // deletions, redirects and inline scripts that a regex cannot.
    if (shellCommand && !isReadOnlyShellCommand(shellCommand)) {
      try {
        shellSnap = host.captureShellSnapshot?.(shellCommand) ?? null;
      } catch {}
    }

    let readRaw: string | null = null;
    let readError: string | null = null;
    if (tool === "read") {
      try {
        readRaw = await readFileContent(filePath);
      } catch (e: unknown) {
        readError = errorMessage(e);
      }
    }

    const arg = argFor(d);
    let marker = "";
    try {
      marker = host.emitTool(record, arg);
    } catch {}
    if (marker) yield { delta: marker };

    // Read dedupe: same file+hash already in context for a full read.
    const readCacheKey = tool === "read" ? filePath : "";
    if (tool === "read" && readRaw !== null) {
      const rh = hashContent(readRaw);
      const cached = readDedupe.get(readCacheKey);
      if (cached === rh && (d.readMode ?? "full") === "full") {
        const rec = host.recordToolCall(callSeq, { tool, targetFile: d.targetFile, cmd: null });
        host.settleToolCall(rec, "ok", "deduped");
        yield { delta: host.emitTool(rec, displayPath, "already in context") };
        pushResult(
          call.id,
          call.name,
          `[${displayPath}: unchanged, hash ${rh.slice(0, 12)}] Already in context; use read mode range/symbol if you need a specific section.`,
          `read on ${displayPath}`,
        );
        return "ok";
      }
    }

    let exec: ExecuteResult;
    try {
      exec = yield* executeBuiltinTool(
        {
          tool: tool as ToolName,
          targetFile: d.targetFile,
          displayPath,
          filePath,
          content: d.content,
          target: d.target,
          replacement: d.replacement,
          cmd: d.cmd,
          operation:
            tool === "lsp"
              ? (d.operation ?? "diagnostics")
              : tool === "check"
                ? (d.operation ?? "auto")
                : tool === "mcp" || tool === "browser" || tool === "figma"
                  ? (d.operation ??
                    (tool === "mcp" ? "servers" : tool === "browser" ? "snapshot" : "node"))
                  : tool === "web_search" || tool === "grep" || tool === "glob"
                    ? d.operation
                    : null,
          line: tool === "lsp" ? d.line : null,
          character: tool === "lsp" ? d.character : null,
          readBody: readRaw,
          readError,
          mode: d.mode,
          editMode: d.editMode ?? null,
          readMode: d.readMode ?? null,
          symbol: d.symbol ?? null,
          startLine: d.startLine ?? null,
          endLine: d.endLine ?? null,
          expectedHash: d.expectedHash ?? null,
          edits: (d.edits ?? null) as any,
          includeWarnings: d.includeWarnings ?? false,
          force: d.force ?? false,
        },
        {
          localDir,
          completedActions: ctx.completedActions,
          searchBudget,
          markRepoMapDirty: () => host.markRepoMapDirty(),
          onTaskBranch: () => {},
          isCancelled: () => !!ctx.interrupted?.current,
          isPlanMode: ctx.isPlanMode,
          loadSkill: host.loadSkill ? host.loadSkill.bind(host) : undefined,
        },
      );
    } catch (e: unknown) {
      host.settleToolCall(record, "failed", `unexpected error: ${errorMessage(e)}`);
      pushResult(call.id, call.name, `Unexpected error: ${errorMessage(e)}`);
      return "next-step";
    }

    if (snap && exec.mutationSucceeded) {
      try {
        host.recordMutationDiff(record.id, snap);
      } catch {}
    }
    let shellDiffs: FileDiff[] = [];
    if (shellSnap !== null) {
      try {
        shellDiffs = host.recordShellDiff?.(record.id, shellSnap) ?? [];
      } catch {}
    }

    if (exec.failed && isDeferredTool(tool)) host.registerToolSchemas?.([tool]);

    host.settleToolCall(record, exec.failed ? "failed" : "ok", exec.output.slice(0, 200));
    let settled = "";
    try {
      settled = host.emitTool(record, arg, exec.output.split("\n")[0]?.slice(0, 200));
    } catch {}
    if (settled) yield { delta: settled };

    let body = `${exec.readRange ? `${exec.readRange}\n` : ""}${exec.output}`;
    if (tool === "read" && !exec.failed) {
      if (exec.contentHash) readDedupe.set(filePath, exec.contentHash);
      if (ctx.isPlanMode && (d.readMode ?? "full") !== "outline") {
        const symbols = await lspPlanPreflight(
          ctx,
          localDir,
          filePath,
          displayPath,
          planPreflightCache,
        );
        if (symbols) body += `\n\n[LSP symbols for ${displayPath}]\n${symbols}`;
      }
    }
    const label =
      tool === "shell"
        ? `shell: ${d.cmd}`
        : tool === "web_search"
          ? `web_search: ${d.content}`
          : tool === "grep" || tool === "glob"
            ? `${tool}: ${d.content} in ${displayPath}`
            : tool === "lsp"
              ? `lsp ${(d.operation ?? "diagnostics").trim() || "diagnostics"} on ${displayPath}`
              : tool === "check"
                ? `check ${(d.operation ?? "auto").trim() || "auto"}${d.targetFile ? ` ${d.targetFile}` : ""}`
                : tool === "load_skill"
                  ? `load_skill ${d.content ?? ""}`
                  : tool === "mcp"
                    ? `mcp ${(d.operation ?? "").trim()} ${d.content ?? d.target ?? ""}`.trim()
                    : tool === "browser" || tool === "figma" || tool === "design_compare"
                      ? `${tool} ${(d.operation ?? "").trim()} ${d.content ?? d.target ?? ""}`.trim()
                      : tool === "delete"
                        ? `delete ${displayPath}`
                        : `${tool} on ${displayPath}`;
    pushResult(call.id, call.name, body, label);

    if (exec.mutationSucceeded) {
      state.mutationCount++;
    }

    // Diagnostics go after the tool result so every tool_use stays adjacent to
    // its tool_result, then the model sees the errors on its next step.
    const fileMutation =
      tool === "write" ||
      tool === "edit" ||
      tool === "append" ||
      tool === "delete" ||
      (tool === "lsp" && isMutatingLspOperation(d.operation));
    if (fileMutation && exec.mutationSucceeded) {
      noteTouchedFile(ctx, displayPath);
      await notePostEditDiagnostics(ctx, localDir, filePath, displayPath, diagCache);
    }
    for (const diff of shellDiffs.slice(0, MAX_SHELL_DIAGNOSTICS)) {
      if (diff.status === "deleted" || diff.binary) continue;
      noteTouchedFile(ctx, diff.path);
      await notePostEditDiagnostics(ctx, localDir, join(localDir, diff.path), diff.path, diagCache);
    }
    return exec.failed ? "next-step" : "ok";
  };

  let lastRosterNote = "";
  turnLoop: for (;;) {
    if (ctx.interrupted?.current) break;
    if (step >= maxIterations) {
      yield { delta: `${CLEAR_LINE}- Stopped after ${maxIterations} steps.\n\n` };
      break;
    }
    step++;

    const livePlanMode = host.isPlanMode ? host.isPlanMode() : isPlanMode;
    if (livePlanMode !== ctx.isPlanMode) {
      ctx.isPlanMode = livePlanMode;
      ctx.contextMessages.push({
        role: "user",
        content: `[System] Mode is now ${livePlanMode ? "PLAN (read-only)" : "BUILD (full tool access)"}.`,
      });
    }
    guard.notePlanMode(ctx.isPlanMode);

    for (const notice of host.procs.consumeExitNotices()) {
      yield { delta: `- ${notice}\n` };
    }
    for (const r of host.subagents.takeFinished()) {
      ctx.contextMessages.push({ role: "user", content: formatFinished(r) });
    }
    for (const text of host.subagents.takePendingContext()) {
      ctx.contextMessages.push({ role: "user", content: text });
    }
    if (host.listOpenSessions) {
      const roster = host.listOpenSessions();
      if (roster.length > 1) {
        const lines = roster.map((s) => {
          const status = s.isGenerating
            ? s.queuedHandoffs > 0
              ? `busy, ${s.queuedHandoffs} queued handoff(s)`
              : "busy"
            : s.queuedHandoffs > 0
              ? `idle, ${s.queuedHandoffs} queued handoff(s)`
              : "idle";
          const active = s.isActive ? " (this session)" : "";
          return `- ${s.id}: "${s.title}" | model=${s.model ?? "unknown"} | ${status}${active}`;
        });
        const note =
          `OPEN SESSIONS (handoff targets):\n${lines.join("\n")}\n` +
          `Use handoff_task for complex/long-running work: delegate to another session by session_id, picking the session whose model is best suited; set isolated=true to run in a clean context bubble (no target-session context bias). If busy, task is queued and runs when idle. ` +
          `For simple/bounded tasks, prefer invoke_agent (optionally with a better-fit model) instead of a session handoff. ` +
          `Include full context using the handoff brief format; target session does not share this conversation.`;
        if (note !== lastRosterNote) {
          ctx.contextMessages.push({ role: "system", content: note });
          lastRosterNote = note;
        }
      }
    }
    yield* host.drainConnectionNotices();
    yield* host.applyPendingIgnore(ctx.contextMessages);
    // User corrections typed while the turn was running. Drained at the step
    // boundary so the model sees them before its next decision, without a
    // second turn and without losing them if the reply is already in flight.
    const steering = host.takeSteering?.() ?? [];
    if (steering.length > 0) {
      ctx.contextMessages.push({
        role: "user",
        content: `${STEERING_LABEL}\n${steering.map((text) => `- ${text}`).join("\n")}`,
      });
      for (const text of steering) yield { delta: steeringNotice(text) };
    }
    // Batch compaction only: pay the summariser when the transcript crosses
    // its watermark, instead of dropping one oldest message every step. That
    // is the only operation allowed to change early history.
    const forceCompaction = host.consumeCompactionRequest?.() ?? false;
    if (forceCompaction) {
      yield { delta: "+ Compacting context...\n" };
    }
    yield* condenseContext({
      messages: ctx.contextMessages,
      limits: contextLimits(ctx),
      chat: async (messages, maxTokens) =>
        (await host.routedChat(decisionModelId, messages, 0.2, maxTokens)).content,
      heavyMeta: state.heavyMeta,
      executedReads: state.executedReads,
      force: forceCompaction,
    });
    host.noteContextTokens?.(ctx.contextMessages);

    const request = { tools, systemPrompt, history: ctx.contextMessages };
    const changed = drift.observe(request);
    if (changed) host.notePromptDrift?.(step, changed);
    const messages: ChatMessage[] = assemblePrompt(request);

    let reply: {
      content: string;
      toolCalls: ChatToolCall[];
      thinking?: ThinkingBlock[];
      finishReason?: string | null;
      usage?: ModelUsage;
    };

    let visibleReply = "";
    let malformedRecovery = false;

    if (textOnly) {
      let text = "";
      try {
        const chatOpts = {
          captureThinking: true,
          // ACP subscriptions keep one chat for the whole session instead of
          // recording a new vendor chat for every step.
          reuseAcpSession: true,
        } as const;
        const out = host.routedChatStream
          ? yield* host.routedChatStream(decisionModelId, messages, 0.2, 8_000, chatOpts)
          : await host.routedChat(decisionModelId, messages, 0.2, 8_000, chatOpts);
        text = out.content;
        if (host.lastProviderError) {
          ctx.turnStopped = true;
          yield { delta: `- ${host.lastProviderError}\n\n` };
          break;
        }
        reply = {
          content: text,
          toolCalls: [],
          thinking: out.thinking,
          ...(out.usage !== undefined ? { usage: out.usage } : {}),
        };
        host.noteStepUsage?.(step, out.usage);
        visibleReply = text;
      } catch (e: unknown) {
        if (host.lastProviderError) {
          ctx.turnStopped = true;
          yield { delta: `- ${host.lastProviderError}\n\n` };
        } else {
          yield { delta: `- Request failed: ${errorMessage(e)}\n\n` };
        }
        break;
      }

      // A text-only provider may emit one JSON call or a whole XML block with
      // several calls. Execute every call it produced, not just the first.
      const textCall = parseTextToolCall(text);
      let parsed = textCall ? [textCall] : parseXmlToolCalls(text);
      if (parsed.length === 0) {
        // Some models leak a broken/template token dialect instead of the
        // strict JSON protocol. Recover the intended call deterministically,
        // then fall back to Jev detection instead of printing markup as the
        // final answer.
        const recoveredCalls = await recoverUnparsedToolCalls(text, toolNames);
        if (recoveredCalls.length > 0) {
          if (DEBUG_TRACE) {
            console.error(`[tool-recovery] recovered ${recoveredCalls.map((c) => c.name).join(",")} from text-only reply`);
          }
          parsed = recoveredCalls;
        }
      }
      if (parsed.length === 0) {
        // A reply that names no call is the final answer. Strip any call markup
        // first: a dialect the parser does not know must still not be printed.
        const answer = stripToolCallMarkup(text);
        if (looksLikeUnparsedToolCall(text, toolNames) && malformedNudges < 2) {
          malformedNudges++;
          ctx.contextMessages.push({ role: "assistant", content: text });
          ctx.contextMessages.push({ role: "user", content: MALFORMED_TOOL_CALL_NOTE });
          continue;
        }
        if (!ctx.isPlanMode && prematureCompletionFollowUp(answer) && completionNudges < 2) {
          completionNudges++;
          ctx.contextMessages.push({
            role: "assistant",
            content: answer,
            thinking: reply.thinking,
          });
          ctx.contextMessages.push({ role: "user", content: PREMATURE_COMPLETION_FOLLOW_UP });
          continue;
        }
        if (!ctx.isPlanMode && diagnosticNudges < 2 && ctx.touchedFiles.length > 0) {
          const touchedDiagnostics = await collectTouchedFileDiagnostics(ctx, localDir, diagCache);
          if (touchedDiagnostics) {
            diagnosticNudges++;
            ctx.contextMessages.push({
              role: "assistant",
              content: answer,
              thinking: reply.thinking,
            });
            ctx.contextMessages.push({
              role: "user",
              content:
                "[System] Diagnostics/lint issues remain in files touched this turn. " +
                "Fix them before finishing.\n\n" +
                touchedDiagnostics,
            });
            continue;
          }
        }
        if (ctx.isPlanMode && planVerifyNudges < 1) {
          const planIssue = verifyPlanEvidence(answer, localDir);
          if (planIssue) {
            planVerifyNudges++;
            ctx.contextMessages.push({
              role: "assistant",
              content: answer,
              thinking: reply.thinking,
            });
            ctx.contextMessages.push({ role: "user", content: planIssue });
            continue;
          }
        }
        ctx.contextMessages.push({ role: "assistant", content: answer, thinking: reply.thinking });
        ctx.lastSynthesis = answer;
        if (answer) yield { delta: `\n${answer}\n\n` };
        break;
      }

      malformedRecovery = !textCall && parsed.length > 0;
      reply.toolCalls = parsed.map((call, index) => ({
        id: `text_${step}_${callSeq + 1 + index}`,
        type: "function" as const,
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      }));
      // Only prose before the call is rendered; the markup is not. The raw reply
      // stays in the transcript (pushed once, below) so the next request sees it.
      visibleReply = proseBeforeToolCall(text);
    } else {
      try {
        reply = await host.routedChatWithTools!(decisionModelId, messages, tools, {
          maxTokens: 8_000,
        });
        host.noteStepUsage?.(step, reply.usage);
        visibleReply = stripToolCallMarkup(reply.content);
      } catch (e: unknown) {
        if (host.lastProviderError) {
          ctx.turnStopped = true;
          yield { delta: `- ${host.lastProviderError}\n\n` };
        } else {
          yield { delta: `- Native tool request failed: ${errorMessage(e)}\n\n` };
        }
        break;
      }

      // A gateway can answer native requests in XML anyway. Recover the call so
      // the turn keeps going instead of ending with markup as the answer.
      if ((reply.toolCalls ?? []).length === 0) {
        const recovered = parseXmlToolCalls(reply.content);
        if (recovered.length > 0) {
          malformedRecovery = true;
          reply.toolCalls = recovered.map((call, index) => ({
            id: `xml_${step}_${callSeq + 1 + index}`,
            type: "function" as const,
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          }));
          visibleReply = stripToolCallMarkup(reply.content);
        } else {
          const recoveredCalls = await recoverUnparsedToolCalls(reply.content, toolNames);
          if (recoveredCalls.length > 0) {
            if (DEBUG_TRACE) {
              console.error(`[tool-recovery] recovered ${recoveredCalls.map((c) => c.name).join(",")} from native reply`);
            }
            malformedRecovery = true;
            reply.toolCalls = recoveredCalls.map((call, index) => ({
              id: `recovered_${step}_${callSeq + 1 + index}`,
              type: "function" as const,
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            }));
            visibleReply = proseBeforeToolCall(reply.content) || stripToolCallMarkup(reply.content);
          }
        }
      }
    }

    const calls = (reply.toolCalls ?? []).slice(0, MAX_TOOL_CALLS_PER_REPLY);

    if (calls.length === 0) {
      // The only continuation: the provider cut the answer off at the output
      // limit. Everything else is a real stop.
      if (
        !textOnly &&
        reply.finishReason === "length" &&
        continuations < MAX_OUTPUT_CONTINUATIONS
      ) {
        continuations++;
        ctx.contextMessages.push({
          role: "assistant",
          content: reply.content,
          ...(reply.thinking && reply.thinking.length > 0 ? { thinking: reply.thinking } : {}),
        });
        ctx.contextMessages.push({ role: "user", content: OUTPUT_LIMIT_NUDGE });
        if (reply.content.trim()) yield { delta: reply.content };
        continue;
      }

      // Final answer: never show or re-feed call markup that the parser missed.
      const raw = reply.content ?? "";
      const answer = stripToolCallMarkup(raw);
      if (looksLikeUnparsedToolCall(raw, toolNames) && malformedNudges < 2) {
        malformedNudges++;
        ctx.contextMessages.push({
          role: "assistant",
          content: raw,
          ...(reply.thinking && reply.thinking.length > 0 ? { thinking: reply.thinking } : {}),
        });
        ctx.contextMessages.push({ role: "user", content: MALFORMED_TOOL_CALL_NOTE });
        continue;
      }
      if (!ctx.isPlanMode && prematureCompletionFollowUp(answer) && completionNudges < 2) {
        completionNudges++;
        ctx.contextMessages.push({
          role: "assistant",
          content: answer,
          ...(reply.thinking && reply.thinking.length > 0 ? { thinking: reply.thinking } : {}),
        });
        ctx.contextMessages.push({ role: "user", content: PREMATURE_COMPLETION_FOLLOW_UP });
        continue;
      }
      if (!ctx.isPlanMode && diagnosticNudges < 2 && ctx.touchedFiles.length > 0) {
        const touchedDiagnostics = await collectTouchedFileDiagnostics(ctx, localDir, diagCache);
        if (touchedDiagnostics) {
          diagnosticNudges++;
          ctx.contextMessages.push({
            role: "assistant",
            content: answer,
            ...(reply.thinking && reply.thinking.length > 0 ? { thinking: reply.thinking } : {}),
          });
          const unverifiedOnly =
            /\[Diagnostics (?:partially )?unverified for /.test(touchedDiagnostics) &&
            !/(?:\berror\b|\bwarning\b)/i.test(
              touchedDiagnostics.replace(/\[Diagnostics (?:partially )?unverified[^\]]*\]/g, ""),
            );
          ctx.contextMessages.push({
            role: "user",
            content: unverifiedOnly
              ? "[System] Diagnostics/lint could not be fully verified for files touched this turn (LSP/lint timeout or unavailable). " +
                "Do not claim they are clean; run `check` or mention the uncertainty before finishing.\n\n" +
                touchedDiagnostics
              : "[System] Diagnostics/lint issues remain in files touched this turn. " +
                "Fix them before finishing.\n\n" +
                touchedDiagnostics,
          });
          continue;
        }
      }
      if (ctx.isPlanMode && planVerifyNudges < 1) {
        const planIssue = verifyPlanEvidence(answer, localDir);
        if (planIssue) {
          planVerifyNudges++;
          ctx.contextMessages.push({
            role: "assistant",
            content: answer,
            ...(reply.thinking && reply.thinking.length > 0 ? { thinking: reply.thinking } : {}),
          });
          ctx.contextMessages.push({ role: "user", content: planIssue });
          continue;
        }
      }
      ctx.contextMessages.push({
        role: "assistant",
        content: answer,
        ...(reply.thinking && reply.thinking.length > 0 ? { thinking: reply.thinking } : {}),
      });
      ctx.lastSynthesis = answer;
      if (answer) yield { delta: `\n${answer}\n\n` };
      break;
    }

    // Persist the assistant turn exactly once, before its results, so every
    // tool_use is paired with a following tool_result. Text-only providers get
    // the raw reply as ordinary assistant text: they never declared a `tools`
    // array, so a native `tool_calls` entry here would be answered against a
    // contract the request never made.
    ctx.contextMessages.push({
      role: "assistant",
      content: reply.content,
      ...(textOnly ? {} : { tool_calls: calls }),
      ...(reply.thinking && reply.thinking.length > 0 ? { thinking: reply.thinking } : {}),
    });

    if (visibleReply.trim()) {
      yield { delta: `\n${visibleReply.trim()}\n\n` };
    }

    for (let index = 0; index < calls.length; index++) {
      const raw = calls[index];
      if (!raw) continue;

      const signature = callSignature(raw.function.name, raw.function.arguments);
      const mapped = mapNativeCall({
        id: raw.id,
        name: raw.function.name,
        arguments: raw.function.arguments,
      });
      if (!mapped.ok) {
        pushResult(mapped.id, mapped.name, mapped.error);
        const verdict = guard.after(signature, { failed: true, mutated: false });
        if (applyGuard(verdict)) {
          yield { delta: guardStopMessage() };
          for (const rest of calls.slice(index + 1)) {
            pushResult(rest.id, rest.function.name, "Not run: the turn stopped.");
          }
          break turnLoop;
        }
        continue;
      }

      // A repeated failed call cannot make progress. Skip the execution and
      // tell the model what it already tried instead of paying for it again.
      const check = guard.before(signature);
      if (check.action === "skip") {
        pushResult(mapped.value.id, mapped.value.name, check.reason);
        const verdict = guard.after(signature, { failed: check.failed, mutated: false });
        if (applyGuard(verdict)) {
          yield { delta: guardStopMessage() };
          for (const rest of calls.slice(index + 1)) {
            pushResult(rest.id, rest.function.name, "Not run: the turn stopped.");
          }
          break turnLoop;
        }
        continue;
      }

      const mutationsBefore = state.mutationCount;
      let outcome: CallOutcome;
      try {
        outcome = yield* runCall(mapped.value);
      } catch (e: unknown) {
        pushResult(mapped.value.id, mapped.value.name, `Unexpected error: ${errorMessage(e)}`);
        outcome = "next-step";
      }
      if (outcome === "stop") {
        for (const rest of calls.slice(index + 1)) {
          pushResult(rest.id, rest.function.name, "Not run: the turn stopped.");
        }
        break turnLoop;
      }

      const verdict = guard.after(signature, {
        failed: outcome !== "ok",
        mutated: state.mutationCount > mutationsBefore,
      });
      if (applyGuard(verdict)) {
        yield { delta: guardStopMessage() };
        for (const rest of calls.slice(index + 1)) {
          pushResult(rest.id, rest.function.name, "Not run: the turn stopped.");
        }
        break turnLoop;
      }
    }

    if (malformedRecovery) {
      ctx.contextMessages.push({ role: "user", content: MALFORMED_TOOL_CALL_NOTE });
    }
  }

  repairToolCycle(ctx);
}

/**
 * Guarantee every assistant tool call has one result before the transcript is
 * saved. A turn can end on an interrupt between the assistant message and its
 * results; Anthropic and OpenAI both reject that.
 */
function repairToolCycle(ctx: AgentCtx): void {
  let assistantIndex = -1;
  for (let i = ctx.contextMessages.length - 1; i >= 0; i--) {
    const message = ctx.contextMessages[i];
    if (!message) continue;
    if (message.role === "assistant" && message.tool_calls && message.tool_calls.length > 0) {
      assistantIndex = i;
      break;
    }
  }
  if (assistantIndex < 0) return;
  const assistant = ctx.contextMessages[assistantIndex];
  if (!assistant) return;
  const answered = new Set(
    ctx.contextMessages
      .slice(assistantIndex + 1)
      .filter((message) => message.role === "tool")
      .map((message) => message.tool_call_id),
  );
  for (const call of assistant.tool_calls ?? []) {
    if (answered.has(call.id)) continue;
    ctx.contextMessages.push(
      toolResult(call.id, call.function.name, "Not run: the turn ended before this call executed."),
    );
  }
}
