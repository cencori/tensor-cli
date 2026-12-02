import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ANTIGRAVITY_CLIENT_ID,
  ANTIGRAVITY_DEFAULT_PROJECT_ID,
  ANTIGRAVITY_MODEL_PREFIX,
  ANTIGRAVITY_TOKEN_ENDPOINT,
  antigravityAccountStorePaths,
  antigravityAccountsPath,
  antigravityAcpCommand,
  antigravityAcpEnabled,
  antigravityAuthEnabled,
  antigravityAvailable,
  antigravityBackend,
  clearAntigravityCaches,
  hasAntigravityCredentials,
  hasStoredAntigravityAccount,
  loadAntigravityAccounts,
  loadFirstAntigravityAccounts,
  parseAntigravityAccountStore,
  refreshAntigravityAccessToken,
  resolveAntigravityAuth,
  saveAntigravityAccount,
  selectAntigravityAccount,
  tensorAntigravityStorePath,
  toAntigravityModelId,
  toTensorAntigravityModelId,
} from "./antigravity";

const ENV_KEYS = [
  "TENSOR_ANTIGRAVITY_AUTH",
  "TENSOR_ANTIGRAVITY_BACKEND",
  "TENSOR_ANTIGRAVITY_ACP_COMMAND",
  "ANTIGRAVITY_ACCESS_TOKEN",
  "ANTIGRAVITY_API_KEY",
  "ANTIGRAVITY_REFRESH_TOKEN",
  "ANTIGRAVITY_PROJECT_ID",
  "ANTIGRAVITY_ACCOUNTS_FILE",
  "TENSOR_ANTIGRAVITY_AUTH_FILE",
] as const;

const snapshot: Record<string, string | undefined> = {};
const tempDirs: string[] = [];
let storeDir = "";

beforeEach(() => {
  for (const key of ENV_KEYS) {
    snapshot[key] = process.env[key];
    delete process.env[key];
  }
  // Isolate both credential stores from the developer's real account files.
  storeDir = mkdtempSync(join(tmpdir(), "tensor-antigravity-home-"));
  tempDirs.push(storeDir);
  process.env.TENSOR_ANTIGRAVITY_AUTH_FILE = join(storeDir, "tensor-auth.json");
  process.env.ANTIGRAVITY_ACCOUNTS_FILE = join(storeDir, "opencode-accounts.json");
  clearAntigravityCaches();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (snapshot[key] === undefined) delete process.env[key];
    else process.env[key] = snapshot[key];
  }
  clearAntigravityCaches();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const writeStore = (path: string, contents: unknown): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(contents));
  return path;
};

const tempStore = (contents: unknown): string => {
  const dir = mkdtempSync(join(tmpdir(), "tensor-antigravity-"));
  tempDirs.push(dir);
  return writeStore(join(dir, "antigravity-accounts.json"), contents);
};

const jsonResponse = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });

describe("antigravity account store", () => {
  test("normalizes accounts and drops entries without a refresh token", () => {
    const store = parseAntigravityAccountStore({
      version: 4,
      activeIndex: 1,
      accounts: [
        {
          email: "a@example.com",
          refreshToken: " refresh-a ",
          managedProjectId: "project-a",
          enabled: true,
        },
        { email: "no-token@example.com" },
        { refreshToken: "refresh-b", enabled: false },
        "not-an-object",
      ],
    });

    expect(store.version).toBe(4);
    expect(store.activeIndex).toBe(1);
    expect(store.accounts).toHaveLength(2);
    expect(store.accounts[0]).toEqual({
      email: "a@example.com",
      refreshToken: "refresh-a",
      projectId: undefined,
      managedProjectId: "project-a",
      enabled: true,
      lastUsed: undefined,
      id: undefined,
    });
  });

  test("rejects a store without an accounts array", () => {
    expect(() => parseAntigravityAccountStore({ version: 1 })).toThrow(/no accounts array/);
    expect(() => parseAntigravityAccountStore("nope")).toThrow(/not an object/);
  });

  test("returns an empty store when the file is missing", () => {
    expect(loadAntigravityAccounts("/definitely/not/here.json")).toEqual({ accounts: [] });
  });

  test("prefers the active account and skips disabled ones", () => {
    const store = parseAntigravityAccountStore({
      activeIndex: 1,
      accounts: [
        { refreshToken: "a", enabled: true },
        { refreshToken: "b", enabled: true },
        { refreshToken: "c", enabled: false },
      ],
    });
    expect(selectAntigravityAccount(store)?.refreshToken).toBe("b");

    const noActive = parseAntigravityAccountStore({
      activeIndex: 99,
      accounts: [
        { refreshToken: "a", enabled: false },
        { refreshToken: "b", enabled: true },
      ],
    });
    expect(selectAntigravityAccount(noActive)?.refreshToken).toBe("b");
  });

  test("reports auth only when the flag or a credential is present", () => {
    expect(antigravityAuthEnabled()).toBe(false);
    process.env.TENSOR_ANTIGRAVITY_AUTH = "1";
    expect(antigravityAuthEnabled()).toBe(true);
    delete process.env.TENSOR_ANTIGRAVITY_AUTH;
    process.env.ANTIGRAVITY_REFRESH_TOKEN = "refresh";
    expect(antigravityAuthEnabled()).toBe(true);
    delete process.env.ANTIGRAVITY_REFRESH_TOKEN;

    expect(hasAntigravityCredentials()).toBe(false);
    saveAntigravityAccount({ refreshToken: "saved", email: "saved@example.com" });
    expect(antigravityAuthEnabled()).toBe(true);
    expect(hasAntigravityCredentials()).toBe(true);
  });

  test("model ids round-trip through the antigravity prefix", () => {
    expect(toAntigravityModelId("antigravity-gemini-3-pro")).toBe("gemini-3-pro");
    expect(toAntigravityModelId("gemini-3-pro")).toBe("gemini-3-pro");
    expect(toTensorAntigravityModelId("gemini-3-pro")).toBe(
      `${ANTIGRAVITY_MODEL_PREFIX}gemini-3-pro`,
    );
    expect(toTensorAntigravityModelId("antigravity-gemini-3-pro")).toBe("antigravity-gemini-3-pro");
  });
});

