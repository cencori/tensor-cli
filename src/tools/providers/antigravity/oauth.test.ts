import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_AUTHORIZE_ENDPOINT,
  ANTIGRAVITY_CLIENT_ID,
  ANTIGRAVITY_CLIENT_SECRET,
  ANTIGRAVITY_DEFAULT_PROJECT_ID,
  ANTIGRAVITY_ENDPOINT,
  ANTIGRAVITY_REDIRECT_URI,
  ANTIGRAVITY_SCOPES,
  ANTIGRAVITY_TOKEN_ENDPOINT,
  ANTIGRAVITY_USERINFO_ENDPOINT,
  clearAntigravityCaches,
  loadAntigravityAccounts,
} from "../subscriptions/antigravity";
import {
  buildAntigravityAuthUrl,
  createAntigravityPkcePair,
  exchangeAntigravityAuthorizationCode,
  runAntigravityLogin,
} from "./oauth";

const ENV_KEYS = [
  "TENSOR_ANTIGRAVITY_AUTH_FILE",
  "ANTIGRAVITY_ACCOUNTS_FILE",
  "ANTIGRAVITY_ACCESS_TOKEN",
  "ANTIGRAVITY_API_KEY",
  "ANTIGRAVITY_REFRESH_TOKEN",
  "ANTIGRAVITY_PROJECT_ID",
] as const;

const snapshot: Record<string, string | undefined> = {};
const tempDirs: string[] = [];
let storePath = "";

beforeEach(() => {
  for (const key of ENV_KEYS) {
    snapshot[key] = process.env[key];
    delete process.env[key];
  }
  const dir = mkdtempSync(join(tmpdir(), "tensor-antigravity-oauth-"));
  tempDirs.push(dir);
  storePath = join(dir, "antigravity-auth.json");
  process.env.TENSOR_ANTIGRAVITY_AUTH_FILE = storePath;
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

const jsonResponse = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });

const sha256Base64Url = (value: string): string =>
  createHash("sha256").update(value).digest("base64url");

/** Reserve a port, then release it for the login callback server. */
const freePort = async (): Promise<number> => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
};

/** Stub for the token exchange, userinfo, and project lookup calls. */
const loginFetch = (
  overrides: {
    token?: Record<string, unknown>;
    email?: string;
    projectId?: string;
    tokenStatus?: number;
  } = {},
): { fetchImpl: typeof fetch; calls: string[] } => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url === ANTIGRAVITY_TOKEN_ENDPOINT) {
      return jsonResponse(
        overrides.token ?? { access_token: "access-1", refresh_token: "refresh-1" },
        overrides.tokenStatus ? { status: overrides.tokenStatus } : {},
      );
    }
    if (url === ANTIGRAVITY_USERINFO_ENDPOINT) {
      return jsonResponse({ email: overrides.email ?? "user@example.com" });
    }
    if (url.endsWith("/v1internal:loadCodeAssist")) {
      return jsonResponse({
        cloudaicompanionProject: { id: overrides.projectId ?? "project-1" },
      });
    }
    throw new Error(`unexpected request to ${url}`);
  }) as typeof fetch;
  return { fetchImpl, calls };
};

describe("antigravity PKCE and authorization URL", () => {
  test("derives an S256 challenge from the verifier", () => {
    const pair = createAntigravityPkcePair();
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(pair.challenge).toBe(sha256Base64Url(pair.verifier));
  });

  test("builds the Google consent URL with the Antigravity client", () => {
    const url = new URL(buildAntigravityAuthUrl("verifier-1", "state-1"));

    expect(`${url.origin}${url.pathname}`).toBe(ANTIGRAVITY_AUTHORIZE_ENDPOINT);
    expect(url.searchParams.get("client_id")).toBe(ANTIGRAVITY_CLIENT_ID);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("redirect_uri")).toBe(ANTIGRAVITY_REDIRECT_URI);
    expect(url.searchParams.get("scope")).toBe(ANTIGRAVITY_SCOPES.join(" "));
    expect(url.searchParams.get("code_challenge")).toBe(sha256Base64Url("verifier-1"));
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe("state-1");
    // Offline access plus a forced consent screen is what returns a refresh token.
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
  });
});

