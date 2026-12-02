/**
 * Interactive Antigravity sign-in.
 *
 * Runs the standard Google OAuth 2.0 authorization-code flow with PKCE against
 * a localhost callback. The browser handles the email/SSO step; Tensor only
 * receives the redirect, exchanges the code, and stores the refresh token.
 *
 * This is the implementation behind `tensor --antigravity-auth`.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import {
  ANTIGRAVITY_AUTHORIZE_ENDPOINT,
  ANTIGRAVITY_CLIENT_ID,
  ANTIGRAVITY_CLIENT_SECRET,
  ANTIGRAVITY_DEFAULT_PROJECT_ID,
  ANTIGRAVITY_REDIRECT_URI,
  ANTIGRAVITY_SCOPES,
  ANTIGRAVITY_TOKEN_ENDPOINT,
  ANTIGRAVITY_USERINFO_ENDPOINT,
  resolveAntigravityProjectId,
  saveAntigravityAccount,
} from "../subscriptions/antigravity";

export interface AntigravityPkcePair {
  verifier: string;
  challenge: string;
}

export interface AntigravityLoginSuccess {
  ok: true;
  email?: string;
  projectId: string;
  path: string;
}

export interface AntigravityLoginFailure {
  ok: false;
  error: string;
}

export type AntigravityLoginResult = AntigravityLoginSuccess | AntigravityLoginFailure;

export interface AntigravityLoginOptions {
  fetchImpl?: typeof fetch;
  /** How long to wait for the browser callback. */
  timeoutMs?: number;
  /** Must match the redirect URI registered with Google. */
  port?: number;
  /** Override for tests or environments with a custom opener. */
  openBrowser?: (url: string) => void;
  /** Called with the authorization URL once the callback server is ready. */
  onUrl?: (url: string) => void;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_PORT = 51121;
const CALLBACK_PATH = "/oauth-callback";

/** RFC 7636 S256 PKCE pair. */
export function createAntigravityPkcePair(): AntigravityPkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** Build the Google consent URL for the Antigravity client. */
export function buildAntigravityAuthUrl(verifier: string, state: string): string {
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const url = new URL(ANTIGRAVITY_AUTHORIZE_ENDPOINT);
  url.searchParams.set("client_id", ANTIGRAVITY_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", ANTIGRAVITY_REDIRECT_URI);
  url.searchParams.set("scope", ANTIGRAVITY_SCOPES.join(" "));
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("access_type", "offline");
  // Force a refresh token even when the account has consented before.
  url.searchParams.set("prompt", "consent");
  return url.toString();
}

/** Open the user's default browser without blocking or failing the login. */
function openInBrowser(url: string): void {
  const platform = process.platform;
  const [command, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];

  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => {
      // The URL is printed too; a missing opener is not fatal.
    });
    child.unref();
  } catch {
    // Same: the printed URL is the fallback.
  }
}

