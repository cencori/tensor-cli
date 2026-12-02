import { randomUUID } from "node:crypto";
import { SIGNED_OUT_MESSAGE, usesDevelopmentKey } from "../server/inference";
import { getAccessToken } from "./session";

const REQUEST_TIMEOUT_MS = 20_000;

function webUrl(): string {
  return (process.env.CENCORI_WEB_URL?.trim() || "https://cencori.com").replace(/\/+$/, "");
}

/** Per-turn metering on Tensor's backend — the same route the desktop app reserves against. */
function billingTurnUrl(): string {
  return (
    process.env.CENCORI_TENSOR_BILLING_TURN_URL?.trim() ||
    process.env.CENCORI_BASECODE_BILLING_TURN_URL?.trim() ||
    `${webUrl()}/api/tensor/billing/turn`
  );
}

/** The account's plan and allowance — the same snapshot the desktop usage surface reads. */
function billingUrl(): string {
  return process.env.CENCORI_TENSOR_BILLING_URL?.trim() || `${webUrl()}/api/tensor/billing`;
}

export interface TurnReservation {
  allowed: boolean;
  /** Lease key — pass to finishBillingTurn when allowed. */
  key: string;
  /** User-facing message when !allowed. */
  error: string;
}

/** What the billing route says alongside a refusal, e.g. task_limit with the plan's counts. */
type Refusal = {
  reason?: string;
  plan?: string;
  tasks_used?: number;
  tasks_limit?: number;
  reset_at?: string;
};

function friendlyError(status: number, refusal: Refusal, body: string): string {
  if (
    status === 409 ||
    refusal.reason === "concurrency_limit" ||
    body.includes("concurrency_limit")
  ) {
    return "Another task is still running on your Tensor account. If nothing is running, restart the TUI to clear a stale turn lease, then retry.";
  }
  const reset = refusal.reset_at ? new Date(refusal.reset_at) : null;
  const resetText =
    reset && !Number.isNaN(reset.getTime())
      ? `It resets on ${reset.toLocaleDateString([], { month: "short", day: "numeric" })}`
      : "It resets soon";
  const plan = refusal.plan ? `${refusal.plan[0]?.toUpperCase()}${refusal.plan.slice(1)} ` : "";
  if (refusal.reason === "task_limit" && refusal.tasks_limit) {
    return `You've used all ${refusal.tasks_limit} tasks on your ${plan}plan. ${resetText}, or upgrade to keep going.`;
  }
  return `You've reached your Tensor ${plan}plan's usage limit. ${resetText}, or upgrade to keep going.`;
}

/**
 * Reserve a billable turn against the signed-in user's plan.
 * The opt-in development key (TENSOR_DEV=1 + CENCORI_API_KEY) skips plan quota — the gateway enforces
 * their own project's limits instead. Mirrors the desktop usageMeter.
 */
