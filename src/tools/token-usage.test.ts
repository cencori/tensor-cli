import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  applyRollover,
  formatTokenCounts,
  getTokenUsageFile,
  normalizeStore,
  periodKeys,
  readTokenUsage,
  recordTokenUsage,
  type TokenUsageStore,
} from "./token-usage";

let home: string;
const previousHome = process.env.TENSOR_TOKEN_HOME;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "tensor-tokens-"));
  process.env.TENSOR_TOKEN_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.TENSOR_TOKEN_HOME;
  else process.env.TENSOR_TOKEN_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const workspace = (name: string): string => path.join(home, "workspaces", name);

const emptyStore = (): TokenUsageStore => ({
  lifetime: { input: 0, output: 0, total: 0, requests: 0 },
  monthly: { input: 0, output: 0, total: 0, requests: 0, period: "2021-01" },
  weekly: { input: 0, output: 0, total: 0, requests: 0, period: "2021-W01" },
  daily: { input: 0, output: 0, total: 0, requests: 0, period: "2021-01-04" },
  updatedAt: "",
});

describe("token usage store", () => {
  test("keeps the store under ~/.tensor/<workspace-folder>/tokens.json", () => {
    const file = getTokenUsageFile(workspace("my-project"));
    expect(file).toBe(path.join(home, "my-project", "tokens.json"));
  });

  test("computes local daily, ISO weekly and monthly period keys", () => {
    expect(periodKeys(new Date(2021, 0, 4))).toEqual({
      daily: "2021-01-04",
      weekly: "2021-W01",
      monthly: "2021-01",
    });
    // 2020-12-31 belongs to ISO week 53 of 2020.
    expect(periodKeys(new Date(2020, 11, 31)).weekly).toBe("2020-W53");
  });

  test("rollover clears expired buckets but keeps lifetime", () => {
    const store = emptyStore();
    store.lifetime = { input: 100, output: 50, total: 150, requests: 4 };
    store.monthly = { input: 40, output: 10, total: 50, requests: 2, period: "2000-01" };
    store.daily = { input: 5, output: 1, total: 6, requests: 1, period: "2000-01-01" };

    const rolled = applyRollover(store, new Date(2021, 0, 4));
    expect(rolled.lifetime).toEqual(store.lifetime);
    expect(rolled.monthly).toEqual({
      input: 0,
      output: 0,
      total: 0,
      requests: 0,
      period: "2021-01",
    });
    expect(rolled.daily).toEqual({
      input: 0,
      output: 0,
      total: 0,
      requests: 0,
      period: "2021-01-04",
    });
    expect(rolled.weekly.period).toBe("2021-W01");
  });

  test("creates the file on first read", async () => {
    const dir = workspace("fresh");
    const store = await readTokenUsage(dir, new Date(2021, 0, 4));
    expect(store.lifetime.total).toBe(0);
    const onDisk = JSON.parse(await readFile(getTokenUsageFile(dir), "utf8"));
    expect(onDisk.daily.period).toBe("2021-01-04");
  });

  test("accumulates into lifetime and every current bucket", async () => {
    const dir = workspace("accumulate");
    const now = new Date(2021, 0, 4);
    await recordTokenUsage({ input: 10, output: 5, total: 15, requests: 1 }, dir, now);
    await recordTokenUsage({ input: 20, output: 10, total: 30, requests: 2 }, dir, now);

    const store = await readTokenUsage(dir, now);
    expect(store.lifetime).toEqual({ input: 30, output: 15, total: 45, requests: 3 });
    expect(store.monthly.total).toBe(45);
    expect(store.weekly.total).toBe(45);
    expect(store.daily.total).toBe(45);
  });

  test("derives total when the delta omits it", async () => {
    const dir = workspace("derive");
    const now = new Date(2021, 0, 4);
    const store = await recordTokenUsage({ input: 7, output: 3, requests: 1 }, dir, now);
    expect(store.lifetime.total).toBe(10);
  });

  test("rolls over on write while preserving lifetime", async () => {
    const dir = workspace("rollover");
    await recordTokenUsage(
      { input: 10, output: 5, total: 15, requests: 1 },
      dir,
      new Date(2021, 0, 4),
    );
    const store = await recordTokenUsage(
      { input: 3, output: 2, total: 5, requests: 1 },
      dir,
      new Date(2021, 1, 10),
    );

    expect(store.lifetime).toEqual({ input: 13, output: 7, total: 20, requests: 2 });
    expect(store.monthly).toMatchObject({ total: 5, period: "2021-02" });
    expect(store.weekly.total).toBe(5);
    expect(store.daily).toMatchObject({ total: 5, period: "2021-02-10" });
  });

  test("serializes concurrent writes instead of losing deltas", async () => {
    const dir = workspace("concurrent");
    const now = new Date(2021, 0, 4);
    await Promise.all(
      Array.from({ length: 6 }, () =>
        recordTokenUsage({ input: 1, output: 0, total: 1, requests: 1 }, dir, now),
      ),
    );
    const store = await readTokenUsage(dir, now);
    expect(store.lifetime.total).toBe(6);
    expect(store.lifetime.requests).toBe(6);
  });

  test("recovers from a corrupt file", async () => {
    const dir = workspace("corrupt");
    const file = getTokenUsageFile(dir);
    await writeFile(file, "{not json", "utf8").catch(async () => {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "{not json", "utf8");
    });

    const store = await readTokenUsage(dir, new Date(2021, 0, 4));
    expect(store.lifetime.total).toBe(0);
    expect(JSON.parse(await readFile(file, "utf8")).daily.period).toBe("2021-01-04");
  });

  test("normalizes partial or handwritten files", () => {
    const store = normalizeStore(
      { lifetime: { input: 12, output: 8 }, daily: { period: "2021-01-04", input: 2 } },
      new Date(2021, 0, 4),
    );
    expect(store.lifetime.total).toBe(20);
    expect(store.daily.total).toBe(2);
    expect(store.weekly.period).toBe("2021-W01");
  });

  test("formats a bucket for display", () => {
    expect(formatTokenCounts({ input: 1500, output: 500, total: 2000, requests: 1 })).toBe(
      "2K tokens · 1.5K in · 500 out · 1 request",
    );
  });
});
