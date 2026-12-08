import os from "node:os";
import path from "node:path";
import {
  createContext,
  type Dispatch,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { contextPercent as budgetPercent, contextBudget } from "../agent/context/budget";
import type { Effort } from "../agent/effort";
import { finishBillingTurn, reserveBillingTurn } from "../auth/billing";
import { evaluateTensorPlanModelAccess, getTensorPlanAccess } from "../auth/tensor-plan-access";
import type { MessageType } from "../components/Message";
import { findUndoBoundary } from "../components/Message/undo-boundary";
import { getModelContextWindow } from "../components/utils";
import { usesTensorPlan } from "../server/inference";
import { type ChatMessage, fetchSupportedModels, type Model } from "../server/Models";
import { iterateUntilCancelled } from "../tools/cancellation";
import { readSavedEffort, saveEffort } from "../tools/effort-store";
import { buildSummaryMessage, isCondensedSummary, planCondense } from "../tools/harness-condense";
import {
  applyCompactionToTranscript,
  DEFAULT_COMPACTION_KEEP_RECENT_VISIBLE,
  markMessagesExcludedBeforeCompaction,
} from "./compaction";
import { readFromFile } from "../tools/fileHandler";
import { formatReportForUser } from "../tools/harness-invoke";
import {
  createOrchestrator,
  estimateMessagesTokens,
  orchestrator,
  type HarnessOrchestrator,
} from "../tools/harness-orchestrator";
import { updatePathData } from "../tools/harness-utils";
import { readSavedMode, saveMode } from "../tools/mode-store";
import { readSavedModelId, saveModelId } from "../tools/model-store";
import {
  activeProviderNames,
  fetchAllProviderModels,
  orderProvidersForRouting,
} from "../tools/providers";
import type { TokenSnapshot } from "../tools/token-snapshot";
import { recordTokenUsage } from "../tools/token-usage";
import { settleRunningMarkers, stripToolCallProse, stripToolMarkers } from "../tools/toolMarkers";
import { useToast } from "./ToastProvider";
import { usePermission } from "./PermissionProvider";
import { getSessionFanoutApi } from "./session-fanout";
import { setAcpPermissionHandler } from "../tools/providers/acp/backend";
import { setAntigravityAcpPermissionHandler } from "../tools/providers/antigravity/acp";
/** Shape returned by orchestrator.getEstimatedTokens(). All values are estimates (chars / 3.5). */
export type TokenStats = ReturnType<typeof orchestrator.getEstimatedTokens>;

/** Tokens attributable to the current (or most recently finished) turn. */
export type TurnTokenStats = {
  input: number;
  output: number;
  total: number;
  requests: number;
  /** Output-generation throughput, tokens/sec, measured over active generation time. */
  tokPerSec: number;
  /** Cached input tokens (if provider reports them). */
  cachedInput: number;
  /** True when this turn used provider-reported usage (not only estimates). */
  hasProviderUsage: boolean;
};

type TurnTokenBaseline = Pick<TurnTokenStats, "input" | "output" | "requests" | "cachedInput">;

const ACP_PROVIDER_LABELS: Record<string, string> = {
  CODEX: "Codex ACP",
  CLAUDE_CODE: "Claude Code ACP",
  OPENCODE: "OpenCode ACP",
  ANTIGRAVITY: "Antigravity ACP",
  HERMES: "Hermes ACP",
};

function acpProviderLabel(provider?: string | null): string | null {
  const key = (provider ?? "").trim().toUpperCase();
  return ACP_PROVIDER_LABELS[key] ?? null;
}

function modelCapabilityScore(model: Model | null | undefined): number {
  if (!model) return -1;
  const id = `${model.id ?? ""} ${model.name ?? ""}`.toLowerCase();
  let score = 0;

  // Explicit capability hints (higher = more capable). Keep easy to tune.
  const ranked: Array<[RegExp, number]> = [
    [/\biceman\b/, 5000],
    [/\bopus\b/, 4500],
    [/\bgpt-5\b/, 4200],
    [/\bo3\b/, 4000],
    [/\bo1\b/, 3800],
    [/\bsonnet\b/, 3400],
    [/\bgemini[- ]2\.5[- ]pro\b|\b2\.5[- ]pro\b/, 3300],
    [/\bpro\b/, 3000],
    [/\bdeepseek[- ]r1\b|\br1\b/, 2900],
    [/\bdeepseek\b/, 2600],
    [/\bglm[- ]5\b/, 2500],
    [/\bqwen\b/, 2200],
    [/\bflash\b/, 1800],
    [/\bmini\b|\blite\b|\bsmall\b/, 1000],
  ];
  for (const [re, points] of ranked) {
    if (re.test(id)) {
      score = Math.max(score, points);
      break;
    }
  }

  const ctx = typeof model.context_window === "number" && Number.isFinite(model.context_window)
    ? model.context_window
    : getModelContextWindow(model);
  // Context window is a secondary signal (small weight).
  score += Math.max(0, Math.floor((ctx > 0 ? ctx : 0) / 1000));

  // Small ACP/provider preference when names are otherwise similar.
  const provider = (model.provider ?? "").toUpperCase();
  if (provider === "OPENCODE") score += 20;
  if (provider === "CODEX") score += 15;
  if (provider === "CLAUDE_CODE") score += 15;

  return score;
}

const EMPTY_TURN_TOKENS: TurnTokenStats = {
  input: 0,
  output: 0,
  total: 0,
  requests: 0,
  tokPerSec: 0,
  cachedInput: 0,
  hasProviderUsage: false,
};

function turnBaseline(): TurnTokenBaseline {
  const stats = orchestrator.getEstimatedTokens();
  return {
    input: stats.sessionInput,
    output: stats.sessionOutput,
    requests: stats.requests,
    cachedInput: stats.sessionCachedInput ?? 0,
  };
}

function turnTokensSince(base: TurnTokenBaseline): TurnTokenStats {
  const stats = orchestrator.getEstimatedTokens();
  // Session counters only grow, but clamp so a mid-turn reset cannot produce negatives.
  const input = Math.max(0, stats.sessionInput - base.input);
  const output = Math.max(0, stats.sessionOutput - base.output);
  return {
    input,
    output,
    total: input + output,
    requests: Math.max(0, stats.requests - base.requests),
    tokPerSec: 0,
    cachedInput: Math.max(0, (stats.sessionCachedInput ?? 0) - (base.cachedInput ?? 0)),
    hasProviderUsage: Boolean((stats as any).hasProviderUsage),
  };
}

function sameTurnTokens(a: TurnTokenStats, b: TurnTokenStats): boolean {
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.total === b.total &&
    a.requests === b.requests &&
    a.tokPerSec === b.tokPerSec &&
    a.cachedInput === b.cachedInput &&
    a.hasProviderUsage === b.hasProviderUsage
  );
}

export type UndoCommandResult = {
  ok: boolean;
  /** Short, user-facing summary for the toast. */
  message: string;
  /** The removed user prompt, so the composer can put it back. */
  prompt?: string;
};

type UndoRedoEntry = {
  messages: MessageType[];
  /** Whether the orchestrator also has a file group to redo. */
  filesUndone: boolean;
};