export async function reserveBillingTurn(model: string): Promise<TurnReservation> {
  const key = randomUUID();
  if (usesDevelopmentKey()) return { allowed: true, key, error: "" };

  const accessToken = await getAccessToken();
  if (!accessToken) {
    return { allowed: false, error: SIGNED_OUT_MESSAGE, key };
  }

  try {
    const response = await fetch(billingTurnUrl(), {
      body: JSON.stringify({ action: "reserve", clientTurnKey: key, model }),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const payload: unknown = await response.json().catch(() => null);
    const record = (payload ?? {}) as Refusal & { allowed?: boolean };
    if (response.ok && record.allowed) return { allowed: true, error: "", key };
    const body = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
    return {
      allowed: false,
      error: friendlyError(response.status, record, body),
      key,
    };
  } catch {
    return { allowed: false, error: "Could not reach Tensor to check your plan. Try again.", key };
  }
}

/**
 * Release reservations a previous TUI run left open.
 *
 * A reservation is closed by the turn that opened it, using a key held only in that process's
 * memory. A TUI that is killed or crashes mid-turn can never close it, so the account's
 * concurrency slot stays occupied until the lease expires — every later turn, in any session,
 * is then refused with 409 "another task is still running" while nothing is running. A freshly
 * started TUI has no turn in flight, which is what makes this safe to ask here.
 *
 * Best-effort: a failed cleanup is a lease the user meets later, not a startup error.
 */
export async function releaseStaleBillingTurns(): Promise<number> {
  if (usesDevelopmentKey()) return 0;
  const accessToken = await getAccessToken().catch(() => null);
  if (!accessToken) return 0;

  try {
    const response = await fetch(billingTurnUrl(), {
      body: JSON.stringify({ action: "release-stale" }),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return 0;
    const payload: unknown = await response.json().catch(() => null);
    if (typeof payload !== "object" || payload === null) return 0;
    const released = (payload as { released?: unknown }).released;
    return typeof released === "number" && Number.isFinite(released) ? released : 0;
  } catch {
    return 0;
  }
}

/** Release the lease — best-effort, never throws. */
export async function finishBillingTurn(key: string): Promise<void> {
  if (usesDevelopmentKey()) return;
  const accessToken = await getAccessToken().catch(() => null);
  if (!accessToken) return;
  try {
    await fetch(billingTurnUrl(), {
      body: JSON.stringify({ action: "finish", clientTurnKey: key }),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    /* lease expires server-side */
  }
}

export const TOKEN_USAGE_FIELDS = [
  "cacheWriteInputTokens",
  "cachedInputTokens",
  "inputTokens",
  "outputTokens",
  "reasoningOutputTokens",
  "totalTokens",
] as const;

export type SessionTokenUsage = { [K in (typeof TOKEN_USAGE_FIELDS)[number]]: number };

export interface BillingPlan {
  /** Legacy code: Starter and the trial both travel as `free`. Prefer `tier` when present. */
  code: "free" | "builder" | "pro" | "enterprise";
  tier?: "trial" | "starter" | "builder" | "pro" | "enterprise";
  modelPolicy: "auto" | "open_weight" | "frontier" | "custom";
  name: string;
  renewsAt: string | null;
  price?: { ngnMinor: number | null; periodDays: number; usdMinor: number | null };
}

export interface BillingSnapshot {
  plan: BillingPlan;
  usage: {
    percentageUsed: number;
    resetsAt: string | null;
    tasksUsed?: number;
    tasksLimit?: number | null;
    /** Spend across every device signed into the account, when Cencori reports it. */
    tokens?: SessionTokenUsage;
  };
}

export type BillingSnapshotResult =
  | { ok: true; snapshot: BillingSnapshot }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function accountTokens(value: unknown): SessionTokenUsage | null {
  if (!isRecord(value)) return null;
  const tokens = {} as SessionTokenUsage;
  for (const field of TOKEN_USAGE_FIELDS) {
    const count = value[field];
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return null;
    tokens[field] = count;
  }
  return tokens;
}

function planPrice(value: unknown): BillingPlan["price"] | null {
  if (!isRecord(value)) return null;
  const ngnMinor =
    typeof value.ngnMinor === "number" && Number.isFinite(value.ngnMinor) ? value.ngnMinor : null;
  const usdMinor =
    typeof value.usdMinor === "number" && Number.isFinite(value.usdMinor) ? value.usdMinor : null;
  const periodDays =
    typeof value.periodDays === "number" && Number.isFinite(value.periodDays)
      ? Math.floor(value.periodDays)
      : 0;
  if (periodDays <= 0) return null;
  return { ngnMinor, periodDays, usdMinor };
}

function snapshotError(value: unknown, fallback: string): string {
  if (!isRecord(value)) return fallback;
  const message =
    typeof value.error === "string"
      ? value.error
      : typeof value.message === "string"
        ? value.message
        : typeof value.reason === "string"
          ? value.reason
          : "";
  return message.slice(0, 300) || fallback;
}

/**
 * Load the account's plan and allowance for `/usage`.
 *
 * The route and normalization mirror `apps/desktop/src/main/accountDataHost.ts`, so the TUI and
 * desktop agree about what a plan is and how much of it is left.
 */
export async function fetchBillingSnapshot(): Promise<BillingSnapshotResult> {
  if (usesDevelopmentKey()) {
    return {
      ok: false,
      error: "Development key active (TENSOR_DEV=1) — plan usage is not billed in this mode.",
    };
  }

  const accessToken = await getAccessToken();
  if (!accessToken) return { ok: false, error: SIGNED_OUT_MESSAGE };

  let response: Response;
  try {
    response = await fetch(billingUrl(), {
      headers: { Authorization: `Bearer ${accessToken}` },
      method: "GET",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, error: "Could not reach Tensor to load your usage. Try again." };
  }

  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    return {
      ok: false,
      error:
        response.status === 401
          ? SIGNED_OUT_MESSAGE
          : snapshotError(payload, `Tensor returned HTTP ${response.status}.`),
    };
  }
  if (!isRecord(payload) || !isRecord(payload.plan) || !isRecord(payload.usage)) {
    return { ok: false, error: "Tensor returned invalid billing details." };
  }

  const { plan, usage } = payload;
  const tier = (["trial", "starter", "builder", "pro", "enterprise"] as const).find(
    (known) => known === plan.tier,
  );
  const price = planPrice(plan.price);
  const count = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  // Tasks used and their limit are reported together; a used count without a limit means nothing.
  const tasksUsed = usage.tasksLimit === undefined ? null : count(usage.tasksUsed);
  const tasksLimit = count(usage.tasksLimit);
  const tokens = accountTokens(usage.tokens);

  if (
    !["free", "builder", "pro", "enterprise"].includes(String(plan.code)) ||
    !["auto", "open_weight", "frontier", "custom"].includes(String(plan.modelPolicy)) ||
    typeof plan.name !== "string" ||
    !Number.isFinite(usage.percentageUsed)
  ) {
    return { ok: false, error: "Tensor returned invalid billing details." };
  }

  return {
    ok: true,
    snapshot: {
      plan: {
        code: plan.code as BillingPlan["code"],
        modelPolicy: plan.modelPolicy as BillingPlan["modelPolicy"],
        name: plan.name,
        renewsAt: typeof plan.renewsAt === "string" ? plan.renewsAt : null,
        ...(tier ? { tier } : {}),
        ...(price ? { price } : {}),
      },
      usage: {
        percentageUsed: Math.max(0, Math.min(100, Math.round(Number(usage.percentageUsed)))),
        resetsAt: typeof usage.resetsAt === "string" ? usage.resetsAt : null,
        ...(tasksUsed !== null ? { tasksLimit, tasksUsed } : {}),
        ...(tokens ? { tokens } : {}),
      },
    },
  };
}
