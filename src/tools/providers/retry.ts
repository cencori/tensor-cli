/**
 * Jittered retry for provider API calls.
 *
 * Two goals:
 *
 * 1. A transient failure (timeout, 5xx, connection reset, per-minute 429) is
 *    retried with randomised exponential backoff instead of surfacing as a
 *    turn failure. The jitter keeps several concurrent turns from retrying in
 *    lockstep and re-creating the burst that caused the failure.
 * 2. An exhausted plan/key (402, `insufficient_quota`, billing/credit errors)
 *    is never retried. Retrying cannot fix it, and it only delays the message
 *    the user needs to see.
 *
 * Streaming note: wrap the *initial* request only. Once a stream has yielded a
 * token, a retry would duplicate output, so callers must not wrap the body
 * consumption loop.
 */

import { isNetworkError } from "../harness-connection";

export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_BASE_DELAY_MS = 500;
export const DEFAULT_MAX_DELAY_MS = 8_000;
/** Retry-After is honoured, but never for longer than this. */
const RETRY_AFTER_CAP_MS = 30_000;

const envInt = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

/** Operational knobs, so a slow link or a strict budget can tune the ladder. */
export const retryDefaults = (): Required<
  Pick<JitteredRetryOptions, "maxRetries" | "baseDelayMs" | "maxDelayMs">
> => ({
  maxRetries: envInt("TENSOR_API_RETRIES", DEFAULT_MAX_RETRIES),
  baseDelayMs: envInt("TENSOR_API_RETRY_BASE_MS", DEFAULT_BASE_DELAY_MS),
  maxDelayMs: envInt("TENSOR_API_RETRY_MAX_MS", DEFAULT_MAX_DELAY_MS),
});

export const RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set([
  408, // request timeout
  409, // conflict (rare, but provider-side)
  425, // too early
  429, // rate limited — unless the body says the quota is gone
  500,
  502,
  503,
  504,
]);

/**
 * Bodies that mean "this account has no usage left". These are terminal even
 * when the status is 429, because waiting will not restore the quota.
 */
const HARD_QUOTA_PATTERN =
  /insufficient[_\s-]?quota|exceeded your (?:current )?quota|quota[_\s-]?(?:exceeded|exhausted)|billing[_\s-]?(?:hard[_\s-]?)?limit|credit balance|out of credits|no credits|payment required|spend limit|monthly limit reached|account is not active/i;

const GRPC_RETRYABLE = new Set([
  "RESOURCE_EXHAUSTED",
  "UNAVAILABLE",
  "DEADLINE_EXCEEDED",
  "INTERNAL",
  "ABORTED",
  "UNKNOWN",
]);

const GRPC_TERMINAL = new Set([
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "NOT_FOUND",
  "FAILED_PRECONDITION",
  "ALREADY_EXISTS",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
]);

export type RetryClass = {
  retryable: boolean;
  quotaExhausted: boolean;
  status: number | null;
  retryAfterMs?: number;
};

export type JitteredRetryOptions = {
  /** Extra attempts after the first. `0` disables retrying. */
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  /** Called before each wait so the caller can log or show progress. */
  onRetry?: (attempt: number, error: unknown, delayMs: number) => void;
  /** Overrides the default classification (return false to stop immediately). */
  shouldRetry?: (error: unknown) => boolean;
};

/** A non-2xx HTTP response, kept as data so the retry layer can classify it. */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly body: string;
  readonly retryable: boolean;
  readonly quotaExhausted: boolean;
  readonly retryAfterMs?: number;

  constructor(
    provider: string,
    status: number,
    body: string,
    retryAfterMs?: number,
    message?: string,
  ) {
    const detail = body.trim();
    super(message ?? `${provider} API error (${status})${detail ? `: ${detail}` : ""}`);
    this.name = "ProviderHttpError";
    this.status = status;
    this.body = body;
    this.quotaExhausted = status === 402 || HARD_QUOTA_PATTERN.test(body);
    this.retryable = RETRYABLE_STATUS_CODES.has(status) && !this.quotaExhausted;
    this.retryAfterMs = retryAfterMs;
  }
}

export const isAbortError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  const e = error as { name?: unknown; code?: unknown };
  return e.name === "AbortError" || e.name === "TimeoutError" || e.code === "ABORT_ERR";
};

const messageOf = (error: unknown): string => {
  if (typeof error === "string") return error;
  if (typeof error !== "object" || error === null) return "";
  const e = error as { message?: unknown; cause?: unknown };
  const own = typeof e.message === "string" ? e.message : "";
  const cause = error instanceof Error && e.cause instanceof Error ? e.cause.message : "";
  return `${own} ${cause}`.trim();
};

