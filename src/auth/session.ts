import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DEFAULT_WEB_URL = "https://cencori.com";
const FLOW_MAX_AGE_MS = 10 * 60 * 1000;
/** Refresh while this close to expiry — mirrors the desktop auth host. */
const REFRESH_WINDOW_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 20_000;
const LOOPBACK_PATH = "/auth/callback";

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

export interface StoredSession {
  accessToken: string;
  /** Gateway credential, issued once at sign-in and carried across refreshes. */
  apiKey?: string | null;
  expiresAt: number;
  refreshToken: string;
  user: SessionUser;
}

export type AuthResult = { ok: true; user: SessionUser } | { ok: false; error: string };

function webUrl(): string {
  return (process.env.CENCORI_WEB_URL?.trim() || DEFAULT_WEB_URL).replace(/\/$/, "");
}

function apiUrl(): string {
  return process.env.CENCORI_AUTH_API_URL?.trim() || `${webUrl()}/api/basecode/auth`;
}

function portalUrl(): string {
  return process.env.CENCORI_AUTH_PORTAL_URL?.trim() || `${webUrl()}/basecode/sign-in`;
}

function basecodeHome(): string {
  return path.join(os.homedir(), ".basecode");
}

function storedPath(name: string): string {
  return path.join(basecodeHome(), `${name}.json`);
}