export type ModelContextValue = {
  models: Model[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  activeModel: Model | null;
  setActiveModel: Dispatch<SetStateAction<Model | null>>;
  sessionMessages: MessageType[];
  setSessionMessages: React.Dispatch<React.SetStateAction<MessageType[]>>;
  respLoading: boolean;
  setRespLoading: (state: boolean) => void;
  /** Corrections typed while the agent is working, waiting for its next step. */
  steering: readonly string[];
  /** Queue a correction for the running turn instead of starting a new one. */
  steer: (text: string) => void;
  interruptedStatusRef: React.RefObject<boolean>;
  /** Stop the running turn now: abort the stream and settle the UI immediately. */
  cancelTurn: () => void;
  workTime: number;
  setWorkTimer: (n: number) => void;
  /** Input/output/total tokens spent by the current or most recent turn. */
  turnTokens: TurnTokenStats;
  isPlanMode: boolean;
  setIsPlanMode: (state: boolean) => void;
  /** Provider reasoning effort for the session (see `/effort`). */
  effort: Effort;
  setEffort: (effort: Effort) => void;
  retryMessage: (botMessageId: number) => void;
  /** Remove the last user message, its responses, and the files it changed. */
  undoLastTurn: () => UndoCommandResult;
  /** Restore the message and file changes removed by the last undo. */
  redoLastTurn: () => UndoCommandResult;
  /** Drop undo/redo state when the transcript is cleared or swapped. */
  clearUndoHistory: () => void;
  /** Manually compact context for the active session. */
  requestCompaction: () => { ok: boolean; message: string; status: "applied" | "noop" | "queued" | "cancelled" | "error" | "unavailable" };
  /** Total characters across all non-error messages in the chat. */
  sessionCharCount: number;
  /** Raw counters from the orchestrator (context, baseline, sessionInput, sessionOutput, requests). */
  tokenStats: TokenStats;
  /** Snapshot the live token counters so they can be saved with the session. */
  captureTokenSnapshot: () => TokenSnapshot;
  /** Restore a saved session's counters; null resets them to zero. */
  restoreTokenSnapshot: (snapshot: TokenSnapshot | null) => void;
  /** Persist/restore inline tool diffs so edit/write previews survive restart. */
  captureToolDiffs: () => Record<string, import("../components/DiffView").FileDiff[]>;
  restoreToolDiffs: (diffs?: Record<string, import("../components/DiffView").FileDiff[]> | null) => void;
  captureCompactionMeta: () => { at: number; summaryMessageId?: number; keptRecentVisible?: number } | null;
  restoreCompactionMeta: (meta?: { at: number; summaryMessageId?: number; keptRecentVisible?: number } | null) => void;
  /**
   * Estimated context-window usage: the larger of the fixed prompt + chat
   * history and the biggest request actually sent this session (input + output).
   * Measured against the real request payload, OpenCode-style, rather than
   * accumulated across steps.
   */
  contextUsed: number;
  /** Working context budget for the active model, in tokens. Null if no model is selected. */
  contextLimit: number | null;
  /** contextUsed as a % of the working budget. Null if the limit is unknown. */
  contextPercent: number | null;
  /** Multi-session runtime controls. */
  ensureSessionRuntime: (id: string) => void;
  activateSessionRuntime: (id: string) => void;
  adoptActiveRuntime: (id: string, messages?: MessageType[]) => void;
  deleteSessionRuntime: (id: string) => void;
  setSessionDesiredModelId: (id: string, modelId: string | null) => void;
  getSessionRuntime: (id: string) => { respLoading: boolean; messages: MessageType[] } | undefined;
  runningSessionIds: readonly string[];
  /** Sessions currently executing a task handed off from another session. */
  handoffRunningSessionIds: readonly string[];
  activeSessionRuntimeId: string | null;
  setSessionMeta: (id: string, meta: { title: string }) => void;
  registerBackgroundPersist: (fn: ((id: string, messages: MessageType[]) => void) | null) => void;
};

const ModelContext = createContext<ModelContextValue | null>(null);
export const useModels = () => useContext(ModelContext);

const MODELS_RETRY_DELAY_MS = 5000;

/** How often the orchestrator counters are re-read while a turn is running. */
const TOKEN_REFRESH_MS = 400;
/** How often accumulated token usage is persisted to `.tensor/<repo>/tokens.json`. */
const TOKEN_USAGE_FLUSH_MS = 5_000;

function sameStats(a: TokenStats, b: TokenStats): boolean {
  return (
    a.context === b.context &&
    a.lastCall === b.lastCall &&
    a.peakContext === b.peakContext &&
    a.transcriptContext === b.transcriptContext &&
    a.baseline === b.baseline &&
    a.sessionInput === b.sessionInput &&
    a.sessionOutput === b.sessionOutput &&
    a.requests === b.requests
  );
}

type PendingTurn = {
  userPrompt: string;
  attachments: NonNullable<MessageType["attachments"]>;
  botMessageId: number;
  priorMessages: ChatMessage[];
  /** Stable per user message; a retry reuses it so /undo reverts every attempt. */
  undoKey: number;
};

export type HandoffTask = {
  id: string;
  fromSessionId: string;
  fromTitle: string;
  fromModel: string | null;
  task: string;
  reason?: string;
  isolated?: boolean;
  createdAt: number;
};

type UiRuntime = {
  id: string;
  orchestrator: HarnessOrchestrator;
  messages: MessageType[];
  respLoading: boolean;
  isPlanMode: boolean;
  model: Model | null;
  /** Stored model id to resolve once models load. */
  desiredModelId: string | null;
  tokenStats: TokenStats;
  turnTokens: TurnTokenStats;
  steering: readonly string[];
  workTimer: number;
  turnSeq: number;
  isGenerating: boolean;
  interrupted: boolean;
  prevInterrupted: boolean;
  turnStarted: number;
  lastTurn: PendingTurn | null;
  redo: UndoRedoEntry[];
  suppressNextAutoTurn: boolean;
  turnKey: number;
  userTurnKeys: WeakMap<MessageType, number>;
  recordedTokens: { input: number; output: number; requests: number };
  turnBaseline: TurnTokenBaseline;
  /** Accumulated ms where output tokens were actively increasing (for tok/s). */
  turnGenerationMs: number;
  /** Last observed turn output tokens, for generation-window detection. */
  lastTurnOutputTokens: number;
  /** performance.now() of last tok/s sample. */
  lastTokSampleAt: number;
  noticeSeq: number;
  handoffQueue: HandoffTask[];
  activeHandoff: HandoffTask | null;
  /** Isolated bubble handoffs running for this session (no main transcript pollution). */
  activeBubbleHandoffs: number;
  /** Hidden bubble runtime: not a real user session tab. */
  isBubble?: boolean;
  bubbleTargetSessionId?: string;
};

const makeRuntime = (
  id: string,
  orchestratorInstance?: HarnessOrchestrator,
  model: Model | null = null,
): UiRuntime => {
  const rtOrchestrator = orchestratorInstance ?? createOrchestrator();
  return {
    id,
    orchestrator: rtOrchestrator,
    messages: [],
    respLoading: false,
    isPlanMode: readSavedMode() === "plan",
    model,
    desiredModelId: model?.id ?? null,
    tokenStats: rtOrchestrator.getEstimatedTokens(),
    turnTokens: EMPTY_TURN_TOKENS,
    steering: [],
    workTimer: 0,
    turnSeq: 0,
    isGenerating: false,
    interrupted: false,
    prevInterrupted: false,
    turnStarted: 0,
    lastTurn: null,
    redo: [],
    suppressNextAutoTurn: false,
    turnKey: 0,
    userTurnKeys: new WeakMap(),
    recordedTokens: { input: 0, output: 0, requests: 0 },
    turnBaseline: { input: 0, output: 0, requests: 0, cachedInput: 0 },
    turnGenerationMs: 0,
    lastTurnOutputTokens: 0,
    lastTokSampleAt: 0,
    noticeSeq: 0,
    handoffQueue: [],
    activeHandoff: null,
    activeBubbleHandoffs: 0,
  };
};

export const ModelProvider = ({ children }: { children: React.ReactNode }) => {
  const [models, setModels] = useState<Model[]>([]);
  const [activeModel, _setActiveModel] = useState<Model | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sessionMessages, _setSessionMessages] = useState<MessageType[]>([]);
  const setSessionMessages: React.Dispatch<React.SetStateAction<MessageType[]>> = useCallback(
    (updater) => {
      _setSessionMessages((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        const rtId = activeRuntimeIdRef.current;
        if (rtId) {
          const rt = runtimesRef.current.get(rtId);
          if (rt) rt.messages = next;
        }
        return next;
      });
    },
    [],
  );
  const [_isPlanMode, _setIsPlanMode] = useState<boolean>(() => readSavedMode() === "plan");
  // Mirror the mode into the orchestrator so a turn that is already processing
  // sees a Tab toggle on its next tool step, not only on the next turn. The
  // choice is saved so the next launch starts in the same mode.
  // ---------------------------------------------------------------------------
  // Multi-session runtimes. Each tab/session gets its own orchestrator and
  // transcript state. React state above is the active runtime mirror; background
  // runtimes keep running and update their own runtime object.
  // ---------------------------------------------------------------------------
  const runtimesRef = useRef<Map<string, UiRuntime>>(new Map());
  const [activeSessionRuntimeId, setActiveSessionRuntimeId] = useState<string | null>(null);
  const activeRuntimeIdRef = useRef<string | null>(null);
  activeRuntimeIdRef.current = activeSessionRuntimeId;
  const [runningSessionIds, setRunningSessionIds] = useState<string[]>([]);
  const [handoffRunningSessionIds, setHandoffRunningSessionIds] = useState<string[]>([]);

  // Model is per-session: the active runtime owns it. Setting it updates the
  // active runtime and its orchestrator context window.
  const setActiveModel = useCallback(
    (value: React.SetStateAction<Model | null>) => {
      _setActiveModel((prev) => {
        const next =
          typeof value === "function" ? (value as (p: Model | null) => Model | null)(prev) : value;
        const rtId = activeRuntimeIdRef.current;
        if (rtId) {
          const rt = runtimesRef.current.get(rtId);
          if (rt) {
            rt.model = next;
            rt.desiredModelId = next?.id ?? null;
            rt.orchestrator.setContextWindow(next ? getModelContextWindow(next) : null);
          }
        }
        if (next?.id) saveModelId(next.id);
        return next;
      });
    },
    [],
  );

  const sessionMetaRef = useRef<Map<string, { title: string }>>(new Map());
  const backgroundPersistRef = useRef<((id: string, messages: MessageType[]) => void) | null>(null);
  const drainHandoffQueueRef = useRef<(runtimeId: string) => void>(() => {});
  const applyCompactionMarkerToTranscriptRef = useRef<(runtimeId: string) => void>(() => {});
  const listSessionRosterRef = useRef<
    (requestingSessionId: string) => Array<{
      id: string;
      title: string;
      model: string | null;
      isGenerating: boolean;
      queuedHandoffs: number;
      isActive: boolean;
    }>
  >(() => []);
  const handoffTaskToSessionRef = useRef<
    (
      sourceSessionId: string,
      targetSessionId: string,
      task: string,
      reason?: string,
      isolated?: boolean,
    ) => { ok: true; queued: boolean; targetTitle: string } | { ok: false; error: string }
  >(() => ({ ok: false, error: "Handoff not initialized." }));
  const handoffBubbleStoreRef = useRef<
    Map<string, { targetSessionId: string; targetTitle: string; summary: string; messages: MessageType[] }>
  >(new Map());
  const readSessionMessagesRef = useRef<
    (
      sessionId: string,
      opts?: { limit?: number; handoffId?: string },
    ) => Promise<{ ok: true; title: string; messages: string } | { ok: false; error: string }>
  >(async () => ({ ok: false, error: "Session message reading is not available." }));

  const syncRunningSessionIds = useCallback(() => {
    const ids = [...runtimesRef.current.values()]
      .filter((r) => !r.isBubble && (r.isGenerating || r.activeBubbleHandoffs > 0))
      .map((r) => r.id);
    setRunningSessionIds((prev) =>
      prev.length === ids.length && prev.every((id, i) => id === ids[i]) ? prev : ids,
    );
    const handoffIds = [...runtimesRef.current.values()]
      .filter(
        (r) => !r.isBubble && ((r.isGenerating && r.activeHandoff !== null) || r.activeBubbleHandoffs > 0),
      )
      .map((r) => r.id);
    setHandoffRunningSessionIds((prev) =>
      prev.length === handoffIds.length && prev.every((id, i) => id === handoffIds[i]) ? prev : handoffIds,
    );
  }, []);

  const getRuntime = useCallback((id: string) => runtimesRef.current.get(id), []);

  const activeOrchestrator = useCallback((): HarnessOrchestrator => {
    const id = activeRuntimeIdRef.current;
    return (id ? runtimesRef.current.get(id)?.orchestrator : undefined) ?? orchestrator;
  }, []);

  const setIsPlanMode = useCallback((state: boolean) => {
    _setIsPlanMode(state);
    activeOrchestrator().setPlanMode(state);
    const rt = activeRuntimeIdRef.current ? runtimesRef.current.get(activeRuntimeIdRef.current) : undefined;
    if (rt) rt.isPlanMode = state;
    saveMode(state ? "plan" : "build");
  }, [activeOrchestrator]);

  // Sync the saved mode into the orchestrator on mount, before the first turn.
  useEffect(() => {
    activeOrchestrator().setPlanMode(_isPlanMode);
  }, [_isPlanMode, activeOrchestrator]);

  // `/effort` is a session setting, mirrored the same way so a running turn
  // sees the new value on its next reflection pass. The saved value is loaded
  // once at startup and rewritten on every change, so it survives restarts.
  const [effort, _setEffort] = useState<Effort>(() => readSavedEffort());
  const setEffort = useCallback((value: Effort) => {
    _setEffort(value);
    activeOrchestrator().setEffort(value);
    saveEffort(value);
  }, [activeOrchestrator]);

  // Sync the saved level into the orchestrator on mount, before the first turn.
  useEffect(() => {
    activeOrchestrator().setEffort(effort);
  }, [effort, activeOrchestrator]);

  // Keep the orchestrator's working budget in step with the selected model.
  // The same value is used for the footer meter and for compaction.
  useEffect(() => {
    activeOrchestrator().setContextWindow(activeModel ? getModelContextWindow(activeModel) : null);
  }, [activeModel, activeOrchestrator]);
  const [workTimer, setWorkTimer] = useState<number>(0);

  const toast = useToast();
  const permission = usePermission();

  const attachApprovalHandler = useCallback((orch: HarnessOrchestrator) => {
    orch.approvalHandler = async (req: any) => {
      const result = await permission.requestPermission(req);
      const detail = req?.cmd?.trim?.() || req?.targetFile?.trim?.() || "";
      const tool = String(req?.tool ?? "");
      if (result.decision === "allow_once") {
        await (orch as any).grantOncePermission?.(tool, detail).catch(() => {});
        return true;
      }
      if (result.decision === "allow_session") {
        const match = detail ? `${tool}:${detail}` : tool;
        await (orch as any).grantSessionPermissionRule?.({ match, action: "allow", reason: "allowed for session" }).catch(() => {});
        return true;
      }
      if (result.decision === "allow_always") {
        const match = detail ? `${tool}:${detail}` : tool;
        await (orch as any).persistPermissionRule?.({ match, action: "allow", reason: "allowed by user (always)" }).catch(() => {});
        return true;
      }
      return false;
    };
  }, [permission]);

  useEffect(() => {
    attachApprovalHandler(orchestrator);
    for (const rt of runtimesRef.current.values()) {
      attachApprovalHandler(rt.orchestrator);
    }

    const acpHandler = async (req: { kind?: string | null; title?: string | null; toolName?: string | null; rawInput?: unknown }) => {
      const detail =
        (typeof req.title === "string" && req.title.trim()) ||
        (typeof req.toolName === "string" && req.toolName.trim()) ||
        (typeof req.rawInput === "string" ? req.rawInput : "");
      const result = await permission.requestPermission({
        tool: `acp_${req.kind ?? req.toolName ?? "tool"}`,
        cmd: typeof detail === "string" ? detail : undefined,
        session: { planMode: false, questionsPending: false, headless: false, autoApprove: false, noWeb: false },
      } as any);
      return result.decision !== "deny";
    };
    setAcpPermissionHandler("*", acpHandler);
    setAntigravityAcpPermissionHandler(acpHandler);

    return () => {
      orchestrator.approvalHandler = null;
      for (const rt of runtimesRef.current.values()) rt.orchestrator.approvalHandler = null;
      setAcpPermissionHandler("*", null);
      setAntigravityAcpPermissionHandler(null);
    };
  }, [attachApprovalHandler, permission]);
  const [respLoading, setRespLoading] = useState<boolean>(false);
  // Mirrors the orchestrator's queue so the input area can show what is waiting.
  const [steering, setSteering] = useState<readonly string[]>(() => [
    ...orchestrator.steering.pending,
  ]);
  const steer = useCallback((text: string) => {
    activeOrchestrator().steer(text);
  }, [activeOrchestrator]);
  useEffect(() => {
    const orch = activeOrchestrator();
    setSteering([...orch.steering.pending]);
    return orch.onSteeringChange((items) => setSteering([...items]));
  }, [activeOrchestrator, activeSessionRuntimeId]);

  const isGeneratingRef = useRef<boolean>(false);
  const interruptedStatusRef = useRef<boolean>(false);
  const prevInterruptedStatusRef = useRef<boolean>(false);
  const noticeSeq = useRef(0);
  /** Wall-clock start of the running turn, so an interrupt can still report its duration. */
  const turnStartedRef = useRef<number>(0);
  /**
   * Bumped when a turn settles. The auto-turn effect depends on it so a message
   * the user typed while the previous turn was still winding down is picked up
   * immediately instead of waiting for an unrelated state change.
   */
  const [turnSeq, setTurnSeq] = useState(0);

  const lastTurnRef = useRef<PendingTurn | null>(null);
  /**
   * Transcripts removed by /undo, newest last. A new user turn invalidates
   * redo, matching the usual editor model: once you type again, the undone
   * branch is gone.
   */
  const redoMessagesRef = useRef<UndoRedoEntry[]>([]);
  /** Set by /undo so a leftover user message does not immediately auto-run. */
  const suppressNextAutoTurnRef = useRef<boolean>(false);
  /** Monotonic key for a user turn; retries keep the same key. */
  const turnKeyRef = useRef<number>(0);
  /**
   * The snapshot group opened for each user message. Keyed by the message
   * object so a hydrated or unanswered prompt cannot consume another turn's
   * snapshot. Weak so removed transcripts are collectable.
   */
  const userTurnKeysRef = useRef<WeakMap<MessageType, number>>(new WeakMap());
  const [tokenStats, setTokenStats] = useState<TokenStats>(() => orchestrator.getEstimatedTokens());
  // Token counters at the moment the current turn started. Subtracting the live
  // counters from this baseline yields that turn's own cost.
  const turnBaselineRef = useRef<TurnTokenBaseline>({ input: 0, output: 0, requests: 0, cachedInput: 0 });
  const [turnTokens, setTurnTokens] = useState<TurnTokenStats>(EMPTY_TURN_TOKENS);
  // Orchestrator counters already persisted. The counters are monotonic within a
  // session, so the difference against this snapshot is what still needs writing.
  // Tracking it here (rather than per turn) also captures child agents that keep
  // running after their parent turn and title-generation calls.
  const recordedTokensRef = useRef({ input: 0, output: 0, requests: 0 });
  // Session restore sets counters before/alongside transcript hydration; skip
  // the "empty session => reset counters" effect for that transition.
  const skipNextEmptyResetRef = useRef(false);


  const snapshotActiveToRuntime = useCallback(() => {
    const id = activeRuntimeIdRef.current;
    if (!id) return;
    const rt = runtimesRef.current.get(id);
    if (!rt) return;
    rt.messages = sessionMessages;
    rt.respLoading = respLoading;
    rt.isPlanMode = _isPlanMode;
    rt.model = activeModel;
    rt.tokenStats = tokenStats;
    rt.turnTokens = turnTokens;
    rt.steering = steering;
    rt.workTimer = workTimer;
    rt.turnSeq = turnSeq;
  }, [
    _isPlanMode,
    activeModel,
    respLoading,
    sessionMessages,
    steering,
    tokenStats,
    turnSeq,
    turnTokens,
    workTimer,
  ]);

  const hydrateRuntimeToReact = useCallback((rt: UiRuntime) => {
    setSessionMessages(rt.messages);
    setRespLoading(rt.respLoading);
    _setIsPlanMode(rt.isPlanMode);
    setActiveModel(rt.model);
    setTokenStats(rt.tokenStats);
    setTurnTokens(rt.turnTokens);
    setSteering(rt.steering);
    setWorkTimer(rt.workTimer);
    setTurnSeq(rt.turnSeq);
    // Keep refs aligned with the runtime being shown.
    isGeneratingRef.current = rt.isGenerating;
    interruptedStatusRef.current = rt.interrupted;
    prevInterruptedStatusRef.current = rt.prevInterrupted;
    turnStartedRef.current = rt.turnStarted;
    lastTurnRef.current = rt.lastTurn;
    redoMessagesRef.current = rt.redo;
    suppressNextAutoTurnRef.current = rt.suppressNextAutoTurn;
    turnKeyRef.current = rt.turnKey;
    userTurnKeysRef.current = rt.userTurnKeys;
    recordedTokensRef.current = rt.recordedTokens;
    turnBaselineRef.current = rt.turnBaseline;
    noticeSeq.current = rt.noticeSeq;
  }, []);

  const ensureSessionRuntime = useCallback((id: string) => {
    if (runtimesRef.current.has(id)) return;
    const useDefault = runtimesRef.current.size === 0;
    // New sessions inherit the currently selected model so the user can pick a
    // model once and open more tabs; changing it later is per-session.
    const rt = makeRuntime(id, useDefault ? orchestrator : undefined, activeModel);
    attachApprovalHandler(rt.orchestrator);
    // Seed mode/effort from current settings.
    rt.isPlanMode = _isPlanMode;
    rt.orchestrator.setPlanMode(rt.isPlanMode);
    rt.orchestrator.setEffort(effort);
    rt.orchestrator.setContextWindow(rt.model ? getModelContextWindow(rt.model) : null);
    rt.orchestrator.listOpenSessionsForAgent = () => listSessionRosterRef.current(id);
    rt.orchestrator.handoffTaskToSession = (targetSessionId, task, reason, isolated) =>
      handoffTaskToSessionRef.current(id, targetSessionId, task, reason, isolated);
    rt.orchestrator.readSessionMessagesForAgent = (sessionId, opts) =>
      readSessionMessagesRef.current(sessionId, opts);
    runtimesRef.current.set(id, rt);
  }, [_isPlanMode, activeModel, effort]);

  const activateSessionRuntime = useCallback(
    (id: string) => {
      if (activeRuntimeIdRef.current === id) return;
      // Save current active runtime state.
      snapshotActiveToRuntime();
      ensureSessionRuntime(id);
      const rt = runtimesRef.current.get(id);
      if (!rt) return;
      // Sync orchestrator-global-ish settings into the runtime.
      rt.orchestrator.setEffort(effort);
      rt.orchestrator.setContextWindow(rt.model ? getModelContextWindow(rt.model) : null);
      activeRuntimeIdRef.current = id;
      setActiveSessionRuntimeId(id);
      hydrateRuntimeToReact(rt);
      syncRunningSessionIds();
    },
    [
      effort,
      ensureSessionRuntime,
      hydrateRuntimeToReact,
      snapshotActiveToRuntime,
      syncRunningSessionIds,
    ],
  );

  const deleteSessionRuntime = useCallback(
    (id: string) => {
      const rt = runtimesRef.current.get(id);
      runtimesRef.current.delete(id);
      sessionMetaRef.current.delete(id);
      if (rt) {
        // ACP chats/hosts are global; only tear them down when no other runtimes remain.
        const hasOtherRuntimes = runtimesRef.current.size > 0;
        if (!hasOtherRuntimes) {
          void rt.orchestrator.endAcpChats();
        }
      }
      if (activeRuntimeIdRef.current === id) {
        activeRuntimeIdRef.current = null;
        setActiveSessionRuntimeId(null);
      }
      syncRunningSessionIds();
    },
    [syncRunningSessionIds],
  );

  const getSessionRuntime = useCallback((id: string) => {
    const rt = runtimesRef.current.get(id);
    if (!rt) return undefined;
    return { respLoading: rt.respLoading, messages: rt.messages };
  }, []);

  const setSessionMeta = useCallback((id: string, meta: { title: string }) => {
    sessionMetaRef.current.set(id, { title: meta.title });
  }, []);

  const registerBackgroundPersist = useCallback(
    (fn: ((id: string, messages: MessageType[]) => void) | null) => {
      backgroundPersistRef.current = fn;
    },
    [],
  );

  const listSessionRoster = useCallback((requestingSessionId: string) => {
    const entries: Array<{
      id: string;
      title: string;
      model: string | null;
      isGenerating: boolean;
      queuedHandoffs: number;
      isActive: boolean;
    }> = [];
    for (const [id, meta] of sessionMetaRef.current.entries()) {
      const rt = runtimesRef.current.get(id);
      entries.push({
        id,
        title: meta.title || `Session ${id.slice(0, 8)}`,
        model: rt?.model?.name ?? rt?.model?.id ?? rt?.desiredModelId ?? null,
        isGenerating: rt?.isGenerating ?? false,
        queuedHandoffs: rt?.handoffQueue.length ?? 0,
        isActive: id === requestingSessionId,
      });
    }
    for (const [id, rt] of runtimesRef.current.entries()) {
      if (rt.isBubble) continue;
      if (entries.some((e) => e.id === id)) continue;
      entries.push({
        id,
        title: `Session ${id.slice(0, 8)}`,
        model: rt.model?.name ?? rt.model?.id ?? rt.desiredModelId ?? null,
        isGenerating: rt.isGenerating || rt.activeBubbleHandoffs > 0,
        queuedHandoffs: rt.handoffQueue.length,
        isActive: id === requestingSessionId,
      });
    }
    return entries;
  }, []);
  listSessionRosterRef.current = listSessionRoster;

  const handoffTaskToSession = useCallback(
    (
      sourceSessionId: string,
      targetSessionId: string,
      task: string,
      reason?: string,
      isolated?: boolean,
    ): { ok: true; queued: boolean; targetTitle: string } | { ok: false; error: string } => {
      let target = runtimesRef.current.get(targetSessionId);
      if (!target) {
        ensureSessionRuntime(targetSessionId);
        target = runtimesRef.current.get(targetSessionId);
      }
      if (!target) return { ok: false, error: `Target session "${targetSessionId}" not found.` };
      if (targetSessionId === sourceSessionId) {
        return { ok: false, error: "Cannot hand off a task to the same session." };
      }
      const cleanTask = task.trim();
      if (!cleanTask) return { ok: false, error: "Handoff task cannot be empty." };

      const source = runtimesRef.current.get(sourceSessionId);
      const sourceMeta = sessionMetaRef.current.get(sourceSessionId);
      const targetMeta = sessionMetaRef.current.get(targetSessionId);
      const fromTitle = sourceMeta?.title || `Session ${sourceSessionId.slice(0, 8)}`;
      const targetTitle = targetMeta?.title || `Session ${targetSessionId.slice(0, 8)}`;

      const handoff: HandoffTask = {
        id: `handoff_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        fromSessionId: sourceSessionId,
        fromTitle,
        fromModel: source?.model?.name ?? source?.model?.id ?? source?.desiredModelId ?? null,
        task: cleanTask,
        reason: reason?.trim() || undefined,
        isolated: isolated === true,
        createdAt: Date.now(),
      };

      target.handoffQueue.push(handoff);
      const queued = target.isGenerating;
      if (!queued) {
        setTimeout(() => drainHandoffQueueRef.current(targetSessionId), 0);
      }
      return { ok: true, queued, targetTitle };
    },
    [ensureSessionRuntime],
  );
  handoffTaskToSessionRef.current = handoffTaskToSession;

  const readSessionMessages = useCallback(
    async (
      sessionId: string,
      opts?: { limit?: number; handoffId?: string },
    ): Promise<{ ok: true; title: string; messages: string } | { ok: false; error: string }> => {
      const limit = Math.max(1, Math.min(opts?.limit ?? 30, 100));
      const handoffId = opts?.handoffId?.trim();

      if (handoffId) {
        const bubble = handoffBubbleStoreRef.current.get(handoffId);
        if (bubble) {
          const msgs = bubble.messages.slice(-limit);
          const lines = msgs.map((m) => {
            const role = m.type === "user" ? "user" : m.type === "bot" ? "assistant" : m.type ?? "notice";
            const body = stripToolMarkers(typeof m.msg === "string" ? m.msg : "")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 1000);
            return `[${role}] ${body}`;
          });
          return {
            ok: true,
            title: `${bubble.targetTitle} / handoff ${handoffId.slice(0, 8)}`,
            messages:
              `Handoff bubble ${handoffId} (target: ${bubble.targetTitle}, ${bubble.targetSessionId.slice(0, 8)})\nSummary: ${bubble.summary}\n\n` +
              (lines.join("\n\n") || "(no messages)"),
          };
        }
        // Fallback: scan target session for tagged messages
        const rt = runtimesRef.current.get(sessionId);
        const meta = sessionMetaRef.current.get(sessionId);
        if (rt) {
          const msgs = rt.messages.filter((m) => m.handoffBubbleId === handoffId).slice(-limit);
          if (msgs.length > 0) {
            const lines = msgs.map((m) => {
              const role = m.type === "user" ? "user" : m.type === "bot" ? "assistant" : m.type ?? "notice";
              const body = stripToolMarkers(typeof m.msg === "string" ? m.msg : "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 1000);
              return `[${role}] ${body}`;
            });
            return {
              ok: true,
              title: `${meta?.title || sessionId.slice(0, 8)} / handoff ${handoffId.slice(0, 8)}`,
              messages: lines.join("\n\n"),
            };
          }
        }
        return { ok: false, error: `Handoff bubble "${handoffId}" not found. Provide the target session_id or a valid handoff_id.` };
      }

      const rt = runtimesRef.current.get(sessionId);
      const meta = sessionMetaRef.current.get(sessionId);
      if (!rt) {
        return { ok: false, error: `Session "${sessionId}" is not loaded.` };
      }
      const msgs = rt.messages.slice(-limit);
      const lines = msgs.map((m) => {
        const role = m.type === "user" ? "user" : m.type === "bot" ? "assistant" : m.type ?? "notice";
        const bubble = m.handoffBubbleId ? ` [isolated-bubble${m.handoffBubbleId ? `:${m.handoffBubbleId.slice(0, 8)}` : ""}]` : "";
        const body = stripToolMarkers(typeof m.msg === "string" ? m.msg : "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 800);
        return `[${role}${bubble}] ${body}`;
      });
      return {
        ok: true,
        title: meta?.title || `Session ${sessionId.slice(0, 8)}`,
        messages: lines.join("\n\n") || "(no messages)",
      };
    },
    [],
  );
  readSessionMessagesRef.current = readSessionMessages;

  const setSessionDesiredModelId = useCallback((id: string, modelId: string | null) => {
    const rt = runtimesRef.current.get(id);
    if (!rt) return;
    rt.desiredModelId = modelId;
    if (!modelId) return;
    const resolved = models.find((m) => m.id === modelId) ?? null;
    if (resolved) {
      rt.model = resolved;
      rt.orchestrator.setContextWindow(getModelContextWindow(resolved));
      if (activeRuntimeIdRef.current === id) _setActiveModel(resolved);
    }
  }, [models]);

  // Give the currently active runtime a real session id. Used when the first
  // user message creates a session record after the runtime has already started.
  //
  // `messages` seeds the adopted runtime with the transcript that created the
  // session. Without it, a brand-new runtime keeps its empty `messages`, the
  // hydration below clears the prompt from React state, and the auto-turn
  // effect sees an empty runtime instead of the first user message. That is
  // how a prompt typed on Home was titled into a session but never answered.
  const adoptActiveRuntime = useCallback(
    (id: string, messages?: MessageType[]) => {
      const currentId = activeRuntimeIdRef.current;
      if (!currentId) {
        ensureSessionRuntime(id);
        const created = runtimesRef.current.get(id);
        if (created && messages) created.messages = messages;
        activateSessionRuntime(id);
        return;
      }
      if (currentId === id) {
        const same = runtimesRef.current.get(id);
        if (same && messages) same.messages = messages;
        return;
      }
      const rt = runtimesRef.current.get(currentId);
      if (!rt) {
        ensureSessionRuntime(id);
        const created = runtimesRef.current.get(id);
        if (created && messages) created.messages = messages;
        activateSessionRuntime(id);
        return;
      }
      runtimesRef.current.delete(currentId);
      rt.id = id;
      if (messages) rt.messages = messages;
      runtimesRef.current.set(id, rt);
      activeRuntimeIdRef.current = id;
      setActiveSessionRuntimeId(id);
    },
    [activateSessionRuntime, ensureSessionRuntime],
  );

  const flushTokenUsage = useCallback(() => {
    const stats = orchestrator.getEstimatedTokens();
    const input = Math.max(0, stats.sessionInput - recordedTokensRef.current.input);
    const output = Math.max(0, stats.sessionOutput - recordedTokensRef.current.output);
    const requests = Math.max(0, stats.requests - recordedTokensRef.current.requests);
    recordedTokensRef.current = {
      input: stats.sessionInput,
      output: stats.sessionOutput,
      requests: stats.requests,
    };
    if (input === 0 && output === 0 && requests === 0) return;
    void recordTokenUsage({ input, output, total: input + output, requests }).catch(() => {});
  }, []);

  /**
   * Copy the live counters for persistence. The snapshot is taken while a
   * session is still active, so it reflects only that session's usage.
   */
  const captureTokenSnapshot = useCallback(
    (): TokenSnapshot => activeOrchestrator().getTokenSnapshot(),
    [activeOrchestrator],
  );

  const captureToolDiffs = useCallback(
    () => activeOrchestrator().exportToolDiffs(),
    [activeOrchestrator],
  );

  const restoreToolDiffs = useCallback(
    (diffs?: Record<string, import("../components/DiffView").FileDiff[]> | null) => {
      activeOrchestrator().restoreToolDiffs(diffs ?? null);
    },
    [activeOrchestrator],
  );

  const lastCompactionRef = useRef<{ at: number; summaryMessageId?: number; keptRecentVisible?: number } | null>(null);
  const captureCompactionMeta = useCallback(() => lastCompactionRef.current, []);
  const restoreCompactionMeta = useCallback(
    (meta?: { at: number; summaryMessageId?: number; keptRecentVisible?: number } | null) => {
      lastCompactionRef.current = meta ?? null;
    },
    [],
  );

  /**
   * Swap the orchestrator's counters for a saved session's snapshot and refresh
   * the UI immediately. The recorded/turn baselines move with the counters so
   * the restored totals are not mistaken for new usage and the per-turn line
   * starts from zero.
   */
  const restoreTokenSnapshot = useCallback(
    (snapshot: TokenSnapshot | null) => {
      // Record any usage the previous session has not flushed yet; the counters
      // are about to be replaced.
      flushTokenUsage();
      skipNextEmptyResetRef.current = true;
      const orch = activeOrchestrator();
      orch.restoreTokenSnapshot(snapshot);
      const stats = orch.getEstimatedTokens();
      recordedTokensRef.current = {
        input: stats.sessionInput,
        output: stats.sessionOutput,
        requests: stats.requests,
      };
      turnBaselineRef.current = {
        input: stats.sessionInput,
        output: stats.sessionOutput,
        requests: stats.requests,
        cachedInput: stats.sessionCachedInput ?? 0,
      };
      setTokenStats(stats);
      setTurnTokens(EMPTY_TURN_TOKENS);
    },
    [activeOrchestrator, flushTokenUsage],
  );

  // Persist continuously so usage is not lost when a turn ends while a child
  // agent is still working, and so the numbers in /usage are always close.
  useEffect(() => {
    const id = setInterval(flushTokenUsage, TOKEN_USAGE_FLUSH_MS);
    return () => {
      clearInterval(id);
      flushTokenUsage();
    };
  }, [flushTokenUsage]);

  // The workspace scan starts after first paint, so the baseline token count is
  // smaller on the first render. Refresh it once the scan finishes.
  useEffect(() => {
    let cancelled = false;
    void orchestrator
      .ensureInitialized()
      .then(() => {
        if (!cancelled) setTokenStats(orchestrator.getEstimatedTokens());
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // The orchestrator still reports a thinking phase, but the transcript no
  // longer displays it: effort changes what the model does, not what the UI
  // says. Keeping the callback stable avoids re-rendering the provider tree.
  const updateThinkingWord = useCallback(() => {}, []);

  const mapMessagesToSession = useCallback((messages: MessageType[]): ChatMessage[] => {
    const mapped = messages
      // "notice" messages are sub-agent reports: the model gets them through the orchestrator's
      // pendingContext buffer, so including them here would duplicate the same report.
      .filter(
        (msg) =>
          msg.type !== "error" &&
          msg.type !== "notice" &&
          !msg.handoffBubbleId &&
          !msg.hidden &&
          !msg.excludeFromContext &&
          Boolean(msg.msg),
      )
      .map((message) => ({
        role: message.type === "bot" ? ("assistant" as const) : ("user" as const),
        content: stripToolCallProse(stripToolMarkers(message.msg as string)).trim(),
      }))
      .filter((m) => m.content !== "");

    // Memory/latency guard: keep recent context bounded for long-running sessions.
    const MAX_CONTEXT_MESSAGES = 80;
    const MAX_CONTEXT_CHARS = 120_000;
    const sliced = mapped.slice(-MAX_CONTEXT_MESSAGES);
    let total = 0;
    const keptRev: ChatMessage[] = [];
    for (let i = sliced.length - 1; i >= 0; i--) {
      const m = sliced[i]!;
      const len = typeof m.content === "string" ? m.content.length : 0;
      if (keptRev.length > 0 && total + len > MAX_CONTEXT_CHARS) break;
      keptRev.push(m);
      total += len;
    }
    return keptRev.reverse();
  }, []);
  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // The list is the union of the signed-in plan's catalog and whatever the user's active
      // provider keys serve. This matches routing exactly (see resolveActiveProvider): a model
      // tagged with a provider key routes through that key, and everything else runs on Tensor.
      const planOnly = await usesTensorPlan();
      // Sign-in state and provider keys can change between refreshes; drop routing decisions
      // cached against the previous state.
      orchestrator.invalidateProviderCache();

      let tensorModels: Model[] = [];
      let tensorError: string | null = null;
      try {
        // A plan's tensor base list comes from its own catalog, so the unlisted gateway seeds
        // stay out; a linked key that serves one of them still contributes it below.
        tensorModels = await fetchSupportedModels({ includeUnlisted: !planOnly });
      } catch (err) {
        tensorError = err instanceof Error ? err.message : "Failed to fetch models";
      }

      // Fetch models from all providers enabled in /providers.
      // `activeProviderNames` also includes OAuth-backed providers such as Antigravity.
      const activeProviders = orderProvidersForRouting(activeProviderNames());

      let providerModels: import("../tools/providers").ProviderModel[] = [];
      if (activeProviders.length > 0) {
        providerModels = await fetchAllProviderModels(activeProviders);
      }

      const planAccess = planOnly ? await getTensorPlanAccess() : null;

      // Provider models take priority (they carry provider routing info), then Tensor models.
      const seen = new Set<string>();
      const merged: Model[] = [];
      for (const pm of providerModels) {
        if (!seen.has(pm.id)) {
          seen.add(pm.id);
          merged.push({ object: "model", owned_by: pm.provider, ...pm });
        }
      }
      for (const cm of tensorModels) {
        if (seen.has(cm.id)) continue;
        if (planAccess) {
          const restriction = evaluateTensorPlanModelAccess(cm.id, planAccess.tier, cm.owned_by);
          if (!restriction.allowed) continue;
        }
        seen.add(cm.id);
        merged.push(cm);
      }

      setModels(merged);
      // Reconcile all runtimes so each keeps its own model if still available.
      const savedModelId = readSavedModelId();
      const savedModel = savedModelId ? merged.find((m) => m.id === savedModelId) ?? null : null;
      for (const rt of runtimesRef.current.values()) {
        const wanted = rt.desiredModelId ?? rt.model?.id ?? null;
        const resolved = wanted ? merged.find((m) => m.id === wanted) : null;
        rt.model = resolved ?? savedModel ?? merged[0] ?? null;
        rt.desiredModelId = rt.model?.id ?? null;
        rt.orchestrator.setContextWindow(rt.model ? getModelContextWindow(rt.model) : null);
      }
      const activeRtId = activeRuntimeIdRef.current;
      const activeRtModel = activeRtId ? runtimesRef.current.get(activeRtId)?.model ?? null : null;
      setActiveModel(activeRtModel ?? savedModel ?? merged[0] ?? null);
      if (tensorError) setError(tensorError);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to fetch models");
    } finally {
      setLoading(false);
    }
  }, []);

  // A selection saved in the other auth state (a provider-only model, or a plan model after
  // sign-out) must not stay active: the list no longer offers it, and calls would target a
  // backend that cannot serve it. Reconcile all runtimes so per-session models remain valid.
  useEffect(() => {
    if (models.length === 0) return;
    const savedModelId = readSavedModelId();
    const savedModel = savedModelId ? models.find((m) => m.id === savedModelId) ?? null : null;
    for (const rt of runtimesRef.current.values()) {
      const wanted = rt.desiredModelId ?? rt.model?.id ?? null;
      const resolved = wanted ? models.find((m) => m.id === wanted) : null;
      rt.model = resolved ?? savedModel ?? models[0] ?? null;
      rt.desiredModelId = rt.model?.id ?? null;
      rt.orchestrator.setContextWindow(rt.model ? getModelContextWindow(rt.model) : null);
    }
    const activeRtId = activeRuntimeIdRef.current;
    const activeRtModel = activeRtId ? runtimesRef.current.get(activeRtId)?.model ?? null : null;
    setActiveModel(activeRtModel ?? savedModel ?? models[0] ?? null);
  }, [models, setActiveModel]);

  useEffect(() => {
    if (loading || models.length > 0) return;
    const timeoutId = setTimeout(() => {
      refresh();
    }, MODELS_RETRY_DELAY_MS);
    return () => clearTimeout(timeoutId);
  }, [loading, models, refresh]);

  const rtSetWorkTimer = useCallback((id: string, ms: number) => {
    const rt = runtimesRef.current.get(id);
    if (!rt) return;
    rt.workTimer = ms;
    if (activeRuntimeIdRef.current === id) setWorkTimer(ms);
  }, []);

  // Stop the current turn without waiting for the next provider chunk. The
  // stream consumer polls `interruptedStatusRef`, so it wakes out of an idle
  // `await` within one poll interval instead of blocking until the next token.
  const cancelTurn = useCallback(() => {
    const runtimeId = activeRuntimeIdRef.current;
    const rt = runtimeId ? runtimesRef.current.get(runtimeId) : undefined;
    if (!rt?.isGenerating) return;
    rt.interrupted = true;
    interruptedStatusRef.current = true;
    // The turn may not reach its `finally` for a few more milliseconds (or, for
    // a tool call, until the process is killed). Record the elapsed time now so
    // the status line never shows the previous turn's duration in the meantime.
    const elapsed = performance.now() - rt.turnStarted;
    if (Number.isFinite(elapsed) && elapsed > 0) rtSetWorkTimer(runtimeId!, elapsed);
    rt.respLoading = false;
    rt.isGenerating = false;
    if (activeRuntimeIdRef.current === runtimeId) {
      isGeneratingRef.current = false;
      setRespLoading(false);
    }
    syncRunningSessionIds();
    void getSessionFanoutApi()?.updateSessionState(runtimeId!, { state: "stopped", pendingApproval: undefined as any });
    try { process.stdout.write("\x07"); } catch {}
    toast?.show("Interrupted", "notification");
  }, [rtSetWorkTimer, syncRunningSessionIds, toast]);

  // Core turn runner — parameterized so both the normal path and retry can call it
  // with identical inputs. Never throws: every failure path resolves into a
  // sessionMessages update + toast instead of propagating.
  const rtSetMessages = useCallback(
    (id: string, updater: React.SetStateAction<MessageType[]>) => {
      const rt = runtimesRef.current.get(id);
      if (!rt) return;
      const next = typeof updater === "function" ? updater(rt.messages) : updater;
      // Long-run memory guard: keep in-memory transcript bounded.
      const MAX_IN_MEMORY_MESSAGES = 300;
      rt.messages = next.length > MAX_IN_MEMORY_MESSAGES ? next.slice(-MAX_IN_MEMORY_MESSAGES) : next;
      if (activeRuntimeIdRef.current === id) {
        setSessionMessages(rt.messages);
      } else if (!rt.isBubble) {
        backgroundPersistRef.current?.(id, rt.messages);
      }
    },
    [],
  );

  const rtSetLoading = useCallback(
    (id: string, loading: boolean) => {
      const rt = runtimesRef.current.get(id);
      if (!rt) return;
      rt.respLoading = loading;
      rt.isGenerating = loading;
      if (activeRuntimeIdRef.current === id) setRespLoading(loading);
      syncRunningSessionIds();
    },
    [syncRunningSessionIds],
  );

  const rtSetTokenStats = useCallback((id: string, stats: TokenStats) => {
    const rt = runtimesRef.current.get(id);
    if (!rt) return;
    rt.tokenStats = stats;
    if (activeRuntimeIdRef.current === id) setTokenStats(stats);
  }, []);

  const rtSetTurnTokens = useCallback((id: string, stats: TurnTokenStats) => {
    const rt = runtimesRef.current.get(id);
    if (!rt) return;
    rt.turnTokens = stats;
    if (activeRuntimeIdRef.current === id) setTurnTokens(stats);
  }, []);


  const rtBumpTurnSeq = useCallback((id: string) => {
    const rt = runtimesRef.current.get(id);
    if (!rt) return;
    rt.turnSeq += 1;
    if (activeRuntimeIdRef.current === id) setTurnSeq(rt.turnSeq);
  }, []);

  const runTurn = useCallback(
    async (runtimeId: string, turn: PendingTurn) => {
      const rt = runtimesRef.current.get(runtimeId);
      if (!rt) return;
      const orch = rt.orchestrator;
      const { userPrompt, attachments, botMessageId, priorMessages } = turn;
      rt.lastTurn = turn;
      if (activeRuntimeIdRef.current === runtimeId) lastTurnRef.current = turn;

      // Open the undo group before provider lookup or billing can fail, so
      // /undo can still remove a turn that never reached a tool call.
      orch.beginUndoTurn(turn.undoKey);

      rt.isGenerating = true;
      rt.respLoading = true;
      void getSessionFanoutApi()?.updateSessionState(runtimeId, { state: "running" });
      rt.interrupted = false;
      rt.turnStarted = performance.now();
      if (activeRuntimeIdRef.current === runtimeId) {
        isGeneratingRef.current = true;
        interruptedStatusRef.current = false;
        turnStartedRef.current = rt.turnStarted;
        setRespLoading(true);
      }
      syncRunningSessionIds();

      const started = rt.turnStarted;
      // Snapshot the session counters before the first model call so the status
      // line can show what this turn alone consumed.
      const startStats = orch.getEstimatedTokens();
      rt.turnBaseline = {
        input: startStats.sessionInput,
        output: startStats.sessionOutput,
        requests: startStats.requests,
        cachedInput: startStats.sessionCachedInput ?? 0,
      };
      rt.turnGenerationMs = 0;
      rt.lastTurnOutputTokens = 0;
      rt.lastTokSampleAt = performance.now();
      if (activeRuntimeIdRef.current === runtimeId) {
        turnBaselineRef.current = rt.turnBaseline;
        setTurnTokens(EMPTY_TURN_TOKENS);
      } else {
        rt.turnTokens = EMPTY_TURN_TOKENS;
      }

      // A turn on Tensor's own models runs on the user's plan: hold a lease for it, as the desktop
      // does. A model the user serves with their own linked provider key is not on the plan.
      let billingKey: string | null = null;
      const model = rt.model;
      const modelId = model?.id as string;

      try {
        updatePathData();
        if (!(await orch.providerFor(modelId)).hasKey) {
          const reservation = await reserveBillingTurn(modelId);
          if (!reservation.allowed) throw new Error(reservation.error);
          billingKey = reservation.key;
        }

        // An interrupt during provider lookup or lease reservation must not start
        // the model call at all. `finally` still releases the lease.
        if (rt.interrupted) return;

        const taskDescription = userPrompt.replace(/^\/agent\s*/i, "");
        const interruptedRef = {
          get current() {
            return rt.interrupted;
          },
          set current(v: boolean) {
            rt.interrupted = v;
            if (activeRuntimeIdRef.current === runtimeId) interruptedStatusRef.current = v;
          },
        } as React.RefObject<boolean>;

        const stream = orch.runAgent(
          `${rt.prevInterrupted ? "YOUR PREVIOUS TASK WAS INTERRUPTED AND STOPPED FOCUS ONLY ON THIS NEW TASK AND IGNORE EVERYTHING BEFORE THIS NEW TASK" : ""}` +
            taskDescription,
          modelId,
          priorMessages,
          attachments,
          updateThinkingWord,
          interruptedRef,
          rt.isPlanMode,
          undefined,
          turn.undoKey,
        );

        let accumulated = "";
        let flushTimer: ReturnType<typeof setTimeout> | null = null;
        const flushAccumulated = () => {
          if (flushTimer) {
            clearTimeout(flushTimer);
            flushTimer = null;
          }
          const msg = accumulated;
          rtSetMessages(runtimeId, (prev) =>
            prev.map((m) => (m.id === botMessageId ? { ...m, msg } : m)),
          );
        };
        const scheduleFlush = () => {
          if (flushTimer) return;
          flushTimer = setTimeout(flushAccumulated, 50);
        };
        // Poll the interrupt flag while the stream is idle, not only when the
        // next chunk arrives. This is what makes Stop feel immediate when the
        // model is thinking rather than streaming.
        const chunks = iterateUntilCancelled(stream, () => rt.interrupted);
        try {
          let step = await chunks.next();
          while (!step.done) {
            accumulated += step.value?.delta ?? "";
            scheduleFlush();
            step = await chunks.next();
          }
        } finally {
          flushAccumulated();
        }

        if (accumulated === "" && !rt.interrupted) {
          const modelLabel = model?.name ?? model?.id ?? "The model";
          rtSetMessages(runtimeId, (prev) =>
            prev.map((m) =>
              m.id === botMessageId
                ? {
                    ...m,
                    type: "error",
                    retryable: true,
                    msg:
                      `${modelLabel} sent back nothing. That usually means the provider rejected the request — ` +
                      "check your API key (401/403), the model name (404), or your account credits (402), then retry.",
                  }
                : m,
            ),
          );
          toast?.show(`${modelLabel} returned nothing — try another model with /model`, "error");
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        const isTimeout = /timed out/i.test(message);
        const isEmpty = /empty content|empty response/i.test(message);
        const modelLabel = model?.name ?? model?.id ?? "The model";

        rtSetMessages(runtimeId, (prev) =>
          prev.map((m) =>
            m.id === botMessageId
              ? {
                  ...m,
                  type: "error",
                  retryable: true,
                  ...{ msg: m.msg && m.msg.length > 0 ? `${m.msg}\n\n❌ ${message}` : message },
                }
              : m,
          ),
        );

        toast?.show(
          isTimeout || isEmpty
            ? `${modelLabel} isn't responding — try another model with /model`
            : `Something went wrong: ${message}`,
          "error",
        );
      } finally {
        // Wait for the lease release before re-enabling the prompt. Fire-and-forget here raced the
        // next turn's reserve: the server still saw this lease and answered 409 concurrency_limit,
        // which surfaced as "Another task is still running" with nothing actually running.
        if (billingKey) await finishBillingTurn(billingKey);
        const wasInterrupted = rt.interrupted;
        rt.isGenerating = false;
        rt.respLoading = false;
        if (activeRuntimeIdRef.current === runtimeId) {
          isGeneratingRef.current = false;
          setRespLoading(false);
        }
        syncRunningSessionIds();
        void getSessionFanoutApi()?.updateSessionState(runtimeId, { state: wasInterrupted ? "stopped" : "idle", pendingApproval: undefined as any });

        // A correction queued after the loop's last step never reached the
        // model. Re-submit it as a normal user message so the auto-turn effect
        // applies it instead of leaving it stranded in the queue. An interrupt
        // is different: the user stopped the turn on purpose, so the draft stays
        // theirs to send.
        if (!rt.interrupted) {
          const leftover = orch.takeSteering();
          if (leftover.length > 0) {
            rtSetMessages(runtimeId, (prev) => [
              ...prev,
              { msg: leftover.join("\n\n"), type: "user", id: Date.now() },
            ]);
          }
        }
        rtSetMessages(runtimeId, (prev) =>
          prev.map((m) =>
            m.id === botMessageId && m.msg.includes("⟦tool:")
              ? { ...m, msg: settleRunningMarkers(m.msg) }
              : m,
          ),
        );
        const stats = orch.getEstimatedTokens();
        rtSetTokenStats(runtimeId, stats);
        const turnInput = Math.max(0, stats.sessionInput - rt.turnBaseline.input);
        const turnOutput = Math.max(0, stats.sessionOutput - rt.turnBaseline.output);
        const now = performance.now();
        const dt = Math.max(0, now - (rt.lastTokSampleAt || now));
        if (turnOutput > rt.lastTurnOutputTokens) {
          // First output sample: don't count pre-first-token thinking time.
          rt.turnGenerationMs += rt.turnGenerationMs === 0 ? Math.min(dt, TOKEN_REFRESH_MS) : Math.min(dt, TOKEN_REFRESH_MS * 2);
        }
        rt.lastTurnOutputTokens = turnOutput;
        rt.lastTokSampleAt = now;
        const tokPerSec =
          turnOutput > 0 && rt.turnGenerationMs > 0 ? turnOutput / (rt.turnGenerationMs / 1000) : rt.turnTokens.tokPerSec;
        rtSetTurnTokens(runtimeId, {
          input: turnInput,
          output: turnOutput,
          total: turnInput + turnOutput,
          requests: Math.max(0, stats.requests - rt.turnBaseline.requests),
          tokPerSec,
          cachedInput: Math.max(0, (stats.sessionCachedInput ?? 0) - (rt.turnBaseline.cachedInput ?? 0)),
          hasProviderUsage: Boolean((stats as any).hasProviderUsage),
        });
        // Commit this turn's usage now instead of waiting for the periodic flush.
        const fIn = Math.max(0, stats.sessionInput - rt.recordedTokens.input);
        const fOut = Math.max(0, stats.sessionOutput - rt.recordedTokens.output);
        const fReq = Math.max(0, stats.requests - rt.recordedTokens.requests);
        rt.recordedTokens = { input: stats.sessionInput, output: stats.sessionOutput, requests: stats.requests };
        if (activeRuntimeIdRef.current === runtimeId) recordedTokensRef.current = rt.recordedTokens;
        if (fIn !== 0 || fOut !== 0 || fReq !== 0) {
          void recordTokenUsage({ input: fIn, output: fOut, total: fIn + fOut, requests: fReq }).catch(() => {});
        }
        // Record the duration on every exit path, including an interrupt or an
        // error. Previously this ran only after a clean stream, so a stopped or
        // failed turn left the previous turn's time on screen.
        rtSetWorkTimer(runtimeId, performance.now() - started);
        applyCompactionMarkerToTranscriptRef.current(runtimeId);
        // Carry "this turn was interrupted" into the next turn's prompt, on every
        // exit path (normal, interrupted, or failed). The old code set this true
        // inside the loop and then unconditionally false right after it, so the
        // next turn never received the instruction.
        rt.prevInterrupted = rt.interrupted;
        if (activeRuntimeIdRef.current === runtimeId) {
          prevInterruptedStatusRef.current = rt.interrupted;
        }
        // A user message submitted while this turn was running is still the last
        // message. Bumping this makes the auto-turn effect below run again now
        // that isGeneratingRef is false, instead of leaving the message queued
        // until some unrelated state change.
        rtBumpTurnSeq(runtimeId);
        drainHandoffQueueRef.current(runtimeId);
      }
    },
    [
      flushTokenUsage,
      rtBumpTurnSeq,
      rtSetLoading,
      rtSetMessages,
      rtSetTokenStats,
      rtSetTurnTokens,
      rtSetWorkTimer,
      syncRunningSessionIds,
      toast,
      updateThinkingWord,
    ],
  );

  const maybeUpgradeAcpModelForHandoff = useCallback(
    (
      targetRuntimeId: string,
      handoff?: { task?: string; reason?: string },
    ): { switched: boolean; modelName?: string; harness?: string; reason?: string; fromModel?: string } => {
      const rt = runtimesRef.current.get(targetRuntimeId);
      if (!rt?.model) return { switched: false };
      const currentHarness = acpProviderLabel(rt.model.provider);
      if (!currentHarness) return { switched: false };
      if (process.env.TENSOR_ACP_HANDOFF_AUTOSWITCH === "0") return { switched: false };

      const taskText = `${handoff?.reason ?? ""}\n${handoff?.task ?? ""}`.toLowerCase();
      const complexTask =
        taskText.length > 500 ||
        /\b(complex|complicated|large|refactor|architecture|multi[- ]file|deep|difficult|migration|rewrite|investigate|debug|performance)\b/.test(
          taskText,
        );
      const simpleTask =
        !complexTask &&
        taskText.length > 0 &&
        taskText.length <= 220 &&
        /\b(typo|rename|small|minor|simple|quick|docs?|comment|format|cleanup|nit|todo|readme|chore)\b/.test(
          taskText,
        );
      if (!complexTask && !simpleTask) return { switched: false };

      const allowCrossProvider = process.env.TENSOR_ACP_HANDOFF_CROSS_PROVIDER !== "0";
      const currentScore = modelCapabilityScore(rt.model);
      let best: Model | null = null;
      let bestHarness: string | null = null;
      for (const [id, other] of runtimesRef.current.entries()) {
        if (id === targetRuntimeId || !other.model) continue;
        const otherHarness = acpProviderLabel(other.model.provider);
        if (!otherHarness) continue; // only ACP->ACP candidates
        if (!allowCrossProvider && (other.model.provider ?? "").toUpperCase() !== (rt.model.provider ?? "").toUpperCase()) {
          continue;
        }
        const score = modelCapabilityScore(other.model);
        if (complexTask) {
          if (score <= currentScore) continue;
          if (!best || score > modelCapabilityScore(best)) {
            best = other.model;
            bestHarness = otherHarness;
          }
        } else {
          // simple task: prefer a lesser model (closest lower score) to save stronger tokens
          if (score >= currentScore) continue;
          if (!best || score > modelCapabilityScore(best)) {
            best = other.model;
            bestHarness = otherHarness;
          }
        }
      }
      // If no fit model is found (or candidates fail to qualify), do it ourselves.
      if (!best || !bestHarness || best.id === rt.model.id) return { switched: false };

      // Only switch if there is NOT an empty session already running the fit model
      // (an empty idle session can be handed off to instead).
      const hasEmptySessionRunningFitModel = [...runtimesRef.current.entries()].some(([id, other]) => {
        if (id === targetRuntimeId) return false;
        if (other.isGenerating || other.activeBubbleHandoffs > 0) return false;
        if ((other.model?.id ?? other.desiredModelId) !== best!.id) return false;
        const msgs = other.messages.filter((m) => !m.hidden && (m.type === "user" || m.type === "bot"));
        return msgs.length === 0;
      });
      if (hasEmptySessionRunningFitModel) return { switched: false };

      const fromModel = rt.model.name ?? rt.model.id;
      rt.model = best;
      rt.desiredModelId = best.id;
      rt.orchestrator.setContextWindow(getModelContextWindow(best));
      if (activeRuntimeIdRef.current === targetRuntimeId) {
        _setActiveModel(best);
        saveModelId(best.id);
      }
      return {
        switched: true,
        modelName: best.name ?? best.id,
        harness: bestHarness,
        fromModel,
        reason: complexTask ? "complex task" : "simple task",
      };
    },
    [],
  );

  const applyCompactionMarkerToTranscript = useCallback((runtimeId: string) => {
    const rt = runtimesRef.current.get(runtimeId);
    if (!rt) return;
    const next = markMessagesExcludedBeforeCompaction(rt.messages);
    if (next !== rt.messages) {
      rtSetMessages(runtimeId, next);
      if (!lastCompactionRef.current) {
        const marker = [...next].reverse().find((m) => m.type === "bot" && typeof m.msg === "string" && m.msg.includes("**Context compacted**"));
        if (marker) lastCompactionRef.current = { at: Date.now(), summaryMessageId: marker.id, keptRecentVisible: DEFAULT_COMPACTION_KEEP_RECENT_VISIBLE };
      }
    }
  }, [rtSetMessages]);
  applyCompactionMarkerToTranscriptRef.current = applyCompactionMarkerToTranscript;

  const drainHandoffQueue = useCallback(
    (runtimeId: string) => {
      const rt = runtimesRef.current.get(runtimeId);
      if (!rt || rt.isGenerating) return;
      const next = rt.handoffQueue.shift();
      if (!next) {
        if (rt.activeHandoff) {
          rt.activeHandoff = null;
          syncRunningSessionIds();
        }
        return;
      }

      const acpUpgrade = maybeUpgradeAcpModelForHandoff(runtimeId, {
        task: next.task,
        reason: next.reason,
      });
      if (acpUpgrade.switched && acpUpgrade.modelName && acpUpgrade.harness) {
        const detail = acpUpgrade.reason
          ? ` (${acpUpgrade.reason}${acpUpgrade.fromModel ? `, from ${acpUpgrade.fromModel}` : ""})`
          : "";
        const noticeMsg = `Context Handoff [${acpUpgrade.modelName}] ~ [${acpUpgrade.harness}]${detail}`;
        rt.messages = [
          ...rt.messages,
          { id: Date.now() + Math.floor(Math.random() * 1000), type: "notice", model: rt.model?.name, msg: noticeMsg },
        ];
        if (activeRuntimeIdRef.current === runtimeId) {
          setSessionMessages(rt.messages);
        }
      }

      if (next.isolated) {
        // Bubble: run in clean ephemeral context, no target-session transcript pollution.
        rt.activeHandoff = null;
        rt.activeBubbleHandoffs += 1;
        syncRunningSessionIds();

        const bubbleId = `bubble:${runtimeId}:${next.id}`;
        const bubbleRt = makeRuntime(bubbleId, undefined, rt.model ?? null);
        attachApprovalHandler(bubbleRt.orchestrator);
        bubbleRt.isBubble = true;
        bubbleRt.bubbleTargetSessionId = runtimeId;
        bubbleRt.desiredModelId = rt.model?.id ?? rt.desiredModelId ?? null;
        bubbleRt.orchestrator.setContextWindow(bubbleRt.model ? getModelContextWindow(bubbleRt.model) : null);
        bubbleRt.orchestrator.listOpenSessionsForAgent = () => listSessionRosterRef.current(runtimeId);
        bubbleRt.orchestrator.handoffTaskToSession = (targetSessionId, task, reason, isolated) =>
          handoffTaskToSessionRef.current(runtimeId, targetSessionId, task, reason, isolated);
        bubbleRt.orchestrator.readSessionMessagesForAgent = (sessionId, opts) =>
          readSessionMessagesRef.current(sessionId, opts);
        runtimesRef.current.set(bubbleId, bubbleRt);

        const fromLabel = next.fromModel ? `${next.fromTitle} (${next.fromModel})` : next.fromTitle;
        const handoffMsg =
          `[Isolated handoff from ${fromLabel} — session ${next.fromSessionId}]\n` +
          (next.reason ? `Reason: ${next.reason}\n` : "") +
          `\n${next.task}\n\n` +
          `This is an isolated context bubble: do not rely on prior session conversation. ` +
          `If you need more context, use read_session(session_id="${next.fromSessionId}") to pull chat from the handing-off session. ` +
          `Complete the task and clearly report what was done, what changed, and any blockers.`;

        const userMsg: MessageType = { msg: handoffMsg, type: "user", id: Date.now() };
        const botMessageId = Date.now() + 1;
        bubbleRt.messages = [userMsg, { model: bubbleRt.model?.name, type: "bot", msg: "", id: botMessageId }];
        bubbleRt.userTurnKeys.set(userMsg, ++bubbleRt.turnKey);

        void runTurn(bubbleId, {
          userPrompt: handoffMsg,
          attachments: [],
          botMessageId,
          priorMessages: [],
          undoKey: bubbleRt.turnKey,
        }).finally(() => {
          const bubble = runtimesRef.current.get(bubbleId);
          const targetRt = runtimesRef.current.get(runtimeId);
          if (targetRt) {
            targetRt.activeBubbleHandoffs = Math.max(0, targetRt.activeBubbleHandoffs - 1);
          }
          runtimesRef.current.delete(bubbleId);
          void bubble?.orchestrator.endAcpChats().catch(() => {});
          syncRunningSessionIds();

          const targetMeta = sessionMetaRef.current.get(runtimeId);
          const targetTitle = targetMeta?.title || `Session ${runtimeId.slice(0, 8)}`;
          const botMsg = bubble?.messages.find((m) => m.id === botMessageId);
          const raw = typeof botMsg?.msg === "string" ? botMsg.msg : "";
          const cleaned = stripToolMarkers(raw).replace(/\n{3,}/g, "\n\n").trim();
          const snippet = cleaned.length > 700 ? `${cleaned.slice(0, 700)}…` : cleaned || "(no output)";

          // Store bubble transcript for on-demand pull by source/main thread.
          if (bubble) {
            handoffBubbleStoreRef.current.set(next.id, {
              targetSessionId: runtimeId,
              targetTitle,
              summary: snippet,
              messages: bubble.messages.map((m) => ({ ...m })),
            });
          }

          // Append bubble transcript to target session for user inspection, but mark it
          // as isolated so it does not bias normal model context.
          if (targetRt && bubble) {
            const bubbleLabel = `Isolated handoff from ${next.fromTitle}`;
            const bubbleMessages: MessageType[] = [
              {
                id: Date.now() + Math.floor(Math.random() * 1000),
                type: "notice",
                model: targetRt.model?.name,
                handoffBubbleId: next.id,
                handoffBubbleSource: next.fromSessionId,
                msg: `\n**Isolated context bubble** — ${bubbleLabel}${next.reason ? ` (${next.reason})` : ""}\nThis transcript is visible for inspection but excluded from the session's normal model context.\n`,
              },
              ...bubble.messages.map((m) => ({
                ...m,
                id: m.id + Math.floor(Math.random() * 1000),
                handoffBubbleId: next.id,
                handoffBubbleSource: next.fromSessionId,
              })),
            ];
            const contextSummary: MessageType = {
              id: Date.now() + Math.floor(Math.random() * 1000),
              type: "bot",
              model: targetRt.model?.name,
              msg:
                `**Isolated handoff bubble completed** (${bubbleLabel})\n` +
                `Summary: ${snippet}\n` +
                `Full bubble transcript is visible above for inspection; it is excluded from normal model context to avoid bias.`,
            };
            rtSetMessages(runtimeId, (prev) => [...prev, ...bubbleMessages, contextSummary]);
          }

          const sourceRt = runtimesRef.current.get(next.fromSessionId);
          if (sourceRt && next.fromSessionId !== runtimeId) {
            const notice: MessageType = {
              id: Date.now() + Math.floor(Math.random() * 1000),
              type: "notice",
              model: sourceRt.model?.name,
              msg:
                `\n**Handoff completed (isolated bubble)** by "${targetTitle}" (${targetRt?.model?.name ?? bubbleRt.model?.name ?? "unknown model"}, session ${runtimeId.slice(0, 8)})\n` +
                `Handoff ID: ${next.id}\n\n` +
                `${snippet}\n\n` +
                `To pull full bubble context on demand (without dumping it into context), use read_session(session_id="${runtimeId}", handoff_id="${next.id}").\n`,
            };
            rtSetMessages(next.fromSessionId, (prev) => [...prev, notice]);
          }

          // Drain next queued handoff for the target session.
          if (targetRt && !targetRt.isGenerating) {
            setTimeout(() => drainHandoffQueueRef.current(runtimeId), 0);
          }
        });
        return;
      }

      rt.activeHandoff = next;
      syncRunningSessionIds();

      const fromLabel = next.fromModel ? `${next.fromTitle} (${next.fromModel})` : next.fromTitle;
      const handoffMsg =
        `[Handoff from ${fromLabel} — session ${next.fromSessionId}]\n` +
        (next.reason ? `Reason: ${next.reason}\n` : "") +
        `\n${next.task}\n\n` +
        `If you need more context, use read_session(session_id="${next.fromSessionId}") to pull chat from the handing-off session. ` +
        `Complete this handed-off task. When done, clearly report what was done, what changed, and any blockers.`;

      const userMsg: MessageType = { msg: handoffMsg, type: "user", id: Date.now() };
      const botMessageId = Date.now() + 1;
      const priorMessages = mapMessagesToSession(rt.messages);

      rt.redo = [];
      if (activeRuntimeIdRef.current === runtimeId) redoMessagesRef.current = [];
      rt.suppressNextAutoTurn = false;
      if (activeRuntimeIdRef.current === runtimeId) suppressNextAutoTurnRef.current = false;

      const undoKey = ++rt.turnKey;
      if (activeRuntimeIdRef.current === runtimeId) turnKeyRef.current = rt.turnKey;
      rt.userTurnKeys.set(userMsg, undoKey);

      rtSetMessages(runtimeId, (prev) => [
        ...prev,
        userMsg,
        { model: rt.model?.name, type: "bot", msg: "", id: botMessageId },
      ]);

      void runTurn(runtimeId, {
        userPrompt: handoffMsg,
        attachments: [],
        botMessageId,
        priorMessages,
        undoKey,
      }).finally(() => {
        const current = runtimesRef.current.get(runtimeId);
        if (current && !current.isGenerating && current.handoffQueue.length === 0) {
          current.activeHandoff = null;
          syncRunningSessionIds();
        }

        // Alert the source session with a summary.
        const sourceRt = runtimesRef.current.get(next.fromSessionId);
        if (sourceRt && next.fromSessionId !== runtimeId) {
          const targetMeta = sessionMetaRef.current.get(runtimeId);
          const targetTitle = targetMeta?.title || `Session ${runtimeId.slice(0, 8)}`;
          const botMsg = current?.messages.find((m) => m.id === botMessageId);
          const raw = typeof botMsg?.msg === "string" ? botMsg.msg : "";
          const cleaned = stripToolMarkers(raw)
            .replace(/\n{3,}/g, "\n\n")
            .trim();
          const snippet = cleaned.length > 700 ? `${cleaned.slice(0, 700)}…` : cleaned || "(no output)";
          const notice: MessageType = {
            id: Date.now() + Math.floor(Math.random() * 1000),
            type: "notice",
            model: sourceRt.model?.name,
            msg:
              `\n**Handoff completed** by "${targetTitle}" (${current?.model?.name ?? "unknown model"}, session ${runtimeId.slice(0, 8)})\n\n` +
              `${snippet}\n\n` +
              `You can open that session for full details, or continue here if this is enough.\n`,
          };
          rtSetMessages(next.fromSessionId, (prev) => [...prev, notice]);
        }
      });
    },
    [mapMessagesToSession, rtSetMessages, runTurn, syncRunningSessionIds],
  );
  drainHandoffQueueRef.current = drainHandoffQueue;

  const getModelResp = useCallback(async () => {
    let runtimeId = activeRuntimeIdRef.current;
    if (!runtimeId) {
      // Bootstrap a default runtime so the first message in a fresh app works
      // before SessionProvider has created/activated a named session.
      runtimeId = "__default__";
      ensureSessionRuntime(runtimeId);
      activeRuntimeIdRef.current = runtimeId;
      setActiveSessionRuntimeId(runtimeId);
    }
    const rt = runtimesRef.current.get(runtimeId);
    if (!rt || rt.isGenerating) return;

    const lastMessage = rt.messages[rt.messages.length - 1];
    if (lastMessage?.type !== "user" || typeof lastMessage.msg !== "string") return;

    const botMessageId = Date.now();
    const priorMessages = mapMessagesToSession(rt.messages.slice(0, -1));

    // A new user turn invalidates anything /redo could have restored.
    rt.redo = [];
    redoMessagesRef.current = [];
    rt.suppressNextAutoTurn = false;
    suppressNextAutoTurnRef.current = false;

    const undoKey = ++rt.turnKey;
    if (activeRuntimeIdRef.current === runtimeId) turnKeyRef.current = rt.turnKey;
    rt.userTurnKeys.set(lastMessage, undoKey);

    rtSetMessages(runtimeId!, (prev) => [
      ...prev,
      { model: rt.model?.name, type: "bot", msg: "", id: botMessageId },
    ]);

    await runTurn(runtimeId!, {
      userPrompt: lastMessage.msg.trim(),
      attachments: lastMessage.attachments ?? [],
      botMessageId,
      priorMessages,
      undoKey,
    });
  }, [ensureSessionRuntime, mapMessagesToSession, rtSetMessages, runTurn]);

  const retryMessage = useCallback(
    (botMessageId: number) => {
      const runtimeId = activeRuntimeIdRef.current;
      const rt = runtimeId ? runtimesRef.current.get(runtimeId) : undefined;
      if (!rt || rt.isGenerating) return;
      const turn = rt.lastTurn;
      if (!turn || turn.botMessageId !== botMessageId) return;

      rt.redo = [];
      redoMessagesRef.current = [];
      rtSetMessages(runtimeId!, (prev) =>
        prev.map((m) => (m.id === botMessageId ? { ...m, type: "bot", msg: "" } : m)),
      );
      void runTurn(runtimeId!, turn);
    },
    [rtSetMessages, runTurn],
  );

  const undoLastTurn = useCallback((): UndoCommandResult => {
    const runtimeId = activeRuntimeIdRef.current;
    const rt = runtimeId ? runtimesRef.current.get(runtimeId) : undefined;
    const orch = rt?.orchestrator ?? orchestrator;
    if (rt?.isGenerating) {
      return { ok: false, message: "Can't undo while Tensor is working. Stop the turn first." };
    }

    const { index: boundary, answered } = findUndoBoundary(sessionMessages);
    if (boundary < 0) return { ok: false, message: "Nothing to undo." };

    const userMessage = sessionMessages[boundary];
    const turnKey = userMessage ? (rt?.userTurnKeys ?? userTurnKeysRef.current).get(userMessage) : undefined;
    if (turnKey === undefined && answered) {
      return {
        ok: false,
        message: "Nothing to undo: this message has no file snapshot from this session.",
      };
    }

    let restored = 0;
    let skipped = 0;
    const filesUndone = turnKey !== undefined;
    if (turnKey !== undefined) {
      const result = orch.undoLastTurn(turnKey);
      if (!result.ok) {
        return {
          ok: false,
          message: "Nothing to undo: this message has no file snapshot from this session.",
        };
      }
      restored = result.restored.length;
      skipped = result.skipped.length;
    }

    const removed = sessionMessages.slice(boundary);
    const prompt = userMessage?.msg ?? "";
    const redoStack = rt?.redo ?? redoMessagesRef.current;
    redoStack.push({ messages: removed, filesUndone });
    if (rt) rt.redo = redoStack;
    redoMessagesRef.current = redoStack;
    if (rt) rt.suppressNextAutoTurn = true;
    suppressNextAutoTurnRef.current = true;
    setSessionMessages((prev) => prev.slice(0, boundary));

    const files = restored > 0 ? ` · restored ${restored} file${restored === 1 ? "" : "s"}` : "";
    const skippedText = skipped > 0 ? ` · skipped ${skipped} (binary or oversized)` : "";
    return { ok: true, message: `Undid the last message${files}${skippedText}.`, prompt };
  }, [sessionMessages]);

  const redoLastTurn = useCallback((): UndoCommandResult => {
    const runtimeId = activeRuntimeIdRef.current;
    const rt = runtimeId ? runtimesRef.current.get(runtimeId) : undefined;
    const orch = rt?.orchestrator ?? orchestrator;
    if (rt?.isGenerating) {
      return { ok: false, message: "Can't redo while Tensor is working. Stop the turn first." };
    }
    const redoStack = rt?.redo ?? redoMessagesRef.current;
    const entry = redoStack[redoStack.length - 1];
    if (!entry) return { ok: false, message: "Nothing to redo." };

    let restored = 0;
    let skipped = 0;
    if (entry.filesUndone) {
      const result = orch.redoLastTurn();
      if (!result.ok) {
        return { ok: false, message: "Nothing to redo: the file snapshot is no longer available." };
      }
      restored = result.restored.length;
      skipped = result.skipped.length;
    }

    redoStack.pop();
    if (rt) rt.redo = redoStack;
    redoMessagesRef.current = redoStack;
    if (rt) rt.suppressNextAutoTurn = true;
    suppressNextAutoTurnRef.current = true;
    setSessionMessages((prev) => [...prev, ...entry.messages]);

    const files = restored > 0 ? ` · restored ${restored} file${restored === 1 ? "" : "s"}` : "";
    const skippedText = skipped > 0 ? ` · skipped ${skipped} (binary or oversized)` : "";
    return { ok: true, message: `Redid the last message${files}${skippedText}.` };
  }, []);

  const clearUndoHistory = useCallback(() => {
    const runtimeId = activeRuntimeIdRef.current;
    const rt = runtimeId ? runtimesRef.current.get(runtimeId) : undefined;
    const orch = rt?.orchestrator ?? orchestrator;
    if (rt) rt.redo = [];
    redoMessagesRef.current = [];
    if (rt) rt.suppressNextAutoTurn = false;
    suppressNextAutoTurnRef.current = false;
    orch.clearUndoHistory();
    // A correction queued for the old transcript must not follow the user into
    // a new or resumed session.
    orch.clearSteering();
  }, []);

  const requestCompaction = useCallback(() => {
    const runtimeId = activeRuntimeIdRef.current;
    const rt = runtimeId ? runtimesRef.current.get(runtimeId) : undefined;
    const orch = rt?.orchestrator ?? orchestrator;
    if (!runtimeId || !rt) return { ok: false, message: "No active session to compact.", status: "unavailable" as const };

    if (rt.isGenerating) {
      orch.requestCompaction();
      return { ok: true, message: "Compaction requested. It will run at the next step.", status: "queued" as const };
    }

    const all = rt.messages.filter((m) => !m.hidden && (m.type === "user" || m.type === "bot") && Boolean(m.msg?.trim()));
    if (all.length < 4) {
      return { ok: false, message: "Not enough context to compact yet.", status: "noop" as const };
    }
    const modelId = rt.model?.id ?? activeModel?.id ?? "";
    if (!modelId) {
      return { ok: false, message: "Select a model before compacting.", status: "unavailable" as const };
    }

    rtSetLoading(runtimeId, true);
    void (async () => {
      try {
        if (rt.interrupted) {
          toast?.show("Compaction cancelled.", "notification");
          return;
        }
        // Keep the last N visible messages; summarize everything before them.
        const keepCount = DEFAULT_COMPACTION_KEEP_RECENT_VISIBLE;
        const oldUi = all.slice(0, -keepCount);
        const toChat = (messages: MessageType[]): ChatMessage[] =>
          messages
            .filter((msg) => (msg.type === "user" || msg.type === "bot") && Boolean(msg.msg))
            .map((message) => ({
              role: message.type === "bot" ? ("assistant" as const) : ("user" as const),
              content: stripToolCallProse(stripToolMarkers(String(message.msg ?? ""))).trim(),
            }))
            .filter((m) => m.content !== "");
        const oldChat = toChat(oldUi);
        if (oldChat.length === 0) {
          toast?.show("Not enough context to compact.", "error");
          return;
        }

        const previous = oldChat.find((m) => isCondensedSummary(m)) ?? null;
        const fresh = oldChat.filter((m) => !isCondensedSummary(m));
        const plan = { old: oldChat, fresh: fresh.length > 0 ? fresh : oldChat, previous };
        const chat = async (messages: ChatMessage[], maxTokens: number) =>
          orch.compactMessages(modelId, messages, maxTokens);
        const summary = await buildSummaryMessage(plan, chat);
        const summaryText =
          typeof summary.content === "string" ? summary.content : String(summary.content ?? "");

        // If a turn started or user interrupted while we were summarizing, don't clobber state.
        if (rt.interrupted || rt.isGenerating) {
          toast?.show("Compaction finished but was not applied because the session changed state.", "notification");
          return;
        }

        const applied = applyCompactionToTranscript({
          messages: rt.messages,
          summaryText,
          model: rt.model?.name,
          keepRecentVisible: DEFAULT_COMPACTION_KEEP_RECENT_VISIBLE,
          id: Date.now(),
        });
        rt.redo = [];
        if (activeRuntimeIdRef.current === runtimeId) redoMessagesRef.current = [];
        rtSetMessages(runtimeId, applied.messages);
        lastCompactionRef.current = {
          at: Date.now(),
          summaryMessageId: applied.summaryMessage.id,
          keptRecentVisible: DEFAULT_COMPACTION_KEEP_RECENT_VISIBLE,
        };
        orch.clearSteering();
        toast?.show("Context compacted.", "success");
      } catch (e) {
        toast?.show(e instanceof Error ? e.message : "Compaction failed.", "error");
      } finally {
        rtSetLoading(runtimeId, false);
      }
    })();

    return { ok: true, message: "Compacting context...", status: "applied" as const };
  }, [toast, activeModel, rtSetLoading, rtSetMessages]);

  useEffect(() => {
    const fetchCurrentSavedActiveAgent = async () => {
      try {
        const fileName = process.env.ACTIVE_MODEL || "ACTIVE_AGENT.json";
        const storagePath = path.join(os.homedir(), ".tensor", fileName);

        const agent = await readFromFile(storagePath);
        setActiveModel(JSON.parse(agent));
      } catch (_e) {
        toast?.show("No model selected. Use /model to pick one, or /connect to add a provider.", "notification");
      }
    };
    fetchCurrentSavedActiveAgent();
    refresh();
  }, [refresh, toast]);

  useEffect(() => {
    const lastMessage = sessionMessages[sessionMessages.length - 1];

    // /undo and /redo change the transcript on purpose. If the restored tail is
    // a user message, do not immediately answer it.
    if (suppressNextAutoTurnRef.current) {
      suppressNextAutoTurnRef.current = false;
      return;
    }

    if (activeModel && lastMessage?.type === "user" && !isGeneratingRef.current) {
      getModelResp();
    }
    // turnSeq is not read, but it is the signal that a turn settled: a message
    // typed while the previous turn was still running must be picked up as soon
    // as that turn is really done. Referencing it keeps the dependency explicit.
    void turnSeq;
  }, [sessionMessages, activeModel, getModelResp, turnSeq]);

  // The sub-agent pump runs inside the host, independently of any turn. When a child stops it
  // claims the run and calls this, so the report is appended to the transcript immediately —
  // no user message and no new turn required. It is a "notice", not a bot answer, so the
  // auto-turn effect above never fires for it and the model receives the text from
  // orchestrator.subagents.takePendingContext() instead.
  useEffect(() => {
    const orch = activeOrchestrator();
    return orch.subagents.onReport((run) => {
      const id = Date.now() + noticeSeq.current++;
      const msg: MessageType = {
        id,
        type: "notice",
        model: activeModel?.name,
        msg: formatReportForUser(run),
      };
      const rtId = activeRuntimeIdRef.current;
      if (rtId) rtSetMessages(rtId, (prev) => [...prev, msg]);
      else setSessionMessages((prev) => [...prev, msg]);
    });
  }, [activeModel, activeOrchestrator, activeSessionRuntimeId, rtSetMessages]);

  // While a turn is running, re-read the orchestrator counters so the numbers move
  // as each model call is made, not only when the whole turn finishes. The counters
  // live outside React, so something has to copy them into state.
  useEffect(() => {
    if (!respLoading) return;
    const id = setInterval(() => {
      const rtId = activeRuntimeIdRef.current;
      const rt = rtId ? runtimesRef.current.get(rtId) : undefined;
      const orch = rt?.orchestrator ?? orchestrator;
      const next = orch.getEstimatedTokens();
      setTokenStats((prev) => (sameStats(prev, next) ? prev : next));
      const baseline = rt?.turnBaseline ?? turnBaselineRef.current;
      const turnInput = Math.max(0, next.sessionInput - baseline.input);
      const turnOutput = Math.max(0, next.sessionOutput - baseline.output);

      let tokPerSec = rt?.turnTokens.tokPerSec ?? 0;
      if (rt) {
        const now = performance.now();
        const dt = Math.max(0, now - (rt.lastTokSampleAt || now));
        if (turnOutput > rt.lastTurnOutputTokens) {
          // Credit only intervals where output grew; avoids diluting tok/s with tool/wait time.
          // First output sample: don't count pre-first-token thinking time.
          rt.turnGenerationMs += rt.turnGenerationMs === 0 ? Math.min(dt, TOKEN_REFRESH_MS) : Math.min(dt, TOKEN_REFRESH_MS * 2);
        }
        rt.lastTurnOutputTokens = turnOutput;
        rt.lastTokSampleAt = now;
        if (turnOutput > 0 && rt.turnGenerationMs > 0) {
          tokPerSec = turnOutput / (rt.turnGenerationMs / 1000);
        }
      }

      const turn: TurnTokenStats = {
        input: turnInput,
        output: turnOutput,
        total: turnInput + turnOutput,
        requests: Math.max(0, next.requests - baseline.requests),
        tokPerSec,
        cachedInput: Math.max(0, (next.sessionCachedInput ?? 0) - (baseline.cachedInput ?? 0)),
        hasProviderUsage: Boolean((next as any).hasProviderUsage),
      };
      if (rt) rt.turnTokens = turn;
      setTurnTokens((prev) => (sameTurnTokens(prev, turn) ? prev : turn));
    }, TOKEN_REFRESH_MS);
    return () => clearInterval(id);
  }, [respLoading]);

  // Session cleared (/clear, new chat, etc.) → reset the orchestrator's counters
  // so the next session doesn't inherit the old totals.
  const sessionIsEmpty = sessionMessages.length === 0;
  useEffect(() => {
    if (!sessionIsEmpty) {
      skipNextEmptyResetRef.current = false;
      return;
    }
    if (isGeneratingRef.current) return;
    if (skipNextEmptyResetRef.current) {
      skipNextEmptyResetRef.current = false;
      return;
    }
    // Record whatever the session spent before its counters are reset.
    flushTokenUsage();
    const rtId = activeRuntimeIdRef.current;
    const rt = rtId ? runtimesRef.current.get(rtId) : undefined;
    const orch = rt?.orchestrator ?? orchestrator;
    orch.resetTokenStats();
    recordedTokensRef.current = { input: 0, output: 0, requests: 0 };
    if (rt) rt.recordedTokens = recordedTokensRef.current;
    setTokenStats(orch.getEstimatedTokens());
    setTurnTokens(EMPTY_TURN_TOKENS);
  }, [sessionIsEmpty, flushTokenUsage]);

  const sessionCharCount = useMemo(
    () =>
      sessionMessages.reduce(
        (total, m) =>
          m.type !== "error" && typeof m.msg === "string" ? total + m.msg.length : total,
        0,
      ),
    [sessionMessages],
  );

  // Chat history as the model receives it (errors and empty bot placeholders removed).
  const historyTokens = useMemo(
    () => estimateMessagesTokens(mapMessagesToSession(sessionMessages)),
    [sessionMessages, mapMessagesToSession],
  );

  const contextUsed = useMemo(() => {
    // The live transcript is the most accurate "context window used": it grows
    // with every read and drops when a prune or compaction removes context.
    // Before the first step, fall back to the fixed prompt + chat history.
    if (tokenStats.transcriptContext > 0) {
      return tokenStats.baseline + tokenStats.transcriptContext;
    }
    const nextRequest = tokenStats.baseline + historyTokens;
    return Math.max(tokenStats.peakContext, nextRequest);
  }, [tokenStats.baseline, tokenStats.peakContext, tokenStats.transcriptContext, historyTokens]);

  const contextLimit = useMemo(() => {
    if (!activeModel) return null;
    // The meter is normalized against the working budget, not the raw model
    // window: a 7k request on a 1M model is 7% of a 100k budget, not 0.7%.
    return contextBudget(getModelContextWindow(activeModel)).budgetTokens;
  }, [activeModel]);

  const contextPercent = useMemo(
    () => (contextLimit ? budgetPercent(contextUsed, contextLimit) : null),
    [contextUsed, contextLimit],
  );

  return (
    <ModelContext.Provider
      value={{
        models,
        loading,
        error,
        refresh,
        activeModel,
        setActiveModel,
        sessionMessages,
        setSessionMessages,
        respLoading,
        setRespLoading,
        steering,
        steer,
        interruptedStatusRef,
        cancelTurn,
        workTime: workTimer,
        setWorkTimer: setWorkTimer,
        turnTokens,
        isPlanMode: _isPlanMode,
        setIsPlanMode,
        effort,
        setEffort,
        retryMessage,
        undoLastTurn,
        redoLastTurn,
        clearUndoHistory,
        requestCompaction,
        sessionCharCount,
        tokenStats,
        captureTokenSnapshot,
        restoreTokenSnapshot,
        captureToolDiffs,
        restoreToolDiffs,
        captureCompactionMeta,
        restoreCompactionMeta,
        contextUsed,
        contextLimit,
        contextPercent,
        ensureSessionRuntime,
        activateSessionRuntime,
        adoptActiveRuntime,
        deleteSessionRuntime,
        setSessionDesiredModelId,
        getSessionRuntime,
        runningSessionIds,
        handoffRunningSessionIds,
        activeSessionRuntimeId,
        setSessionMeta,
        registerBackgroundPersist,
      }}
    >
      {children}
    </ModelContext.Provider>
  );
};
export default ModelProvider;
