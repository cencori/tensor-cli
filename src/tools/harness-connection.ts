import { env } from "node:process";

export type ConnectionState = "online" | "offline";
export type ConnectionListener = (state: ConnectionState, message: string) => void;

export interface ConnectionWatcherOptions {
  /** Probed to decide whether we are online. ANY HTTP response (even 401/404) counts as reachable. */
  probeUrls?: string[];
  probeTimeoutMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Stop waiting on a single outage after this long. */
  maxWaitMs?: number;
}

// ---------------------------------------------------------------------------
// Network error classification
//
// Only genuine transport failures count. HTTP 4xx/5xx, bad JSON, schema errors
// etc. are NOT network errors and must never trigger a reconnect wait.
// ---------------------------------------------------------------------------

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
  "ConnectionReset",
]);

const NETWORK_ERROR_NAMES = new Set(["TimeoutError", "ConnectionRefused", "ConnectionClosed"]);

const NETWORK_ERROR_MESSAGE =
  /fetch failed|failed to fetch|network|socket|econn|enotfound|eai_again|etimedout|enetunreach|ehostunreach|getaddrinfo|unable to connect|connection (?:closed|refused|reset|lost)|timed? ?out|failed to open socket/i;

/**
 * ACP adapters are local child processes, not HTTP endpoints. When one exits,
 * the SDK says "ACP connection closed"; probing the internet and retrying can
 * never fix that, and the reconnect UI makes a dead binary look like an outage.
 * Treat these as terminal provider errors so the real stderr is shown once.
 */
const ACP_PROCESS_ERROR =
  /ACP (?:connection closed|request failed|initialize failed|session\/new failed|request timed out|process exited)/i;

export function isNetworkError(err: unknown, depth = 0): boolean {
  if (err === null || err === undefined || depth > 4) return false;
  if (typeof err === "string") {
    return !ACP_PROCESS_ERROR.test(err) && NETWORK_ERROR_MESSAGE.test(err);
  }
  if (typeof err !== "object") return false;
  const e = err as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
    cause?: unknown;
    tensorAcp?: unknown;
  };
  if (e.tensorAcp === true) return false;
  if (typeof e.message === "string" && ACP_PROCESS_ERROR.test(e.message)) return false;
  if (typeof e.code === "string" && NETWORK_ERROR_CODES.has(e.code)) return true;
  if (typeof e.name === "string" && NETWORK_ERROR_NAMES.has(e.name)) return true;
  if (typeof e.message === "string" && NETWORK_ERROR_MESSAGE.test(e.message)) return true;
  return isNetworkError(e.cause, depth + 1);
}

function defaultProbeUrls(): string[] {
  const fromEnv = env.BASECODE_PROBE_URLS?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  // Two independent targets, so one provider/Cencori outage is not mistaken for "offline".
  return [env.CENCORI_BASE_URL ?? "https://cencori.com", "https://1.1.1.1"];
}

export class ConnectionWatcher {
  private state: ConnectionState = "online";
  private readonly listeners = new Set<ConnectionListener>();
  private notices: string[] = [];
  /** One shared reconnect loop, however many callers are waiting on it. */
  private loop: Promise<boolean> | null = null;
  private probeInFlight: Promise<boolean> | null = null;
  private disposed = false;
  private readonly opts: Required<ConnectionWatcherOptions>;

  constructor(options: ConnectionWatcherOptions = {}) {
    this.opts = {
      probeUrls: options.probeUrls ?? defaultProbeUrls(),
      probeTimeoutMs: options.probeTimeoutMs ?? 4_000,
      baseDelayMs: options.baseDelayMs ?? 1_000,
      maxDelayMs: options.maxDelayMs ?? 15_000,
      maxWaitMs: options.maxWaitMs ?? 5 * 60_000,
    };
  }

  get current(): ConnectionState {
    return this.state;
  }

