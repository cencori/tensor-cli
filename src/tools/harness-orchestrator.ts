export type Question = {
  question: string;
  options: string[];
  answer: string;
};

/**
 * Construction options for one agent session. A session is an ordinary object
 * now; the process-wide services it may share are injected here so several
 * sessions can run side by side.
 */
export type OrchestratorOptions = {
  /** Share a provider router with other sessions; defaults to the process-wide one. */
  router?: ProviderRouter;
};

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type React from "react";
import { getActiveFanoutSessionId, getActiveSessionIsChild, getSessionAppendApi, getSessionFanoutApi, isSessionFanoutEnabled, registerKillChildSession } from "../providers/session-fanout";
import { appendSubagentChat, deleteSubagentChat, writeSubagentChat } from "./subagent-chat-store";
import { contextBudget } from "../agent/context/budget";
import { describeDrift, type PromptDrift } from "../agent/context/prompt-builder";
import { compactHeavyContext } from "../agent/context/window";
import { DEFAULT_EFFORT, type Effort } from "../agent/effort";
import {
  AcceptanceTestGuard,
  ChangeTracker,
  parseTestFirstMode,
} from "../agent/integrity/falsification";
import { parseReadIntegrityMode, ReadLedger } from "../agent/integrity/read-ledger";
import { type LoopHost, runToolLoop } from "../agent/loop";
import type { NativeToolDefinition } from "../agent/native/tool-schemas";
import {
  loadPermissionConfig,
  savePermissionRule,
  type PermissionAuditEntry,
  type PermissionDecision,
  PermissionEngine,
  type PermissionRequest,
  type PermissionRule,
} from "../agent/policy/permissions";
import { BRANCH_CREATE_PATTERN } from "../agent/state";
import { SteeringQueue } from "../agent/steering";
import { ensureWorkspaceLspServers, shutdownLsp } from "../agent/tools/lsp";
import {
  diffFileSince,
  type FileDiff,
  type FileSnapshot,
  takeFileSnapshot,
} from "../components/DiffView";
import type { Attachment } from "../components/InputBar";
import type { ThinkingPhase } from "../hooks/useThinkingWord";
import type { ChatMessage, ChatToolCall, ThinkingBlock } from "../server/Models";
import { extractFigmaTargets, figmaUrl } from "./figma";
import { getDirectoryContents, readFileContent, writeFileContent } from "./fileHandler";
import { type ConnectionListener, connectionWatcher } from "./harness-connection";
import type {
  AgentCtx,
  AskDecision,
  QuestionsListener,
  ToolCallRecord,
  ToolCallStatus,
  ToolLoopState,
} from "./harness-core";
import {
  basecodePointer,
  buildAttachmentPart,
  CONTENT_MAX_TOKENS,
  clipMiddle,
  clipText,
  compactRepoMap,
  DEBUG_TRACE,
  errorMessage,
  estimateTextTokens,
  extractFirstJsonObject,
  GIT_INTENT,
  guardDecisionJson,
  INIT_PER_FILE_CHAR_CAP,
  INIT_TOTAL_DUMP_CHAR_CAP,
  isDirectExternalAction,
  isRecord,
  MAX_ASKS_PER_TASK,
  MEMORY_CHAR_CAP,
  MEMORY_HEADER,
  MEMORY_LEARNER_PROMPT,
  MEMORY_MAX_ENTRY_CHARS,
  MEMORY_MAX_NEW_ENTRIES,
  MEMORY_SECRET_PATTERN,
  MEMORY_SIGNAL,
  memEntryText,
  memNorm,
  NO_BASECODE_NOTE,
  NOTICE_POLL_MS,
  QUESTION_BLOCK_RE,
  QUESTION_CONTEXT_RE,
  REPO_MAP_CHAR_CAP,
  RESULT_TAIL_CHARS,
  TOOL_HISTORY_CAP,
  tryUnwrapDecisionJson,
  UI_INTENT,
  VISION_CONCURRENCY,
  VISION_MAX_IMAGE_BYTES,
  VISION_MAX_TOKENS,
  VISION_SYSTEM_PROMPT,
  VISION_TIMEOUT_MS,
} from "./harness-core";
import {
  ADHOC_PERSONA,
  detectInvokeIntent,
  formatFinished,
  type InvokeDecision,
  isSubAgentAccessFailure,
  SubAgentHost,
  type SubAgentRun,
} from "./harness-invoke";
import { type BgDecision, ProcessManager } from "./harness-processes";
import {
  buildAgentSystemPrompt,
  buildNativeToolPrompt,
  buildNextStepPrompt,
  buildInvestigationPrompt as buildReconPrompt,
} from "./harness-prompts";
import {
  BASECODE_FILE,
  countTokens,
  flattenRepoMap,
  getDetailedDiff,
  getMemoryMapFile,
  getWorkingTreeSummary,
  loadRepoContext,
  readProviderStore,
  refreshRepoMap,
  resolveWorkspacePath,
} from "./harness-utils";
import {
  chooseVerifyLevel,
  type Finding,
  formatFindings,
  parseVerifyMode,
  type VerifyOutcome,
  verifyBeforeWrite,
} from "./harness-verify";
import { formatMcpInventory, mcpIntentHint, mcpToolInventory } from "./mcp";
import type { ModelUsage } from "./model-usage";
import { ModelGateway } from "./orchestrator/model-gateway";
import { defaultProviderRouter, type ProviderRouter } from "./orchestrator/provider-router";
import { SessionRegistry } from "./orchestrator/session-registry";
import {
  type EstimatedTokens,
  estimateMessagesTokens,
  TokenLedger,
  type TokenStats,
} from "./orchestrator/token-ledger";
import { FunctionPipe, type InitPipelineContext, Pipeline, StreamingFunctionPipe } from "./pipe";
import { activeProviderNames, fetchAllProviderModels } from "./providers";
import {
  type AcpElicitationRequest,
  type AcpElicitationResponse,
  deleteAcpChats,
} from "./providers/acp/backend";
import { deleteAntigravityChats } from "./providers/antigravity/acp";
// add (adjust the path to wherever you saved the module)
import { describeImage } from "./providers/cencori/describe-image";
import {
  attachToOrchestrator,
  type FileHandler,
  getDefaultRegistry,
  type PluginResponse,
} from "./providers/file-plugin-registry";
import { registerProviderFilePlugins } from "./providers/register-provider-file-plugins";
import {
  configureSemanticEngine,
  isSemanticEngineConfigured,
  searchCodebase,
} from "./semantics/bootSemanticEngine";
import { diffShellSince, type ShellSnapshot, takeShellSnapshot } from "./shell-diff";
import {
  emptyStore,
  findSkill,
  formatLoadedSkills,
  formatSkillCatalog,
  type LoadedSkill,
  loadStashStore,
  MAX_LOADED_SKILL_CHARS,
  MAX_LOADED_SKILLS,
  MAX_SKILL_CHARS,
} from "./stash";
import { recordToolMetric } from "./tool-metrics";
import { recommendTools, type ToolRecommendation } from "./tool-recommend";
import {
  isDeferredTool,
  preloadToolGroups,
  renderToolSchemaMessage,
  resolveToolEntries,
} from "./tool-registry";
import { encodeToolMarker } from "./toolMarkers";
import { UndoHistory, type UndoOutcome } from "./undo-history";
import { SearchBudget, webSearch } from "./webUtils/fireCrawlWebSearch";

// Re-exported for the TUI's status meter; the implementation lives with the
// token ledger so sessions can be created without loading the whole agent.
export { estimateMessagesTokens };

/** Bare model family names a user may pass instead of a full model id. */
const ADHOC_MODEL_FAMILIES = new Set([
  "gemini",
  "glm",
  "deepseek",
  "claude",
  "gpt",
  "qwen",
  "kimi",
  "grok",
  "llama",
  "mistral",
  "sonnet",
  "opus",
  "haiku",
]);

function isAntigravityModel(model: { id: string; provider?: string }): boolean {
  const id = model.id.toLowerCase();
  const provider = (model.provider ?? "").toUpperCase();
  return provider === "ANTIGRAVITY" || id.includes("antigravity");
}

async function resolveNonAntigravityAlternative(requested: string): Promise<string | null> {
  const key = requested.trim().toLowerCase();
  const family =
    [...ADHOC_MODEL_FAMILIES].find((f) => key.includes(f)) ??
    (key.includes("antigravity") ? "gemini" : null);
  if (!family) return null;
  try {
    const models = await fetchAllProviderModels(activeProviderNames());
    const matches = models.filter(
      (model) => model.id.toLowerCase().includes(family) && !isAntigravityModel(model),
    );
    if (matches.length === 0) return null;
    matches.sort((a, b) => scoreAdHocModel(b, family) - scoreAdHocModel(a, family));
    const best = matches[0]?.id;
    return best && best !== requested ? best : null;
  } catch {
    return null;
  }
}

function scoreAdHocModel(
  model: { id: string; provider?: string },
  key: string,
): number {
  let score = 0;
  const id = model.id.toLowerCase();
  const provider = (model.provider ?? "").toUpperCase();

  if (isAntigravityModel(model)) score -= 100;
  if (provider === "GOOGLE" && key === "gemini") score += 20;
  if (provider === "ANTHROPIC" && (key === "claude" || key === "sonnet" || key === "opus" || key === "haiku"))
    score += 20;
  if (provider === "OPENAI" && key === "gpt") score += 20;
  if (provider === "DEEPSEEK" && key === "deepseek") score += 20;
  if (id.startsWith(key)) score += 5;
  if (id.includes(key)) score += 1;
  return score;
}

/**
 * Turn "gemini"/"glm"/"deepseek" (or natural phrases like "gemini 3.1 flash")
 * into a concrete model id from the user's active catalogues, so an ad-hoc
 * sub-agent is not sent a family word/phrase the router cannot serve.
 * A concrete model id is returned unchanged when no family match is detected.
 *
 * When multiple matches exist, prefer non-Antigravity, direct-provider models so
 * "gemini" resolves to the user's Google API model rather than an Antigravity-routed variant.
 */
