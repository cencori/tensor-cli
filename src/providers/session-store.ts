/**
 * Session-store limits and legacy normalisation.
 *
 * A repo keeps at most {@link MAX_STORED_SESSIONS} saved sessions. Creating one
 * more evicts the oldest session, so the store cannot grow without bound.
 *
 * Older Tensor builds wrote slightly different session shapes (numeric ids,
 * `role`/`content` messages, a `{ sessions: [...] }` wrapper, or a map keyed by
 * session id). The normalisers below accept those shapes and convert them to
 * the current one, so an upgrade never makes a saved conversation disappear.
 * The helpers here are pure and free of React/FS imports so they can be tested
 * directly.
 */

import type { MessageType } from "../components/Message";
import { normalizeTokenSnapshot, type TokenSnapshot } from "../tools/token-snapshot";

/** Maximum saved sessions per workspace. */
export const MAX_STORED_SESSIONS = 15;

/** A session file never holds more than this many messages. */
export const MAX_STORED_MESSAGES = 50;

export const DEFAULT_SESSION_TITLE = "Untitled session";

export type SessionTimestamps = {
  createdAt: number;
  updatedAt: number;
};

/** Plan/build mode captured with a session, so resuming restores it. */
export type StoredSessionMode = "plan" | "build";

export type StoredSessionState =
  | "running"
  | "waiting_for_approval"
  | "completed"
  | "failed"
  | "stopped"
  | "idle";

export type StoredWorktree = {
  path: string;
  branch: string;
};

export type StoredPendingApproval = {
  summary: string;
};

/** The canonical shape written back to `SESSIONS.json`. */
export type StoredSessionRecord = SessionTimestamps & {
  id: string;
  title: string;
  messages: MessageType[];
  /**
   * Token/context counters captured with this transcript. Absent on sessions
   * saved by older builds; those fall back to a transcript-based estimate.
   */
  tokenSnapshot?: TokenSnapshot;
  /** Plan/build mode this session was last in. Absent on legacy sessions. */
  mode?: StoredSessionMode;
  /** Model selected for this session. Absent on legacy sessions. */
  modelId?: string;
  /** Persisted inline edit/write diffs keyed by tool marker id. */
  toolDiffs?: Record<string, import("../components/DiffView").FileDiff[]>;
  /** Last compaction metadata (backward-compatible, optional). */
  compaction?: {
    at: number;
    summaryMessageId?: number;
    keptRecentVisible?: number;
  };
  /** Parent session id for a fan-out child session. */
  parentId?: string;
  /** Worktree bound to this session (usually child fan-out sessions). */
  worktree?: StoredWorktree;
  /** Lifecycle state for fan-out/agent sessions. */
  state?: StoredSessionState;
  /** Pending approval/request blocking this session. */
  pendingApproval?: StoredPendingApproval;
  /** Per-session child sidebar visibility (persisted). */
  sidebarOpen?: boolean;
};

/**
 * The session's age anchor. `createdAt` is the creation order; fall back to
 * `updatedAt` for legacy entries that predate the field.
 */
const ageAnchor = (session: SessionTimestamps): number =>
  session.createdAt > 0 ? session.createdAt : session.updatedAt;

/**
 * Return at most {@link MAX_STORED_SESSIONS} sessions, dropping the oldest by
 * creation time. Input order is preserved and the input array is not mutated.
 */
export function capStoredSessions<T extends SessionTimestamps>(sessions: T[]): T[] {
  if (sessions.length <= MAX_STORED_SESSIONS) return sessions;

  const capped = [...sessions];
  while (capped.length > MAX_STORED_SESSIONS) {
    let oldestIndex = 0;
    for (let i = 1; i < capped.length; i++) {
      const candidate = capped[i] as T;
      const current = capped[oldestIndex] as T;
      if (ageAnchor(candidate) < ageAnchor(current)) oldestIndex = i;
    }
    capped.splice(oldestIndex, 1);
  }
  return capped;
}