async function writeStored(name: string, value: unknown): Promise<void> {
  await mkdir(basecodeHome(), { recursive: true, mode: 0o700 });
  const target = storedPath(name);
  const tmp = `${target}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await rename(tmp, target);
}

async function readStored<T>(name: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(storedPath(name), "utf8")) as T;
  } catch {
    return null;
  }
}

async function deleteStored(name: string): Promise<void> {
  try {
    await unlink(storedPath(name));
  } catch {
    /* already gone */
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function base64Url(value: Uint8Array): string {
  return Buffer.from(value).toString("base64url");
}

function sameSecret(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseUserInfo(value: unknown): SessionUser | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.email !== "string") {
    return null;
  }
  const email = value.email.trim();
  if (!email || email.length > 320) return null;
  const metadata = isRecord(value.user_metadata) ? value.user_metadata : {};
  const claimedName =
    (typeof metadata.full_name === "string" && metadata.full_name.trim()) ||
    (typeof metadata.name === "string" && metadata.name.trim()) ||
    "";
  const avatar =
    (typeof metadata.avatar_url === "string" && metadata.avatar_url) ||
    (typeof metadata.picture === "string" && metadata.picture) ||
    null;
  return {
    avatarUrl: typeof avatar === "string" && avatar.startsWith("https://") ? avatar : null,
    email,
    id: value.id,
    name: claimedName.slice(0, 160) || email.split("@")[0] || "Basecode user",
  };
}

function responseError(value: unknown, fallback: string): string {
  if (!isRecord(value)) return fallback;
  if (typeof value.error_description === "string") return value.error_description.slice(0, 300);
  if (typeof value.error === "string") return value.error.slice(0, 300);
  if (typeof value.message === "string") return value.message.slice(0, 300);
  return fallback;
}

async function requestSession(
  action: "exchange" | "refresh",
  body: Record<string, string>,
): Promise<{
  access_token: string;
  api_key?: string | null;
  expires_in: number;
  refresh_token: string;
  user: unknown;
}> {
  const response = await fetch(`${apiUrl()}/${action}`, {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const payload: unknown = await response.json().catch(() => null);
  if (
    (action === "refresh" && (response.status === 400 || response.status === 401)) ||
    !response.ok
  ) {
    if (action === "refresh" && (response.status === 400 || response.status === 401)) {
      throw new SessionExpiredError("Session expired — please run /login again.");
    }
    throw new Error(responseError(payload, `Sign-in request failed (HTTP ${response.status}).`));
  }
  if (
    !isRecord(payload) ||
    typeof payload.access_token !== "string" ||
    typeof payload.refresh_token !== "string" ||
    typeof payload.expires_in !== "number" ||
    !Number.isFinite(payload.expires_in) ||
    payload.expires_in <= 0
  ) {
    throw new Error("Cencori returned an invalid auth response.");
  }
  return {
    access_token: payload.access_token,
    api_key: typeof payload.api_key === "string" && payload.api_key ? payload.api_key : undefined,
    expires_in: payload.expires_in,
    refresh_token: payload.refresh_token,
    user: payload.user,
  };
}

export class SessionExpiredError extends Error {}

function openBrowser(url: string): void {
  const platform = process.platform;
  if (platform === "darwin") spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
  else if (platform === "win32")
    spawn("cmd", ["/c", "start", '""', url], { detached: true, stdio: "ignore" }).unref();
  else spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
}

const SUCCESS_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Basecode sign in complete</title>
<style>:root{color-scheme:dark;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
body{min-height:100vh;margin:0;display:grid;place-items:center;background:#000;color:#f5f5f5}
main{width:min(360px,calc(100vw - 48px));text-align:center}
h1{margin:0;font-size:28px;letter-spacing:-0.04em}
p{color:#858585;font-size:14px}</style></head>
<body><main><p>Basecode is open.</p><h1>Build different.</h1>
<p>You can close this tab and get back to building.</p></main></body></html>`;

/** Wait for the portal to redirect back to 127.0.0.1 with ?code=&state=. */
function awaitCallback(): {
  redirectUri: string;
  result: Promise<URL>;
  selfTest: () => Promise<boolean>;
} {
  let resolve!: (url: URL) => void;
  let reject!: (err: Error) => void;
  const result = new Promise<URL>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const server = Bun.serve({
    fetch(req) {
      const url = new URL(req.url);
      // Liveness probe — must NOT resolve the flow.
      if (url.pathname === "/auth/ping") return new Response("ok");
      if (url.pathname !== LOOPBACK_PATH) {
        return new Response("Not found", { status: 404 });
      }
      resolve(url);
      return new Response(SUCCESS_PAGE, { headers: { "Content-Type": "text/html" } });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  const redirectUri = `http://127.0.0.1:${server.port}${LOOPBACK_PATH}`;
  const timer = setTimeout(() => {
    server.stop(true);
    reject(new Error("Sign-in timed out — please run /login and complete it within 10 minutes."));
  }, FLOW_MAX_AGE_MS);
  timer.unref?.();
  const done = () => {
    clearTimeout(timer);
    // Graceful: the "you're signed in" page is still being sent when the flow resolves, and a
    // forced stop cut it off, leaving the browser on "127.0.0.1 refused to connect".
    void server.stop();
  };
  void result.finally(done);
  return {
    redirectUri,
    result,
    selfTest: async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${server.port}/auth/ping`, {
          signal: AbortSignal.timeout(5_000),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}

/** Exchange a portal callback URL for a session. */
async function completeSignInFromUrl(url: URL): Promise<AuthResult> {
  const callbackError = url.searchParams.get("error_description") || url.searchParams.get("error");
  if (callbackError) return { error: callbackError.slice(0, 300), ok: false };
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  const stored = await readStored<{ codeVerifier: string; createdAt: number; state: string }>(
    "auth-pending",
  );
  if (
    !code ||
    !state ||
    !stored ||
    Date.now() - stored.createdAt > FLOW_MAX_AGE_MS ||
    !sameSecret(state, stored.state)
  ) {
    return { error: "The sign-in request expired or could not be verified.", ok: false };
  }

  try {
    const token = await requestSession("exchange", { code, code_verifier: stored.codeVerifier });
    const user = parseUserInfo(token.user);
    if (!user) throw new Error("Cencori returned an invalid profile response.");
    const current = await readStored<StoredSession>("auth-session");
    const session: StoredSession = {
      accessToken: token.access_token,
      apiKey: token.api_key ?? current?.apiKey ?? null,
      expiresAt: Date.now() + token.expires_in * 1000,
      refreshToken: token.refresh_token,
      user,
    };
    await writeStored("auth-session", session);
    // Publish it to the in-process cache too. getSession() caches "no session" after the first
    // read, so without this a running TUI that polled while signed out would keep believing it
    // was signed out until restart — /usage and the model list would stay empty after /login.
    memorySession = session;
    await deleteStored("auth-pending");
    return { ok: true, user };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : "Cencori could not complete sign in.",
      ok: false,
    };
  }
}

export type SignInOptions = {
  onUrl?: (url: string) => void;
};

export async function signIn(
  mode: "signin" | "signup" = "signin",
  opts: SignInOptions = {},
): Promise<AuthResult> {
  const codeVerifier = base64Url(randomBytes(64));
  const codeChallenge = base64Url(createHash("sha256").update(codeVerifier).digest());
  const pending = { codeVerifier, createdAt: Date.now(), state: base64Url(randomBytes(32)) };
  await writeStored("auth-pending", pending);

  let redirectUri: string;
  let callback: Promise<URL>;
  let selfTest: () => Promise<boolean>;
  try {
    ({ redirectUri, result: callback, selfTest } = awaitCallback());
  } catch {
    return { error: "Basecode could not start its secure sign-in callback.", ok: false };
  }

  // Fail fast with a useful message instead of a dead browser tab: if this
  // machine can't reach its own loopback server, say so before opening anything.
  if (!(await selfTest())) {
    return {
      error: "This machine refused the sign-in callback. Check firewall/VPN rules for localhost.",
      ok: false,
    };
  }

  const authorizationUrl = new URL(portalUrl());
  authorizationUrl.searchParams.set("code_challenge", codeChallenge);
  authorizationUrl.searchParams.set("state", pending.state);
  authorizationUrl.searchParams.set("redirect_uri", redirectUri);
  if (mode === "signup") authorizationUrl.searchParams.set("mode", "signup");

  const urlString = authorizationUrl.toString();
  opts.onUrl?.(urlString);
  try {
    openBrowser(urlString);
  } catch {
    // Browser open failed, but the URL is still usable (headless/SSH). Keep waiting.
  }
  // Headless/SSH fallback: the URL is also in the terminal scrollback.
  console.log(`\nSign in at: ${urlString}\n`);

  let url: URL;
  try {
    url = await callback;
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Sign-in failed.", ok: false };
  }
  return completeSignInFromUrl(url);
}

let memorySession: StoredSession | null | undefined;
let refreshing: Promise<void> | null = null;

async function runRefresh(): Promise<void> {
  const session = memorySession ?? (await readStored<StoredSession>("auth-session"));
  if (!session) return;
  try {
    const token = await requestSession("refresh", { refresh_token: session.refreshToken });
    const user = parseUserInfo(token.user);
    if (!user) throw new Error("Cencori returned an invalid profile response.");
    memorySession = {
      accessToken: token.access_token,
      apiKey: token.api_key ?? session.apiKey ?? null,
      expiresAt: Date.now() + token.expires_in * 1000,
      refreshToken: token.refresh_token,
      user,
    };
    await writeStored("auth-session", memorySession);
  } catch (err) {
    if (err instanceof SessionExpiredError) {
      memorySession = null;
      await deleteStored("auth-session");
    }
    throw err;
  }
}

/** Current session, refreshing the access token when inside the expiry window. */
export async function getSession(): Promise<StoredSession | null> {
  if (memorySession === undefined) {
    memorySession = await readStored<StoredSession>("auth-session");
  }
  if (!memorySession) return null;
  if (memorySession.expiresAt <= Date.now() + REFRESH_WINDOW_MS) {
    refreshing ??= runRefresh().finally(() => {
      refreshing = null;
    });
    try {
      await refreshing;
    } catch {
      return null;
    }
  }
  return memorySession;
}

/** Valid access token, or null when signed out/expired. Never throws. */
export async function getAccessToken(): Promise<string | null> {
  try {
    return (await getSession())?.accessToken ?? null;
  } catch {
    return null;
  }
}

export async function signOut(): Promise<void> {
  const session = await readStored<StoredSession>("auth-session");
  memorySession = null;
  await Promise.all([deleteStored("auth-session"), deleteStored("auth-pending")]);
  if (session) {
    void fetch(`${apiUrl()}/logout`, {
      body: JSON.stringify({
        access_token: session.accessToken,
        refresh_token: session.refreshToken,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }
}

// --- Known users (first-time vs returning) -------------------------------
// First sign-in for an id → first-time screen; every later launch →
// "welcome back". Stored as a capped id list, not a single flag, so shared
// machines greet each account correctly.
export async function isKnownUserId(userId: string): Promise<boolean> {
  const list = (await readStored<string[]>("known-users")) ?? [];
  return list.includes(userId);
}

export async function markUserKnown(userId: string): Promise<void> {
  const list = (await readStored<string[]>("known-users")) ?? [];
  if (!list.includes(userId)) {
    await writeStored("known-users", [...list, userId].slice(-20));
  }
}