describe("exchangeAntigravityAuthorizationCode", () => {
  test("exchanges the code for tokens and discovers the account", async () => {
    const { fetchImpl, calls } = loginFetch();

    const result = await exchangeAntigravityAuthorizationCode("code-1", "verifier-1", fetchImpl);

    expect(result).toEqual({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      email: "user@example.com",
      projectId: "project-1",
    });
    expect(calls).toContain(ANTIGRAVITY_USERINFO_ENDPOINT);
    expect(calls.some((url) => url.endsWith("/v1internal:loadCodeAssist"))).toBe(true);
  });

  test("posts an authorization_code grant with the PKCE verifier", async () => {
    let tokenBody: URLSearchParams | undefined;
    let tokenInit: RequestInit | undefined;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === ANTIGRAVITY_TOKEN_ENDPOINT) {
        tokenBody = init?.body as URLSearchParams;
        tokenInit = init;
        return jsonResponse({ access_token: "access-1", refresh_token: "refresh-1" });
      }
      if (url === ANTIGRAVITY_USERINFO_ENDPOINT) return jsonResponse({});
      return jsonResponse({});
    }) as typeof fetch;

    await exchangeAntigravityAuthorizationCode("code-1", "verifier-1", fetchImpl);

    expect(tokenInit?.method).toBe("POST");
    const headers = (tokenInit?.headers ?? {}) as Record<string, string>;
    expect(headers["Content-Type"]).toContain("application/x-www-form-urlencoded");
    expect(tokenBody?.get("client_id")).toBe(ANTIGRAVITY_CLIENT_ID);
    expect(tokenBody?.get("client_secret")).toBe(ANTIGRAVITY_CLIENT_SECRET);
    expect(tokenBody?.get("code")).toBe("code-1");
    expect(tokenBody?.get("grant_type")).toBe("authorization_code");
    expect(tokenBody?.get("redirect_uri")).toBe(ANTIGRAVITY_REDIRECT_URI);
    expect(tokenBody?.get("code_verifier")).toBe("verifier-1");
  });

  test("keeps the account usable when email lookup fails", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === ANTIGRAVITY_TOKEN_ENDPOINT) {
        return jsonResponse({ access_token: "access-1", refresh_token: "refresh-1" });
      }
      if (url === ANTIGRAVITY_USERINFO_ENDPOINT) {
        return new Response("denied", { status: 403, statusText: "Forbidden" });
      }
      return jsonResponse({ cloudaicompanionProject: "project-1" });
    }) as typeof fetch;

    const result = await exchangeAntigravityAuthorizationCode("code-1", "verifier-1", fetchImpl);

    expect(result.email).toBeUndefined();
    expect(result.projectId).toBe("project-1");
  });

  test("falls back to the reference project when discovery returns nothing", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === ANTIGRAVITY_TOKEN_ENDPOINT) {
        return jsonResponse({ access_token: "access-1", refresh_token: "refresh-1" });
      }
      if (url === ANTIGRAVITY_USERINFO_ENDPOINT) return jsonResponse({});
      return jsonResponse({});
    }) as typeof fetch;

    const result = await exchangeAntigravityAuthorizationCode("code-1", "verifier-1", fetchImpl);

    expect(result.projectId).toBe(ANTIGRAVITY_DEFAULT_PROJECT_ID);
  });

  test("fails clearly when Google returns no refresh token", async () => {
    const { fetchImpl } = loginFetch({ token: { access_token: "access-1" } });

    await expect(
      exchangeAntigravityAuthorizationCode("code-1", "verifier-1", fetchImpl),
    ).rejects.toThrow(/no refresh token.*--antigravity-auth/);
  });

  test("fails clearly when Google returns no access token", async () => {
    const { fetchImpl } = loginFetch({ token: { refresh_token: "refresh-1" } });

    await expect(
      exchangeAntigravityAuthorizationCode("code-1", "verifier-1", fetchImpl),
    ).rejects.toThrow(/no access token/);
  });

  test("includes the HTTP status and body in a failed exchange", async () => {
    const fetchImpl = (async () =>
      new Response('{"error":"invalid_grant"}', {
        status: 400,
        statusText: "Bad Request",
      })) as unknown as typeof fetch;

    await expect(
      exchangeAntigravityAuthorizationCode("stale-code", "verifier-1", fetchImpl),
    ).rejects.toThrow(/Antigravity sign-in failed \(400 Bad Request\).*invalid_grant/);
  });
});

