/**
 * Per-repo token accounting.
 *
 * Every model request the orchestrator makes is accumulated into
 * `~/.tensor/<workspace-folder>/tokens.json`, alongside the other per-repo
 * stores (SESSIONS.json, REPO_MAP.json, MEMORY.MD). The file keeps four
 * buckets:
 *
 *   lifetime  never resets
 *   monthly   resets when the calendar month changes
 *   weekly    resets when the ISO week changes
 *   daily     resets when the local calendar day changes
 *
 * Buckets are rolled over lazily: a read or write compares the stored period
 * marker with the current one, so the file stays correct even if Tensor was
 * not running when the boundary passed.
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type TokenCounts = {
  /** Cumulative input/prompt tokens. */
  input: number;
  /** Cumulative generated output tokens. */
  output: number;
  /** input + output. */
  total: number;
  /** Number of model requests. */
  requests: number;
};

export type TokenUsagePeriod = TokenCounts & {
  /** Bucket marker: `YYYY-MM-DD` daily, `YYYY-Www` weekly, `YYYY-MM` monthly. */
  period: string;
};

export type TokenUsageStore = {
  lifetime: TokenCounts;
  monthly: TokenUsagePeriod;
  weekly: TokenUsagePeriod;
  daily: TokenUsagePeriod;
  /** ISO timestamp of the most recent write. */
  updatedAt: string;
};

/** A delta to add to every bucket. Missing fields count as zero. */
export type TokenUsageDelta = Partial<TokenCounts>;

const TOKEN_ROOT = (): string =>
  (process.env.TENSOR_TOKEN_HOME ?? "").trim() || path.join(os.homedir(), ".tensor");

/** Absolute path of the store for a workspace folder. */
export const getTokenUsageFile = (localDir: string = process.cwd()): string =>
  path.join(TOKEN_ROOT(), path.basename(path.resolve(localDir)), "tokens.json");

const pad = (value: number): string => String(value).padStart(2, "0");

/** ISO-8601 week number and its (ISO) year, both in local calendar terms. */
const isoWeek = (date: Date): { year: number; week: number } => {
  const day = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  // ISO weeks start on Monday; shift to the Thursday of the current week so
  // the year/week pair is stable at year boundaries.
  const dayNumber = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - dayNumber);
  const yearStart = new Date(Date.UTC(day.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((day.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return { year: day.getUTCFullYear(), week };
};

/** Current period markers for a given instant. */
export const periodKeys = (
  now: Date = new Date(),
): { daily: string; weekly: string; monthly: string } => {
  const year = now.getFullYear();
  const month = pad(now.getMonth() + 1);
  const { year: weekYear, week } = isoWeek(now);
  return {
    daily: `${year}-${month}-${pad(now.getDate())}`,
    weekly: `${weekYear}-W${pad(week)}`,
    monthly: `${year}-${month}`,
  };
};

const emptyCounts = (): TokenCounts => ({ input: 0, output: 0, total: 0, requests: 0 });

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

const normalizeCounts = (raw: unknown): TokenCounts => {
  const value = (raw ?? {}) as Record<string, unknown>;
  const input = count(value.input);
  const output = count(value.output);
  // Derive a missing total so old/hand-written files still display something sane.
  const total = count(value.total) || input + output;
  return { input, output, total, requests: count(value.requests) };
};

const normalizePeriod = (raw: unknown, period: string): TokenUsagePeriod => ({
  ...normalizeCounts(raw),
  period:
    typeof (raw as { period?: unknown } | null)?.period === "string"
      ? (raw as { period: string }).period
      : period,
});

/** Coerce anything read off disk into the current schema. */
export const normalizeStore = (raw: unknown, now: Date = new Date()): TokenUsageStore => {
  const keys = periodKeys(now);
  const value = (raw ?? {}) as Record<string, unknown>;
  return {
    lifetime: normalizeCounts(value.lifetime),
    monthly: normalizePeriod(value.monthly, keys.monthly),
    weekly: normalizePeriod(value.weekly, keys.weekly),
    daily: normalizePeriod(value.daily, keys.daily),
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
  };
};

/**
 * Reset any bucket whose period marker is stale. Lifetime is never reset, and
 * a bucket that is already current is returned untouched.
 */
export const applyRollover = (store: TokenUsageStore, now: Date = new Date()): TokenUsageStore => {
  const keys = periodKeys(now);
  const roll = (bucket: TokenUsagePeriod, period: string): TokenUsagePeriod =>
    bucket.period === period ? bucket : { ...emptyCounts(), period };
  return {
    lifetime: store.lifetime,
    monthly: roll(store.monthly, keys.monthly),
    weekly: roll(store.weekly, keys.weekly),
    daily: roll(store.daily, keys.daily),
    updatedAt: store.updatedAt,
  };
};

const readRaw = async (file: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null; // no file yet, or it is corrupt
  }
};

const writeStore = async (file: string, store: TokenUsageStore): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(store, null, 2), "utf8");
};

