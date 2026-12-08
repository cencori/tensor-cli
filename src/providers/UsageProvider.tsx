import { TextAttributes } from "@opentui/core";
import { useBindings } from "@opentui/keymap/react";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  type BillingPlan,
  type BillingSnapshot,
  fetchBillingSnapshot,
  type SessionTokenUsage,
} from "../auth/billing";
import { getSession } from "../auth/session";
import { useAuthStatus } from "../hooks/useAuthStatus";
import {
  formatTokenCounts,
  getTokenUsageFile,
  readGlobalTokenUsage,
  readTokenUsage,
  type TokenCounts,
  type TokenUsageStore,
} from "../tools/token-usage";
import { useTheme } from "../hooks/useThemeMode";
import type { ThemeTokens } from "../../theme";
import { type ModelContextValue, useModels } from "./ModelProvider";

export type UsageStatus = "idle" | "loading" | "ready" | "error";

export type UsageContextValue = {
  isOpen: boolean;
  toggleUsage: () => void;
  status: UsageStatus;
  snapshot: BillingSnapshot | null;
  error: string | null;
  userEmail: string | null;
  /** Lifetime / monthly / weekly / daily usage across all Tensor workspaces. */
  tokenUsage: (TokenUsageStore & { folders?: number }) | null;
  refresh: () => void;
};

const UsageContext = createContext<UsageContextValue | null>(null);

export const useUsage = () => {
  const context = useContext(UsageContext);
  if (!context) {
    throw new Error("useUsage must be used within a UsageProvider");
  }
  return context;
};

/** Re-fetch on open only when the cached answer is older than this. */
const STALE_AFTER_MS = 30_000;

const createProgressBar = (usedPercent: number, totalSlots = 24): string => {
  const filledCount = Math.round((Math.min(100, Math.max(0, usedPercent)) / 100) * totalSlots);
  const emptyCount = Math.max(0, totalSlots - filledCount);
  return `[${"┃".repeat(filledCount)}${" ".repeat(emptyCount)}]`;
};

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

const formatTokens = (tokens: number): string => {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  if (tokens < 1000) return String(Math.round(tokens));
  return compact.format(tokens);
};

/** Use familiar billing shorthand while preserving unusual plan lengths exactly. */
const formatPlanPeriod = (days: number): string => {
  if (days >= 28 && days <= 31) return "mo";
  if (days === 7) return "wk";
  if (days >= 365 && days <= 366) return "yr";
  return `${days}d`;
};

/** The trial is the handful of tasks every account starts with, not a plan with no price. */
const onTrial = (plan: BillingPlan): boolean => plan.tier === "trial";

const formatPlanName = (plan: BillingPlan): string => (onTrial(plan) ? "Trial" : plan.name);

const formatPlanPrice = (plan: BillingPlan): string => {
  if (onTrial(plan)) return "A few tasks to try Tensor";
  const price = plan.price;
  if (!price) return "Custom pricing";
  const minor = price.usdMinor ?? price.ngnMinor;
  if (minor === null) return "Custom pricing";
  if (minor === 0) return "Free";
  const symbol = price.usdMinor === null ? "₦" : "$";
  const major = minor / 100;
  return `${symbol}${major % 1 === 0 ? major : major.toFixed(2)}/${formatPlanPeriod(price.periodDays)}`;
};

const formatDate = (value: string | null): string | null => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
};

const formatReset = (snapshot: BillingSnapshot): string => {
  const date = formatDate(snapshot.usage.resetsAt);
  if (!date) {
    return onTrial(snapshot.plan) ? "Included with your account" : "For the length of your plan";
  }
  return `Resets ${date}`;
};

const usageColor = (percent: number, t: ThemeTokens) =>
  percent >= 90 ? t.accentRed : percent >= 70 ? t.accentBlue : t.accentGreen;

const TokenRows = ({ tokens }: { tokens: SessionTokenUsage }) => {
  const t = useTheme();
  const models = useModels();
  const turnTokens = models?.turnTokens;
  const provenance = turnTokens?.hasProviderUsage ? "provider-reported when available" : "estimated (provider usage unavailable)";
  return (
    <box flexDirection="column">
      <text fg={t.inkMuted}>
        {`${formatTokens(tokens.totalTokens)} tokens · ${formatTokens(tokens.inputTokens)} in · ${formatTokens(tokens.outputTokens)} out`}
      </text>
      <text fg={t.inkFaint}>{`Cost/token counts: ${provenance}.`}</text>
    </box>
  );
};