function respond(res: ServerResponse, status: number, title: string, body: string): void {
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 12vh auto; padding: 0 1.25rem; color: #111; }
  h1 { font-size: 1.35rem; }
  p { color: #444; }
  code { background: #f3f4f6; padding: .15rem .35rem; border-radius: .25rem; }
</style></head>
<body><h1>${title}</h1><p>${body}</p></body></html>`;
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

/** Exchange the authorization code for tokens and fetch the account email/project. */
export async function exchangeAntigravityAuthorizationCode(
  code: string,
  verifier: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ accessToken: string; refreshToken: string; email?: string; projectId: string }> {
  const response = await fetchImpl(ANTIGRAVITY_TOKEN_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    },
    body: new URLSearchParams({
      client_id: ANTIGRAVITY_CLIENT_ID,
      client_secret: ANTIGRAVITY_CLIENT_SECRET,
      code,
      grant_type: "authorization_code",
      redirect_uri: ANTIGRAVITY_REDIRECT_URI,
      code_verifier: verifier,
    }),
  });

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).trim().slice(0, 300);
    throw new Error(
      `Antigravity sign-in failed (${response.status} ${response.statusText})${
        detail ? ` - ${detail}` : ""
      }`,
    );
  }

  const payload = (await response.json()) as Record<string, unknown>;
  const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
  const refreshToken = typeof payload.refresh_token === "string" ? payload.refresh_token : "";
  if (!accessToken) throw new Error("Antigravity sign-in returned no access token");
  if (!refreshToken) {
    throw new Error(
      "Antigravity sign-in returned no refresh token. Revoke Tensor's access in your " +
        "Google account, then run `tensor --antigravity-auth` again.",
    );
  }

  let email: string | undefined;
  try {
    const info = await fetchImpl(ANTIGRAVITY_USERINFO_ENDPOINT, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (info.ok) {
      const data = (await info.json()) as Record<string, unknown>;
      if (typeof data.email === "string") email = data.email;
    }
  } catch {
    // Email is only used for display/merging; the account still works without it.
  }

  const projectId =
    (await resolveAntigravityProjectId(accessToken, fetchImpl)) || ANTIGRAVITY_DEFAULT_PROJECT_ID;
  return { accessToken, refreshToken, email, projectId };
}

interface CallbackResult {
  code: string;
}

/**
 * Start the local callback server and wait for Google's redirect.
 *
 * The URL is printed (and opened when possible) as soon as the server is
 * listening, so this also works over SSH or in a container where no browser can
 * be launched automatically.
 */
function waitForAntigravityCallback(
  state: string,
  verifier: string,
  options: AntigravityLoginOptions,
): Promise<CallbackResult> {
  const port = options.port ?? DEFAULT_PORT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise<CallbackResult>((resolve, reject) => {
    let settled = false;
    const finish = (result: CallbackResult | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result instanceof Error) reject(result);
      else resolve(result);
      server.close();
    };

    const server = createServer((req, res) => {
      const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (requestUrl.pathname !== CALLBACK_PATH) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }

      const error = requestUrl.searchParams.get("error");
      if (error) {
        respond(res, 400, "Sign-in failed", `Google returned: <code>${error}</code>`);
        finish(new Error(`Antigravity sign-in was cancelled or rejected (${error})`));
        return;
      }

      const returnedState = requestUrl.searchParams.get("state");
      if (returnedState !== state) {
        respond(res, 400, "Sign-in failed", "The OAuth state did not match. Please try again.");
        finish(new Error("Antigravity sign-in failed: OAuth state mismatch"));
        return;
      }

      const code = requestUrl.searchParams.get("code");
      if (!code) {
        respond(res, 400, "Sign-in failed", "Google did not return an authorization code.");
        finish(new Error("Antigravity sign-in failed: no authorization code"));
        return;
      }

      respond(
        res,
        200,
        "Antigravity connected",
        "Tensor received the authorization. You can close this tab and return to the terminal.",
      );
      finish({ code });
    });

    const timer = setTimeout(() => {
      finish(
        new Error(
          "Antigravity sign-in timed out. Run `tensor --antigravity-auth` again and complete the browser step.",
        ),
      );
    }, timeoutMs);

    server.on("error", (error) => {
      const detail = error instanceof Error ? error.message : String(error);
      finish(
        new Error(`Could not start the Antigravity sign-in callback on port ${port}: ${detail}`),
      );
    });

    server.listen(port, "127.0.0.1", () => {
      const url = buildAntigravityAuthUrl(verifier, state);
      options.onUrl?.(url);
      (options.openBrowser ?? openInBrowser)(url);
    });
  });
}

/**
 * Run the full sign-in flow and save the resulting refresh token.
 *
 * The access token never leaves this process; only the refresh token, project id
 * and email are written to Tensor's credential store.
 */
export async function runAntigravityLogin(
  options: AntigravityLoginOptions = {},
): Promise<AntigravityLoginResult> {
  const pkce = createAntigravityPkcePair();
  const state = randomBytes(24).toString("base64url");

  try {
    const { code } = await waitForAntigravityCallback(state, pkce.verifier, options);
    const tokens = await exchangeAntigravityAuthorizationCode(
      code,
      pkce.verifier,
      options.fetchImpl ?? fetch,
    );
    const path = saveAntigravityAccount({
      email: tokens.email,
      refreshToken: tokens.refreshToken,
      projectId: tokens.projectId,
    });
    return { ok: true, email: tokens.email, projectId: tokens.projectId, path };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