  /** Live status for the TUI (e.g. a footer indicator). Returns an unsubscribe function. */
  subscribe(fn: ConnectionListener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** Status lines nobody has been shown yet. */
  consumeNotices(): string[] {
    const out = this.notices;
    this.notices = [];
    return out;
  }

  /** Stop all waiting. Call on app exit so nothing blocks shutdown. */
  dispose(): void {
    this.disposed = true;
  }

  /** One reachability check. Concurrent callers share the same in-flight probe. */
  probe(): Promise<boolean> {
    if (!this.probeInFlight) {
      this.probeInFlight = this.probeOnce().finally(() => {
        this.probeInFlight = null;
      });
    }
    return this.probeInFlight;
  }

  private async probeOnce(): Promise<boolean> {
    const attempts = this.opts.probeUrls.map(async (url) => {
      const res = await fetch(url, {
        method: "HEAD",
        redirect: "manual",
        signal: AbortSignal.timeout(this.opts.probeTimeoutMs),
      });
      void res.body?.cancel().catch(() => {});
      return true;
    });
    try {
      return await Promise.any(attempts);
    } catch {
      return false;
    }
  }

  /** Resolves true immediately when online; otherwise waits for the connection to return. */
  async ready(isCancelled?: () => boolean): Promise<boolean> {
    if (this.state === "online") return true;
    return this.waitUntilOnline(isCancelled);
  }

  /**
   * Call after a network error. A single probe first: if we are actually online
   * it was a blip and the caller just retries (no noise). If the probe fails we
   * flip to offline and wait with backoff until the connection returns.
   */
  async recover(isCancelled?: () => boolean): Promise<boolean> {
    if (this.disposed) return false;
    if (this.state === "online" && !this.loop) {
      if (await this.probe()) return true;
      this.setState("offline", "Connection lost, waiting to reconnect (interrupt to cancel)...");
    }
    return this.waitUntilOnline(isCancelled);
  }

  /**
   * Run `op`; on a network error, wait for the connection and retry it.
   * Non-network errors are rethrown untouched. If we already know we are
   * offline, waits BEFORE firing so no attempt is burned on a doomed request.
   */
  async run<T>(
    op: () => Promise<T>,
    o: { isCancelled?: () => boolean; maxRetries?: number } = {},
  ): Promise<T> {
    const maxRetries = o.maxRetries ?? 2;
    for (let attempt = 0; ; attempt++) {
      if (!(await this.ready(o.isCancelled))) {
        throw new Error("Offline: the connection did not come back");
      }
      try {
        return await op();
      } catch (e: unknown) {
        if (!isNetworkError(e) || attempt >= maxRetries) throw e;
        if (!(await this.recover(o.isCancelled))) throw e;
      }
    }
  }

  private waitUntilOnline(isCancelled?: () => boolean): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.state === "online" && !this.loop) return Promise.resolve(true);
    const loop = this.ensureLoop();
    return new Promise<boolean>((resolve) => {
      let poll: ReturnType<typeof setInterval> | undefined;
      const finish = (ok: boolean) => {
        if (poll) clearInterval(poll);
        resolve(ok);
      };
      // The shared loop keeps running if this caller is interrupted; only this wait ends.
      poll = setInterval(() => {
        if (this.disposed || isCancelled?.()) finish(false);
      }, 250);
      void loop.then(finish);
    });
  }

  private ensureLoop(): Promise<boolean> {
    if (this.loop) return this.loop;
    this.loop = (async () => {
      const startedAt = Date.now();
      let attempt = 0;
      try {
        while (!this.disposed) {
          if (await this.probe()) {
            this.setState("online", "Reconnected, resuming.");
            return true;
          }
          if (Date.now() - startedAt >= this.opts.maxWaitMs) {
            this.pushNotice(
              `Still offline after ${Math.round(this.opts.maxWaitMs / 60_000)} min, giving up on this request.`,
            );
            return false;
          }
          const backoff = Math.min(this.opts.maxDelayMs, this.opts.baseDelayMs * 2 ** attempt);
          attempt++;
          await this.sleep(backoff * (0.75 + Math.random() * 0.5));
        }
        return false;
      } finally {
        this.loop = null;
      }
    })();
    return this.loop;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms) as unknown as { unref?: () => void };
      t.unref?.(); // never keep the process alive just to retry
    });
  }

  private pushNotice(message: string): void {
    this.notices.push(message);
    if (this.notices.length > 20) this.notices.shift();
  }

  private setState(next: ConnectionState, message: string): void {
    if (this.state === next) return;
    this.state = next;
    this.pushNotice(message);
    for (const fn of this.listeners) {
      try {
        fn(next, message);
      } catch {
        /* a bad listener must not break the watcher */
      }
    }
  }
}

/** Process-wide singleton: the orchestrator, the vision client and the TUI all share one view of connectivity. */
export const connectionWatcher = new ConnectionWatcher();
