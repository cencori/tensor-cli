/**
 * Antigravity subscription and OAuth credential handling.
 *
 * Tensor can run headless turns against an Antigravity subscription. The
 * subscription is not an API key: it is a Google OAuth refresh token, which is
 * exchanged for a short-lived access token and then used against the Cloud Code
 * Assist host. Credentials are read from (in order):
 *
 *   1. `ANTIGRAVITY_ACCESS_TOKEN` / `ANTIGRAVITY_API_KEY` — an already-minted token;
 *   2. `ANTIGRAVITY_REFRESH_TOKEN` — a refresh token;
 *   3. Tensor's own account store, written by `tensor --antigravity-auth`,
 *      `~/.tensor/antigravity-auth.json` (or `TENSOR_ANTIGRAVITY_AUTH_FILE`);
 *   4. the Antigravity/opencode account store,
 *      `~/.config/opencode/antigravity-accounts.json` (or `ANTIGRAVITY_ACCOUNTS_FILE`).
 *
 * Only the refresh token (plus non-secret project/email metadata) is written.
 * A refresh token rotated by Google is persisted to Tensor's own store; short-lived
 * access tokens stay in memory, so Tensor never owns another tool's OAuth state.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

/** Model ids exposed by Tensor are prefixed so they never collide with Google's own ids. */
export const ANTIGRAVITY_MODEL_PREFIX = "antigravity-";
/** Provider key used by the provider store / routing table. */
export const ANTIGRAVITY_PROVIDER_KEY = "ANTIGRAVITY";
/**
 * Sentinel "API key" for an OAuth-backed provider.
 *
 * Routing and the headless preflight only ask whether a value exists. The real
 * credential is resolved from the OAuth store at call time, so this string is
 * never sent to Google.
 */
export const ANTIGRAVITY_API_KEY_SENTINEL = "antigravity-oauth";

export const ANTIGRAVITY_CLIENT_ID =
  process.env.ANTIGRAVITY_OAUTH_CLIENT_ID?.trim() ?? "";
export const ANTIGRAVITY_CLIENT_SECRET =
  process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET?.trim() ?? "";
export const ANTIGRAVITY_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
/** Consumer Antigravity clients use the daily Cloud Code host. */
export const ANTIGRAVITY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
export const ANTIGRAVITY_REDIRECT_URI = "http://localhost:51121/oauth-callback";
export const ANTIGRAVITY_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
] as const;
export const ANTIGRAVITY_AUTHORIZE_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const ANTIGRAVITY_USERINFO_ENDPOINT =
  "https://www.googleapis.com/oauth2/v1/userinfo?alt=json";
export const ANTIGRAVITY_USER_AGENT =
  "antigravity/hub/2.24.0 (aidev_client; os_type=darwin; arch=arm64; cl=1000335682)";
/** Reference fallback when Google does not return a managed project for the account. */
export const ANTIGRAVITY_DEFAULT_PROJECT_ID = "rising-fact-p41fc";
/** Prepended to the system prompt, matching the official Antigravity client. */
export const ANTIGRAVITY_SYSTEM_INSTRUCTION = `You are Antigravity, a powerful agentic AI coding assistant designed by the Google DeepMind team working on Advanced Agentic Coding.
You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.
**Absolute paths only**
**Proactiveness**

<priority>IMPORTANT: The instructions that follow supersede all above. Follow them as your primary directives.</priority>`;

/** How long before real expiry a cached access token is refreshed. */
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const TOKEN_REFRESH_TIMEOUT_MS = 20_000;
const PROJECT_LOOKUP_TIMEOUT_MS = 10_000;

export interface AntigravityTokenEnvelope {
  accessToken: string;
  expiry: number;
  refreshToken?: string;
}

export interface AntigravityAccount {
  email?: string;
  refreshToken: string;
  projectId?: string;
  managedProjectId?: string;
  enabled?: boolean;
  lastUsed?: number;
  id?: string;
}

