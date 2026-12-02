/**
 * Serializable token/context counters for a saved session.
 *
 * A session's counters live in its own {@link TokenLedger}, but they only exist
 * in memory. Persisting this snapshot alongside the transcript lets a resumed
 * session restore its context meter instead of starting at 0%.
 *
 * The helpers here are pure so the session store can normalise legacy or
 * malformed values without importing the orchestrator.
 */

export type TokenSnapshot = {
  /** Input of the most recent request. */
  lastRequest: number;
  /** Output of the most recent request. */
  lastOutput: number;
  /** Largest single request (input + output) seen this session. */
  peakContext: number;
  /** Live transcript size in tokens, including any condensed summary. */
  transcriptContext: number;
  /** Cumulative input across all requests this session. */
  sessionInput: number;
  /** Cumulative generated output this session. */
  sessionOutput: number;
  /** Number of model requests made this session. */
  requests: number;
  /** Provider-reported cached prompt tokens for the most recent request. */
  lastCachedInput: number;
  /** Whether the most recent response carried a cached-token field. */
  lastCachedReported: boolean;
  /** Provider that answered the most recent request. */
  lastUsageProvider: string;
  /** Cumulative cached prompt tokens this session. */
  sessionCachedInput: number;
  /** Requests whose provider reported cached tokens. */
  cachedRequests: number;
  /** Requests whose provider did not report cached tokens. */
  cachedUnavailableRequests: number;
};

/** All-zero counters, used when a session has no saved snapshot. */
export function emptyTokenSnapshot(): TokenSnapshot {
  return {
    lastRequest: 0,
    lastOutput: 0,
    peakContext: 0,
    transcriptContext: 0,
    sessionInput: 0,
    sessionOutput: 0,
    requests: 0,
    lastCachedInput: 0,
    lastCachedReported: false,
    lastUsageProvider: "",
    sessionCachedInput: 0,
    cachedRequests: 0,
    cachedUnavailableRequests: 0,
  };
}

const SNAPSHOT_KEYS = [
  "lastRequest",
  "lastOutput",
  "peakContext",
  "transcriptContext",
  "sessionInput",
  "sessionOutput",
  "requests",
  "lastCachedInput",
  "lastCachedReported",
  "lastUsageProvider",
  "sessionCachedInput",
  "cachedRequests",
  "cachedUnavailableRequests",
  // Legacy aliases accepted when reading older stores.
  "lastInput",
  "context",
] as const;

/** Accept a finite, non-negative count; anything else becomes zero. */
const count = (value: unknown): number => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return 0;
};

/**
 * Normalise a persisted snapshot. Returns null when the value carries none of
 * the known fields, so a legacy session is treated as "no snapshot" (reset)
 * rather than silently restoring an empty object.
 */
export function normalizeTokenSnapshot(value: unknown): TokenSnapshot | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;

  const raw = value as Record<string, unknown>;
  if (!SNAPSHOT_KEYS.some((key) => key in raw)) return null;

  return {
    lastRequest: count(raw.lastRequest ?? raw.lastInput ?? raw.context),
    lastOutput: count(raw.lastOutput),
    peakContext: count(raw.peakContext),
    transcriptContext: count(raw.transcriptContext),
    sessionInput: count(raw.sessionInput),
    sessionOutput: count(raw.sessionOutput),
    requests: count(raw.requests),
    lastCachedInput: count(raw.lastCachedInput),
    lastCachedReported: raw.lastCachedReported === true,
    lastUsageProvider: typeof raw.lastUsageProvider === "string" ? raw.lastUsageProvider : "",
    sessionCachedInput: count(raw.sessionCachedInput),
    cachedRequests: count(raw.cachedRequests),
    cachedUnavailableRequests: count(raw.cachedUnavailableRequests),
  };
}