const statusOf = (error: unknown): number | null => {
  if (typeof error !== "object" || error === null) return null;
  const e = error as Record<string, unknown>;
  const candidates = [
    e.status,
    e.statusCode,
    e.code,
    (e.response as { status?: unknown } | undefined)?.status,
    (e.error as { code?: unknown } | undefined)?.code,
    (e.cause as { status?: unknown } | undefined)?.status,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && candidate >= 100 && candidate <= 599) return candidate;
    if (typeof candidate === "string" && /^\d{3}$/.test(candidate)) return Number(candidate);
  }
  return null;
};

const grpcCodeOf = (error: unknown): string | null => {
  const text = messageOf(error);
  for (const code of [...GRPC_RETRYABLE, ...GRPC_TERMINAL]) {
    if (text.includes(code)) return code;
  }
  return null;
};

/** Decide whether an SDK/network error is worth another attempt. */
export const classifyError = (error: unknown): RetryClass => {
  if (error instanceof ProviderHttpError) {
    return {
      retryable: error.retryable,
      quotaExhausted: error.quotaExhausted,
      status: error.status,
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    };
  }

  if (isAbortError(error)) return { retryable: false, quotaExhausted: false, status: null };

  const message = messageOf(error);
  const status = statusOf(error);

  if (status !== null) {
    const quotaExhausted = status === 402 || HARD_QUOTA_PATTERN.test(message);
    return {
      status,
      quotaExhausted,
      retryable: RETRYABLE_STATUS_CODES.has(status) && !quotaExhausted,
    };
  }

  const grpc = grpcCodeOf(error);
  if (grpc !== null) {
    return {
      status: null,
      quotaExhausted: false,
      retryable: GRPC_RETRYABLE.has(grpc),
    };
  }

  if (isNetworkError(error)) return { status: null, quotaExhausted: false, retryable: true };

  if (/timeout|timed out|etimedout|econnreset|fetch failed|network/i.test(message)) {
    return { status: null, quotaExhausted: false, retryable: true };
  }

  return { status: null, quotaExhausted: false, retryable: false };
};

/** Exponential backoff with jitter, never below a small floor. */
export const jitteredDelay = (
  attempt: number,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  retryAfterMs?: number,
): number => {
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) {
    // Server asked for a specific wait; add a little jitter so clients that got
    // the same header do not wake at the exact same millisecond.
    return (
      Math.min(RETRY_AFTER_CAP_MS, Math.max(0, retryAfterMs)) + Math.floor(Math.random() * 250)
    );
  }
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  const floor = Math.min(exponential, Math.max(50, Math.round(baseDelayMs / 4)));
  return Math.round(floor + Math.random() * Math.max(0, exponential - floor));
};

export const parseRetryAfterMs = (header: string | null | undefined): number | undefined => {
  if (!header) return undefined;
  const seconds = Number.parseFloat(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, RETRY_AFTER_CAP_MS);
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs))
    return Math.max(0, Math.min(dateMs - Date.now(), RETRY_AFTER_CAP_MS));
  return undefined;
};

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Run `operation` until it succeeds, a terminal error appears, or the retry
 * budget is spent. Retries are silent unless `onRetry` is supplied.
 */
export const withJitteredRetry = async <T>(
  operation: (attempt: number) => Promise<T>,
  options: JitteredRetryOptions = {},
): Promise<T> => {
  const fallback = retryDefaults();
  const maxRetries = options.maxRetries ?? fallback.maxRetries;
  const baseDelayMs = options.baseDelayMs ?? fallback.baseDelayMs;
  const maxDelayMs = options.maxDelayMs ?? fallback.maxDelayMs;

  let lastError: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (options.signal?.aborted || isAbortError(error)) throw error;

      const verdict = classifyError(error);
      // Exhausted usage never recovers by waiting: surface it immediately.
      if (verdict.quotaExhausted) throw error;

      const retryable = options.shouldRetry ? options.shouldRetry(error) : verdict.retryable;
      if (!retryable || attempt === maxRetries) throw error;

      const delayMs = jitteredDelay(attempt, baseDelayMs, maxDelayMs, verdict.retryAfterMs);
      options.onRetry?.(attempt, error, delayMs);
      await sleep(delayMs, options.signal);
    }
  }

  throw lastError ?? new Error("Provider request failed");
};

/** Throw a classified error for a non-2xx response. Returns the response otherwise. */
export const ensureOk = async (response: Response, provider: string): Promise<Response> => {
  if (response.ok) return response;
  const body = await response.text().catch(() => "");
  throw new ProviderHttpError(
    provider,
    response.status,
    body,
    parseRetryAfterMs(response.headers.get("retry-after")),
  );
};