const TokenUsageRow = ({
  label,
  bucket,
  color,
  muted,
}: {
  label: string;
  bucket: TokenCounts;
  color: string;
  muted: string;
}) => (
  <box flexDirection="row" alignItems="flex-start" gap={3}>
    <box width={14}>
      <text fg={muted}>{label}</text>
    </box>
    <text fg={color}>{formatTokenCounts(bucket)}</text>
  </box>
);

export const UsageModal = () => {
  const { isOpen, toggleUsage, status, snapshot, error, userEmail, tokenUsage, refresh } =
    useUsage();
  const t = useTheme();
  const authStatus = useAuthStatus();
  const { tokenStats, contextUsed, contextLimit, contextPercent, sessionCharCount } =
    useModels() as ModelContextValue;

  useBindings(
    () => ({
      priority: 3,
      enabled: isOpen,
      commands: [
        {
          name: "close",
          run() {
            toggleUsage();
          },
        },
        {
          name: "refresh",
          run() {
            refresh();
          },
        },
      ],
      bindings: [
        { key: "ctrl+x", cmd: "close" },
        { key: "ctrl+r", cmd: "refresh" },
      ],
    }),
    [isOpen, toggleUsage, refresh],
  );

  if (!isOpen) return null;

  const percent = snapshot?.usage.percentageUsed ?? 0;
  const bar = createProgressBar(percent);
  const barColor = usageColor(percent, t);
  const tasks =
    snapshot && snapshot.usage.tasksLimit !== undefined
      ? snapshot.usage.tasksLimit === null
        ? `${snapshot.usage.tasksUsed ?? 0} used · unlimited`
        : `${snapshot.usage.tasksUsed ?? 0} / ${snapshot.usage.tasksLimit} used`
      : null;
  const contextLabel =
    contextLimit !== null
      ? `${formatTokens(contextUsed)} / ${formatTokens(contextLimit)} tokens${contextPercent !== null ? ` · ${contextPercent.toFixed(1)}%` : ""
      }`
      : `${formatTokens(contextUsed)} tokens`;

  return (
    <box width="100%" paddingX={2} paddingBottom={1}>
      <box
        border
        borderColor={t.line}
        backgroundColor={t.surface}
        flexDirection="column"
        width="100%"
      >
        <box flexDirection="row" justifyContent="space-between" paddingX={1}>
          <text fg={t.inkMuted}>Usage</text>
          <text fg={t.inkFaint}>
            {status === "loading" ? "Refreshing… · " : ""}Ctrl+R refresh · Ctrl+X close
          </text>
        </box>

        <box flexDirection="column" paddingX={1} paddingY={0} gap={1}>
          <box flexDirection="column">
            <text attributes={TextAttributes.BOLD} fg={t.inkStrong}>
              Account & Usage Overview
            </text>
          </box>

          <box flexDirection="column">
            <box flexDirection="column">
              <text fg={t.inkMuted}>Signed in as</text>
              <text fg={t.accentGreen}>
                {userEmail ??
                  (authStatus === "dev"
                    ? "development key (TENSOR_DEV=1)"
                    : authStatus === "checking"
                      ? "checking…"
                      : "not signed in")}
              </text>
            </box>
            {snapshot ? (
              <box flexDirection="column">
                <text>
                  <span fg={t.inkMuted}>Plan: </span>
                  <span fg={t.accentBlue}>{formatPlanName(snapshot.plan)}</span>
                  <span fg={t.inkMuted}> · {formatPlanPrice(snapshot.plan)}</span>
                </text>
                <text fg={t.inkMuted}>{formatReset(snapshot)}</text>
              </box>
            ) : null}
          </box>

          <box flexDirection="column">
            {status === "loading" && !snapshot ? (
              <text fg={t.inkMuted}>Loading your Tensor usage…</text>
            ) : null}
            {status === "error" && error ? <text fg={t.accentRed}>{error}</text> : null}

            {snapshot ? (
              <>
                <text>
                  Plan usage: <span fg={barColor}>{bar}</span> {percent}% used · {100 - percent}%
                  left
                </text>
                {tasks ? <text fg={t.inkMuted}>Tasks: {tasks}</text> : null}
                {snapshot.usage.tokens ? (
                  <box flexDirection="column">
                    <text fg={t.inkMuted}>Account tokens (all devices):</text>
                    <TokenRows tokens={snapshot.usage.tokens} />
                  </box>
                ) : null}
              </>
            ) : null}
          </box>

          <box flexDirection="column">
            <text attributes={TextAttributes.BOLD} fg={t.inkStrong}>
              This session
            </text>
            {tokenStats.requests > 0 || sessionCharCount > 0 ? (
              <>
                <text fg={t.inkMuted}>Context: {contextLabel}</text>
                <text fg={t.inkMuted}>
                  {`${formatTokens(tokenStats.sessionInput)} input · ${formatTokens(tokenStats.sessionOutput)} output · ${tokenStats.requests} requests`}
                </text>
                <text fg={t.inkMuted}>
                  {tokenStats.cachedRequests > 0
                    ? `Cached input: ${formatTokens(tokenStats.sessionCachedInput)}${tokenStats.lastCacheHitRatio !== null
                      ? ` · last step ${(tokenStats.lastCacheHitRatio * 100).toFixed(1)}%`
                      : ""}`
                    : tokenStats.requests > 0
                      ? `Cached input: unavailable (${tokenStats.lastUsageProvider || "this provider"} does not report it)`
                      : "No requests in this session yet"}
                </text>
              </>
            ) : (
              <text fg={t.inkMuted}>No session activity yet.</text>
            )}
          </box>

          <box flexDirection="column">
            <text attributes={TextAttributes.BOLD} fg={t.inkStrong}>
              Token usage (all repos)
            </text>
            {tokenUsage ? (
              <box flexDirection="column">
                <TokenUsageRow
                  label="Lifetime"
                  bucket={tokenUsage.lifetime}
                  color={t.accentBlue}
                  muted={t.inkMuted}
                />
                <TokenUsageRow
                  label="This month"
                  bucket={tokenUsage.monthly}
                  color={t.accentGreen}
                  muted={t.inkMuted}
                />
                <TokenUsageRow
                  label="This week"
                  bucket={tokenUsage.weekly}
                  color={t.accentGreen}
                  muted={t.inkMuted}
                />
                <TokenUsageRow
                  label="Today"
                  bucket={tokenUsage.daily}
                  color={t.accentGreen}
                  muted={t.inkMuted}
                />
              </box>
            ) : (
              <text fg={t.inkMuted}>No usage recorded across Tensor repos yet.</text>
            )}
          </box>
        </box>

        <box paddingX={1} border={["top"]} borderColor={t.line}>
          <text fg={t.inkFaint}>
            <span fg={t.inkMuted}>/usage</span> — account, session, and overall token usage (all repos)
          </text>
        </box>
      </box>
    </box>
  );
};