const addDelta = (bucket: TokenCounts, delta: TokenCounts): TokenCounts => ({
  input: bucket.input + delta.input,
  output: bucket.output + delta.output,
  total: bucket.total + delta.total,
  requests: bucket.requests + delta.requests,
});

const normalizeDelta = (delta: TokenUsageDelta): TokenCounts => {
  const input = count(delta.input);
  const output = count(delta.output);
  return {
    input,
    output,
    total: count(delta.total) || input + output,
    requests: count(delta.requests),
  };
};

const isEmptyDelta = (delta: TokenCounts): boolean =>
  delta.input === 0 && delta.output === 0 && delta.total === 0 && delta.requests === 0;

/**
 * Read the store for a workspace, rolling stale periods over. The rolled store
 * is written back when the file is missing or a period expired, so `/usage`
 * always reflects the current buckets.
 */
export const readTokenUsage = async (
  localDir: string = process.cwd(),
  now: Date = new Date(),
): Promise<TokenUsageStore> => {
  const file = getTokenUsageFile(localDir);
  const raw = await readRaw(file);
  const normalized = normalizeStore(raw, now);
  const rolled = applyRollover(normalized, now);

  const changed =
    raw === null ||
    rolled.daily.period !== normalized.daily.period ||
    rolled.weekly.period !== normalized.weekly.period ||
    rolled.monthly.period !== normalized.monthly.period;

  if (changed) {
    rolled.updatedAt = now.toISOString();
    await writeStore(file, rolled);
  }
  return rolled;
};

/**
 * Aggregate token usage across all workspace folders under ~/.tensor.
 * This is used for global/monthly/lifetime usage reporting.
 */
export const readGlobalTokenUsage = async (
  now: Date = new Date(),
): Promise<TokenUsageStore & { folders: number }> => {
  const root = TOKEN_ROOT();
  let files: string[] = [];
  try {
    files = (await readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => path.join(root, d.name, "tokens.json"));
  } catch {
    files = [];
  }
  const keys = periodKeys(now);
  const total: TokenUsageStore & { folders: number } = {
    lifetime: emptyCounts(),
    monthly: { ...emptyCounts(), period: keys.monthly },
    weekly: { ...emptyCounts(), period: keys.weekly },
    daily: { ...emptyCounts(), period: keys.daily },
    updatedAt: "",
    folders: 0,
  };
  for (const file of files) {
    const raw = await readRaw(file);
    if (!raw) continue;
    const rolled = applyRollover(normalizeStore(raw, now), now);
    total.lifetime = addDelta(total.lifetime, rolled.lifetime);
    total.monthly = { ...addDelta(total.monthly, rolled.monthly), period: keys.monthly };
    total.weekly = { ...addDelta(total.weekly, rolled.weekly), period: keys.weekly };
    total.daily = { ...addDelta(total.daily, rolled.daily), period: keys.daily };
    if (!total.updatedAt || (rolled.updatedAt && rolled.updatedAt > total.updatedAt)) total.updatedAt = rolled.updatedAt;
    total.folders++;
  }
  return total;
};

/** Writes are serialized so overlapping flushes cannot lose each other's delta. */
let writeChain: Promise<unknown> = Promise.resolve();

const recordNow = async (
  delta: TokenUsageDelta,
  localDir: string,
  now: Date,
): Promise<TokenUsageStore> => {
  const file = getTokenUsageFile(localDir);
  const rolled = applyRollover(normalizeStore(await readRaw(file), now), now);
  const add = normalizeDelta(delta);

  const next: TokenUsageStore = {
    lifetime: addDelta(rolled.lifetime, add),
    monthly: { ...addDelta(rolled.monthly, add), period: rolled.monthly.period },
    weekly: { ...addDelta(rolled.weekly, add), period: rolled.weekly.period },
    daily: { ...addDelta(rolled.daily, add), period: rolled.daily.period },
    updatedAt: now.toISOString(),
  };

  if (!isEmptyDelta(add)) await writeStore(file, next);
  return next;
};

/**
 * Add a token delta to the lifetime and the current daily/weekly/monthly
 * buckets. Safe to call concurrently: calls are queued in order.
 */
export const recordTokenUsage = (
  delta: TokenUsageDelta,
  localDir: string = process.cwd(),
  now: Date = new Date(),
): Promise<TokenUsageStore> => {
  const queued = writeChain.then(() => recordNow(delta, localDir, now));
  writeChain = queued.catch(() => undefined);
  return queued;
};

/** Format a bucket for display, e.g. "1.2M tokens · 900k in · 300k out · 42 requests". */
export const formatTokenCounts = (bucket: TokenCounts): string => {
  const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
  const fmt = (value: number): string =>
    !Number.isFinite(value) || value < 0
      ? "0"
      : value < 1000
        ? String(Math.round(value))
        : compact.format(value);
  return `${fmt(bucket.total)} tokens · ${fmt(bucket.input)} in · ${fmt(bucket.output)} out · ${bucket.requests} request${bucket.requests === 1 ? "" : "s"}`;
};