/** Keep only the newest {@link MAX_STORED_MESSAGES} messages. */
export function capStoredMessages<T>(messages: T[]): T[] {
  return messages.length > MAX_STORED_MESSAGES ? messages.slice(-MAX_STORED_MESSAGES) : messages;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const firstString = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
};

const firstFiniteNumber = (...values: unknown[]): number | undefined => {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
};

/** Roles used by older stores, mapped onto the current message types. */
const MESSAGE_TYPE_ALIASES: Record<string, MessageType["type"]> = {
  user: "user",
  human: "user",
  prompt: "user",
  bot: "bot",
  assistant: "bot",
  ai: "bot",
  model: "bot",
  error: "error",
  notice: "notice",
  system: "notice",
  info: "notice",
};

/**
 * Pull text out of the message shapes older stores used: a plain string, an
 * OpenAI-style content-block array, or a `{ text }`/`{ content }` object.
 */
const messageText = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    const parts = value
      .map((part) => {
        if (typeof part === "string") return part;
        if (!isRecord(part)) return "";
        const text = part.text ?? part.content ?? part.value;
        return typeof text === "string" ? text : "";
      })
      .filter((part) => part.length > 0);
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (isRecord(value)) {
    const text = value.text ?? value.content ?? value.value;
    return typeof text === "string" ? text : undefined;
  }
  return undefined;
};

/**
 * Normalise one stored message. Returns null only when there is no readable
 * text at all; an unknown role or a missing id is repaired, not dropped.
 */
export function normalizeStoredMessage(value: unknown, index = 0): MessageType | null {
  if (typeof value === "string") return { id: index + 1, msg: value };
  if (!isRecord(value)) return null;

  const msg = messageText(value.msg ?? value.content ?? value.text ?? value.message ?? value.body);
  if (msg === undefined) return null;

  const rawId = firstFiniteNumber(value.id, value.messageId, value.message_id);
  const id = rawId !== undefined && Number.isInteger(rawId) && rawId >= 0 ? rawId : index + 1;

  const rawType = firstString(value.type, value.role, value.sender)?.trim().toLowerCase();
  const type = rawType ? MESSAGE_TYPE_ALIASES[rawType] : undefined;

  const model = firstString(value.model, value.modelId, value.model_id);
  const attachments = Array.isArray(value.attachments)
    ? (value.attachments as NonNullable<MessageType["attachments"]>)
    : undefined;
  const handoffBubbleId = firstString(value.handoffBubbleId, value.handoff_bubble_id);
  const handoffBubbleSource = firstString(value.handoffBubbleSource, value.handoff_bubble_source);
  const hidden = value.hidden === true;
  const excludeFromContext = value.excludeFromContext === true;

  return {
    id,
    msg,
    ...(type ? { type } : {}),
    ...(model ? { model } : {}),
    ...(attachments ? { attachments } : {}),
    ...(handoffBubbleId ? { handoffBubbleId } : {}),
    ...(handoffBubbleSource ? { handoffBubbleSource } : {}),
    ...(hidden ? { hidden: true } : {}),
    ...(excludeFromContext ? { excludeFromContext: true } : {}),
  };
}

/**
 * React keys are message ids, so duplicates from an old transcript would make
 * the picker render the wrong rows. Keep the first id and renumber collisions.
 */
const ensureUniqueMessageIds = (messages: MessageType[]): MessageType[] => {
  const used = new Set<number>();
  let next = 1;
  return messages.map((message) => {
    if (!used.has(message.id)) {
      used.add(message.id);
      next = Math.max(next, message.id + 1);
      return message;
    }
    while (used.has(next)) next += 1;
    used.add(next);
    return { ...message, id: next };
  });
};

/** A title derived from the first user message, for stores that saved none. */
export function fallbackSessionTitle(
  messages: MessageType[],
  fallback = DEFAULT_SESSION_TITLE,
): string {
  const firstUser = messages.find((message) => message.type === "user" && message.msg.trim());
  const text = (firstUser?.msg ?? fallback).replace(/\s+/g, " ").trim();
  return text.length > 48 ? `${text.slice(0, 47)}…` : text || fallback;
}