describe("runAntigravityLogin", () => {
  test("receives the browser callback and saves the refresh token", async () => {
    const port = await freePort();
    const { fetchImpl } = loginFetch();

    let callbackResponse: Response | undefined;
    let callbackError: unknown;
    let finishCallback: () => void = () => {};
    const callbackDone = new Promise<void>((resolve) => {
      finishCallback = resolve;
    });

    const result = await runAntigravityLogin({
      port,
      fetchImpl,
      timeoutMs: 5_000,
      openBrowser: () => {},
      onUrl: (authUrl) => {
        const state = new URL(authUrl).searchParams.get("state");
        expect(state).toBeTruthy();
        const callback = new URL(`http://127.0.0.1:${port}/oauth-callback`);
        callback.searchParams.set("code", "code-1");
        callback.searchParams.set("state", state ?? "");
        void fetch(callback)
          .then((response) => {
            callbackResponse = response;
          })
          .catch((error) => {
            callbackError = error;
          })
          .finally(finishCallback);
      },
    });

    await callbackDone;
    if (callbackError) throw callbackError;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.email).toBe("user@example.com");
    expect(result.projectId).toBe("project-1");
    expect(result.path).toBe(storePath);

    expect(callbackResponse?.status).toBe(200);
    const saved = loadAntigravityAccounts(storePath);
    expect(saved.accounts[0]).toMatchObject({
      email: "user@example.com",
      refreshToken: "refresh-1",
      projectId: "project-1",
      managedProjectId: "project-1",
    });
  });

  test("rejects a callback whose state does not match", async () => {
    const port = await freePort();
    const { fetchImpl } = loginFetch();

    const result = await runAntigravityLogin({
      port,
      fetchImpl,
      timeoutMs: 5_000,
      openBrowser: () => {},
      onUrl: () => {
        const callback = new URL(`http://127.0.0.1:${port}/oauth-callback`);
        callback.searchParams.set("code", "code-1");
        callback.searchParams.set("state", "wrong-state");
        void fetch(callback).catch(() => {});
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/state mismatch/);
    expect(loadAntigravityAccounts(storePath).accounts).toHaveLength(0);
  });

  test("reports a cancelled consent screen", async () => {
    const port = await freePort();
    const { fetchImpl } = loginFetch();

    const result = await runAntigravityLogin({
      port,
      fetchImpl,
      timeoutMs: 5_000,
      openBrowser: () => {},
      onUrl: () => {
        const callback = new URL(`http://127.0.0.1:${port}/oauth-callback`);
        callback.searchParams.set("error", "access_denied");
        void fetch(callback).catch(() => {});
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/access_denied/);
  });

  test("reports a failed code exchange without saving credentials", async () => {
    const port = await freePort();
    const { fetchImpl } = loginFetch({ tokenStatus: 500 });

    const result = await runAntigravityLogin({
      port,
      fetchImpl,
      timeoutMs: 5_000,
      openBrowser: () => {},
      onUrl: (authUrl) => {
        const state = new URL(authUrl).searchParams.get("state");
        const callback = new URL(`http://127.0.0.1:${port}/oauth-callback`);
        callback.searchParams.set("code", "code-1");
        callback.searchParams.set("state", state ?? "");
        void fetch(callback).catch(() => {});
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/sign-in failed \(500/);
    expect(loadAntigravityAccounts(storePath).accounts).toHaveLength(0);
  });
});

// Keep the endpoint constant exercised so a future rename cannot silently drop it.
test("uses the daily Cloud Code endpoint for project discovery", () => {
  expect(ANTIGRAVITY_ENDPOINT).toContain("daily-cloudcode-pa.googleapis.com");
});