describe("antigravity backend selection", () => {
  test("defaults to the official ACP command", () => {
    expect(antigravityBackend()).toBe("acp");
    expect(antigravityAcpCommand()).toBe("agy acp");
  });

  test("honours the direct Cloud Code backend", () => {
    process.env.TENSOR_ANTIGRAVITY_BACKEND = "direct";
    expect(antigravityBackend()).toBe("direct");
    expect(antigravityAcpEnabled()).toBe(false);
  });

  test("treats a resolvable command as ACP-capable", () => {
    process.env.TENSOR_ANTIGRAVITY_ACP_COMMAND = JSON.stringify([process.execPath, "acp"]);
    expect(antigravityAcpEnabled()).toBe(true);
    expect(antigravityAvailable()).toBe(true);
  });

  test("reports unavailable when the command cannot be resolved", () => {
    process.env.TENSOR_ANTIGRAVITY_ACP_COMMAND = "/definitely/not/here/acp";
    expect(antigravityAcpEnabled()).toBe(false);
    expect(antigravityAvailable()).toBe(false);
  });
});

describe("antigravity credential persistence", () => {
  test("writes only the refresh token and safe metadata to Tensor's store", () => {
    const path = saveAntigravityAccount({
      email: "User@Example.com",
      refreshToken: " refresh-1 ",
      projectId: "project-1",
    });

    expect(path).toBe(tensorAntigravityStorePath());
    expect(path).toBe(join(storeDir, "tensor-auth.json"));
    const raw = JSON.parse(readFileSync(path, "utf-8")) as {
      accounts: Array<Record<string, unknown>>;
      activeIndex: number;
    };
    expect(raw.accounts[0]).toMatchObject({
      email: "User@Example.com",
      refreshToken: "refresh-1",
      projectId: "project-1",
      managedProjectId: "project-1",
      enabled: true,
    });
    // The short-lived access token is never persisted.
    expect(raw.accounts[0]?.accessToken).toBeUndefined();
    expect(raw.activeIndex).toBe(0);
  });

  test("merges a repeat sign-in by email instead of duplicating the account", () => {
    saveAntigravityAccount({
      email: "user@example.com",
      refreshToken: "one",
      projectId: "project-1",
    });
    const first = JSON.parse(readFileSync(tensorAntigravityStorePath(), "utf-8")) as {
      accounts: Array<{ addedAt: number }>;
    };
    const addedAt = first.accounts[0]?.addedAt;

    saveAntigravityAccount({
      email: "USER@example.com",
      refreshToken: "two",
      projectId: "project-2",
    });

    const store = loadAntigravityAccounts(tensorAntigravityStorePath());
    expect(store.accounts).toHaveLength(1);
    expect(store.accounts[0]).toMatchObject({
      email: "USER@example.com",
      refreshToken: "two",
      projectId: "project-2",
      managedProjectId: "project-2",
    });
    const second = JSON.parse(readFileSync(tensorAntigravityStorePath(), "utf-8")) as {
      accounts: Array<{ addedAt: number }>;
    };
    expect(second.accounts[0]?.addedAt).toBe(addedAt);
    expect(store.activeIndex).toBe(0);
  });

  test("appends a different account and makes it active", () => {
    saveAntigravityAccount({ email: "a@example.com", refreshToken: "a" });
    saveAntigravityAccount({ email: "b@example.com", refreshToken: "b" });

    const store = loadAntigravityAccounts(tensorAntigravityStorePath());
    expect(store.accounts.map((account) => account.refreshToken)).toEqual(["a", "b"]);
    expect(store.activeIndex).toBe(1);
    expect(selectAntigravityAccount(store)?.refreshToken).toBe("b");
  });

  test("replaces a corrupt Tensor store with the account just signed in", () => {
    const path = tensorAntigravityStorePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{ not json");

    saveAntigravityAccount({ email: "x@example.com", refreshToken: "fresh" });

    expect(loadAntigravityAccounts(path).accounts[0]?.refreshToken).toBe("fresh");
  });

  test("rejects an empty refresh token", () => {
    expect(() => saveAntigravityAccount({ refreshToken: "   " })).toThrow(/empty/);
    expect(existsSync(tensorAntigravityStorePath())).toBe(false);
  });

  test("prefers Tensor's store over another tool's account file", () => {
    writeStore(antigravityAccountsPath(), {
      accounts: [{ refreshToken: "opencode" }],
    });
    saveAntigravityAccount({ refreshToken: "tensor" });

    const found = loadFirstAntigravityAccounts();
    expect(found?.path).toBe(tensorAntigravityStorePath());
    expect(found?.account.refreshToken).toBe("tensor");
  });

  test("falls back to another tool's store when Tensor's is unreadable", () => {
    const path = tensorAntigravityStorePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{ broken");
    writeStore(antigravityAccountsPath(), {
      accounts: [{ refreshToken: "opencode" }],
    });

    expect(loadFirstAntigravityAccounts()?.account.refreshToken).toBe("opencode");
  });

  test("reports no stored account when the only store is unreadable", () => {
    const path = tensorAntigravityStorePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{ broken");

    expect(hasStoredAntigravityAccount()).toBe(false);
  });

  test("updates a rotated refresh token by its previous value", () => {
    saveAntigravityAccount({ refreshToken: "old-token" });
    saveAntigravityAccount({ refreshToken: "new-token", previousRefreshToken: "old-token" });

    const store = loadAntigravityAccounts(tensorAntigravityStorePath());
    expect(store.accounts).toHaveLength(1);
    expect(store.accounts[0]?.refreshToken).toBe("new-token");
  });

  test("searches Tensor's store before the ANTIGRAVITY_ACCOUNTS_FILE override", () => {
    const file = tempStore({ accounts: [{ refreshToken: "explicit" }] });
    process.env.ANTIGRAVITY_ACCOUNTS_FILE = file;
    saveAntigravityAccount({ refreshToken: "tensor" });

    expect(antigravityAccountStorePaths()).toEqual([tensorAntigravityStorePath(), file]);
    expect(loadFirstAntigravityAccounts()?.account.refreshToken).toBe("tensor");
  });
});

describe("refreshAntigravityAccessToken", () => {
  test("exchanges a refresh token and caches the result", async () => {
    let calls = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls++;
      expect(String(input)).toBe(ANTIGRAVITY_TOKEN_ENDPOINT);
      expect(init?.method).toBe("POST");
      const body = init?.body as URLSearchParams;
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("refresh-token");
      expect(body.get("client_id")).toBe(ANTIGRAVITY_CLIENT_ID);
      return jsonResponse({
        access_token: "access-1",
        expires_in: 3600,
        refresh_token: "rotated",
      });
    }) as typeof fetch;

    const first = await refreshAntigravityAccessToken("refresh-token", fetchImpl);
    const second = await refreshAntigravityAccessToken("refresh-token", fetchImpl);

    expect(calls).toBe(1);
    expect(first.accessToken).toBe("access-1");
    expect(first.refreshToken).toBe("rotated");
    expect(second.accessToken).toBe("access-1");
    expect(first.expiry).toBeGreaterThan(Date.now());
  });

  test("surfaces an invalid_grant as a re-authentication hint", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        statusText: "Bad Request",
      })) as unknown as typeof fetch;

    await expect(refreshAntigravityAccessToken("stale", fetchImpl)).rejects.toThrow(
      /invalid_grant.*re-authenticate/,
    );
  });

  test("rejects an empty refresh token", async () => {
    await expect(refreshAntigravityAccessToken("   ")).rejects.toThrow(/empty/);
  });
});