const looksLikeSession = (value: Record<string, unknown>): boolean =>
  "messages" in value ||
  "history" in value ||
  "transcript" in value ||
  "title" in value ||
  "createdAt" in value ||
  "updatedAt" in value;

/**
 * Normalise one session record.
 *
 * Accepts string or numeric ids, `sessionId`/`uuid` aliases, `created_at`
 * style timestamps, `history`/`transcript` message arrays, and messages that
 * used `role`/`content` instead of `type`/`msg`. A record is only discarded
 * when it has no id, no title and no readable messages.
 */
export function normalizeStoredSession(value: unknown, index = 0): StoredSessionRecord | null {
  if (!isRecord(value)) return null;

  const rawMessages = value.messages ?? value.history ?? value.transcript ?? value.chat;
  const messages = Array.isArray(rawMessages)
    ? capStoredMessages(
        ensureUniqueMessageIds(
          rawMessages
            .map((message, messageIndex) => normalizeStoredMessage(message, messageIndex))
            .filter((message): message is MessageType => message !== null),
        ),
      )
    : [];

  const rawId = value.id ?? value.sessionId ?? value.session_id ?? value.uuid;
  const explicitId =
    typeof rawId === "string" ? rawId.trim() : typeof rawId === "number" ? String(rawId) : "";

  const createdAt =
    firstFiniteNumber(
      value.createdAt,
      value.created_at,
      value.created,
      value.timestamp,
      value.time,
    ) ?? 0;
  const updatedAt =
    firstFiniteNumber(
      value.updatedAt,
      value.updated_at,
      value.updated,
      value.modifiedAt,
      value.lastModified,
    ) ?? createdAt;

  const rawTitle = firstString(value.title, value.name, value.subject, value.label);
  const tokenSnapshot = normalizeTokenSnapshot(
    value.tokenSnapshot ?? value.tokenStats ?? value.tokens,
  );
  const rawMode = firstString(value.mode, value.agentMode)?.trim().toLowerCase();
  const mode: StoredSessionMode | undefined =
    rawMode === "plan" || rawMode === "build" ? rawMode : undefined;
  const modelId = firstString(value.modelId, value.model_id, value.model)?.trim();
  const rawToolDiffs = isRecord(value.toolDiffs) ? (value.toolDiffs as Record<string, unknown>) : undefined;
  const toolDiffs: StoredSessionRecord["toolDiffs"] = {};
  if (rawToolDiffs) {
    const entries = Object.entries(rawToolDiffs).slice(-30); // keep most recent
    for (const [k, v] of entries) {
      if (!Array.isArray(v)) continue;
      const diffs = v
        .filter((d): d is import("../components/DiffView").FileDiff => isRecord(d) && typeof d.path === "string" && Array.isArray((d as any).rows))
        .slice(0, 20)
        .map((d) => {
          const rows = Array.isArray((d as any).rows) ? (d as any).rows.slice(0, 200) : [];
          return { ...d, rows } as import("../components/DiffView").FileDiff;
        });
      if (diffs.length > 0) toolDiffs![k] = diffs;
    }
  }

  const parentId = firstString(value.parentId, value.parent_id, value.parentSessionId)?.trim();
  const rawWorktree = isRecord(value.worktree) ? (value.worktree as Record<string, unknown>) : undefined;
  const worktreePath = rawWorktree ? firstString(rawWorktree.path, rawWorktree.dir, rawWorktree.directory)?.trim() : undefined;
  const worktreeBranch = rawWorktree ? firstString(rawWorktree.branch, rawWorktree.name)?.trim() : undefined;
  const worktree =
    worktreePath && worktreeBranch ? { path: worktreePath, branch: worktreeBranch } : undefined;

  const rawState = firstString(value.state, value.status)?.trim().toLowerCase();
  const state: StoredSessionRecord["state"] =
    rawState === "running" ||
    rawState === "waiting_for_approval" ||
    rawState === "completed" ||
    rawState === "failed" ||
    rawState === "stopped" ||
    rawState === "idle"
      ? rawState
      : undefined;

  const rawPending = isRecord(value.pendingApproval)
    ? (value.pendingApproval as Record<string, unknown>)
    : undefined;
  const pendingSummary = rawPending
    ? firstString(rawPending.summary, rawPending.title, rawPending.message)?.trim()
    : undefined;
  const pendingApproval = pendingSummary ? { summary: pendingSummary } : undefined;
  const sidebarOpen = typeof value.sidebarOpen === "boolean" ? value.sidebarOpen : undefined;

  const rawCompaction = isRecord(value.compaction) ? (value.compaction as Record<string, unknown>) : undefined;
  const compactionAt = rawCompaction ? firstFiniteNumber(rawCompaction.at, rawCompaction.timestamp) : undefined;
  const compaction =
    compactionAt !== undefined
      ? {
          at: compactionAt,
          ...(firstFiniteNumber(rawCompaction?.summaryMessageId) !== undefined
            ? { summaryMessageId: Number(firstFiniteNumber(rawCompaction?.summaryMessageId)) }
            : {}),
          ...(firstFiniteNumber(rawCompaction?.keptRecentVisible) !== undefined
            ? { keptRecentVisible: Number(firstFiniteNumber(rawCompaction?.keptRecentVisible)) }
            : {}),
        }
      : undefined;

  // A stray `{}` or a map's metadata key is not a session. Everything with an
  // id, a title or at least one readable message is kept.
  if (!explicitId && !rawTitle && messages.length === 0) return null;

  return {
    id: explicitId || `legacy-${createdAt}-${updatedAt}-${index}`,
    title: rawTitle?.trim() || fallbackSessionTitle(messages),
    createdAt,
    updatedAt,
    messages,
    ...(tokenSnapshot ? { tokenSnapshot } : {}),
    ...(mode ? { mode } : {}),
    ...(modelId ? { modelId } : {}),
    ...(toolDiffs && Object.keys(toolDiffs).length > 0 ? { toolDiffs } : {}),
    ...(compaction ? { compaction } : {}),
    ...(parentId ? { parentId } : {}),
    ...(worktree ? { worktree } : {}),
    ...(state ? { state } : {}),
    ...(pendingApproval ? { pendingApproval } : {}),
    ...(sidebarOpen !== undefined ? { sidebarOpen } : {}),
  };
}