export const UsageProvider = ({ children }: { children: React.ReactNode }) => {
  const [isOpen, setIsOpen] = useState<boolean>(false);
  const [status, setStatus] = useState<UsageStatus>("idle");
  const [snapshot, setSnapshot] = useState<BillingSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [tokenUsage, setTokenUsage] = useState<TokenUsageStore | null>(null);
  const lastFetchedAt = useRef<number>(0);
  const requestId = useRef(0);
  const loadingRef = useRef(false);

  const load = useCallback(async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    const id = ++requestId.current;
    setStatus("loading");
    setError(null);

    const [result, session] = await Promise.all([
      fetchBillingSnapshot(),
      getSession().catch(() => null),
    ]);
    if (id !== requestId.current) return;

    setUserEmail(session?.user.email ?? null);
    if (result.ok) {
      setSnapshot(result.snapshot);
      setStatus("ready");
    } else {
      setStatus("error");
      setError(result.error);
    }
    lastFetchedAt.current = Date.now();
    loadingRef.current = false;
  }, []);

  const loadTokenUsage = useCallback(async () => {
    try {
      // Global usage across all repos/workspaces where Tensor has been used.
      // (Reading per-folder also rolls expired buckets over when written.)
      setTokenUsage(await readGlobalTokenUsage());
    } catch {
      // Local accounting is best-effort; keep the last snapshot on failure.
    }
  }, []);

  const toggleUsage = useCallback(() => {
    setIsOpen((prev) => !prev);
  }, []);

  // Fetch when the panel opens, unless the last answer is still fresh. Token
  // usage is local and cheap, so it is re-read every time.
  useEffect(() => {
    if (!isOpen) return;
    void loadTokenUsage();
    if (!lastFetchedAt.current || Date.now() - lastFetchedAt.current > STALE_AFTER_MS) {
      void load();
    }
  }, [isOpen, load, loadTokenUsage]);

  const refresh = useCallback(() => {
    void load();
    void loadTokenUsage();
  }, [load, loadTokenUsage]);

  // Keep the account email fresh even when the panel is opened from a cached snapshot.
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    void getSession()
      .then((session) => {
        if (!cancelled) setUserEmail(session?.user.email ?? null);
      })
      .catch(() => { });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  return (
    <UsageContext.Provider
      value={{
        isOpen,
        toggleUsage,
        status,
        snapshot,
        error,
        userEmail,
        tokenUsage,
        refresh,
      }}
    >
      {children}
    </UsageContext.Provider>
  );
};
export default UsageProvider;