describe("resolveAntigravityAuth", () => {
  test("uses an explicit access token and project id without network calls", async () => {
    process.env.ANTIGRAVITY_ACCESS_TOKEN = "access-token";
    process.env.ANTIGRAVITY_PROJECT_ID = "my-project";

    const auth = await resolveAntigravityAuth({
      fetchImpl: (async () => {
        throw new Error("network should not be used");
      }) as unknown as typeof fetch,
    });

    expect(auth).toMatchObject({
      accessToken: "access-token",
      projectId: "my-project",
      source: "access-token",
    });
  });

  test("refreshes an account-file refresh token and uses its managed project", async () => {
    const file = tempStore({
      activeIndex: 0,
      accounts: [
        { refreshToken: "file-refresh", managedProjectId: "managed-project", enabled: true },
        { refreshToken: "other", enabled: false },
      ],
    });

    const auth = await resolveAntigravityAuth({
      storePath: file,
      fetchImpl: (async () =>
        jsonResponse({ access_token: "file-access", expires_in: 3600 })) as unknown as typeof fetch,
    });

    expect(auth).toMatchObject({
      accessToken: "file-access",
      projectId: "managed-project",
      refreshToken: "file-refresh",
      source: "accounts-file",
    });
  });

  test("persists a rotated refresh token in Tensor's own store", async () => {
    saveAntigravityAccount({
      email: "user@example.com",
      refreshToken: "old-refresh",
      projectId: "project-1",
    });

    const auth = await resolveAntigravityAuth({
      fetchImpl: (async () =>
        jsonResponse({
          access_token: "access-1",
          expires_in: 3600,
          refresh_token: "rotated-refresh",
        })) as unknown as typeof fetch,
    });

    expect(auth.refreshToken).toBe("rotated-refresh");
    const store = loadAntigravityAccounts(tensorAntigravityStorePath());
    expect(store.accounts).toHaveLength(1);
    expect(store.accounts[0]).toMatchObject({
      email: "user@example.com",
      refreshToken: "rotated-refresh",
      projectId: "project-1",
    });
  });

  test("copies a rotated token from another tool's store without editing that file", async () => {
    const sharedPath = antigravityAccountsPath();
    writeStore(sharedPath, {
      accounts: [
        {
          email: "shared@example.com",
          refreshToken: "shared-refresh",
          managedProjectId: "project-1",
        },
      ],
    });

    const auth = await resolveAntigravityAuth({
      fetchImpl: (async () =>
        jsonResponse({
          access_token: "access-1",
          expires_in: 3600,
          refresh_token: "rotated-refresh",
        })) as unknown as typeof fetch,
    });

    expect(auth.source).toBe("accounts-file");
    const tensorStore = loadAntigravityAccounts(tensorAntigravityStorePath());
    expect(tensorStore.accounts[0]?.refreshToken).toBe("rotated-refresh");

    const sharedStore = JSON.parse(readFileSync(sharedPath, "utf-8")) as {
      accounts: Array<{ refreshToken: string }>;
    };
    expect(sharedStore.accounts[0]?.refreshToken).toBe("shared-refresh");
  });

  test("does not create a Tensor store when Google does not rotate", async () => {
    writeStore(antigravityAccountsPath(), {
      accounts: [{ refreshToken: "unchanged-refresh", managedProjectId: "project-1" }],
    });

    await resolveAntigravityAuth({
      fetchImpl: (async () =>
        jsonResponse({ access_token: "access-1", expires_in: 3600 })) as unknown as typeof fetch,
    });

    expect(existsSync(tensorAntigravityStorePath())).toBe(false);
  });

  test("discovers a project through loadCodeAssist when the account has none", async () => {
    const file = tempStore({ accounts: [{ refreshToken: "file-refresh" }] });
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url === ANTIGRAVITY_TOKEN_ENDPOINT) {
        return jsonResponse({ access_token: "file-access", expires_in: 3600 });
      }
      return jsonResponse({ cloudaicompanionProject: { id: "discovered-project" } });
    }) as unknown as typeof fetch;

    const auth = await resolveAntigravityAuth({ storePath: file, fetchImpl });

    expect(auth.projectId).toBe("discovered-project");
    expect(urls.some((url) => url.endsWith("/v1internal:loadCodeAssist"))).toBe(true);
  });

  test("falls back to the reference project when discovery returns nothing", async () => {
    const file = tempStore({ accounts: [{ refreshToken: "file-refresh" }] });
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input) === ANTIGRAVITY_TOKEN_ENDPOINT) {
        return jsonResponse({ access_token: "file-access", expires_in: 3600 });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const auth = await resolveAntigravityAuth({ storePath: file, fetchImpl });
    expect(auth.projectId).toBe(ANTIGRAVITY_DEFAULT_PROJECT_ID);
  });

  test("explains how to provide credentials when none exist", async () => {
    const file = tempStore({ accounts: [] });
    await expect(resolveAntigravityAuth({ storePath: file })).rejects.toThrow(
      /No Antigravity credentials found/,
    );
  });
});