async function resolveAdHocModelId(requested: string): Promise<string> {
  const raw = requested.trim();
  const key = raw.toLowerCase();
  const family =
    (ADHOC_MODEL_FAMILIES.has(key) ? key : null) ??
    [...ADHOC_MODEL_FAMILIES].find((f) => new RegExp(`\\b${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(key)) ??
    null;
  // Looks like a concrete provider/model id already; don't guess.
  if (!family && /[\/]/.test(raw)) return raw;
  if (!family) return raw;
  try {
    const models = await fetchAllProviderModels(activeProviderNames());
    const wanted = key.split(/[^a-z0-9.]+/).filter((t) => t.length >= 2 && t !== "model");
    const matches = models.filter((model) => {
      const id = model.id.toLowerCase();
      if (!id.includes(family)) return false;
      // If user gave extra hints (flash/3.1/pro/lite), prefer models containing them.
      return true;
    });
    if (matches.length === 0) return requested;
    matches.sort((a, b) => {
      const score = (model: { id: string; provider?: string }) => {
        let s = scoreAdHocModel(model, family);
        const id = model.id.toLowerCase();
        for (const token of wanted) {
          if (token === family) continue;
          if (id.includes(token)) s += 25;
        }
        // Penalize obvious mismatches when user asked for flash/lite/pro etc.
        for (const token of wanted) {
          if (token === family) continue;
          if (!id.includes(token)) s -= 2;
        }
        return s;
      };
      return score(b) - score(a);
    });
    return matches[0]?.id ?? requested;
  } catch {
    return requested;
  }
}

/**
 * Bounds for the read-only recon phase. It runs before the first change, so it must be
 * thorough enough to cover callers, types, tests and config, but capped so a turn can
 * never spend unbounded model calls "investigating" forever.
 */
export class HarnessOrchestrator {
  /**
   * Absolute path of the workspace this orchestrator was initialized for.
   * Every workspace-relative read/write/scan must resolve against this, not
   * against `process.cwd()` at call time — the process cwd can differ from the
   * session directory (and `--cwd` only applies before this module loads).
   */
  public localDir = process.cwd();
  public REPO_MAP = "";
  public REPO_CONTEXT = "";
  public BASECODEMD = "";
  /** Workspace-relative path of the loaded project guide (TENSOR.md / AGENTS.md), if any. */
  public REPO_GUIDE_FILE = "";
  public totalUsedContext = 0;
  /** Contents of ~/.basecode/<folder>/MEMORY.MD, kept live for the session. */
  public MEMORY = "";
  private memoryPath = "";
  // Serializes writes so two quick turns can't interleave read-merge-write.
  private memoryQueue: Promise<void> = Promise.resolve();
  public noWeb = false; // --no-web
  public noMemory = false; // --no-memory
  /**
   * Provider reasoning effort for the session. `/effort` controls the
   * `reasoning_effort` sent to models/providers that support it.
   */
  public reflectionEffort: Effort = DEFAULT_EFFORT;
  /**
   * Lazy tool schemas: deferred tools appear as index lines until `tool_help`
   * fetches the full schema. `TENSOR_LAZY_TOOLS=0` or `--no-lazy-tools` turns
   * this off for ablation.
   */
  public lazyTools = process.env.TENSOR_LAZY_TOOLS !== "0";
  /**
   * Operation-first routing: the routing block and `intent` validation.
   * `TENSOR_TOOL_ROUTING=0` or `--no-tool-routing` keeps the tools and the
   * rest of the prompt but removes this layer for ablation.
   */
  public toolRouting = process.env.TENSOR_TOOL_ROUTING !== "0";
  /** Deferred schemas fetched or preloaded this session, injected as system messages. */
  private readonly toolSchemas = new Set<string>();
  /**
   * Background process registry (servers, watchers, ...). Lives for the whole
   * session, so processes started in one turn can be inspected or killed in a
   * later one. The agent drives it through the bg_* tools; the TUI can use it
   * directly (listProcesses / processLogs / killProcess).
   */
  public readonly procs = new ProcessManager();

  /**
   * Per-session proof of what was actually read. Lives here, not in the
   * conversation, so compaction cannot erase it. The mode is
   * BASECODE_READ_INTEGRITY = off | warn | enforce (default enforce).
   */
  public readonly readLedger = new ReadLedger(
    parseReadIntegrityMode(process.env.BASECODE_READ_INTEGRITY),
  );

  /** Hashes of acceptance tests; later edits need explicit, logged approval. */
  public readonly acceptanceTests = new AcceptanceTestGuard(
    Boolean(process.env.BASECODE_APPROVE_TEST_EDITS),
  );

  /**
   * Fingerprints of the most recent final answers. A word-for-word repeat is
   * not streamed to the user (see `response-history.ts`).
   */

  /** Lazily re-created when the workspace changes, so hashes resolve correctly. */
  private changeTrackerInstance: ChangeTracker | null = null;
  private changeTrackerDir = "";
  private get changeTracker(): ChangeTracker {
    if (!this.changeTrackerInstance || this.changeTrackerDir !== this.localDir) {
      this.changeTrackerInstance = new ChangeTracker(this.localDir);
      this.changeTrackerDir = this.localDir;
    }
    return this.changeTrackerInstance;
  }

  private static readonly TEST_FIRST_MODE = parseTestFirstMode(process.env.BASECODE_TEST_FIRST);

  /**
   * Shared connectivity watcher. Model calls that fail with a transport error
   * wait here for the connection to come back and then retry. The TUI can call
   * onConnectionChange() for a live status indicator.
   */
  public readonly connection = connectionWatcher;
  private activeInterrupted: React.RefObject<boolean> | undefined;
  private readonly isCancelled = (): boolean => this.activeInterrupted?.current === true;
  private toolDiffs = new Map<number, FileDiff[]>();
  /**
   * Per-user-turn file history for /undo and /redo. Bounded and in-memory;
   * snapshots never leave the process.
   */
  private readonly undoHistory = new UndoHistory();
  public headless = false;
  public autoApprove = false;
  /** 0 = use the built-in default. Set by headless `--max-steps`. */
  public maxSteps = 0;
  public lastAnswer = "";
  public lastProviderError: string | null = null;

  /**
   * Live plan/build state. The TUI updates this on every toggle so a turn that
   * is already running sees the switch on its next tool step.
   */
  public planMode = false;

  public setPlanMode(value: boolean): void {
    this.planMode = value;
  }

  /** Set the session effort; the next tool step reads it. */
  public setEffort(value: Effort): void {
    this.reflectionEffort = value;
  }

  /**
   * The active model's advertised context window, in tokens. The TUI updates
   * this when the model changes so the working budget and the status meter use
   * the same denominator. `null` falls back to the default budget.
   */
  public contextWindowTokens: number | null = null;

  public setContextWindow(tokens: number | null): void {
    this.contextWindowTokens =
      typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0
        ? Math.floor(tokens)
        : null;
  }

  public isPlanMode(): boolean {
    return this.planMode;
  }

  public getToolDiff(id: number): FileDiff[] | undefined {
    return this.toolDiffs.get(id);
  }

  public exportToolDiffs(): Record<string, FileDiff[]> {
    const out: Record<string, FileDiff[]> = {};
    const entries = [...this.toolDiffs.entries()].slice(-30);
    for (const [id, diffs] of entries) out[String(id)] = diffs;
    return out;
  }

  public restoreToolDiffs(diffs?: Record<string, FileDiff[]> | null): void {
    if (!diffs) return;
    for (const [id, value] of Object.entries(diffs)) {
      const n = Number(id);
      if (!Number.isFinite(n) || !Array.isArray(value) || value.length === 0) continue;
      this.toolDiffs.set(n, value);
    }
    while (this.toolDiffs.size > 50) {
      const oldest = this.toolDiffs.keys().next().value;
      if (oldest === undefined) break;
      this.toolDiffs.delete(oldest);
    }
  }

  /**
   * Open the undo group for a user turn before any provider work starts, so a
   * turn that fails before its first tool call is still removable by /undo.
   */
  public beginUndoTurn(key: number): void {
    this.undoHistory.beginTurn(key);
  }

  /**
   * Restore the files changed by the most recent user turn. Pass the turn's
   * key to guarantee the newest snapshot belongs to the message being undone.
   */
  public undoLastTurn(expectedKey?: number): UndoOutcome {
    return this.undoHistory.undo(expectedKey);
  }

  /** Put back the files removed by the most recent /undo. */
  public redoLastTurn(): UndoOutcome {
    return this.undoHistory.redo();
  }

  /** Drop undo/redo state, e.g. when the transcript is cleared or swapped. */
  public clearUndoHistory(): void {
    this.undoHistory.clear();
  }

  /**
   * Central authorization for every tool call. Project rules are loaded once
   * from `.tensor/permissions.json` / `.basecode/permissions.json`; the built-in
   * policy applies when no file is present.
   */
  private permissionEngine: PermissionEngine | null = null;

  /**
   * Optional interactive approval hook for text UIs.
   *
   * The graphical TUI runs the model's own confirmation flow and leaves this
   * unset. A line-oriented front end can answer the CONFIRM tier itself instead
   * of silently running it or refusing every side-effecting command.
   */
  public approvalHandler: ((req: PermissionRequest) => Promise<boolean>) | null = null;

  private async authorize(req: PermissionRequest): Promise<PermissionDecision> {
    this.permissionEngine ??= new PermissionEngine({
      config: await loadPermissionConfig(this.localDir),
    });
    const decision = await this.permissionEngine.authorize(req);

    // Only the CONFIRM tier reaches "ask". Headless runs and `--yes` keep their
    // documented behaviour; an unset handler (the TUI) also keeps it.
    if (decision.action !== "ask" || this.headless || this.autoApprove || !this.approvalHandler) {
      return decision;
    }

    const label = req.cmd?.trim() || req.targetFile?.trim() || req.tool;
    let approved = false;
    try {
      approved = await this.approvalHandler(req);
    } catch {
      approved = false;
    }
    if (!approved) {
      return {
        ...decision,
        action: "deny",
        reason: "declined by user",
        stop: false,
        requiresConfirmation: false,
        approvalNote: null,
        settleNote: "declined by user",
        userMessage: `- Not run (declined): ${label}\n\n`,
        contextMessage: `[System] The user declined "${label}". Do not retry it without a new instruction.`,
      };
    }
    return {
      ...decision,
      action: "allow",
      reason: "approved by user",
      requiresConfirmation: true,
      approvalNote: `[APPROVED BY USER] ${label}`,
    };
  }

  /** Decisions made this session, oldest first. */
  public getPermissionAudit(): readonly PermissionAuditEntry[] {
    return this.permissionEngine?.entries() ?? [];
  }

  public async grantSessionPermissionRule(rule: PermissionRule): Promise<void> {
    this.permissionEngine ??= new PermissionEngine({ config: await loadPermissionConfig(this.localDir) });
    this.permissionEngine.grantSessionRule(rule);
  }

  public async grantOncePermission(tool: string, detail = ""): Promise<void> {
    this.permissionEngine ??= new PermissionEngine({ config: await loadPermissionConfig(this.localDir) });
    this.permissionEngine.grantOnceAllow(tool, detail);
  }

  public async persistPermissionRule(rule: PermissionRule): Promise<void> {
    await savePermissionRule(this.localDir, rule);
    this.permissionEngine ??= new PermissionEngine({ config: await loadPermissionConfig(this.localDir) });
    this.permissionEngine.grantSessionRule(rule);
  }

  private recordToolDiff(id: number, files: FileDiff[]): void {
    if (files.length === 0) return;
    // cap stored rows so a large write can't pin megabytes
    this.toolDiffs.set(
      id,
      files.map((f) => ({ ...f, rows: f.rows.slice(0, 200) })),
    );
    if (this.toolDiffs.size > 50) {
      const oldest = this.toolDiffs.keys().next().value;
      if (oldest !== undefined) this.toolDiffs.delete(oldest);
    }
  }

  private shouldSemanticSearch(query: string): boolean {
    // A direct MCP/browser request is not a code search. Embedding results only
    // surface source files (often the MCP implementation itself) and pull the
    // model away from the tool call, so skip the index and the recon cost.
    if (isDirectExternalAction(query)) return false;
    // Configured, not ready: the first qualifying search is what boots the
    // lazy indexer. Waiting for "ready" here would mean it never starts.
    return isSemanticEngineConfigured() && query.trim().split(/\s+/).length >= 3;
  }

  private async buildSemanticContext(
    query: string,
  ): Promise<{ context: string; count: number; files: string[] }> {
    const none = { context: "", count: 0, files: [] };
    try {
      const hits = (
        await searchCodebase(query.slice(0, 1_000), HarnessOrchestrator.SEMANTIC_TOP_K)
      ).filter((h) => h.score >= HarnessOrchestrator.SEMANTIC_MIN_SCORE);
      if (hits.length === 0) return none;

      const body = hits
        .map(
          (h) =>
            `--- ${h.file}:${h.startLine}-${h.endLine} (score ${h.score.toFixed(2)}) ---\n` +
            h.text.slice(0, HarnessOrchestrator.SEMANTIC_SNIPPET_CHARS),
        )
        .join("\n");

      return {
        context:
          `===== RELEVANT CODE (semantic search; excerpts may be partial or stale, ` +
          `read the file before editing) =====\n${body}\n`,
        count: hits.length,
        files: [...new Set(hits.map((h) => h.file))],
      };
    } catch {
      return none;
    }
  }

  // -------------------------------------------------------------------------
  // Questions (agent -> user)
  //
  //  - `questions`: filled by the agent through the ask_user_question tool (or by
  //    the TUI via setQuestions). Same shape the input bar's questionnaire uses.
  //  - `isAnswered`: derived. true when every question has a non-empty answer
  //    (and vacuously true when there are no questions).
  //  - `ignore`: set it to true to drop all questions and everything the agent
  //    asked; it flips itself back to false once the reset has been applied.
  //
  // While questions are unanswered the agent holds back write/edit/append/shell/
  // bg_start, and the user is reminded at the end of every turn.
  // -------------------------------------------------------------------------
  public questions: Question[] = [];
  private _ignore = false;
  /** Every question text the agent has asked since the last reset (used to avoid re-asking). */
  private asked: string[] = [];
  /** ask_user_question calls made this task; reset every turn and on ignore. */
  private askCount = 0;
  /**
   * Pending ACP elicitation (agent asks the client for structured input).
   * Resolved by answerQuestions(), or with null when the user dismisses.
   */
  private elicitationWaiter: ((answers: string[] | null) => void) | null = null;
  private turnActive =
    false; /** Hidden sub-agents: the array of running ones, completion detection and their output. */
  public readonly subagents = new SubAgentHost();
  private readonly fanoutRunSessionIds = new Map<string, { childId: string; parentId: string; label: string }>();
  /** Cross-session handoff hooks, wired by ModelProvider. */
  public listOpenSessionsForAgent?: () => Array<{
    id: string;
    title: string;
    model: string | null;
    isGenerating: boolean;
    queuedHandoffs: number;
    isActive: boolean;
  }>;
  public handoffTaskToSession?: (
    targetSessionId: string,
    task: string,
    reason?: string,
    isolated?: boolean,
  ) => { ok: true; queued: boolean; targetTitle: string } | { ok: false; error: string };
  public readSessionMessagesForAgent?: (
    sessionId: string,
    opts?: { limit?: number; handoffId?: string },
  ) => Promise<{ ok: true; title: string; messages: string } | { ok: false; error: string }>;
  private turnId = 0;
  /** The current turn talks about a rendered interface, so send the UI policy. */
  private turnUiDetail = false;
  /**
   * Connected MCP servers and tools for this turn, formatted for the decision
   * prompt. Empty when nothing is configured/connected or discovery is off.
   */
  private turnMcpInventory = "";
  /** Task-specific MCP nudge, computed with the inventory for this turn. */
  private turnMcpHint = "";
  /**
   * Deterministic shortlist for this turn's task. It rides in the decision
   * prompt so the model starts from the tools that actually fit, and it is
   * part of the prompt memo key because it changes with the task.
   */
  private turnRecommendation: ToolRecommendation | null = null;
  /**
   * Ordered tool families the task sentence maps to. The scored shortlist
   * answers "what next"; this answers "what will this task need across steps",
   * which is what the clause-based recommender is good at.
   */
  private turnTaskTools: string[] = [];
  /** turnId of the turn that created the current questions (-1: none). */
  private questionsTurn = -1;
  private readonly questionListeners = new Set<QuestionsListener>();

  /**
   * User corrections typed while a turn is running. The loop drains this at the
   * start of each step; anything left when the turn ends is turned into a new
   * user message by the TUI.
   */
  public readonly steering = new SteeringQueue();
  private readonly steeringListeners = new Set<(items: readonly string[]) => void>();

  /** Shared provider routing (cache, pins, Cencori clients). */
  public readonly router: ProviderRouter;
  /** This session's token counters. */
  public readonly tokens: TokenLedger;
  /** This session's model transport. */
  private readonly gateway: ModelGateway;

  constructor(options: OrchestratorOptions = {}) {
    const self = this;
    this.router = options.router ?? defaultProviderRouter;
    this.tokens = new TokenLedger({
      baselineTokens: () => self.estimateBaselineTokens(),
      totalUsedContext: () => self.totalUsedContext,
    });
    this.gateway = new ModelGateway(
      {
        get localDir() {
          return self.localDir;
        },
        get reflectionEffort() {
          return self.reflectionEffort;
        },
        connection: connectionWatcher,
        isCancelled: () => self.isCancelled(),
        setLastProviderError: (message) => {
          self.lastProviderError = message || null;
        },
        recordToolDiff: (id, diffs) => {
          self.recordToolDiff(id, diffs);
        },
        askElicitation: (params) => self.askElicitation(params),
      },
      this.router,
      this.tokens,
    );
    this.totalUsedContext = countTokens(this.buildDecisionPrompt(false));
    this.subagents.onReport((run) => {
      const entry = this.fanoutRunSessionIds.get(run.id);
      if (!entry) return;
      const api = getSessionFanoutApi();
      if (!api) return;
      const st = run.status === "done" ? "completed" : run.status === "killed" ? "stopped" : run.status === "failed" ? "failed" : "idle";
      void api.updateSessionState(entry.childId, { state: st as any });
      const append = getSessionAppendApi();
      if (append) {
        // Persist report into the child session transcript so opening it shows what happened.
        const report = (run as any).report || (run as any).result || (run as any).output || "";
        if (report) {
          const reportMsg = { id: Date.now(), type: st === "failed" ? "error" : "bot", msg: String(report) } as any;
          void append(entry.childId, reportMsg);
          void appendSubagentChat(entry.childId, reportMsg).catch(() => {});
        }
        // Keep temp chat file until user dismisses the sub-agent (Alt+D).
        if (!isSessionFanoutEnabled()) {
          const msg = st === "completed"
            ? `Finished ${entry.label}. Click to open sub-agent chat.`
            : st === "stopped"
              ? `Stopped ${entry.label}.`
              : st === "failed"
                ? `Failed ${entry.label}. Click to open sub-agent chat.`
                : `Updated ${entry.label}.`;
          void append(entry.parentId, {
            id: Date.now() + 1,
            type: "bot",
            msg,
            subagentSessionId: entry.childId,
            subagentLabel: entry.label,
            subagentState: st,
          } as any);
        }
      }
      this.fanoutRunSessionIds.delete(run.id);
    });
    registerKillChildSession(async (sessionId) => {
      for (const [runId, entry] of this.fanoutRunSessionIds.entries()) {
        if (entry.childId === sessionId) {
          await this.subagents.kill(runId).catch(() => {});
        }
      }
    });
  }

  // File plugin bridge: the registry hands us a handler that normalizes any
  // dropped file (image/pdf/text/binary) into a PluginResponse. Nullable so the
  // orchestrator still boots when no registry has been attached.
  private filePluginHandler: FileHandler | null = null;

  /**
   * BASECODE_VERIFY = off | checks | auto | full.
   * Default is "checks": deterministic checks (syntax, JSON, leaked tool
   * markup, elisions) run on every write, but the model verifier is opt-in so a
   * write finishes in seconds instead of waiting on a second model call.
   * Set BASECODE_VERIFY=auto for risk-based verification, or =full to verify
   * every write.
   */
  private static readonly VERIFY_MODE = parseVerifyMode(process.env.BASECODE_VERIFY ?? "checks");

  private verifyStats = {
    checked: 0,
    full: 0, // writes that got the model verifier
    revised: 0,
    verifierCalls: 0,
    unverified: 0,
    blocked: 0,
  };

  /** Counters for measuring what the gate catches. Pair with getEstimatedTokens(). */
  public getVerifyStats() {
    return { ...this.verifyStats };
  }

  // -------------------------------------------------------------------------
  // Pre-write gate (doer / verifier)
  //
  // Runs on write/append content before it touches disk. Deterministic checks
  // first (syntax, JSON, leaked tool markup, elisions), then one model verifier
  // call grounded in the current file and the files the agent already read.
  // At most VERIFY_MAX_REVISIONS doer revisions, then it stops.
  // -------------------------------------------------------------------------
  private async *preWriteGate(
    ctx: AgentCtx,
    a: {
      tool: "write" | "append";
      targetFile: string;
      displayPath: string;
      filePath: string;
      content: string;
      intent: string;
      verifierModelId: string;
    },
  ): AsyncGenerator<{ delta: string }, VerifyOutcome, void> {
    const mode = HarnessOrchestrator.VERIFY_MODE;
    if (mode === "off") {
      return {
        content: a.content,
        status: "verified",
        findings: [],
        revisions: 0,
        verifierCalls: 0,
        verifierUnavailable: false,
      };
    }
    const currentFile = existsSync(a.filePath)
      ? await readFileContent(a.filePath).catch(() => "")
      : "";
    const level = chooseVerifyLevel({
      mode,
      file: a.displayPath,
      tool: a.tool,
      content: a.content,
      currentFile,
    });
    const lines: string[] = [];

    const out = yield* this.pump(
      verifyBeforeWrite({
        file: a.displayPath,
        mode: a.tool,
        content: a.content,
        task: ctx.userTask,
        intent: a.intent,
        currentFile,
        sources: level === "full" ? this.verifySources(ctx, a.displayPath) : [],
        level,
        isCancelled: this.isCancelled,
        log: (l) => lines.push(l),
        chat: (messages, maxTokens) =>
          this.routedChat(a.verifierModelId, messages, 0.1, maxTokens).then((r) => r.content),
        revise: (draft, findings) => this.reviseContent(ctx, a, draft, findings),
      }),
    );

    const s = this.verifyStats;
    s.checked++;
    if (level === "full") s.full++;
    s.revised += out.revisions;
    s.verifierCalls += out.verifierCalls;
    if (out.status === "unverified") s.unverified++;
    if (out.status === "blocked") s.blocked++;

    for (const l of lines) yield { delta: `- ${l}\n` };
    if (out.status === "unverified") {
      yield {
        delta: `- ${a.displayPath} did not pass every check (${out.findings[0]?.issue ?? "see findings"}); writing it anyway and flagging it\n\n`,
      };
    }
    if (DEBUG_TRACE) {
      yield {
        delta: `[debug] pre-write gate: ${out.status}, ${out.verifierCalls} verifier call(s), ${out.revisions} revision(s)\n`,
      };
    }
    return out;
  }

  /** Doer revision: same raw-code mode as normal generation, plus the findings. */
  private async reviseContent(
    ctx: AgentCtx,
    a: { tool: "write" | "append"; targetFile: string },
    draft: string,
    findings: Finding[],
  ): Promise<string> {
    const res = await this.routedChat(
      ctx.modelId,
      [
        {
          role: "system",
          content:
            `RAW CODE OUTPUT MODE. Respond with ONLY the raw ${a.tool === "append" ? "text to append" : "complete file"}. ` +
            `No JSON, no markdown fences, no commentary. The first character of your response must be the first character of the content.`,
        },
        ...this.memoryMessages(),
        {
          role: "user",
          content:
            `Task: ${clipText(ctx.userTask, 3_000)}\n` +
            `Target file: ${a.targetFile}\n\n` +
            `Your previous draft was rejected for these problems:\n${formatFindings(findings)}\n\n` +
            // Full draft on purpose: truncating it would make the revision a truncated file.
            `Previous draft:\n${draft}\n\n` +
            `Return the corrected ${a.tool === "append" ? "text to append" : "complete file"}. ` +
            `Fix only the listed problems and keep everything else unchanged.`,
        },
      ],
      0.2,
      CONTENT_MAX_TOKENS,
    );

    // routedChat returns a failure string (not a throw) when the call fails.

    let text = res.content.replace(/^```[a-z]*\n?|\n?```$/g, "").trim();
    const { unwrapped, wasWrapper } = tryUnwrapDecisionJson(text);
    if (wasWrapper) text = (unwrapped ?? "").trim();
    return text;
  }

  /** The last few non-elided file reads already in context, as raw material for the verifier. */
  private verifySources(ctx: AgentCtx, displayPath: string): string[] {
    const out: string[] = [];
    for (let i = ctx.contextMessages.length - 1; i >= 0 && out.length < 3; i--) {
      const c = ctx.contextMessages[i]?.content;
      if (typeof c !== "string" || !c.startsWith("[Tool Output — read on ")) continue;
      if (c.includes(`read on ${displayPath}]`)) continue; // target is passed separately
      if (c.includes("elided to save context")) continue;
      out.push(c.slice(0, 5_000));
    }
    return out;
  }

  /** Called by attachToOrchestrator() to wire the file plugin registry in. */
  public registerFileHandler(handler: FileHandler): void {
    this.filePluginHandler = handler;
  }

  /** Process a dropped file through the attached plugin registry, if any. */
  public async processFile(input: Parameters<FileHandler>[0]): Promise<PluginResponse | null> {
    if (this.filePluginHandler === null) return null;
    return this.filePluginHandler(input);
  }

  /**
   * User-triggered web search (e.g. a `/search <query>` TUI command). Uses a
   * fresh budget so manual searches never consume the agent's per-task cap.
   * Returns the same wrapped, untrusted-data block the agent sees.
   */
  public searchWeb(query: string): Promise<string> {
    return webSearch(query, new SearchBudget());
  }
  /** The user's own Cencori project key (csk_...), or "" when none is linked and active. */
  private cencoriVisionKey(): string {
    const store = readProviderStore();
    for (const [name, entry] of Object.entries(store)) {
      if (name.toUpperCase() === "CENCORI" && entry?.status_active && entry.api_key) {
        return entry.api_key;
      }
    }
    return "";
  }
  /**
   * Describes each image through Cencori's vision describe endpoint
   * (POST /v1/vision/describe) using the user's own Cencori key. One call per
   * image, so a failure only affects that image: it lands in `failed` and
   * runAgent falls back to a native attach for it.
   */
  private async describeImagesWithVision(
    images: Attachment[],
    userTask: string,
  ): Promise<{ context: string; failed: Map<string, string> }> {
    const failed = new Map<string, string>();
    const described: string[] = new Array(images.length).fill("");

    const { readFile } = await import("node:fs/promises");
    const { guessMimeTypeFromFilename, DEFAULT_IMAGE_MIME } = await import(
      "./providers/image-file-handlers"
    );

    // Resolved once per call, not per image.
    const apiKey = this.cencoriVisionKey();

    let cursor = 0;
    const worker = async () => {
      while (cursor < images.length) {
        const i = cursor++;
        const img = images[i];
        if (!img) continue;
        if (this.isCancelled()) {
          failed.set(img.path, "cancelled");
          continue;
        }

        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (!apiKey) {
            throw new Error("no Cencori API key linked (add Cencori as a provider)");
          }

          const buf = await readFile(img.path);
          if (buf.byteLength > VISION_MAX_IMAGE_BYTES) {
            throw new Error(`image is larger than ${VISION_MAX_IMAGE_BYTES / 1024 / 1024} MB`);
          }
          const mime = guessMimeTypeFromFilename(img.name) ?? DEFAULT_IMAGE_MIME;

          const prompt =
            `${VISION_SYSTEM_PROMPT}\n\n` +
            `Image: ${img.name}\n` +
            `The user's request, for relevance only: ${clipText(userTask, 500)}`;

          // Token accounting: the prompt plus one media part.
          this.recordRequest([{ content: prompt, mediaParts: [img] }]);

          // Timeout sits outside describeImage (which waits on the connection
          // watcher internally) so a long reconnect wait cannot hang the turn.
          const text = await Promise.race([
            describeImage({
              imageBase64: buf.toString("base64"),
              mimeType: mime,
              prompt,
              maxTokens: VISION_MAX_TOKENS,
              temperature: 0.1,
              apiKey,
              isCancelled: this.isCancelled,
            }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("vision call timed out")),
                VISION_TIMEOUT_MS,
              );
            }),
          ]);

          this.recordOutput(text.length);
          if (!text) throw new Error("empty description");
          described[i] = `[${img.name}]\n${text}`;
        } catch (e: unknown) {
          failed.set(img.path, errorMessage(e));
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(VISION_CONCURRENCY, images.length) }, worker));

    const body = described.filter(Boolean).join("\n\n");
    return {
      context: body
        ? `Image descriptions (written by a separate vision model; you cannot see the images yourself):\n\n${body}`
        : "",
      failed,
    };
  }
  // -------------------------------------------------------------------------
  // Pasted content (paths/snippets the user dropped into the prompt)
  // -------------------------------------------------------------------------

  /** Raw text the user pasted (paths, snippets, logs). Injected into the task description each turn. */
  private pastedContent: string[] = [];

  /** Called by the paste handler in index.tsx before the textarea consumes the event. */
  addPastedContent(text: string) {
    const t = text.trim();
    if (!t) return;
    this.pastedContent.push(t);
    // keep the tail bounded so a long session cannot blow up the decision window
    if (this.pastedContent.length > 20) this.pastedContent.shift();
  }

  // -------------------------------------------------------------------------
  // Loaded skills (stashed instructions the user pressed Enter on)
  // -------------------------------------------------------------------------

  /**
   * Skills loaded from `/stash`. Unlike pasted content, these are not drained
   * after one turn: the user loaded them for the session, so every later turn
   * keeps applying them until `/stash clear`.
   */
  private loadedSkills: LoadedSkill[] = [];

  /**
   * Load a skill, replacing any earlier copy with the same name.
   *
   * Manual loads may evict the oldest skill to stay inside the cap. Agent
   * loads only evict other agent-loaded skills; if the budget is full of
   * manual skills, the load is refused instead of silently dropping one.
   * Returns true when the skill is in the loaded set afterwards.
   */
  addLoadedSkill(name: string, content: string, origin: "manual" | "agent" = "manual"): boolean {
    const n = name.trim();
    const c = content.trim();
    if (!n || !c) return false;
    const bounded = c.length > MAX_SKILL_CHARS ? c.slice(0, MAX_SKILL_CHARS) : c;
    const key = n.toLowerCase();
    const next: LoadedSkill[] = [
      ...this.loadedSkills.filter((skill) => skill.name.toLowerCase() !== key),
      { name: n, content: bounded, origin },
    ];

    const evictable = (): number => {
      if (origin === "agent") {
        return next.findIndex((skill) => skill.origin === "agent");
      }
      return next.length > 0 ? 0 : -1;
    };

    while (next.length > MAX_LOADED_SKILLS) {
      const index = evictable();
      if (index === -1) break;
      next.splice(index, 1);
    }
    let total = next.reduce((sum, skill) => sum + skill.content.length, 0);
    while (next.length > 1 && total > MAX_LOADED_SKILL_CHARS) {
      const index = evictable();
      if (index === -1) break;
      total -= next[index]?.content.length ?? 0;
      next.splice(index, 1);
    }

    if (!next.some((skill) => skill.name.toLowerCase() === key)) return false;
    this.loadedSkills = next;
    return true;
  }

  /** Unload every skill. The next turn stops receiving them. */
  clearLoadedSkills() {
    this.loadedSkills = [];
  }

  /** Names of the currently loaded skills, for the TUI and `/stash list`. */
  get loadedSkillNames(): string[] {
    return this.loadedSkills.map((skill) => skill.name);
  }

  /**
   * Resolve a saved skill and pull its body into context. Called by the
   * `load_skill` tool when the agent decides the task needs one of the skills
   * advertised in the per-turn catalog. Never throws.
   */
  async loadSkill(name: string): Promise<string> {
    const store = await loadStashStore(this.localDir).catch(() => emptyStore());
    const found = findSkill(store, name);
    if (!found.ok) {
      const hint =
        found.suggestions.length > 0
          ? ` Did you mean: ${found.suggestions.join(", ")}?`
          : " Use a name from the AVAILABLE STASHED SKILLS block.";
      if (DEBUG_TRACE) console.error(`[skill] load failed: ${found.error}`);
      return `Failed to load skill: ${found.error}.${hint}`;
    }
    if (!this.addLoadedSkill(found.skill.name, found.skill.content, "agent")) {
      return (
        `Failed to load skill: the loaded-skill budget is full ` +
        `(${MAX_LOADED_SKILLS} skills or ${MAX_LOADED_SKILL_CHARS} characters). ` +
        `Run /stash clear to unload skills, then try again.`
      );
    }
    if (DEBUG_TRACE) {
      console.error(
        `[skill] loaded "${found.skill.name}" from "${found.stash}" (${found.skill.content.length} chars)`,
      );
    }
    return (
      `Loaded skill "${found.skill.name}" from stash "${found.stash}". ` +
      `Apply these instructions to the current task:\n\n${found.skill.content}`
    );
  }

  // -------------------------------------------------------------------------
  // Questions: public API
  // -------------------------------------------------------------------------

  /** true when every question has an answer. No questions at all counts as answered. */
  public get isAnswered(): boolean {
    return this.questions.every((q) => (q.answer ?? "").trim() !== "");
  }

  /** The questions still waiting on an answer. */
  public unansweredQuestions(): Question[] {
    return this.questions.filter((q) => (q.answer ?? "").trim() === "");
  }

  /**
   * Set to true to reset all questions and everything the agent asked. The reset is
   * applied immediately; a running turn additionally scrubs the question traces from
   * its own context at its next checkpoint. The flag always ends up false.
   */
  public get ignore(): boolean {
    return this._ignore;
  }

  public set ignore(value: boolean) {
    this._ignore = value;
    if (!value) return;
    // A dismissed ACP elicitation must resolve, or the agent request hangs.
    const waiter = this.elicitationWaiter;
    this.elicitationWaiter = null;
    waiter?.(null);
    // Reset right away so the UI is never left holding stale questions. If a turn is
    // running, keep the flag up so that turn scrubs its own context at its next
    // checkpoint; the flag drops back to false there.
    const turnRunning = this.turnActive;
    this.resetQuestions();
    if (turnRunning) this._ignore = true;
  }

  /** Same as `orchestrator.ignore = true`. */
  public ignoreQuestions(): void {
    this.ignore = true;
  }

  /** Replace the question list (the TUI can call this with the questionnaire's final state). */
  public setQuestions(next: readonly Question[]): void {
    this.questions = next.map((q) => ({
      question: q.question,
      options: [...(q.options ?? [])],
      answer: (q.answer ?? "").trim(),
    }));
    this.emitQuestionsChange();
  }

  /** Record one answer (0-based index). */
  public answerQuestion(index: number, answer: string): void {
    const q = this.questions[index];
    if (!q) return;
    q.answer = answer.trim();
    this.emitQuestionsChange();
  }

  /** Record answers in question order; undefined / empty entries leave a question unanswered. */
  public answerQuestions(answers: readonly (string | undefined)[]): void {
    this.questions.forEach((q, i) => {
      const a = answers[i];
      if (typeof a === "string") q.answer = a.trim();
    });
    const waiter = this.elicitationWaiter;
    this.elicitationWaiter = null;
    waiter?.(answers.map((a) => (typeof a === "string" ? a.trim() : "")));
    this.emitQuestionsChange();
  }

  /** True while an ACP elicitation is waiting on the user. */
  public get isElicitationPending(): boolean {
    return this.elicitationWaiter !== null;
  }

  /**
   * Surface an ACP form elicitation in the questionnaire UI and wait for the
   * user. The caller (an ACP agent) is blocked until the user answers or
   * dismisses; dismissing returns `{ action: "cancel" }`.
   */
  public async askElicitation(params: AcpElicitationRequest): Promise<AcpElicitationResponse> {
    if (params.mode !== "form") return { action: "decline" };
    // One questionnaire at a time; don't orphan a pending question.
    if (this.elicitationWaiter) return { action: "decline" };
    const schema = (
      params as {
        requestedSchema?: { properties?: Record<string, unknown> };
      }
    ).requestedSchema;
    const properties = schema?.properties ?? {};
    const keys = Object.keys(properties);
    if (keys.length === 0) return { action: "decline" };

    const questions: Question[] = [];
    const fields: Array<{
      key: string;
      type: string;
      values?: string[];
    }> = [];

    for (const key of keys) {
      const prop = properties[key] as Record<string, unknown>;
      if (!prop) continue;
      const title =
        typeof prop.title === "string" && prop.title.trim()
          ? prop.title.trim()
          : typeof prop.description === "string" && prop.description.trim()
            ? prop.description.trim()
            : key;
      let options: string[] = [];
      let values: string[] | undefined;

      const enumOptions = (
        oneOf: unknown,
        en: unknown,
      ): { options: string[]; values: string[] } | null => {
        if (Array.isArray(oneOf) && oneOf.length > 0) {
          const opts: string[] = [];
          const vals: string[] = [];
          for (const entry of oneOf) {
            if (typeof entry === "string") {
              opts.push(entry);
              vals.push(entry);
            } else if (entry && typeof entry === "object") {
              const rec = entry as { const?: unknown; title?: unknown };
              const value = typeof rec.const === "string" ? rec.const : undefined;
              const label = typeof rec.title === "string" ? rec.title : value;
              if (label) {
                opts.push(label);
                vals.push(value ?? label);
              }
            }
          }
          return opts.length > 0 ? { options: opts, values: vals } : null;
        }
        if (Array.isArray(en) && en.length > 0) {
          const opts = en.map((value) => String(value));
          return { options: opts, values: [...opts] };
        }
        return null;
      };

      if (prop.type === "string") {
        const picked = enumOptions(prop.oneOf, prop.enum);
        if (picked) {
          options = picked.options;
          values = picked.values;
        }
      } else if (prop.type === "boolean") {
        options = ["Yes", "No"];
        values = ["true", "false"];
      } else if (prop.type === "array") {
        const items =
          prop.items && typeof prop.items === "object"
            ? (prop.items as Record<string, unknown>)
            : undefined;
        const picked = items ? enumOptions(items.oneOf, items.enum) : null;
        if (picked) {
          options = picked.options;
          values = picked.values;
        }
      }

      questions.push({ question: title, options, answer: "" });
      fields.push({ key, type: String(prop.type ?? "string"), values });
    }

    const answers = await new Promise<string[] | null>((resolve) => {
      this.elicitationWaiter = resolve;
      this.setQuestions(questions);
    });
    if (answers === null) {
      return { action: "cancel" };
    }

    const content: Record<string, string | number | boolean | string[]> = {};
    fields.forEach((field, index) => {
      const raw = (answers[index] ?? "").trim();
      if (!raw) return;
      if (field.values && field.values.length > 0) {
        const picked = field.values[questions[index]!.options.indexOf(raw)] ?? raw;
        content[field.key] = field.type === "array" ? [picked] : picked;
        return;
      }
      if (field.type === "boolean") {
        content[field.key] = raw.toLowerCase() === "yes" || raw.toLowerCase() === "true";
        return;
      }
      if (field.type === "integer" || field.type === "number") {
        const value = Number(raw);
        if (Number.isFinite(value)) content[field.key] = value;
        return;
      }
      content[field.key] = raw;
    });

    this.resetQuestions();
    return { action: "accept", content };
  }

  /** Subscribe to question changes (agent asked, user answered, reset). Returns an unsubscribe fn. */
  public onQuestionsChange(fn: QuestionsListener): () => void {
    this.questionListeners.add(fn);
    return () => {
      this.questionListeners.delete(fn);
    };
  }

  private emitQuestionsChange(): void {
    const snapshot = this.questions.map((q) => ({ ...q, options: [...q.options] }));
    const answered = this.isAnswered;
    for (const fn of this.questionListeners) {
      try {
        fn(snapshot, answered);
      } catch {
        /* a bad listener must not break the agent */
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Steering: corrections typed while a turn is already running.
  // ---------------------------------------------------------------------------

  /** Queue a correction for the running turn. */
  public steer(text: string): void {
    this.steering.enqueue(text);
    this.emitSteeringChange();
  }

  /** Remove every queued correction, oldest first, for the loop to apply. */
  public takeSteering(): string[] {
    const items = this.steering.drain();
    if (items.length > 0) this.emitSteeringChange();
    return items;
  }

  /** Drop queued corrections, e.g. when the transcript is cleared or swapped. */
  public clearSteering(): void {
    if (this.steering.size === 0) return;
    this.steering.clear();
    this.emitSteeringChange();
  }

  /** Subscribe to the queued-correction list. Returns an unsubscribe fn. */
  public onSteeringChange(fn: (items: readonly string[]) => void): () => void {
    this.steeringListeners.add(fn);
    return () => {
      this.steeringListeners.delete(fn);
    };
  }

  private emitSteeringChange(): void {
    const snapshot = [...this.steering.pending];
    for (const fn of this.steeringListeners) {
      try {
        fn(snapshot);
      } catch {
        /* a bad listener must not break the agent */
      }
    }
  }

  /**
   * Wipes the questions and everything the agent asked: the list, the asked log,
   * the ask budget, the delivered-answers fingerprint, and (when given) every
   * question-related message in the supplied context. Clears the ignore flag.
   * Returns whether there was anything to clear.
   */
  private resetQuestions(messages?: ChatMessage[]): boolean {
    const had = this.questions.length > 0 || this.asked.length > 0;
    this.questions = [];
    this.asked = [];
    this.askCount = 0;

    this.questionsTurn = -1;
    this._ignore = false;
    if (messages) this.scrubQuestionContext(messages);
    this.emitQuestionsChange();
    return had;
  }

  /** Checkpoint: applies a pending `ignore` (and tells the user when something was dropped). */
  private *applyPendingIgnore(messages?: ChatMessage[]): Generator<{ delta: string }, void, void> {
    if (!this._ignore) return;
    const had = this.resetQuestions(messages);
    if (had) {
      yield { delta: "- Ignored the pending questions and cleared everything asked so far.\n\n" };
    }
  }

  /** Removes question-related messages (and the visible question block) from a context array. */
  private scrubQuestionContext(messages: ChatMessage[]): void {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || typeof m.content !== "string") continue;
      if (QUESTION_CONTEXT_RE.test(m.content)) {
        messages.splice(i, 1);
        continue;
      }
      const stripped = m.content.replace(QUESTION_BLOCK_RE, "");
      if (stripped === m.content) continue;
      const trimmed = stripped.trim();
      // Replace rather than mutate: prior messages are shared with the caller's history.
      if (trimmed === "") messages.splice(i, 1);
      else messages[i] = { ...m, content: trimmed };
    }
  }

  /**
   * The user's answers as a block for the task description, or "" when there are none.
   * Built on every turn while answered questions exist (until they are replaced by new
   * ones or ignored), so the agent keeps knowing what it asked and what the user chose.
   */
  private answersBlock(): string {
    if (this.questions.length === 0 || !this.isAnswered) return "";
    return (
      `===== USER ANSWERS (to questions you asked earlier) =====\n` +
      this.questions
        .map((q, i) => `Q${i + 1}: ${q.question}\nA${i + 1}: ${q.answer.trim()}`)
        .join("\n") +
      `\nTreat these as the user's decisions on exactly what was asked. They widen scope only as far as ` +
      `they state, and they are NOT git authorization unless an answer itself names the git action. ` +
      `Do not re-ask them.`
    );
  }

  /** The recurring reminder shown while questions are unanswered. */
  private formatReminder(): string {
    const open = this.unansweredQuestions();
    const list = open.map((q) => `"${clipText(q.question, 80)}"`).join("; ");
    return (
      `- Still waiting on ${open.length} unanswered question${open.length === 1 ? "" : "s"}: ${list}. ` +
      `Answer ${open.length === 1 ? "it" : "them"} to continue, or ignore ${open.length === 1 ? "it" : "them"} to start fresh.\n`
    );
  }

  /** Model-facing note about pending questions (empty when everything is answered). */
  private pendingQuestionMessages(forSynthesis = false): ChatMessage[] {
    const open = this.unansweredQuestions();
    if (open.length === 0) return [];
    const list = open
      .map(
        (q, i) =>
          `${i + 1}. ${q.question}${q.options.length > 0 ? ` [${q.options.join(" | ")}]` : ""}`,
      )
      .join("\n");
    return [
      {
        role: "system",
        content: forSynthesis
          ? `PENDING USER QUESTIONS — the user has NOT answered these yet:\n${list}\n` +
            `The system already shows the questions and reminds the user, so do not restate them and never guess the answers. ` +
            `Say in at most one short sentence that you are waiting on them, or say nothing about them if your answer is unrelated.`
          : `PENDING USER QUESTIONS — you asked these and the user has NOT answered yet:\n${list}\n` +
            `Do not guess the answers, do not ask them again, and do not start work that depends on them ` +
            `(write/edit/append/shell/bg_start are on hold until they are answered or ignored). ` +
            `If the user's latest message answers them in plain words or makes them moot, return ` +
            `{"tool":"ask_user_question","ignore":true,"reasoning":"..."} to drop them. ` +
            `Otherwise return {"tool": null, "reasoning": "Awaiting user answers.", "need_more_steps": false}.`,
      },
    ];
  }

  // -------------------------------------------------------------------------
  // Connection watcher: TUI-facing helpers + live notice plumbing
  // -------------------------------------------------------------------------

  public getConnectionState(): "online" | "offline" {
    return this.connection.current;
  }

  /** Live status for a footer indicator. Returns an unsubscribe function. */
  public onConnectionChange(fn: ConnectionListener): () => void {
    return this.connection.subscribe(fn);
  }

  /** Surface watcher status lines (lost / reconnected) to the user. */
  private *drainConnectionNotices(): Generator<{ delta: string }, void, void> {
    for (const n of this.connection.consumeNotices()) yield { delta: `- ${n}\n` };
  }

  /**
   * Await `work` while flushing connection notices live, so "Connection lost,
   * waiting to reconnect" shows up while the model call is blocked rather than
   * after it finishes.
   */
  private async *pump<T>(work: Promise<T>): AsyncGenerator<{ delta: string }, T, void> {
    type Outcome = { ok: true; value: T } | { ok: false; error: unknown };
    const guarded: Promise<Outcome> = work.then(
      (value) => ({ ok: true, value }),
      (error: unknown) => ({ ok: false, error }),
    );
    const box: { outcome?: Outcome } = {};
    void guarded.then((o) => {
      box.outcome = o;
    });
    while (!box.outcome) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        guarded,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, NOTICE_POLL_MS);
        }),
      ]);
      if (timer) clearTimeout(timer);
      yield* this.drainConnectionNotices();
    }
    if (!box.outcome.ok) throw box.outcome.error;
    return box.outcome.value;
  }

  // -------------------------------------------------------------------------
  // Background processes: TUI-facing helpers
  //
  // The agent reaches these through the bg_* tools. Wire the same ones to
  // slash commands (/ps, /logs <id>, /kill <id|all>) and call shutdown() on
  // exit so nothing is left holding a port.
  // -------------------------------------------------------------------------

  public listProcesses(): string {
    return this.procs.formatList();
  }

  public processLogs(ref?: string | null, lines = 60): string {
    return this.procs.logs(ref, lines);
  }

  public killProcess(ref?: string | null): Promise<string> {
    return this.procs.kill(ref);
  }

  /** Exits nobody has been told about yet; poll this from the TUI while idle. */
  public takeProcessNotices(): string[] {
    return this.procs.consumeExitNotices();
  }

  /**
   * Delete the vendor chats Tensor opened over ACP. A Tensor session owns at
   * most one reused chat per provider; leaving those behind fills the user's
   * vendor history with machine-created conversations.
   */
  public async endAcpChats(): Promise<void> {
    await Promise.allSettled([deleteAcpChats(), deleteAntigravityChats()]);
  }

  /** Call instead of flushMemory() when the app exits. */
  public async shutdown(): Promise<void> {
    await this.endAcpChats();
    this.connection.dispose();
    shutdownLsp();
    await this.subagents.killAll();
    await this.procs.killAll();
    await this.flushMemory(); // ends any reconnect wait so exit never hangs on the memory queue
    await this.procs.killAll();
    await this.flushMemory();
  }

  /** The live process list as a system message, so every call knows what is running. */
  private processMessages(): ChatMessage[] {
    const block = this.procs.promptBlock();
    return block ? [{ role: "system", content: block }] : [];
  }

  // -------------------------------------------------------------------------
  // Token accounting
  //
  // Input/output are estimated from the payload at the chokepoints and then
  // corrected with the provider's own usage object when it reports one. Cached
  // tokens are only ever the provider's number; a missing field is tracked as
  // "unavailable", never as zero.
  // -------------------------------------------------------------------------
  private recordRequest(messages: readonly { content?: unknown; mediaParts?: unknown[] }[]): void {
    this.tokens.recordRequest(messages);
  }

  /**
   * Record the live transcript size. The status meter reads this so it grows as
   * the agent reads and drops when a prune or compaction removes context.
   */
  public noteTranscriptTokens(tokens: number): void {
    this.tokens.noteTranscriptTokens(tokens);
  }

  /** Output arrives as a stream of chunks, so estimate from length rather than re-tokenizing it. */
  private recordOutput(chars: number): void {
    this.tokens.recordOutput(chars);
  }

  /**
   * Replace this request's estimates with the provider's own counters and keep
   * the cached-token telemetry. Call immediately after `recordOutput`.
   */
  private applyModelUsage(usage: ModelUsage | undefined): void {
    this.tokens.applyModelUsage(usage);
  }

  /**
   * Prefix-cache diagnostics. The loop reports the first message index that
   * changed since the previous step; a stable, append-only prefix reports
   * nothing. Quiet unless the developer asked for debug traces.
   */
  private notePromptDrift(step: number, drift: PromptDrift): void {
    if (DEBUG_TRACE) console.error(describeDrift(step, drift));
  }

  /**
   * Per-step provider usage. The counters were already folded into tokenStats
   * by the call wrapper (doing it again here would double-count cached tokens),
   * so this hook only emits the debug line and exposes the last usage.
   */
  private noteStepUsage(step: number, usage: ModelUsage | undefined): void {
    this.tokens.noteStepUsage(step, usage);
  }

  /**
   * Record output that is still streaming. `chars` is the running total for the
   * stream and `reported` is what has already been added, so only the difference
   * is counted — rounding up chunk by chunk would otherwise inflate the estimate.
   */
  private recordStreamedOutput(chars: number, reported: number): number {
    return this.tokens.recordStreamedOutput(chars, reported);
  }

  /**
   * Fixed per-step cost: decision system prompt (with the compact repo map and
   * the repo-guide pointer) + project memory. Works before any request has been sent.
   */
  private estimateBaselineTokens(): number {
    return estimateTextTokens(this.buildDecisionPrompt(false)) + estimateTextTokens(this.MEMORY);
  }

  public getEstimatedTokens(): EstimatedTokens {
    return this.tokens.getEstimatedTokens();
  }

  /**
   * Copy the live counters so they can be persisted with a saved session.
   * The session store owns the copy and restores it when that session is
   * selected again.
   */
  public getTokenSnapshot(): TokenStats {
    return this.tokens.snapshot();
  }

  /**
   * Replace the live counters with a saved session's snapshot. A missing or
   * malformed snapshot resets to zero rather than inheriting the previous
   * session's totals.
   */
  public restoreTokenSnapshot(snapshot: TokenStats | null | undefined): void {
    this.tokens.restore(snapshot);
  }

  /** Call wherever the session is cleared. */
  public resetTokenStats(): void {
    this.tokens.reset();
  }

  // -------------------------------------------------------------------------
  // Project memory
  // -------------------------------------------------------------------------
  private async loadMemory(localDir: string): Promise<void> {
    this.memoryPath = getMemoryMapFile(localDir);
    try {
      this.MEMORY = existsSync(this.memoryPath)
        ? (await readFileContent(this.memoryPath)).trim()
        : "";
    } catch {
      this.MEMORY = ""; // unreadable memory must never block startup
    }
  }
  /**
   * Tells the decision model how the approval gate behaves in this run. Without
   * this, a headless model reads "CONFIRM tier needs human sign-off", concludes
   * nobody can sign off, and returns `{tool:null}` instead of proposing the
   * command — so `--yes` looks broken even though the gate would have allowed it.
   */
  private headlessApprovalNote(): ChatMessage[] {
    if (!this.headless) return [];
    if (this.autoApprove) {
      return [
        {
          role: "system",
          content:
            "HEADLESS APPROVAL: this is a non-interactive run started with --yes. " +
            "CONFIRM-tier shell and bg_start commands are ALREADY approved; the approval gate will execute them. " +
            "Classify requires_confirmation exactly as commandRiskTiers says (true for CONFIRM), then emit the command. " +
            'Do NOT return {"tool": null}, ask the user, or claim you lack access just because a command is CONFIRM tier. ' +
            "BLOCKED-tier commands are still never allowed.",
        },
      ];
    }
    return [
      {
        role: "system",
        content:
          "HEADLESS APPROVAL: this is a non-interactive run WITHOUT --yes. " +
          "CONFIRM-tier shell and bg_start commands will be refused by the approval gate, so prefer AUTO-tier alternatives. " +
          "If the task truly needs one, emit it anyway (it will be refused with guidance) — do not claim you lack tools or ask the user.",
      },
    ];
  }
  /**
   * The persisted plan, if one was written before execution started. It is
   * restated in every decision and synthesis call so a later step cannot drift
   * from what the user was shown.
   */
  private planMessages(ctx: AgentCtx): ChatMessage[] {
    if (ctx.plan.length === 0) return [];
    return [
      {
        role: "system",
        content:
          `CURRENT PLAN — the user has seen this plan; keep the work aligned with it. ` +
          `Only change it if the task or new evidence forces a different approach, and say why.\n` +
          ctx.plan.map((s, i) => `${i + 1}. ${s}`).join("\n"),
      },
    ];
  }

  /** Spread into any message array. Empty when there is no memory yet. */
  private memoryMessages(): ChatMessage[] {
    if (this.noMemory) return [];
    let body = this.MEMORY.trim();
    if (!body) return [];
    if (body.length > MEMORY_CHAR_CAP) {
      body = body.slice(-MEMORY_CHAR_CAP);
      body = body.slice(body.indexOf("\n") + 1); // cut on a line boundary
    }
    return [
      {
        role: "system",
        content:
          `PROJECT MEMORY — preferences and fixes learned from earlier sessions in this project. ` +
          `Follow them unless the user's current message says otherwise. ` +
          `Do not mention this memory to the user unless they ask.\n\n${body}`,
      },
    ];
  }

  /** Await pending memory writes. Call before the process exits. */
  public async flushMemory(): Promise<void> {
    await this.memoryQueue;
  }

  private scheduleMemoryUpdate(
    ctx: AgentCtx,
    userTask: string,
    modelId: string,
    priorMessages: ChatMessage[],
  ): void {
    if (this.noMemory || !this.memoryPath || ctx.interrupted?.current) return;

    // Search-only turns changed nothing in the project, so they don't earn a
    // learner call unless the user's message itself looks like a correction.
    if (
      ctx.completedActions.every((a) => a.startsWith("Searched the web:")) &&
      !MEMORY_SIGNAL.test(userTask)
    )
      return;

    // Snapshot now: ctx is cleared at the end of runAgent.
    const lastAssistant = [...priorMessages]
      .reverse()
      .find((m) => m.role === "assistant" && typeof m.content === "string");
    const input = {
      userTask,
      actions: [...ctx.completedActions],
      answer: (ctx.lastSynthesis ?? "").slice(-1_500),
      priorAssistant:
        typeof lastAssistant?.content === "string" ? lastAssistant.content.slice(-600) : "",
      modelId,
    };

    this.memoryQueue = this.memoryQueue.then(() => this.updateMemory(input)).catch(() => {}); // memory is best-effort; never surface failures
  }

  private async updateMemory(input: {
    userTask: string;
    actions: string[];
    answer: string;
    priorAssistant: string;
    modelId: string;
  }): Promise<void> {
    // Re-read from disk: another basecode process in the same folder may have written.
    let current = "";
    if (existsSync(this.memoryPath)) {
      current = (await readFileContent(this.memoryPath).catch(() => "")).trim();
    }
    const lines = current.split("\n").filter((l) => l.startsWith("- "));

    const res = await this.routedChat(
      input.modelId,
      [
        { role: "system", content: MEMORY_LEARNER_PROMPT },
        {
          role: "user",
          content:
            `EXISTING MEMORY:\n${lines.join("\n") || "(empty)"}\n\n` +
            `PREVIOUS ASSISTANT MESSAGE:\n${input.priorAssistant || "(none)"}\n\n` +
            `USER MESSAGE:\n${input.userTask.slice(0, 2_000)}\n\n` +
            `ACTIONS COMPLETED:\n${input.actions.map((a) => `- ${a}`).join("\n") || "(none)"}\n\n` +
            `ASSISTANT ANSWER:\n${input.answer || "(none)"}`,
        },
      ],
      0.1,
      400,
    );

    const json = extractFirstJsonObject(res.content);
    if (!json) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    const strings = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

    const remove = new Set(strings(parsed.remove).map(memNorm));
    const additions = strings(parsed.add)
      .map((s) => s.replace(/\s+/g, " ").trim().slice(0, MEMORY_MAX_ENTRY_CHARS))
      .filter((s) => s && !MEMORY_SECRET_PATTERN.test(s))
      .slice(0, MEMORY_MAX_NEW_ENTRIES);

    const kept = lines.filter((l) => !remove.has(memNorm(memEntryText(l))));
    const known = new Set(kept.map((l) => memNorm(memEntryText(l))));
    const date = new Date().toISOString().slice(0, 10);
    for (const a of additions) {
      const key = memNorm(a);
      if (!key || known.has(key)) continue;
      known.add(key);
      kept.push(`- [${date}] ${a}`);
    }

    if (kept.join("\n") === lines.join("\n")) return; // nothing changed

    let body = kept.join("\n");
    if (body.length > MEMORY_CHAR_CAP) body = await this.compactMemory(kept, input.modelId);

    const out = `${MEMORY_HEADER}\n${body}\n`;
    await mkdir(dirname(this.memoryPath), { recursive: true });
    await writeFileContent(this.memoryPath, out, { overwrite: true });
    this.MEMORY = out.trim(); // live for the next step in this session
  }

  /** Merge overlapping entries via the model; fall back to dropping the oldest. */
  private async compactMemory(lines: string[], modelId: string): Promise<string> {
    try {
      const res = await this.routedChat(
        modelId,
        [
          {
            role: "system",
            content:
              `Consolidate this coding-agent memory list. Merge duplicates and overlapping entries, ` +
              `drop entries made obsolete by newer ones, keep each entry to one short sentence, and keep ` +
              `the [date] prefix on surviving entries. Output ONLY the resulting lines, each starting ` +
              `with "- ", no commentary. Stay well under ${MEMORY_CHAR_CAP} characters.`,
          },
          { role: "user", content: lines.join("\n") },
        ],
        0.1,
        2_000,
      );
      const out = res.content
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("- "));
      const joined = out.join("\n");
      if (out.length > 0 && joined.length <= MEMORY_CHAR_CAP) return joined;
    } catch {
      /* fall through */
    }
    const kept = [...lines];
    while (kept.length > 1 && kept.join("\n").length > MEMORY_CHAR_CAP) kept.shift();
    return kept.join("\n");
  }

  // -------------------------------------------------------------------------
  // Non–tool-calling system prompts: loaded once and reused.
  // The decision prompt is rebuilt only when the repo tree, the repo-guide
  // presence, or the git-detail flag changes (see buildDecisionPrompt).
  // -------------------------------------------------------------------------
  private agentSystemPrompt: string | null = null;
  private agentSystemPromptDir: string | null = null;

  private getAgentSystemPrompt(localDir: string): string {
    if (this.agentSystemPrompt === null || this.agentSystemPromptDir !== localDir) {
      this.agentSystemPrompt = buildAgentSystemPrompt(localDir);
      this.agentSystemPromptDir = localDir;
    }
    return this.agentSystemPrompt;
  }

  /**
   * The decision (tool-calling) system prompt. The repo guide is represented by
   * a one-line pointer, NOT its contents; the repo map is the compact
   * per-directory form. Memoized on the REPO_MAP string, so an unchanged tree
   * costs nothing to "rebuild" every step.
   */
  private decisionPromptMemo = new Map<
    string,
    { map: string; inventory: string; hint: string; recommendation: string; prompt: string }
  >();

  private projectBrief(): string {
    if (!this.BASECODEMD) return NO_BASECODE_NOTE;
    return basecodePointer(this.REPO_GUIDE_FILE || BASECODE_FILE);
  }

  private buildDecisionPrompt(gitDetail: boolean): string {
    const uiDetail = this.turnUiDetail;
    const mcpInventory = this.turnMcpInventory;
    const mcpHint = this.turnMcpHint;
    const lazyTools = this.lazyTools;
    const toolRouting = this.toolRouting;
    const recommendation = this.turnRecommendation;
    const taskTools = this.turnTaskTools;
    const recommendationKey = `${
      recommendation
        ? `${recommendation.first}|${recommendation.likely.join(",")}|${recommendation.avoid.join(",")}|${recommendation.because}`
        : ""
    }|${taskTools.join(",")}`;
    const key = `${this.BASECODEMD ? 1 : 0}${gitDetail ? 1 : 0}${uiDetail ? 1 : 0}${lazyTools ? 1 : 0}${toolRouting ? 1 : 0}${this.planMode ? 1 : 0}${mcpInventory.length}:${mcpHint.length}:${recommendationKey}`;
    const hit = this.decisionPromptMemo.get(key);
    if (
      hit &&
      hit.map === this.REPO_MAP &&
      hit.inventory === mcpInventory &&
      hit.hint === mcpHint &&
      hit.recommendation === recommendationKey
    )
      return hit.prompt;
    const prompt = buildNextStepPrompt(
      compactRepoMap(this.REPO_MAP, REPO_MAP_CHAR_CAP),
      this.projectBrief(),
      {
        gitDetail,
        uiDetail,
        mcpInventory,
        mcpHint,
        lazyTools,
        toolRouting,
        planMode: this.planMode,
        recommendation: recommendation ?? undefined,
        taskTools,
      },
    );
    this.decisionPromptMemo.set(key, {
      map: this.REPO_MAP,
      inventory: mcpInventory,
      hint: mcpHint,
      recommendation: recommendationKey,
      prompt,
    });
    return prompt;
  }

  /**
   * The native-tool system prompt. Much smaller than the JSON decision prompt
   * because the tool schemas travel in the request's `tools` array; only the
   * policy the schemas cannot express is rendered here.
   */
  private buildNativePrompt(gitDetail: boolean, planMode = this.planMode): string {
    return buildNativeToolPrompt({
      gitDetail,
      uiDetail: this.turnUiDetail,
      mcpInventory: this.turnMcpInventory,
      repoContext: this.projectBrief(),
      // No repo map: the recon brief lists the files that matter and the agent
      // can grep/glob for the rest. A 4k map on every request was the largest
      // stable payload the loop paid for without changing between calls.
      repoMap: "",
      planMode,
    });
  }

  /** Persist fetched tool schemas; they survive for the whole session. */
  registerToolSchemas(names: string[]): void {
    for (const name of names) {
      for (const entry of resolveToolEntries(name)) this.toolSchemas.add(entry.name);
    }
  }

  /**
   * Fetched schemas ride in their own system message, not in the memoized
   * decision prompt, so the prompt prefix (and provider cache) stays stable.
   */
  private toolSchemaMessages(): ChatMessage[] {
    if (!this.lazyTools || this.toolSchemas.size === 0) return [];
    return [
      {
        role: "system",
        content: renderToolSchemaMessage([...this.toolSchemas]),
      },
    ];
  }

  /**
   * Probe configured MCP servers once per turn. Discovering here is what makes
   * the agent reach for a connected MCP tool by default: the inventory ships in
   * the decision prompt before the first choice, so no extra step is spent on
   * `mcp tools`. Discovery is best-effort and never fails a turn.
   */
  private async discoverMcpInventory(task: string): Promise<string> {
    try {
      const inventory = await mcpToolInventory();
      this.turnMcpHint = mcpIntentHint(task, inventory);
      return formatMcpInventory(inventory);
    } catch {
      this.turnMcpHint = "";
      return "";
    }
  }

  /**
   * The read-only recon prompt. Much smaller than the execution prompt and
   * memoized on the same repo-map snapshot.
   */
  private investigationPromptMemo: {
    map: string;
    hasBasecode: boolean;
    prompt: string;
  } | null = null;

  private buildInvestigationPrompt(): string {
    const hasBasecode = Boolean(this.BASECODEMD);
    const hit = this.investigationPromptMemo;
    if (hit && hit.map === this.REPO_MAP && hit.hasBasecode === hasBasecode) {
      return hit.prompt;
    }
    const prompt = buildReconPrompt(
      compactRepoMap(this.REPO_MAP, REPO_MAP_CHAR_CAP),
      this.projectBrief(),
    );
    this.investigationPromptMemo = { map: this.REPO_MAP, hasBasecode, prompt };
    return prompt;
  }

  // -------------------------------------------------------------------------
  // REPO_MAP freshness
  //
  // REPO_MAP is a serialized JSON tree produced by scanRepositoryNames.
  // We never mutate the string by hand (appending paths corrupts the JSON);
  // instead, anything that may have changed the tree marks the map dirty and
  // the map is rescanned at most once per step.
  // -------------------------------------------------------------------------
  private repoMapDirty = false;
  private compactionRequested = false;

  private markRepoMapDirty(): void {
    this.repoMapDirty = true;
  }

  /** Request manual context compaction on the next agent step. */
  public requestCompaction(): void {
    this.compactionRequested = true;
  }

  /** Compact/summarize messages with the active model route. Used by manual /compact when idle. */
  public async compactMessages(modelId: string, messages: ChatMessage[], maxTokens: number): Promise<string> {
    return (await this.routedChat(modelId, messages, 0.2, maxTokens)).content;
  }

  private consumeCompactionRequest(): boolean {
    if (!this.compactionRequested) return false;
    this.compactionRequested = false;
    return true;
  }

  /** Rescans at most once per step, and only if something may have changed. */
  private async refreshRepoMapIfDirty(): Promise<void> {
    if (!this.repoMapDirty) return;
    this.repoMapDirty = false;
    try {
      this.REPO_MAP = await refreshRepoMap(this.localDir);
    } catch {
      this.repoMapDirty = true; // retry next step
    }
  }

  /** Call if conversational/agent prompt builders change; does not touch REPO_MAP. */
  public invalidateSystemPromptCaches(): void {
    this.agentSystemPrompt = null;
    this.agentSystemPromptDir = null;
    this.decisionPromptMemo.clear();
    this.investigationPromptMemo = null;
  }

  // -------------------------------------------------------------------------
  // PERF: context limits are byte-based, not message-based.
  //
  // The old cap bounded contextMessages by *length* (CONTEXT_WINDOW_SIZE * 3
  // entries). A single entry can be an entire source file, so "30 messages"
  // could be 30 MB. Bound the actual character total instead; the message-count
  // cap is kept only as a cheap secondary guard against pathological churn of
  // tiny system notes.
  //
  // Going over either limit does not drop anything: condenseContext()
  // (harness-condense.ts) folds the oldest messages into ONE summary message.
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // PERF: stale-output elision.
  //
  // File reads, verified-contents blocks and big shell outputs are the largest
  // things in the decision context, and the whole context is re-sent on every
  // step. Keep the newest ones in full (up to HEAVY_KEEP_CHARS) and replace
  // older ones with a one-line stub. When a read is elided its `read:` key is
  // released so the agent can read the file again; a verified block for a
  // file also supersedes any earlier copy of that file's contents.
  // -------------------------------------------------------------------------

  private compactContext(ctx: AgentCtx, state: ToolLoopState): void {
    compactHeavyContext(ctx, state, this.readLedger);
  }

  /** PERF: keep ctx.result as a rolling tail, not the whole turn's transcript. */
  private appendResult(ctx: AgentCtx, delta: string): void {
    ctx.result += delta;
    if (ctx.result.length > RESULT_TAIL_CHARS * 2) {
      ctx.result = ctx.result.slice(-RESULT_TAIL_CHARS);
    }
  }

  /** PERF: only materialize the media message for calls that need vision. */
  private mediaMessages(ctx: AgentCtx): ChatMessage[] {
    const parts = ctx.mediaParts;
    if (!parts || parts.length === 0) return [];
    return [{ role: "user", content: "", mediaParts: parts } as ChatMessage];
  }

  // -------------------------------------------------------------------------
  // Peek: what did the agent last try to call?
  //
  // Small bounded ring buffer; survives across turns, never holds file bodies.
  // A record starts as "running" and ends as ok / failed / refused / skipped,
  // so attempts that were blocked or never executed are visible too. If the
  // process is interrupted mid-call, the record stays "running".
  // -------------------------------------------------------------------------
  private toolCallSeq = 0;
  private toolHistory: ToolCallRecord[] = [];
  /** toolCallSeq at the start of the latest turn; only records after it are "current". */
  private turnStartSeq = 0;
  private static readonly SEMANTIC_TOP_K = 5;
  private static readonly SEMANTIC_MIN_SCORE = 0.25;
  private static readonly SEMANTIC_SNIPPET_CHARS = 600;

  private recordToolCall(
    step: number,
    d: { tool: string; targetFile?: string | null; cmd?: string | null },
  ): ToolCallRecord {
    const rec: ToolCallRecord = {
      id: ++this.toolCallSeq,
      at: Date.now(),
      step,
      tool: d.tool,
      targetFile: d.targetFile ?? null,
      cmd: d.cmd ? d.cmd.slice(0, 2_000) : null,
      status: "running",
    };
    this.toolHistory.push(rec);
    if (this.toolHistory.length > TOOL_HISTORY_CAP) this.toolHistory.shift();
    // Frequency counters are process-wide and survive the bounded history, so
    // a long session can still justify (or reject) a future tool fold.
    recordToolMetric(rec.tool);
    return rec;
  }

  private settleToolCall(rec: ToolCallRecord | null, status: ToolCallStatus, note?: string): void {
    if (!rec) return;
    rec.status = status;
    if (note) rec.note = note.slice(0, 300);
  }
  private emitTool(rec: ToolCallRecord, arg: string, summary?: string): string {
    return encodeToolMarker({ id: rec.id, name: rec.tool, arg, status: rec.status, summary });
  }
  /** Calls attempted during the latest turn only. */
  private currentTurnCalls(): ToolCallRecord[] {
    return this.toolHistory.filter((r) => r.id > this.turnStartSeq);
  }

  /** The last tool call attempted this turn, or null if the agent called none. */
  public peekLastCommand(): ToolCallRecord | null {
    const last = this.currentTurnCalls().at(-1);
    return last ? { ...last } : null;
  }

  /** The last `n` tool calls attempted this turn, oldest first. Empty if none. */
  public peekToolHistory(n = 5): ToolCallRecord[] {
    return this.currentTurnCalls()
      .slice(-n)
      .map((r) => ({ ...r }));
  }

  /** Printable one-liner for the last call this turn, or "" if the agent called none. */
  public formatLastCommand(): string {
    const r = this.currentTurnCalls().at(-1);
    if (!r) return "";
    const target =
      r.tool === "shell" ||
      r.tool === "web_search" ||
      r.tool === "grep" ||
      r.tool === "glob" ||
      r.tool === "lsp_install" ||
      r.tool === "load_skill" ||
      r.tool === "browser" ||
      r.tool === "figma" ||
      r.tool === "design_compare" ||
      r.tool.startsWith("bg_")
        ? (r.cmd ?? "")
        : r.tool === "lsp"
          ? `${r.cmd ?? "diagnostics"} ${r.targetFile ?? ""}`.trim()
          : r.tool === "check"
            ? `${r.cmd ?? "auto"} ${r.targetFile ?? ""}`.trim()
            : (r.targetFile ?? "");
    const time = new Date(r.at).toLocaleTimeString();
    return `${r.tool}(${target}) · ${r.status} · step ${r.step} · ${time}${r.note ? `\n  ${r.note}` : ""}`;
  }

  /** Set on the first init call; every caller awaits the same workspace scan. */
  private initPromise: Promise<void> | null = null;

  /**
   * Load the workspace map, memory and permissions. Idempotent: the TUI starts
   * this after its first paint and a turn that arrives sooner awaits the same
   * promise instead of launching a second scan.
   */
  init(localDir: string): Promise<void> {
    if (!this.initPromise) {
      this.localDir = resolve(localDir);
      this.initPromise = this.loadWorkspace(this.localDir).catch((error: unknown) => {
        this.initPromise = null; // allow a later turn to retry a transient failure
        throw error;
      });
    }
    return this.initPromise;
  }

  /** The first turn (or /init) waits for the workspace scan; the shell does not. */
  ensureInitialized(): Promise<void> {
    return this.initPromise ?? this.init(this.localDir);
  }

  private async loadWorkspace(localDir: string): Promise<void> {
    const { repoMap, repoContextString, hasBasecode, basecodeFile } =
      await loadRepoContext(localDir);
    this.REPO_MAP = repoMap;
    this.REPO_CONTEXT = repoContextString;
    this.REPO_GUIDE_FILE = basecodeFile?.path ?? "";
    if (hasBasecode) this.BASECODEMD = repoContextString;
    await this.loadMemory(localDir);
    this.permissionEngine = new PermissionEngine({
      config: await loadPermissionConfig(localDir),
    });
    // Only records the paths; the embedding worker starts on the first search.
    configureSemanticEngine(flattenRepoMap(repoMap), localDir);
  }

  async *createBasecodeMdFile(modelId: string): AsyncGenerator<{ delta: string }, void, void> {
    await this.ensureInitialized();
    await this.pinProvider(modelId);
    const localDir = this.localDir;
    try {
      // Scan the launch directory right now instead of reusing whatever REPO_MAP
      // this session cached earlier. /init must describe the files in the folder
      // the user is in, never a map left over from another directory or run.
      try {
        this.REPO_MAP = await refreshRepoMap(localDir);
      } catch {
        // Keep the map loaded at startup; the read step below will simply skip
        // any path it cannot find under localDir.
      }

      const executionPipeline = new Pipeline<InitPipelineContext>("Basecode generation", [
        new StreamingFunctionPipe<InitPipelineContext>(
          "Selected Important Files",
          async function* (this: HarnessOrchestrator, ctx: InitPipelineContext) {
            ctx.allPaths = flattenRepoMap(this.REPO_MAP);

            yield { delta: `+ Found ${ctx.allPaths.length} files ` };

            try {
              const res = await this.getAgentShallowResponse(
                `Select files that best describe this repo/project.
            Respond with ONLY a JSON array of plain path strings — no markdown formatting, no code fences, no commentary.
         \n\n${JSON.stringify(ctx.allPaths)}`,
                [],
                modelId,
              );

              const cleaned = res
                .trim()
                .replace(/^```(?:json)?\s*/i, "")
                .replace(/```\s*$/, "")
                .trim();

              const parsed: unknown = JSON.parse(cleaned);
              // PERF: Set lookup instead of Array.includes inside a filter —
              // the old version was O(files²) on large repos.
              const known = new Set(ctx.allPaths);
              ctx.selectedFiles = Array.isArray(parsed)
                ? parsed.filter((p): p is string => typeof p === "string" && known.has(p))
                : ctx.allPaths.slice(0, 30);
            } catch {
              ctx.selectedFiles = ctx.allPaths.slice(0, 30);
            }

            // Bound how many files we are willing to hold in memory at once.
            if (ctx.selectedFiles.length > 40) ctx.selectedFiles = ctx.selectedFiles.slice(0, 40);

            yield {
              delta: `- Selected ${ctx.selectedFiles.length} files as descriptive to this repo`,
            };
          }.bind(this),
          { retries: 3, baseDelayMs: 1000 },
        ),

        new FunctionPipe<InitPipelineContext>(
          "Read File Paths",
          async (ctx: InitPipelineContext) => {
            const CONCURRENCY = 8;
            const results: (string | null)[] = new Array(ctx.selectedFiles.length).fill(null);
            let cursor = 0;

            const worker = async () => {
              while (cursor < ctx.selectedFiles.length) {
                const i = cursor++;
                const file = ctx.selectedFiles[i];
                if (!file) continue;
                try {
                  // PERF: truncate at read time. The old code held every selected
                  // file at full size in `results`, then concatenated all of them
                  // into `ctx.dump` — peak memory was 2× the total bytes of every
                  // file the model happened to pick.
                  const raw = await readFileContent(resolveWorkspacePath(localDir, file).fullPath);
                  results[i] =
                    raw.length > INIT_PER_FILE_CHAR_CAP
                      ? `${raw.slice(0, INIT_PER_FILE_CHAR_CAP)}\n…[truncated]`
                      : raw;
                } catch {
                  results[i] = null;
                }
              }
            };

            try {
              await Promise.all(
                Array.from({ length: Math.min(CONCURRENCY, ctx.selectedFiles.length) }, worker),
              );
            } catch (e) {
              throw new Error(`${e}`);
            }
            // PERF: build with an array join and release each slot as we go so
            // the GC can reclaim file bodies during the loop rather than after.
            const chunks: string[] = [];
            let total = 0;
            for (let i = 0; i < ctx.selectedFiles.length; i++) {
              const body = results[i];
              results[i] = null;
              if (body === null) continue;
              if (total >= INIT_TOTAL_DUMP_CHAR_CAP) continue;
              const block = `\n--- FILE: ${ctx.selectedFiles[i]} ---\n${body}\n`;
              total += block.length;
              chunks.push(block);
            }
            ctx.dump = chunks.join("");
            chunks.length = 0;
          },
        ),

        new StreamingFunctionPipe<InitPipelineContext>(
          `Write ${BASECODE_FILE}`,
          async function* (this: HarnessOrchestrator, ctx: InitPipelineContext) {
            try {
              const gen = this.getAgentResponse(
                `Write a concise README based strictly on the information below
      — no fabrication, no inference beyond what's shown, be as detailed as mostly minimum 1500 words.

      FORMATTING RULE: this renders in a plain terminal, not a browser. Do NOT use GFM markdown
      tables (no pipe-delimited "|" rows) anywhere in the document, even for lists of tools,
      endpoints, or dependencies — wide tables reliably degenerate into broken repeated dash lines
      in this environment. Instead, use a bulleted list with one bullet per item and indented
      sub-bullets per attribute, e.g.:
      - toolName
        - Description: ...
        - Endpoint: ...
        - Method: ...

      \n\n${ctx.dump
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/```\s*$/, "")
        .trim()}`,
                [],
                modelId,
              );

              // PERF: the dump is dead the moment the prompt string is built.
              ctx.dump = "";

              // PERF: accumulate into an array and join once. `str += chunk` in a
              // hot streaming loop builds a rope and forces repeated flattening.
              const chunks: string[] = [];
              for await (const chunk of gen) {
                const d = chunk.delta ?? "";
                if (!d) continue;
                chunks.push(d);
                yield { delta: d };
              }
              ctx.result = chunks.join("");
              chunks.length = 0;

              await writeFileContent(join(localDir, BASECODE_FILE), ctx.result, {
                overwrite: true,
              });
              this.BASECODEMD = ctx.result;
              this.REPO_GUIDE_FILE = BASECODE_FILE;
              this.REPO_CONTEXT = ctx.result; // was left as "run /init" until restart
              this.markRepoMapDirty();
              await this.refreshRepoMapIfDirty();
              yield {
                delta: `\n\n- ${BASECODE_FILE} created succcesfully`,
              };
            } catch (e) {
              yield {
                delta: `\n\n- ${BASECODE_FILE} CREATION FAILED : Please connect to the internet(if connected retry again in 30sec) or Check your provider credits`,
              };
              return;
            }
          }.bind(this),
          { retries: 3, baseDelayMs: 1000 },
        ),
      ]);

      const ctx: InitPipelineContext = {
        taskDescription: "init",
        modelId,
        result: "",
        escalate: false,
        allPaths: [],
        selectedFiles: [],
        dump: "",
      };

      for await (const event of executionPipeline.run(ctx)) {
        if ("pipeName" in event && event.pipeName !== undefined) {
        } else if ("delta" in event && event.delta) {
          yield { delta: event.delta };
        }
      }
    } finally {
      this.unpinProvider(modelId);
    }
  }
  // -------------------------------------------------------------------------
  // Sub-agents (invoke_agent)
  //
  // All the machinery is in SubAgentHost (harness-invoke.ts). It keeps the array of running
  // sub-agents on a private process registry, so they are hidden: never in /ps, bg_list, the
  // process prompt block or the exit notices. This only connects it to the tool loop.
  // -------------------------------------------------------------------------

  /** Fires when a sub-agent stops; `run.report` holds its output. Use it for a toast or an auto follow-up. */
  public onSubAgentFinished(fn: (run: SubAgentRun) => void): () => void {
    return this.subagents.onFinished(fn);
  }

  private async *runInvokeTool(
    ctx: AgentCtx,
    step: number,
    inv: InvokeDecision,
    decisionModelId: string,
    isRepeat: (signature: string) => boolean,
  ): AsyncGenerator<{ delta: string }, { ok: boolean; stop: boolean }, void> {
    const savedAgents = await this.subagents.listAgents();
    const rawRequestedModel = inv.model?.trim() || null;
    const requestedModel = rawRequestedModel ? await resolveAdHocModelId(rawRequestedModel) : null;
    const agentName = inv.agent?.trim() ?? "";
    const saved = agentName ? savedAgents.some((a) => a.name === agentName) : false;
    // No saved agent with a model means an ad-hoc sub-agent: it needs no
    // agents/*.md persona, just the generic one.
    const adhoc = !saved;
    const agentLabel = agentName || (requestedModel ? `adhoc (${requestedModel})` : "adhoc");

    const call = this.recordToolCall(step, {
      tool: "invoke_agent",
      cmd: `${agentLabel}: ${clipText(inv.task ?? ctx.userTask, 120)}`,
    });
    const tell = (message: string): void => {
      ctx.contextMessages.push({ role: "user", content: `[System] ${message}` });
    };
    const refuse = (note: string, message: string, stop = false) => {
      this.settleToolCall(call, "refused", note);
      tell(message);
      return { ok: false, stop };
    };

    if (!this.isAnswered) {
      return refuse(
        "unanswered questions pending",
        `QUESTIONS: unanswered questions are pending, so invoke_agent is on hold. Wait for the user or return {"tool": null}.`,
        true,
      );
    }
    if (!agentName && !requestedModel) {
      const names = savedAgents.map((a) => a.name).join(", ") || "none saved";
      return refuse(
        "no agent or model named",
        `"invoke_agent" needs "agent" (a saved sub-agent) or "model" (an ad-hoc sub-agent). Available sub-agents: ${names}.`,
      );
    }
    // Unknown named agent: allow ad-hoc spawn with generic persona (not bounded to /agents folder).
    // If a model is specified, it's already handled as ad-hoc; if not, we still allow ad-hoc by name.
    if (agentName && !saved && !requestedModel) {
      // proceed as ad-hoc named sub-agent
    }
    // Child sessions/sub-agents must not spawn their own child sessions/sub-agents.
    if (getActiveSessionIsChild()) {
      return refuse(
        "nested fanout is not allowed",
        `This is a child session/sub-agent. Child sessions cannot spawn child sessions or sub-agents. Do the work yourself with the normal tools.`,
      );
    }
    // If the model called invoke_agent, honor it. The old strict intent gate
    // caused false negatives ("spawn a sub agent..." phrasing variants) and told
    // the model to do the work itself, which defeats explicit delegation.
    // Keep a lightweight signal for telemetry/debugging only.
    const _delegationIntent = detectInvokeIntent(ctx.userTask, savedAgents);
    if (
      isRepeat(
        JSON.stringify({
          tool: "invoke_agent",
          agent: agentName,
          task: inv.task,
          model: requestedModel,
        }),
      )
    ) {
      return refuse(
        "same call issued repeatedly",
        `Same tool call issued twice in a row. Stopping tool loop.`,
        true,
      );
    }

    ctx.updateThinkingWord?.("toolLeveraging");
    yield {
      delta: `${inv.reasoning ? `${inv.reasoning}\n\n` : ""}${this.emitTool(call, agentLabel)}`,
    };

    const startAgent = async (modelId: string, background: boolean, spec?: { agent?: string; task?: string | null; model?: string | null }) => {
      const specAgent = (spec?.agent ?? agentName).trim();
      const specSaved = specAgent ? savedAgents.some((a) => a.name === specAgent) : false;
      const specAdhoc = !specSaved;
      return this.subagents.start({
        agent: specAgent,
        ...(specAdhoc ? { name: specAgent || "adhoc", persona: ADHOC_PERSONA } : {}),
        userTask: ctx.userTask,
        assignment: spec?.task ?? inv.task,
        // The parent's plan travels with the delegation: the child continues the
        // same plan instead of re-deriving one.
        parentPlan: inv.plan && inv.plan.length > 0 ? inv.plan : ctx.plan,
        modelId,
        decisionModelId,
        // Read the live parent mode, not the turn-start snapshot: Tab can flip
        // plan/build while a turn is running, and the child must be spawned with
        // the approval mode the parent is in right now.
        plan: this.isPlanMode(),
        yes: this.autoApprove, // inherited, never widened
        noWeb: this.noWeb,
        background,
      });
    };

    let inferredCount = inv.count;
    if (!inferredCount && (!inv.tasks || inv.tasks.length === 0)) {
      const m = ctx.userTask.match(/\b(?:spawn|start|launch|run)\s+(\d{1,2})\s+(?:sub-?agents?|agents?)\b/i);
      if (m) inferredCount = Math.max(1, Math.min(10, parseInt(m[1]!, 10)));
    }
    const multiSpecs = (inv.tasks && inv.tasks.length > 0)
      ? inv.tasks.slice(0, 10)
      : (inferredCount && inferredCount > 1)
        ? Array.from({ length: Math.min(10, inferredCount) }, () => ({ agent: agentName, task: inv.task, model: requestedModel || rawRequestedModel || null }))
        : null;
    if (multiSpecs) {
      let spawned = 0;
      const errors: string[] = [];
      for (let i = 0; i < multiSpecs.length; i++) {
        const spec = multiSpecs[i] as any;
        const specAgent = ((spec?.agent ?? agentName) || "").trim();
        const specTask = spec?.task ?? inv.task;
        const rawModel = (spec?.model?.trim?.() || requestedModel || rawRequestedModel || ctx.modelId) as string;
        const model = rawModel ? await resolveAdHocModelId(rawModel) : ctx.modelId;
        const started = await startAgent(model, true, { agent: specAgent, task: specTask, model });
        if (!started.ok) { errors.push(`${specAgent || model}: ${started.error}`); continue; }
        spawned++;
        const handoffSummary = clipText(specTask ?? ctx.userTask, 1_200);
        try {
          const parentId = getActiveFanoutSessionId();
          const fanoutApi = getSessionFanoutApi();
          if (parentId && fanoutApi) {
            const stamp = Date.now().toString(36) + i;
            const created = await fanoutApi.createChildSession({ parentId, title: specAgent || `adhoc (${model})`, worktree: { path: `${this.localDir}#fanout-${stamp}`, branch: `fanout/${stamp}` }, modelId: model });
            const fanoutSessionId = created?.id ?? null;
            if (fanoutSessionId) {
              this.fanoutRunSessionIds.set(started.run.id, { childId: fanoutSessionId, parentId, label: specAgent || `adhoc (${model})` });
              await fanoutApi.updateSessionState(fanoutSessionId, { state: "running" });
              const append = getSessionAppendApi();
              if (append) {
                const userMsg = { id: Date.now() + i, type: "user" as const, msg: specTask ?? ctx.userTask };
                const startMsg = { id: Date.now() + i + 1, type: "bot" as const, msg: `Sub-agent **${specAgent || "adhoc"}** started (${model}).\n\nTask:\n${handoffSummary}` };
                await append(fanoutSessionId, userMsg as any);
                await append(fanoutSessionId, startMsg as any);
                try { await appendSubagentChat(fanoutSessionId, userMsg as any); await appendSubagentChat(fanoutSessionId, startMsg as any); } catch {}
                if (!isSessionFanoutEnabled()) {
                  await append(parentId, { id: Date.now() + i + 2, type: "bot", msg: `Running ${specAgent || "adhoc"} (${model}).`, subagentSessionId: fanoutSessionId, subagentLabel: specAgent || "adhoc", subagentState: "running" } as any);
                }
              }
              try {
                const sid = fanoutSessionId; const runId = started.run.id; const taskMsg = specTask ?? ctx.userTask;
                const timer = setInterval(() => { void (async () => {
                  const snap = this.subagents.peek(runId, 200);
                  if (!snap) { clearInterval(timer); return; }
                  const msgs = [ { id: 1, type: "user", msg: taskMsg }, { id: 2, type: "bot", msg: `Sub-agent **${specAgent || "adhoc"}** (${snap.status}) (${model})\n\n${snap.output || "(starting...)"}` } ];
                  await writeSubagentChat(sid, msgs as any).catch(() => {});
                  if (snap.status !== "running") clearInterval(timer);
                })(); }, 1000);
              } catch {}
            }
          }
        } catch {}
        yield { delta: `\n**Handoff → sub-agent "${specAgent || "adhoc"}"** (${model})\n${handoffSummary}\n\n` };
      }
      const msg = `Spawned ${spawned}/${multiSpecs.length} sub-agent(s).${errors.length ? ` Errors: ${errors.join("; ")}` : ""}`;
      this.settleToolCall(call, errors.length && !spawned ? "failed" : "ok", msg);
      tell(msg);
      return { ok: spawned > 0, stop: false };
    }

    const fallbackModel = ctx.modelId;
    const primaryModel = requestedModel || ctx.modelId;
    const canFallback = !!requestedModel && requestedModel !== fallbackModel;


    // If we may need to fallback to the current model on access failure, wait for
    // the first attempt so we can observe its result.
    const primaryBackground = canFallback ? false : true;
    let attemptedFallback = false;
    let primaryFailure: string | null = null;

    let started = await startAgent(primaryModel, primaryBackground);
    let resolvedModel = primaryModel;
    if (!started.ok) {
      if (canFallback && isSubAgentAccessFailure(started.error)) {
        primaryFailure = started.error;
        const alt = isAntigravityModel({ id: primaryModel })
          ? await resolveNonAntigravityAlternative(primaryModel)
          : null;
        if (alt) {
          yield {
            delta: this.emitTool(
              call,
              agentLabel,
              `Model ${primaryModel} unavailable (${started.error.slice(0, 120)}); retrying with ${alt}`,
            ),
          };
          const altStarted = await startAgent(alt, false);
          if (altStarted.ok) {
            attemptedFallback = true;
            resolvedModel = alt;
            started = altStarted;
          } else if (isSubAgentAccessFailure(altStarted.error)) {
            primaryFailure = `${primaryFailure}; ${alt}: ${altStarted.error}`;
          } else {
            attemptedFallback = true;
            resolvedModel = alt;
            started = altStarted;
          }
        }
        if (!started.ok && canFallback && isSubAgentAccessFailure(started.error)) {
          attemptedFallback = true;
          primaryFailure = primaryFailure ?? started.error;
          yield {
            delta: this.emitTool(
              call,
              agentLabel,
              `Model ${resolvedModel} unavailable (${started.error.slice(0, 120)}); retrying with ${fallbackModel}`,
            ),
          };
          started = await startAgent(fallbackModel, false);
          if (started.ok) resolvedModel = fallbackModel;
        }
      }
      if (!started.ok) {
        const msg = attemptedFallback
          ? `Sub-agent "${agentLabel}" failed on ${primaryModel} (${primaryFailure ?? "access error"}) and retry with ${fallbackModel} also failed: ${started.error}`
          : started.error;
        this.settleToolCall(call, "failed", msg);
        yield { delta: this.emitTool(call, agentLabel, msg.slice(0, 200)) };
        tell(msg);
        return { ok: false, stop: false };
      }
    }

    let run = started.run;
    const handoffModel = resolvedModel;
    const handoffSummary = clipText(inv.task ?? ctx.userTask, 1_200);
    // Best-effort: register a fan-out child session record for the TUI sidebar.
    let fanoutSessionId: string | null = null;
    const fanoutApi = getSessionFanoutApi();
    try {
      const parentId = getActiveFanoutSessionId();
      if (parentId && fanoutApi) {
        const stamp = Date.now().toString(36);
        const created = await fanoutApi.createChildSession({
          parentId,
          title: agentLabel || "sub-agent",
          // Stub metadata: real fan-out worktree creation is owned by the worktree layer.
          worktree: { path: `${this.localDir}#fanout-${stamp}`, branch: `fanout/${stamp}` },
          modelId: handoffModel,
        });
        fanoutSessionId = created?.id ?? null;
        if (fanoutSessionId) {
          this.fanoutRunSessionIds.set(run.id, { childId: fanoutSessionId, parentId, label: agentLabel });
          await fanoutApi.updateSessionState(fanoutSessionId, { state: "running" });
          // Live-mirror sub-agent output to .tensor/subagent-chats/<id>.json
          try {
            const sid = fanoutSessionId;
            const runId = run.id;
            const taskMsg = inv.task ?? ctx.userTask;
            const timer = setInterval(() => {
              void (async () => {
                const snap = this.subagents.peek(runId, 200);
                if (!snap) { clearInterval(timer); return; }
                const msgs = [
                  { id: 1, type: "user", msg: taskMsg },
                  { id: 2, type: "bot", msg: `Sub-agent **${agentLabel}** (${snap.status})${handoffModel !== ctx.modelId ? ` (${handoffModel})` : ""}\n\n${snap.output || "(starting...)"}` },
                ];
                await writeSubagentChat(sid, msgs as any).catch(() => {});
                if (snap.status !== "running") clearInterval(timer);
              })();
            }, 1000);
          } catch {}
          const append = getSessionAppendApi();
          if (append) {
            // Give the child session its own transcript so opening it isn't blank.
            const userMsg = { id: Date.now(), type: "user" as const, msg: inv.task ?? ctx.userTask };
            const startMsg = { id: Date.now() + 1, type: "bot" as const, msg: `Sub-agent **${agentLabel}** started${handoffModel !== ctx.modelId ? ` (${handoffModel})` : ""}.\n\nTask:\n${handoffSummary}` };
            await append(fanoutSessionId, userMsg as any);
            await append(fanoutSessionId, startMsg as any);
            try { await appendSubagentChat(fanoutSessionId, userMsg as any); await appendSubagentChat(fanoutSessionId, startMsg as any); } catch {}
            if (!isSessionFanoutEnabled()) {
              await append(parentId, {
                id: Date.now() + 2,
                type: "bot",
                msg: `Running ${agentLabel}${handoffModel !== ctx.modelId ? ` (${handoffModel})` : ""}.`,
                subagentSessionId: fanoutSessionId,
                subagentLabel: agentLabel,
                subagentState: "running",
              } as any);
            }
          }
        }
      }
    } catch {
      // Fan-out UI metadata must never break delegation.
    }
    yield {
      delta:
        `\n**Handoff → sub-agent "${agentLabel}"**` +
        `${handoffModel !== ctx.modelId ? ` (model: ${handoffModel})` : ""}` +
        `${attemptedFallback ? ` [fallback from ${primaryModel}]` : ""}\n` +
        `${handoffSummary}\n\n`,
    };
    if (!run.background) run = yield* this.pump(this.subagents.wait(run, this.isCancelled));

    let failed = run.status === "failed" || run.status === "killed";
    let running = run.status === "running";

    if (
      !running &&
      failed &&
      canFallback &&
      !attemptedFallback &&
      isSubAgentAccessFailure(run.report)
    ) {
      primaryFailure = run.report;
      const alt = isAntigravityModel({ id: primaryModel })
        ? await resolveNonAntigravityAlternative(primaryModel)
        : null;
      let retryModel = fallbackModel;
      if (alt) {
        yield {
          delta: this.emitTool(
            call,
            agentLabel,
            `Model ${primaryModel} failed due to access/paywall; retrying with ${alt}`,
          ),
        };
        const altStarted = await startAgent(alt, false);
        if (altStarted.ok) {
          attemptedFallback = true;
          resolvedModel = alt;
          retryModel = alt;
          run = altStarted.run;
          if (!run.background) run = yield* this.pump(this.subagents.wait(run, this.isCancelled));
          failed = run.status === "failed" || run.status === "killed";
          running = run.status === "running";
        } else {
          primaryFailure = `${primaryFailure}; ${alt}: ${altStarted.error}`;
        }
      }
      if ((!attemptedFallback || (failed && isSubAgentAccessFailure(run.report))) && !running) {
        attemptedFallback = true;
        yield {
          delta: this.emitTool(
            call,
            agentLabel,
            `Model ${retryModel} failed due to access/paywall; retrying with ${fallbackModel}`,
          ),
        };
        const retryStarted = await startAgent(fallbackModel, false);
        if (!retryStarted.ok) {
          const msg = `Sub-agent "${agentLabel}" failed on ${primaryModel} (access/paywall) and retry with ${fallbackModel} could not start: ${retryStarted.error}`;
          this.settleToolCall(call, "failed", msg);
          yield { delta: this.emitTool(call, agentLabel, msg.slice(0, 200)) };
          tell(msg);
          return { ok: false, stop: false };
        }
        resolvedModel = fallbackModel;
        run = retryStarted.run;
        if (!run.background) run = yield* this.pump(this.subagents.wait(run, this.isCancelled));
        failed = run.status === "failed" || run.status === "killed";
        running = run.status === "running";
      }
    }

    const statusNote = attemptedFallback
      ? failed
        ? `tried ${primaryModel}, then ${resolvedModel}; still failed`
        : running
          ? `retried with ${resolvedModel} (running in background)`
          : `retried with ${resolvedModel} after ${primaryModel} access failure`
      : running
        ? "working in the background"
        : run.report.slice(0, 200);

    try {
      if (fanoutSessionId && fanoutApi) {
        const st = running ? "running" : run.status === "done" ? "completed" : run.status === "killed" ? "stopped" : "failed";
        await fanoutApi.updateSessionState(fanoutSessionId, { state: st as any });
      }
    } catch {}

    this.settleToolCall(call, failed ? "failed" : "ok", statusNote);
    yield {
      delta: this.emitTool(
        call,
        agentLabel,
        running ? statusNote : run.report.split("\n")[0]?.slice(0, 200),
      ),
    };

    if (running) {
      ctx.completedActions.push(
        `Delegated to sub-agent ${agentLabel}: ${clipText(inv.task ?? ctx.userTask, 120)}`,
      );
      const fallbackNote = attemptedFallback
        ? ` Initial attempt with ${primaryModel} failed due to access/paywall; retried with ${resolvedModel}.`
        : "";
      tell(
        `Sub-agent "${agentLabel}" (${run.id}) is working in the background and owns this task now.${fallbackNote} ` +
          `Do not do the delegated work yourself, do not edit the same files, and do not poll for it. ` +
          `Its report is added to your context automatically when it finishes. ` +
          `If the user only asked you to spawn/delegate this work, respond now with a short confirmation that it was handed off and stop. ` +
          `Only do other work if it is independent, non-overlapping, and explicitly requested.`,
      );
    } else {
      ctx.completedActions.push(
        `Sub-agent ${agentLabel} ${run.status === "done" ? "finished" : run.status}`,
      );
      if (attemptedFallback) {
        const primarySummary = clipText(primaryFailure ?? "access/paywall failure", 400);
        const finalSummary = (() => {
          const text = run.report.trim() || "(no report)";
          return text.length > 4_000 ? `${text.slice(0, 4_000)}\n…[report truncated]` : text;
        })();
        ctx.contextMessages.push({
          role: "user",
          content:
            `[Sub-agent "${agentLabel}" fallback report]\n` +
            `Attempted model: ${primaryModel}\n` +
            `Result: failed due to API key/paywall/access issue.\n` +
            `Failure details:\n${primarySummary}\n\n` +
            `Retry model: ${resolvedModel}\n` +
            `Retry result: ${run.status}\n\n` +
            `Final report:\n${finalSummary}\n\n` +
            `Tell the user what was tried (${primaryModel}), why it failed (access/paywall/API key), and what was done using ${resolvedModel}.`,
        });
      } else {
        ctx.contextMessages.push({ role: "user", content: formatFinished(run) });
      }
    }
    return { ok: !failed, stop: false };
  }
  async *runAgent(
    taskDescription_: string,
    modelId: string,
    priorMessages: ChatMessage[] = [],
    attachments: Attachment[] = [],
    updateThinkingWord?: (thinking?: ThinkingPhase) => void,
    interrupted?: React.RefObject<boolean>,
    isPlanMode?: boolean,
    decisionModelId?: string,
    undoKey?: number,
  ): AsyncGenerator<{ delta: string }, void, void> {
    await this.ensureInitialized();
    this.turnStartSeq = this.toolCallSeq; // new turn: previous turn's calls no longer count
    this.activeInterrupted = interrupted; // lets an interrupt end a reconnect wait
    this.turnActive = true;
    // Keep the live mode in sync with the mode this turn was started in; the
    // TUI can change it mid-turn through setPlanMode().
    this.planMode = !!isPlanMode;
    this.turnRecommendation = null;
    this.turnTaskTools = [];
    this.turnId++;
    // Group file snapshots by the user message, not the run: a retry of the
    // same message reuses its key so one /undo reverts every attempt.
    this.undoHistory.beginTurn(undoKey ?? this.turnId);
    this.askCount = 0; // the ask budget is per task (per user message)
    // Per-turn result state: a headless run must never inherit the previous
    // turn's answer or error and report it as this turn's outcome.
    this.lastAnswer = "";
    this.lastProviderError = null;
    this.subagents.beginTask();
    const effectiveDecisionModelId = decisionModelId ?? modelId;
    const initialContextMessages: ChatMessage[] = [...priorMessages];
    // Reports from sub-agents that finished since the last turn. The host's pump already
    // buffered (and displayed) them; takeFinished() only catches a run it has not claimed yet.
    for (const r of this.subagents.takeFinished()) {
      initialContextMessages.push({ role: "user", content: formatFinished(r) });
    }
    for (const text of this.subagents.takePendingContext()) {
      initialContextMessages.push({ role: "user", content: text });
    }
    // An `ignore` set between turns wipes the questions and everything asked so far
    // before anything else is built from this turn's context.
    yield* this.applyPendingIgnore(initialContextMessages);

    // The only turn prep is the data the model cannot discover cheaply: the
    // user's answers, pasted files, the saved-skill catalog and the agent
    // roster. Everything else is a tool call away.
    const answersBlock = this.answersBlock();
    const agentsPromise = getDirectoryContents(join(this.localDir, "agents")).catch(() => []);
    const stashPromise = loadStashStore(this.localDir).catch(() => emptyStore());

    // PERF: media parts are held here and attached to ctx, NOT pushed into
    // contextMessages. See AgentCtx for why.
    let pendingMediaParts: Record<string, unknown>[] = [];

    // Drain once per turn: pastes belong to the message that triggered the turn.
    const pasted = this.pastedContent;
    this.pastedContent = [];
    const pastedBlock =
      pasted.length > 0
        ? `===== USER PASTED CONTENT (paths/text the user dropped into the prompt; treat these as the files to read) =====\n${pasted
            .map((p, i) => `[Paste ${i + 1}]\n${clipText(p, 8_000)}`)
            .join("\n\n")}\n\n`
        : "";
    // Loaded skills persist for the session, so they are rebuilt every turn
    // rather than drained with the pastes.
    const skillsBlock =
      this.loadedSkills.length > 0 ? `${formatLoadedSkills(this.loadedSkills)}\n\n` : "";
    const stashStore = await stashPromise;
    const catalogBlock = formatSkillCatalog(taskDescription_, stashStore, {
      exclude: this.loadedSkills.map((skill) => skill.name),
    });
    const catalogText = catalogBlock ? `${catalogBlock}\n\n` : "";
    const agentsData = await agentsPromise;
    const delegationIntent = detectInvokeIntent(taskDescription_, []);
    if (delegationIntent) {
      initialContextMessages.push({
        role: "system",
        content:
          "DELEGATION REQUESTED: The user asked to spawn/delegate to sub-agent(s). " +
          "You MUST use `invoke_agent` for the delegated work (use `count` for N same-model agents, or `tasks` for mixed/model-specific agents). " +
          "Do NOT perform the delegated task yourself. After spawning, give a short confirmation and stop.",
      });
    }
    const rosterBlock =
      agentsData.length > 0
        ? `Available sub-agents (invoke_agent): ${agentsData.join(", ")}\n\n`
        : delegationIntent !== null
          ? `No saved sub-agents. To delegate, call invoke_agent with "model" set to the requested model id (e.g. a Gemini, GLM or DeepSeek model) and omit "agent".\n\n`
          : "";
    const taskDescription =
      pastedBlock +
      catalogText +
      skillsBlock +
      rosterBlock +
      "===== USER TASK=======\n" +
      taskDescription_ +
      (answersBlock ? `\n${answersBlock}` : "");

    if (attachments.length > 0) {
      const mediaAttachments = attachments.filter(
        (a) => a.kind === "image" || a.kind === "pdf" || a.kind === "file",
      );
      const imageAttachments = mediaAttachments.filter((a) => a.kind === "image");

      // Normalize attachments for the active provider/model.
      const { providerName: attachmentProvider } = await this.resolveActiveProvider(modelId);
      const attachmentParts: Record<string, unknown>[] = [];
      const attachmentNotes: string[] = [];
      const fileAttachments = mediaAttachments.filter((a) => a.kind === "file");

      // Non-image files (.html, .docx, .md, source, ...) are NEVER attached natively and
      // no read tool call is emitted for them: the orchestrator reads each one itself
      // from the exact path the picker supplied and inlines the text into this turn's
      // context, so the contents are already there at the first decision step.
      const FILE_ATTACHMENT_MAX_CHARS = 200_000;
      const fileContextBlocks: string[] = [];
      for (const a of fileAttachments) {
        if (/^https?:\/\//i.test(a.path)) {
          attachmentNotes.push(`- ${a.name}: skipped (remote URL, not a local file: ${a.path})`);
          continue;
        }
        try {
          const raw = await readFileContent(a.path);
          const elided = raw.length > FILE_ATTACHMENT_MAX_CHARS;
          fileContextBlocks.push(
            `[File: ${a.name}, read by TENSOR]\n` +
              `Path: ${a.path}\n` +
              clipText(raw, FILE_ATTACHMENT_MAX_CHARS) +
              (elided ? `\n...(file truncated at ${FILE_ATTACHMENT_MAX_CHARS} characters)` : ""),
          );
          attachmentNotes.push(
            `- ${a.name}: read by TENSOR (${raw.length} chars, inlined as context)`,
          );
        } catch (e: unknown) {
          attachmentNotes.push(
            `- ${a.name}: could not be read (${errorMessage(e)}); path: ${a.path}`,
          );
        }
      }

      let imageDirectSupported = false;
      let fileDirectSupported = false;
      try {
        const { providerSupportsMedia } = await import("./providers/image-file-handlers");
        imageDirectSupported = providerSupportsMedia(attachmentProvider, "image");
        fileDirectSupported = providerSupportsMedia(attachmentProvider, "file");
      } catch {
        imageDirectSupported = false;
        fileDirectSupported = false;
      }

      const imageAttachmentsToUpload = imageDirectSupported ? imageAttachments : [];
      const ignoredImages = imageDirectSupported ? [] : imageAttachments;
      if (ignoredImages.length > 0) {
        const names = ignoredImages.map((a) => a.name).join(", ");
        yield {
          delta: `- Ignored ${ignoredImages.length} image${ignoredImages.length > 1 ? "s" : ""} (${names}): selected model/provider (${attachmentProvider}/${modelId}) does not support direct image input.\n`,
        };
        for (const a of ignoredImages) {
          attachmentNotes.push(
            `- ${a.name}: ignored (model/provider does not support direct image input)`,
          );
        }
      }

      const nativeAttachments = [
        ...imageAttachmentsToUpload,
        ...mediaAttachments.filter((a) => a.kind === "pdf"),
      ];

      if (imageAttachmentsToUpload.length > 0) {
        yield {
          delta: `+ Uploading ${imageAttachmentsToUpload.length} image${imageAttachmentsToUpload.length > 1 ? "s" : ""} directly to model...\n`,
        };
      }

      if (nativeAttachments.length > 0) {
        const { readFile } = await import("node:fs/promises");
        const { handleMedia, guessMimeTypeFromFilename, DEFAULT_IMAGE_MIME, DEFAULT_FILE_MIME } =
          await import("./providers/image-file-handlers");

        for (const attachment of nativeAttachments) {
          const kind = attachment.kind === "image" ? "image" : "file";
          const directSupported = kind === "image" ? imageDirectSupported : fileDirectSupported;
          if (!directSupported) {
            attachmentNotes.push(
              `- ${attachment.name}: could not be attached (provider ${attachmentProvider} has no native ${kind} support)`,
            );
            if (attachment.kind === "image") {
              yield {
                delta: `- Ignored image ${attachment.name}: model/provider does not support direct image input.\n`,
              };
            }
            continue;
          }

          try {
            const buf = await readFile(attachment.path);
            // PERF: `new Uint8Array(buf)` copies the entire buffer. A Buffer is
            // already a Uint8Array — take a zero-copy view over the same memory
            // instead of holding Buffer + copy + base64 simultaneously.
            const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

            const mimeType =
              guessMimeTypeFromFilename(attachment.name) ??
              (attachment.kind === "image" ? DEFAULT_IMAGE_MIME : DEFAULT_FILE_MIME);

            // Prefer the attached file-plugin registry; fall back to the
            // provider-native handler when no registry is wired in.
            const pluginResponse = await this.processFile({
              file: {
                name: attachment.name,
                mimeType,
                bytes,
              },
              model: modelId,
              provider: attachmentProvider,
            });

            if (pluginResponse?.ok) {
              attachmentParts.push(
                buildAttachmentPart(attachmentProvider, mimeType, pluginResponse.output),
              );
              attachmentNotes.push(
                `- ${attachment.name}: ${pluginResponse.kind} (${mimeType}) ` +
                  `${mimeType.startsWith("text/") ? "inlined as text" : "inlined as base64"}`,
              );
            } else {
              const normalized = handleMedia(
                attachmentProvider,
                {
                  kind: attachment.kind === "image" ? "image" : "file",
                  source: {
                    kind: "bytes",
                    data: bytes,
                    mimeType,
                    filename: attachment.name,
                  },
                  filename: attachment.name,
                  mimeType,
                },
                { model: modelId },
              );
              attachmentParts.push(normalized.part);
              attachmentNotes.push(
                `- ${attachment.name}: ${normalized.kind} (${normalized.mimeType}) ` +
                  `${normalized.inlined ? "inlined as base64" : "referenced by URL"}`,
              );
            }
          } catch (e: unknown) {
            attachmentNotes.push(
              `- ${attachment.name}: could not be attached (${errorMessage(e)})`,
            );
            if (attachment.kind === "image") {
              yield {
                delta: `- Ignored image ${attachment.name}: could not be attached (${errorMessage(e)}).\n`,
              };
            }
          }
        }
      }

      const attachmentContext = [
        fileContextBlocks.join("\n\n"),
        attachmentNotes.length > 0 ? `Attachments:\n${attachmentNotes.join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      // Only the *text* description goes into the replayed context. The heavy
      // base64 parts ride on ctx and are injected into vision-capable calls only.
      if (attachmentContext) {
        initialContextMessages.push({ role: "user", content: attachmentContext } as ChatMessage);
      }
      pendingMediaParts = attachmentParts;
    }

    // Pin both models at once: the decision model and (when different) the
    // execution model resolve their providers independently.
    const pinnedDecisionModel = effectiveDecisionModelId !== modelId;
    await Promise.all([
      this.pinProvider(modelId),
      pinnedDecisionModel ? this.pinProvider(effectiveDecisionModelId) : Promise.resolve(),
    ]);

    try {
      // Non–tool system prompt is resolved by the turn host when needed.
      // REPO_MAP is never snapshotted — always read live.
      // Shared across the tool loop and any continuation rounds.
      const loopState: ToolLoopState = {
        executedReads: new Set(),
        writeCountByFile: new Map(),
        searchBudget: new SearchBudget(),
        heavyMeta: new WeakMap(),
        mutationCount: 0,
        bgSatisfied: new Set(),
      };

      const turnBudget = contextBudget(this.contextWindowTokens);

      const ctx: AgentCtx = {
        taskDescription,
        modelId,
        result: "",
        escalate: false,
        priorMessages,
        contextMessages: initialContextMessages,
        isPlanMode: !!isPlanMode,
        completedActions: [],
        interrupted,
        updateThinkingWord,
        mediaParts: pendingMediaParts,
        lastSynthesis: "",
        plan: [],
        touchedFiles: [],
        userTask: taskDescription_,
        gitDetail: GIT_INTENT.test(taskDescription_),
        // One budget for the prune/condense triggers, the per-request window and
        // the status meter. Derived from the window the selected model reports.
        contextBudgetChars: turnBudget.budgetChars,
        contextCompactAtChars: turnBudget.compactAtChars,
        contextPruneAtChars: turnBudget.pruneAtChars,
        contextPruneKeepChars: turnBudget.pruneKeepChars,
        contextKeepChars: turnBudget.keepChars,
      };

      // One loop: model -> tools -> model, until the model stops calling tools.
      try {
        for await (const chunk of guardDecisionJson(
          this.toolLoop(ctx, loopState, effectiveDecisionModelId, !!isPlanMode),
        )) {
          yield chunk;
        }
      } catch (err: unknown) {
        // A stage that throws must not take the whole TUI turn down. Everything that can
        // stream has already streamed; report the cause and let the prompt re-enable.
        if (ctx.interrupted?.current) return;
        const detail = errorMessage(err);
        this.lastProviderError = detail;
        yield { delta: `\n[Turn stopped: ${detail}]\n` };
      }

      // The conversational branch sets this too, but an agentic turn only has the
      // final synthesis. Without this, headless callers always got answer:"" even
      // though the poem/answer was streamed to the user.
      this.lastAnswer = (ctx.lastSynthesis || ctx.result).trim();

      // End of turn: apply an `ignore` that arrived mid-turn, then keep reminding the
      // user about anything still unanswered. Skipped on the turn that just asked the
      // questions, because the question block is already on screen.
      yield* this.applyPendingIgnore(ctx.contextMessages);
      if (!this.isAnswered && this.questionsTurn !== this.turnId) {
        yield { delta: `\n${this.formatReminder()}` };
      }

      // Learn from this turn in the background. Deliberately not awaited so the
      // user never waits on it; call flushMemory() before the process exits.
      this.scheduleMemoryUpdate(ctx, taskDescription_, effectiveDecisionModelId, priorMessages);

      // PERF: drop the base64 payload as soon as the turn ends so it cannot be
      // retained by any closure the caller still holds.
      ctx.mediaParts = undefined;
      ctx.contextMessages.length = 0;
    } finally {
      this.activeInterrupted = undefined;
      this.turnActive = false;
      this.unpinProvider(modelId);
      if (pinnedDecisionModel) this.unpinProvider(effectiveDecisionModelId);
    }
  }

  // -------------------------------------------------------------------------
  // ask_user_question: the agent creates / populates `questions`, or drops them.
  //
  // Returns stop=true when the loop must end (questions are now waiting on the
  // user, or the ask was refused because some are already pending).
  // -------------------------------------------------------------------------
  private async *runAskTool(
    ctx: AgentCtx,
    step: number,
    ask: AskDecision,
  ): AsyncGenerator<{ delta: string }, { stop: boolean }, void> {
    const label = ask.ignore ? "ignore" : ask.questions.map((q) => q.question).join(" | ");
    const call = this.recordToolCall(step, { tool: "ask_user_question", cmd: label });
    if (this.headless) {
      this.settleToolCall(call, "refused", "no user available (headless run)");
      ctx.contextMessages.push({
        role: "user",
        content: `[System] QUESTIONS: this is a non-interactive run and nobody can answer. Proceed with the safest reasonable interpretation, state the assumption in your final answer, and do not ask again.`,
      });
      return { stop: false };
    }

    // The agent dropping its own pending questions (e.g. the user answered in plain words).
    if (ask.ignore) {
      const had = this.resetQuestions(ctx.contextMessages);
      this.settleToolCall(call, "ok", had ? "pending questions dropped" : "nothing to drop");
      if (had) {
        yield { delta: "- Dropped the pending questions and everything asked so far.\n\n" };
      }
      ctx.contextMessages.push({
        role: "user",
        content: `[System] QUESTIONS: all questions were dropped. Continue the task without them and do not ask them again.`,
      });
      return { stop: false };
    }

    if (ask.questions.length === 0) {
      this.settleToolCall(call, "skipped", "no questions given");
      ctx.contextMessages.push({
        role: "user",
        content: `[System] QUESTIONS: "ask_user_question" needs at least one question (or "ignore": true). Retry or return {"tool": null}.`,
      });
      return { stop: false };
    }

    // Never stack questions on top of unanswered ones.
    if (!this.isAnswered) {
      this.settleToolCall(call, "refused", "questions already pending");
      ctx.contextMessages.push({
        role: "user",
        content: `[System] QUESTIONS: ${this.unansweredQuestions().length} question(s) are still unanswered. Do not ask more; wait for the user.`,
      });
      return { stop: true };
    }

    if (this.askCount >= MAX_ASKS_PER_TASK) {
      this.settleToolCall(call, "refused", "ask budget spent");
      ctx.contextMessages.push({
        role: "user",
        content:
          `[System] QUESTIONS: the question budget for this task (${MAX_ASKS_PER_TASK}) is spent. ` +
          `Proceed with the safest reasonable interpretation and state the assumption, or return {"tool": null}.`,
      });
      return { stop: false };
    }

    // Skip anything already asked (and answered) since the last reset.
    const known = new Set(this.asked.map(memNorm));
    const fresh = ask.questions.filter((q) => !known.has(memNorm(q.question)));
    if (fresh.length === 0) {
      this.settleToolCall(call, "skipped", "already asked");
      ctx.contextMessages.push({
        role: "user",
        content: `[System] QUESTIONS: those were already asked and answered (see USER ANSWERS in the task). Use the existing answers.`,
      });
      return { stop: false };
    }

    this.askCount++;
    this.setQuestions(fresh.map((q) => ({ question: q.question, options: q.options, answer: "" })));
    for (const q of fresh) this.asked.push(q.question);
    this.questionsTurn = this.turnId;
    this.settleToolCall(call, "ok", `${fresh.length} question(s) asked`);

    ctx.updateThinkingWord?.("toolLeveraging");
    yield {
      delta: `${ask.reasoning ? `${ask.reasoning}\n\n` : ""}${this.emitTool(
        call,
        `${fresh.length} question${fresh.length === 1 ? "" : "s"}`,
        "Waiting for your answer",
      )}`,
    };
    ctx.contextMessages.push({
      role: "user",
      content:
        `[QUESTIONS ASKED]\n` +
        fresh.map((q, i) => `${i + 1}. ${q.question}`).join("\n") +
        `\nThe user has been shown these. Stop and wait for their answers.`,
    });
    return { stop: true };
  }

  // -------------------------------------------------------------------------
  // Background process tools (bg_start / bg_list / bg_logs / bg_kill)
  //
  // Handled here, outside the generic file/shell machinery, because they have
  // no targetFile, no content generation and no read/write bookkeeping. The
  // tool loop parses them with parseBgDecision() BEFORE nextStepSchema, so the
  // shared schema does not need to know about them.
  //
  // Returns ok=true when the action did what was asked (so the prompt-intent
  // tracker can mark it satisfied) and stop=true when the loop must end.
  // -------------------------------------------------------------------------
  private async *runBgTool(
    ctx: AgentCtx,
    state: ToolLoopState,
    step: number,
    bg: BgDecision,
    isRepeat: (signature: string) => boolean,
  ): AsyncGenerator<{ delta: string }, { ok: boolean; stop: boolean }, void> {
    const call = this.recordToolCall(step, { tool: bg.tool, cmd: bg.cmd ?? bg.target });
    const notOk = { ok: false, stop: false };

    // Same permission engine as the main loop: plan mode, unanswered questions,
    // shell risk tiers and headless approval all live in one place.
    const auth = await this.authorize({
      tool: bg.tool,
      cmd: bg.cmd ?? null,
      targetFile: bg.target ?? null,
      session: {
        planMode: ctx.isPlanMode,
        questionsPending: !this.isAnswered,
        headless: this.headless,
        autoApprove: this.autoApprove,
        noWeb: this.noWeb,
      },
    });

    if (auth.action === "deny") {
      this.settleToolCall(call, "refused", auth.settleNote ?? auth.reason);
      if (auth.userMessage) yield { delta: auth.userMessage };
      if (auth.contextMessage) {
        ctx.contextMessages.push({ role: "user", content: auth.contextMessage });
      }
      return { ok: false, stop: auth.stop };
    }

    if (auth.approvalNote) {
      ctx.contextMessages.push({ role: "user", content: auth.approvalNote });
    }

    if (isRepeat(JSON.stringify({ tool: bg.tool, cmd: bg.cmd, target: bg.target }))) {
      this.settleToolCall(call, "skipped", "same call issued repeatedly");
      ctx.contextMessages.push({
        role: "user",
        content: `[System] Same tool call issued twice in a row. Stopping tool loop.`,
      });
      return { ok: false, stop: true };
    }

    if (bg.tool === "bg_start" && !bg.cmd) {
      this.settleToolCall(call, "skipped", "bg_start without cmd");
      ctx.contextMessages.push({
        role: "user",
        content: `[System] "bg_start" requires "cmd". Retry with a non-empty cmd or return {"tool": null}.`,
      });
      return notOk;
    }

    ctx.updateThinkingWord?.("toolLeveraging");
    yield {
      delta: `${bg.reasoning ? `${bg.reasoning}\n` : ""}╷\n└─ ${bg.tool}(${bg.cmd ?? bg.target ?? ""})\n\n`,
    };

    let toolOutput = "";
    let ok = true;
    try {
      switch (bg.tool) {
        case "bg_start": {
          const r = await this.procs.start({
            cmd: bg.cmd as string,
            label: bg.target,
            cwd: this.localDir,
          });
          toolOutput = r.kind === "crashed" ? `Failed: ${r.report}` : r.report;
          ok = r.kind !== "crashed";
          if (r.kind === "started") {
            ctx.completedActions.push(
              `Started background process ${r.id}: ${(bg.cmd as string).slice(0, 120)}`,
            );
          }
          break;
        }
        case "bg_list": {
          toolOutput = this.procs.formatList();
          break;
        }
        case "bg_logs": {
          toolOutput = this.procs.logs(bg.target, 60);
          ok = !toolOutput.startsWith("Failed");
          break;
        }
        case "bg_kill": {
          toolOutput = await this.procs.kill(bg.target);
          ok = !toolOutput.startsWith("Failed");
          if (toolOutput.startsWith("Killed")) {
            ctx.completedActions.push(
              `Stopped background process: ${bg.target || toolOutput.slice(0, 80)}`,
            );
          }
          break;
        }
      }
    } catch (e: unknown) {
      toolOutput = `Failed: ${errorMessage(e)}`;
      ok = false;
      yield { delta: `- Failed ${bg.tool}: ${errorMessage(e)}\n\n` };
    }
    // Starting or stopping a background process can change workspace files
    // (installers, generators, servers writing caches). Invalidate the gate's
    // cached check results; `bg_list`/`bg_logs` are read-only.
    if (ok && (bg.tool === "bg_start" || bg.tool === "bg_kill")) state.mutationCount++;
    yield {
      delta: `${bg.reasoning ? `${bg.reasoning}\n\n` : ""}${this.emitTool(call, bg.cmd ?? bg.target ?? "")}`,
    };
    this.settleToolCall(call, ok ? "ok" : "failed", toolOutput.slice(0, 200));
    yield {
      delta: this.emitTool(
        call,
        bg.cmd ?? bg.target ?? "",
        toolOutput.split("\n")[0]?.slice(0, 200),
      ),
    };
    const outMsg: ChatMessage = {
      role: "user",
      content: `[Tool Output — ${bg.tool}: ${bg.cmd ?? bg.target ?? ""}]:\n${toolOutput}`,
    };
    ctx.contextMessages.push(outMsg);
    if (bg.tool === "bg_logs" && toolOutput.length > 1_500) {
      // Same elision treatment as big shell output.
      state.heavyMeta.set(outMsg, {
        kind: "shell",
        file: "",
        label: `bg_logs: ${bg.target ?? ""}`,
        chars: toolOutput.length,
        elided: false,
      });
    }

    return { ok, stop: false };
  }

  // -------------------------------------------------------------------------
  // Tool loop
  // -------------------------------------------------------------------------
  private async *toolLoop(
    ctx: AgentCtx,
    state: ToolLoopState,
    decisionModelId: string,
    isPlanMode: boolean,
  ): AsyncGenerator<{ delta: string }, void, void> {
    const host = this.loopHost();
    // Auto-detect and install missing LSP servers for this repo in background.
    void ensureWorkspaceLspServers(this.localDir).catch(() => {});
    // Providers with a `tools` array use native calling; ACP subscription
    // backends are text-only and use the compact text protocol instead.
    let native = false;
    try {
      const { providerName } = await this.resolveActiveProvider(decisionModelId);
      native = this.nativeToolSupport(providerName, decisionModelId);
    } catch {}
    yield* runToolLoop(host, ctx, state, decisionModelId, isPlanMode, native);
  }

  /**
   * Explicit adapter from the orchestrator to the loop's port. Keeps the loop
   * free of orchestrator internals (and of React/TUI imports) while preserving
   * the current private method surface.
   */
  private loopHost(): LoopHost {
    const self = this;
    return {
      get localDir() {
        return self.localDir;
      },
      get maxSteps() {
        return self.maxSteps;
      },
      get headless() {
        return self.headless;
      },
      get autoApprove() {
        return self.autoApprove;
      },
      get noWeb() {
        return self.noWeb;
      },
      get lastProviderError() {
        return self.lastProviderError;
      },
      get isAnswered() {
        return self.isAnswered;
      },
      get subagents() {
        return self.subagents;
      },
      get procs() {
        return self.procs;
      },
      loadSkill: (name) => self.loadSkill(name),
      noteContextTokens: (messages) => self.noteTranscriptTokens(estimateMessagesTokens(messages)),
      notePromptDrift: (step, drift) => self.notePromptDrift(step, drift),
      noteStepUsage: (step, usage) => self.noteStepUsage(step, usage),
      isPlanMode: () => self.planMode,
      takeSteering: () => self.takeSteering(),
      buildNativePrompt: (g, planMode) => self.buildNativePrompt(g, planMode),
      memoryMessages: () => self.memoryMessages(),
      applyPendingIgnore: (m) => self.applyPendingIgnore(m),
      drainConnectionNotices: () => self.drainConnectionNotices(),
      routedChat: (m, msgs, t, max, opts) => self.routedChat(m, msgs, t, max, opts),
      routedChatStream: (m, msgs, t, max, opts) => self.routedChatStream(m, msgs, t, max, opts),
      routedChatWithTools: (m, msgs, tools, opts) => self.routedChatWithTools(m, msgs, tools, opts),
      markRepoMapDirty: () => self.markRepoMapDirty(),
      consumeCompactionRequest: () => self.consumeCompactionRequest(),
      captureSnapshot: (filePath, displayPath) => takeFileSnapshot(filePath, displayPath),
      recordMutationDiff: (id, snap) => {
        try {
          if (!snap || typeof snap !== "object" || !("filePath" in snap)) return;
          const fileSnapshot = snap as FileSnapshot;
          self.undoHistory.record(fileSnapshot);
          const diff = diffFileSince(fileSnapshot);
          self.recordToolDiff(id, diff ? [diff] : []);
        } catch {}
      },
      captureShellSnapshot: (command) => takeShellSnapshot(command, self.localDir),
      recordShellDiff: (id, snap) => {
        try {
          if (!snap || typeof snap !== "object" || !("files" in snap)) return [];
          const shellSnap = snap as ShellSnapshot;
          const diffs = diffShellSince(shellSnap);
          if (diffs.length === 0) return [];
          const changed = new Set(diffs.map((diff) => diff.path));
          for (const file of shellSnap.files) {
            if (changed.has(file.path)) self.undoHistory.record(file);
          }
          self.recordToolDiff(id, diffs);
          return diffs;
        } catch {
          return [];
        }
      },
      recordToolCall: (s, d) => self.recordToolCall(s, d),
      settleToolCall: (r, st, n) => self.settleToolCall(r, st, n),
      emitTool: (r, a, s) => self.emitTool(r, a, s),
      authorize: (r) => self.authorize(r),
      runAskTool: (c, st, a) =>
        self.runAskTool(c, st, a as Parameters<HarnessOrchestrator["runAskTool"]>[2]),
      runInvokeTool: (c, st, i, m, r) => self.runInvokeTool(c, st, i, m, r),
      runBgTool: (c, s, st, b, r) => self.runBgTool(c, s, st, b, r),
      registerToolSchemas: (names) => self.registerToolSchemas(names),
      listOpenSessions: () => self.listOpenSessionsForAgent?.() ?? [],
      handoffToSession: (targetSessionId, task, reason, isolated) =>
        self.handoffTaskToSession?.(targetSessionId, task, reason, isolated) ?? {
          ok: false,
          error: "Cross-session handoff is not available.",
        },
      readSessionMessages: (sessionId, opts) =>
        self.readSessionMessagesForAgent?.(sessionId, opts) ??
        Promise.resolve({ ok: false, error: "Session message reading is not available." }),
    };
  }
  async getAgentShallowResponse(
    prompt: string,
    messages: ChatMessage[],
    modelId: string,
  ): Promise<string> {
    return this.gateway.getAgentShallowResponse(prompt, messages, modelId);
  }

  async *getAgentResponse(
    prompt: string,
    messages: ChatMessage[],
    modelId: string,
  ): AsyncGenerator<{ delta: string }, string, void> {
    return yield* this.gateway.getAgentResponse(prompt, messages, modelId);
  }

  // --- Routing Helpers ---

  private async routedChat(
    modelId: string,
    messages: ChatMessage[],
    temperature: number,
    maxTokens: number,
    opts?: {
      captureThinking?: boolean;
      thinkingBudget?: number;
      reasoningEffort?: Effort;
      /** Keep one ACP chat for the agent loop instead of a session per call. */
      reuseAcpSession?: boolean;
    },
  ): Promise<{ content: string; thinking?: ThinkingBlock[]; usage?: ModelUsage }> {
    return this.gateway.routedChat(modelId, messages, temperature, maxTokens, opts);
  }

  private async *routedChatStream(
    modelId: string,
    messages: ChatMessage[],
    temperature: number,
    maxTokens: number,
    opts?: {
      captureThinking?: boolean;
      thinkingBudget?: number;
      reasoningEffort?: Effort;
      reuseAcpSession?: boolean;
    },
  ): AsyncGenerator<
    { delta: string },
    { content: string; thinking?: ThinkingBlock[]; usage?: ModelUsage },
    void
  > {
    return yield* this.gateway.routedChatStream(modelId, messages, temperature, maxTokens, opts);
  }

  private nativeToolSupport(providerName: string, modelId: string): boolean {
    return this.router.nativeToolSupport(providerName, modelId);
  }

  private async routedChatWithTools(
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
  }> {
    return this.gateway.routedChatWithTools(modelId, messages, tools, opts);
  }

  /**
   * Headless preflight: whether a linked provider key serves this model, or the call runs on a
   * signed-in Tensor plan (`hasKey: false` in the plan case, as Tensor needs no provider key).
   */
  public providerFor = async (
    modelId: string,
  ): Promise<{ providerName: string; hasKey: boolean }> => this.router.providerFor(modelId);

  private async resolveActiveProvider(
    modelId: string,
    providerOverride?: string,
  ): Promise<{ providerName: string; apiKey: string }> {
    return this.router.resolve(modelId, providerOverride);
  }

  public invalidateProviderCache(): void {
    this.router.invalidate();
  }

  private async pinProvider(modelId: string): Promise<void> {
    return this.router.pin(modelId);
  }

  private unpinProvider(modelId: string): void {
    this.router.unpin(modelId);
  }
}

/** Create an independent agent session. */
export const createOrchestrator = (options?: OrchestratorOptions): HarnessOrchestrator =>
  new HarnessOrchestrator(options);

/**
 * Legacy process-wide session. The TUI still imports this name; new code should
 * create a session per tab with `createOrchestrator()` or `orchestrators.create()`.
 */
export const orchestrator = new HarnessOrchestrator();

/** Live sessions, keyed by id, for callers that manage more than one. */
export const orchestrators = new SessionRegistry<HarnessOrchestrator>(
  () => new HarnessOrchestrator(),
);
// Do NOT await the workspace scan here: importing the orchestrator must not
// block the TUI's first paint. The TUI starts init after render, and runAgent /
// createBasecodeMdFile await ensureInitialized() before touching REPO_MAP.

// Wire the file plugin registry into the orchestrator so dropped files
// (images, PDFs, text, binary) are normalized through the plugin pipeline.
// attachToOrchestrator() calls orchestrator.registerFileHandler(), which the
// class exposes above; the returned handler is also usable directly.
await registerProviderFilePlugins(getDefaultRegistry());
attachToOrchestrator(orchestrator);
