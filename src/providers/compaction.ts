import { COMPACTION_MARKER } from "../tools/harness-condense";
import type { MessageType } from "../components/Message";

export const DEFAULT_COMPACTION_KEEP_RECENT_VISIBLE = 2;

export function isCompactionSummaryMessage(msg: MessageType | undefined | null): boolean {
  return Boolean(
    msg &&
      msg.type === "bot" &&
      !msg.hidden &&
      typeof msg.msg === "string" &&
      msg.msg.includes(COMPACTION_MARKER),
  );
}

/** Find the latest compaction summary index in a transcript. */
export function findLatestCompactionMarkerIndex(messages: MessageType[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isCompactionSummaryMessage(messages[i])) return i;
  }
  return -1;
}

/**
 * Pick visible messages to keep verbatim after compaction.
 * Keeps the most recent N visible non-hidden messages (errors excluded only by caller choice).
 */
export function selectCompactionTail(
  messages: MessageType[],
  keepRecentVisible = DEFAULT_COMPACTION_KEEP_RECENT_VISIBLE,
): MessageType[] {
  const visible = messages.filter((m) => !m.hidden);
  return visible.slice(-Math.max(0, keepRecentVisible));
}

export function buildCompactionSummaryMessage(params: {
  id: number;
  summaryText: string;
  model?: string;
}): MessageType {
  return {
    id: params.id,
    type: "bot",
    msg: `${COMPACTION_MARKER}\n\n${params.summaryText}`,
    model: params.model,
  };
}

/**
 * Apply a compaction summary to a transcript:
 * - marks older non-hidden messages as excludeFromContext (except kept tail)
 * - appends the summary message
 */
export function applyCompactionToTranscript(params: {
  messages: MessageType[];
  summaryText: string;
  model?: string;
  keepRecentVisible?: number;
  id?: number;
}): { messages: MessageType[]; summaryMessage: MessageType; keptIds: number[] } {
  const keep = selectCompactionTail(params.messages, params.keepRecentVisible ?? DEFAULT_COMPACTION_KEEP_RECENT_VISIBLE);
  const tailIds = new Set(keep.map((m) => m.id));
  const compacted = params.messages.map((m) =>
    tailIds.has(m.id) || m.hidden ? m : { ...m, excludeFromContext: true },
  );
  const summaryMessage = buildCompactionSummaryMessage({
    id: params.id ?? Date.now(),
    summaryText: params.summaryText,
    model: params.model,
  });
  return { messages: [...compacted, summaryMessage], summaryMessage, keptIds: [...tailIds] };
}

/**
 * Mark all messages before the latest compaction marker as excluded from model context.
 * Used after in-loop/busy compaction inserted the summary into the transcript.
 */
export function markMessagesExcludedBeforeCompaction(messages: MessageType[]): MessageType[] {
  const markerIdx = findLatestCompactionMarkerIndex(messages);
  if (markerIdx <= 0) return messages;
  let changed = false;
  const next = messages.map((m, i) => {
    if (i < markerIdx && !m.hidden && !m.excludeFromContext) {
      changed = true;
      return { ...m, excludeFromContext: true };
    }
    return m;
  });
  return changed ? next : messages;
}