const entriesFromContainer = (container: unknown): unknown[] => {
  if (Array.isArray(container)) return container;
  if (!isRecord(container)) return [];
  return Object.entries(container)
    .filter(([, value]) => isRecord(value))
    .map(([key, value]) => ({ id: key, ...(value as Record<string, unknown>) }));
};

/**
 * Normalise a whole `SESSIONS.json` payload.
 *
 * Accepts the current array, a single session object, a
 * `{ sessions: [...] }`/`{ history: [...] }` wrapper, or a legacy map keyed by
 * session id. Duplicate ids keep the newest copy.
 */
export function normalizeStoredSessions(raw: unknown): StoredSessionRecord[] {
  let entries: unknown[];

  if (Array.isArray(raw)) {
    entries = raw;
  } else if (isRecord(raw)) {
    const container = raw.sessions ?? raw.history ?? raw.transcript ?? raw.chat ?? raw.items;
    if (container !== undefined) {
      entries = entriesFromContainer(container);
    } else if (looksLikeSession(raw)) {
      entries = [raw];
    } else {
      entries = entriesFromContainer(raw);
    }
  } else {
    return [];
  }

  const sessions = entries
    .map((entry, index) => normalizeStoredSession(entry, index))
    .filter((session): session is StoredSessionRecord => session !== null);

  const byId = new Map<string, StoredSessionRecord>();
  for (const session of sessions) {
    const existing = byId.get(session.id);
    if (!existing || session.updatedAt >= existing.updatedAt) byId.set(session.id, session);
  }
  return [...byId.values()];
}