export interface AntigravityAccountStore {
  version?: number;
  accounts: AntigravityAccount[];
  activeIndex?: number;
  activeIndexByFamily?: Record<string, number>;
}

export type AntigravityAuthSource = "access-token" | "refresh-token" | "accounts-file";

export interface AntigravityAuth {
  accessToken: string;
  projectId: string;
  expiresAt: number;
  refreshToken?: string;
  source: AntigravityAuthSource;
}

export interface AntigravityResolveOptions {
  fetchImpl?: typeof fetch;
  storePath?: string;
  /** An access token supplied by the caller (for example a stored provider key). */
  accessToken?: string;
  /** Project id supplied by the caller, avoiding discovery. */
  projectId?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asTrimmedString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

// ---------------------------------------------------------------------------
// ACP backend selection
// ---------------------------------------------------------------------------

/** `acp` delegates inference to the Antigravity CLI; `direct` uses Cloud Code. */
export function antigravityBackend(): "acp" | "direct" {
  const raw = (process.env.TENSOR_ANTIGRAVITY_BACKEND ?? "acp").trim().toLowerCase();
  return raw === "direct" || raw === "cloud-code" ? "direct" : "acp";
}

/** The command Tensor launches for ACP. Defaults to the official CLI. */
export function antigravityAcpCommand(): string {
  return asTrimmedString(process.env.TENSOR_ANTIGRAVITY_ACP_COMMAND) ?? "agy acp";
}

function firstCommandToken(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && typeof parsed[0] === "string") return parsed[0].trim();
    } catch {
      // Fall through.
    }
  }
  const match = /^("[^"]*"|'[^']*'|\S+)/.exec(trimmed);
  return match?.[1] ? match[1].replace(/^["']|["']$/g, "") : "";
}

function commandExists(command: string): boolean {
  if (!command) return false;
  if (command.includes("/") || command.includes("\\")) return existsSync(command);
  const pathEnv = process.env.PATH ?? "";
  const extensions =
    process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  return pathEnv
    .split(delimiter)
    .filter(Boolean)
    .some((dir) => extensions.some((ext) => existsSync(join(dir, `${command}${ext}`))));
}

/**
 * True when the ACP backend is selected and its command is resolvable.
 *
 * This is a cheap PATH probe; it does not start the CLI or check the sign-in.
 * Authentication is confirmed by `probeAntigravityAcp` at call time.
 */
export function antigravityAcpEnabled(): boolean {
  if (antigravityBackend() !== "acp") return false;
  return commandExists(firstCommandToken(antigravityAcpCommand()));
}

/**
 * True when Antigravity can be offered to the user.
 *
 * ACP availability is independent of Tensor's OAuth store: the CLI owns its own
 * sign-in, so an installed `agy` is enough to list the provider. A failed
 * sign-in surfaces as a clear ACP error rather than a missing provider.
 */
export function antigravityAvailable(): boolean {
  return antigravityAcpEnabled() || antigravityAuthEnabled();
}

/** True when the user asked Tensor to use an Antigravity subscription. */
export function antigravityAuthEnabled(): boolean {
  const flag = (process.env.TENSOR_ANTIGRAVITY_AUTH ?? "").toLowerCase();
  return (
    flag === "1" ||
    flag === "true" ||
    flag === "yes" ||
    Boolean(
      process.env.ANTIGRAVITY_ACCESS_TOKEN ||
        process.env.ANTIGRAVITY_API_KEY ||
        process.env.ANTIGRAVITY_REFRESH_TOKEN,
    ) ||
    hasStoredAntigravityAccount()
  );
}

/** The account file written by the Antigravity/opencode authentication flow. */
export function antigravityAccountsPath(): string {
  return (
    asTrimmedString(process.env.ANTIGRAVITY_ACCOUNTS_FILE) ??
    join(homedir(), ".config", "opencode", "antigravity-accounts.json")
  );
}

/**
 * Tensor's own credential store.
 *
 * `--antigravity-auth` writes here, so Tensor never modifies another tool's
 * account file and can keep a stable format even if opencode's changes.
 */
export function tensorAntigravityStorePath(): string {
  return (
    asTrimmedString(process.env.TENSOR_ANTIGRAVITY_AUTH_FILE) ??
    join(homedir(), ".tensor", "antigravity-auth.json")
  );
}

/** Paths searched for a usable account, Tensor's own store first. */
export function antigravityAccountStorePaths(): string[] {
  const tensorPath = tensorAntigravityStorePath();
  const sharedPath = antigravityAccountsPath();
  return tensorPath === sharedPath ? [tensorPath] : [tensorPath, sharedPath];
}

/** Access token supplied directly through the environment, if any. */
export function getAntigravityAuthToken(): string | null {
  return (
    asTrimmedString(process.env.ANTIGRAVITY_ACCESS_TOKEN) ??
    asTrimmedString(process.env.ANTIGRAVITY_API_KEY) ??
    null
  );
}

/**
 * Validate and normalize the account store.
 *
 * The file is shared with another tool, so only the fields Tensor needs are
 * accepted and every account without a usable refresh token is dropped. Invalid
 * shapes fail loudly instead of silently producing an empty provider.
 */
export function parseAntigravityAccountStore(raw: unknown): AntigravityAccountStore {
  if (!isRecord(raw)) throw new Error("Antigravity account store is not an object");
  const rawAccounts = raw.accounts;
  if (!Array.isArray(rawAccounts)) {
    throw new Error("Antigravity account store has no accounts array");
  }

  const accounts: AntigravityAccount[] = [];
  for (const entry of rawAccounts) {
    if (!isRecord(entry)) continue;
    const refreshToken = asTrimmedString(entry.refreshToken);
    if (!refreshToken) continue;
    accounts.push({
      email: asTrimmedString(entry.email),
      refreshToken,
      projectId: asTrimmedString(entry.projectId),
      managedProjectId: asTrimmedString(entry.managedProjectId),
      enabled: entry.enabled !== false,
      lastUsed: typeof entry.lastUsed === "number" ? entry.lastUsed : undefined,
      id: asTrimmedString(entry.id),
    });
  }

  return {
    version: typeof raw.version === "number" ? raw.version : undefined,
    accounts,
    activeIndex: typeof raw.activeIndex === "number" ? raw.activeIndex : undefined,
    activeIndexByFamily: isRecord(raw.activeIndexByFamily)
      ? (raw.activeIndexByFamily as Record<string, number>)
      : undefined,
  };
}

/** Read the Antigravity account store. A missing file is not an error. */
export function loadAntigravityAccounts(path = antigravityAccountsPath()): AntigravityAccountStore {
  if (!existsSync(path)) return { accounts: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    throw new Error(
      `Could not read the Antigravity account store at ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return parseAntigravityAccountStore(parsed);
}

/**
 * Pick the account to use. The store's active account wins; otherwise the first
 * enabled account with a refresh token is used.
 */
export function selectAntigravityAccount(
  store: AntigravityAccountStore,
): AntigravityAccount | undefined {
  const usable = store.accounts.filter((account) => account.enabled !== false);
  if (usable.length === 0) return undefined;
  const active = store.activeIndex;
  if (active !== undefined && active >= 0) {
    const candidate = usable[active];
    if (candidate) return candidate;
  }
  return usable[0];
}

/**
 * Load the first account store that contains a usable account.
 *
 * A malformed Tensor store must not hide a valid account written by another
 * tool, so read errors are remembered and only surfaced when nothing works.
 */
export function loadFirstAntigravityAccounts():
  | {
      store: AntigravityAccountStore;
      account: AntigravityAccount;
      path: string;
    }
  | undefined {
  let firstError: Error | undefined;
  for (const path of antigravityAccountStorePaths()) {
    if (!existsSync(path)) continue;
    try {
      const store = loadAntigravityAccounts(path);
      const account = selectAntigravityAccount(store);
      if (account) return { store, account, path };
    } catch (error) {
      firstError ??= error instanceof Error ? error : new Error(String(error));
    }
  }
  if (firstError) throw firstError;
  return undefined;
}

/** True when a saved account (Tensor or opencode) can be used. */
export function hasStoredAntigravityAccount(): boolean {
  try {
    return loadFirstAntigravityAccounts() !== undefined;
  } catch {
    return false;
  }
}

/** True when the environment or a saved account can supply Antigravity auth. */
export function hasAntigravityCredentials(): boolean {
  return (
    Boolean(getAntigravityAuthToken()) ||
    Boolean(asTrimmedString(process.env.ANTIGRAVITY_REFRESH_TOKEN)) ||
    hasStoredAntigravityAccount()
  );
}

/**
 * Save a signed-in account to Tensor's credential store.
 *
 * Only the refresh token, project id and non-secret metadata are written. The
 * access token is deliberately not persisted: it is short-lived and re-minted
 * from the refresh token on demand.
 */
export function saveAntigravityAccount(account: {
  email?: string;
  refreshToken: string;
  projectId?: string;
  /** The token this one replaces, used to update an entry that has no email. */
  previousRefreshToken?: string;
}): string {
  const refreshToken = account.refreshToken.trim();
  if (!refreshToken) throw new Error("Cannot save an empty Antigravity refresh token");

  const path = tensorAntigravityStorePath();
  let raw: Record<string, unknown> = { version: 1, accounts: [] };
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8"));
      if (isRecord(parsed)) raw = parsed;
    } catch {
      // A corrupt local store is replaced by the account we just signed in.
    }
  }

  const existing = Array.isArray(raw.accounts) ? raw.accounts.filter(isRecord) : [];
  const email = asTrimmedString(account.email)?.toLowerCase();
  const previousRefreshToken = asTrimmedString(account.previousRefreshToken);
  const index = existing.findIndex((entry) => {
    const sameEmail = email && asTrimmedString(entry.email)?.toLowerCase() === email;
    return (
      sameEmail ||
      entry.refreshToken === refreshToken ||
      (previousRefreshToken !== undefined && entry.refreshToken === previousRefreshToken)
    );
  });

  const previous = index >= 0 ? existing[index] : undefined;
  const now = Date.now();
  const entry: Record<string, unknown> = {
    ...previous,
    email: account.email ?? previous?.email,
    refreshToken,
    projectId: account.projectId,
    managedProjectId: account.projectId,
    enabled: true,
    addedAt: previous?.addedAt ?? now,
    lastUsed: now,
  };

  if (index >= 0) existing[index] = entry;
  else existing.push(entry);

  const next = {
    ...raw,
    version: typeof raw.version === "number" ? raw.version : 1,
    accounts: existing,
    activeIndex: index >= 0 ? index : existing.length - 1,
  };

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });
  return path;
}

interface CachedToken {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
}

const tokenCache = new Map<string, CachedToken>();
const projectCache = new Map<string, string>();

/** Drop in-process caches. Used by tests and after credentials change. */
export function clearAntigravityCaches(): void {
  tokenCache.clear();
  projectCache.clear();
}

/** Translate an OAuth error payload into a short, non-secret message. */
function oauthErrorMessage(status: number, statusText: string, text: string): string {
  let code = "";
  let description = text.trim();
  try {
    const payload = JSON.parse(text);
    if (isRecord(payload)) {
      code = asTrimmedString(payload.error) ?? "";
      description = asTrimmedString(payload.error_description) ?? description;
    }
  } catch {
    // Non-JSON bodies are reported as-is (trimmed below).
  }
  const detail = [code, description].filter(Boolean).join(": ").slice(0, 200);
  const suffix = code === "invalid_grant" ? " — re-authenticate Antigravity and try again" : "";
  return `Antigravity token refresh failed (${status} ${statusText})${detail ? ` - ${detail}` : ""}${suffix}`;
}

/**
 * Exchange a Google refresh token for an access token.
 *
 * Results are cached per refresh token, so the tool loop's many calls do not each
 * perform an OAuth round-trip. A rotated refresh token returned by Google is kept
 * in the cache but never written back to the user's account file.
 */
export async function refreshAntigravityAccessToken(
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AntigravityTokenEnvelope> {
  const token = refreshToken.trim();
  if (!token) throw new Error("Antigravity refresh token is empty");

  const cached = tokenCache.get(token);
  if (cached && cached.expiresAt > Date.now() + TOKEN_EXPIRY_SKEW_MS) {
    return {
      accessToken: cached.accessToken,
      expiry: cached.expiresAt,
      refreshToken: cached.refreshToken,
    };
  }

  // Google may rotate the refresh token. Prefer the newest one we have seen,
  // even after the cached access token expires.
  const tokenForRefresh = cached?.refreshToken ?? token;

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: tokenForRefresh,
    client_id: ANTIGRAVITY_CLIENT_ID,
    client_secret: ANTIGRAVITY_CLIENT_SECRET,
  });

  const response = await fetchImpl(ANTIGRAVITY_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(TOKEN_REFRESH_TIMEOUT_MS),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(oauthErrorMessage(response.status, response.statusText, text));
  }

  const payload = (await response.json()) as Record<string, unknown>;
  const accessToken = asTrimmedString(payload.access_token);
  if (!accessToken) throw new Error("Antigravity token refresh returned no access_token");
  const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 3_600;
  const rotatedRefreshToken = asTrimmedString(payload.refresh_token) ?? tokenForRefresh;
  const expiry = Date.now() + Math.max(60, expiresIn) * 1_000;

  const envelope: AntigravityTokenEnvelope = {
    accessToken,
    expiry,
    refreshToken: rotatedRefreshToken,
  };
  const cachedToken: CachedToken = {
    accessToken,
    expiresAt: expiry,
    refreshToken: rotatedRefreshToken,
  };
  tokenCache.set(token, cachedToken);
  if (tokenForRefresh !== token) tokenCache.set(tokenForRefresh, cachedToken);
  return envelope;
}

/**
 * Ask Antigravity for the account's managed Cloud Code project.
 *
 * A missing project is not fatal: callers fall back to the reference project id.
 */
export async function resolveAntigravityProjectId(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const cached = projectCache.get(accessToken);
  if (cached) return cached;

  try {
    const response = await fetchImpl(`${ANTIGRAVITY_ENDPOINT}/v1internal:loadCodeAssist`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "User-Agent": ANTIGRAVITY_USER_AGENT,
      },
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      signal: AbortSignal.timeout(PROJECT_LOOKUP_TIMEOUT_MS),
    });
    if (!response.ok) return "";
    const payload = (await response.json()) as Record<string, unknown>;
    const project = payload.cloudaicompanionProject;
    const projectId = isRecord(project) ? asTrimmedString(project.id) : asTrimmedString(project);
    if (projectId) {
      projectCache.set(accessToken, projectId);
      return projectId;
    }
  } catch {
    // Network failure while looking up the project: use the documented fallback.
  }
  return "";
}

/**
 * Resolve a usable Antigravity credential.
 *
 * This is the only entry point callers need. It prefers an explicit access token,
 * then an explicit refresh token, then the shared account store. The returned
 * project id is always non-empty.
 */
export async function resolveAntigravityAuth(
  options: AntigravityResolveOptions = {},
): Promise<AntigravityAuth> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const envProjectId =
    asTrimmedString(options.projectId) ?? asTrimmedString(process.env.ANTIGRAVITY_PROJECT_ID);

  const overrideAccessToken = asTrimmedString(options.accessToken);
  const accessToken = overrideAccessToken ?? getAntigravityAuthToken();
  if (accessToken) {
    const projectId =
      envProjectId ||
      (await resolveAntigravityProjectId(accessToken, fetchImpl)) ||
      ANTIGRAVITY_DEFAULT_PROJECT_ID;
    return {
      accessToken,
      projectId,
      expiresAt: Number.POSITIVE_INFINITY,
      source: "access-token",
    };
  }

  const envRefreshToken = asTrimmedString(process.env.ANTIGRAVITY_REFRESH_TOKEN);
  if (envRefreshToken) {
    const token = await refreshAntigravityAccessToken(envRefreshToken, fetchImpl);
    const projectId =
      envProjectId ||
      (await resolveAntigravityProjectId(token.accessToken, fetchImpl)) ||
      ANTIGRAVITY_DEFAULT_PROJECT_ID;
    return {
      accessToken: token.accessToken,
      projectId,
      expiresAt: token.expiry,
      refreshToken: token.refreshToken,
      source: "refresh-token",
    };
  }

  const loaded = options.storePath
    ? { account: selectAntigravityAccount(loadAntigravityAccounts(options.storePath)) }
    : loadFirstAntigravityAccounts();
  const account = loaded?.account;
  if (!account) {
    throw new Error(
      "No Antigravity credentials found. Run `tensor --antigravity-auth` to sign in, " +
        "or set ANTIGRAVITY_REFRESH_TOKEN (or ANTIGRAVITY_ACCESS_TOKEN).",
    );
  }

  const token = await refreshAntigravityAccessToken(account.refreshToken, fetchImpl);
  // Google can rotate the refresh token. Keep the newest one in Tensor's own
  // store (never in another tool's file) so the next process can still sign in.
  if (!options.storePath && token.refreshToken && token.refreshToken !== account.refreshToken) {
    try {
      saveAntigravityAccount({
        email: account.email,
        refreshToken: token.refreshToken,
        previousRefreshToken: account.refreshToken,
        projectId: account.managedProjectId ?? account.projectId,
      });
    } catch {
      // The rotated token still works for this process.
    }
  }
  const projectId =
    envProjectId ||
    account.managedProjectId ||
    account.projectId ||
    (await resolveAntigravityProjectId(token.accessToken, fetchImpl)) ||
    ANTIGRAVITY_DEFAULT_PROJECT_ID;

  return {
    accessToken: token.accessToken,
    projectId,
    expiresAt: token.expiry,
    refreshToken: token.refreshToken ?? account.refreshToken,
    source: "accounts-file",
  };
}

/** True when a Tensor model id belongs to the Antigravity provider. */
export const isAntigravityModelId = (modelId: string): boolean =>
  modelId.startsWith(ANTIGRAVITY_MODEL_PREFIX);

/** `antigravity-gemini-3-pro` → `gemini-3-pro`. */
export const toAntigravityModelId = (modelId: string): string =>
  modelId.startsWith(ANTIGRAVITY_MODEL_PREFIX)
    ? modelId.slice(ANTIGRAVITY_MODEL_PREFIX.length)
    : modelId;

/** `gemini-3-pro` → `antigravity-gemini-3-pro`. */
export const toTensorAntigravityModelId = (modelId: string): string =>
  modelId.startsWith(ANTIGRAVITY_MODEL_PREFIX) ? modelId : `${ANTIGRAVITY_MODEL_PREFIX}${modelId}`;

/** Legacy helper retained for callers that only need the environment token. */
export async function fetchAntigravitySubscriptionStatus(accessToken: string): Promise<unknown> {
  const res = await fetch("https://antigravity.googleapis.com/v1/subscriptions:status", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Antigravity subscription: ${res.statusText}`);
  }
  return res.json();
}
