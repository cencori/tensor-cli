/**
 * Sign-in orchestration for CLI subscription providers.
 *
 * The TUI and headless callers share this module: probe the vendor CLI over
 * ACP, reuse an existing session when possible, otherwise run the vendor's own
 * login command. Tensor never performs the OAuth exchange itself.
 */

import {
  type AcpBackendConfig,
  type AcpModelInfo,
  probeAcp,
  shutdownAcpProvider,
} from "../acp/backend";
import {
  probeAntigravityAcp,
  runAntigravityAcpLogin,
  shutdownAntigravityAcp,
} from "../antigravity/acp";
import {
  CLAUDE_CODE_PROVIDER_KEY,
  claudeCodeAcpConfig,
  claudeCodeLoginLabel,
  claudeCodeLoginStatus,
  runClaudeCodeLogin,
} from "./claude-code";
import {
  CODEX_PROVIDER_KEY,
  codexAcpConfig,
  codexLoginLabel,
  codexLoginStatus,
  runCodexLogin,
} from "./codex";
import {
  HERMES_PROVIDER_KEY,
  hermesAcpConfig,
  hermesLoginLabel,
  hermesLoginStatus,
  runHermesLogin,
} from "./hermes";
import { isSubscriptionProviderKey, type SubscriptionProviderKey } from "./keys";
import { OPENCODE_PROVIDER_KEY, opencodeAcpConfig, runOpenCodeLogin } from "./opencode";

export interface SubscriptionProbeResult {
  ok: boolean;
  models?: AcpModelInfo[];
  error?: string;
}

export interface SubscriptionLoginResult {
  ok: boolean;
  error?: string;
}

const normalize = (provider: string): SubscriptionProviderKey | undefined => {
  const key = provider.trim().toUpperCase();
  return isSubscriptionProviderKey(key) ? (key as SubscriptionProviderKey) : undefined;
};

/** Open a real ACP session and require an advertised model catalogue. */
async function probeAcpSubscription(
  config: AcpBackendConfig,
  label: string,
  cwd: string,
): Promise<SubscriptionProbeResult> {
  const probe = await probeAcp(config, cwd);
  if (!probe.ok) return { ok: false, error: probe.error };
  if ((probe.models?.length ?? 0) === 0) {
    return { ok: false, error: `The ${label} ACP adapter did not advertise any models` };
  }
  return { ok: true, models: probe.models };
}

/**
 * True when the provider has a usable CLI session.
 *
 * A successful ACP session alone is not enough for Claude Code and Hermes:
 * their adapters can open a session while logged out. Each provider's own
 * status command is therefore consulted first and, when definitive, decides
 * the answer.
 *
 * OpenCode is different: it can serve free models over ACP without sign-in,
 * and a signed-in install exposes the user's linked providers/keys. So we do
 * not block on a signed-out status; the ACP catalogue is the source of truth.
 */
export async function probeSubscription(
  provider: string,
  cwd = process.cwd(),
): Promise<SubscriptionProbeResult> {
  const key = normalize(provider);
  if (!key) return { ok: false, error: `Unknown subscription provider: ${provider}` };

  if (key === "ANTIGRAVITY") {
    const probe = await probeAntigravityAcp(cwd);
    if (!probe.ok) return { ok: false, error: probe.error };
    if ((probe.models?.length ?? 0) === 0) {
      return { ok: false, error: "The Antigravity CLI did not advertise any models" };
    }
    return { ok: true, models: probe.models };
  }

  if (key === CODEX_PROVIDER_KEY) {
    const status = await codexLoginStatus(cwd);
    if (status === false) {
      return {
        ok: false,
        error:
          "Codex is not signed in. Tensor won't launch browser PKCE login. " +
          "Sign in via Codex ACP/CLI outside Tensor (prefer device auth if available: `codex login --device-auth`), then retry /config.",
      };
    }
    return probeAcpSubscription(codexAcpConfig(), "Codex", cwd);
  }

  if (key === CLAUDE_CODE_PROVIDER_KEY) {
    const status = await claudeCodeLoginStatus(cwd);
    if (status === false) {
      return {
        ok: false,
        error: `Claude Code is not signed in. Run \`${claudeCodeLoginLabel()}\` to sign in.`,
      };
    }
    return probeAcpSubscription(claudeCodeAcpConfig(), "Claude Code", cwd);
  }

  if (key === OPENCODE_PROVIDER_KEY) {
    // Signed-out OpenCode can still serve free models over ACP. Probe the ACP
    // catalogue regardless of auth status; if the user is signed in, the same
    // catalogue also includes models behind their linked providers/keys.
    return probeAcpSubscription(opencodeAcpConfig(), "OpenCode", cwd);
  }

  const status = await hermesLoginStatus(cwd);
  if (status === false) {
    return {
      ok: false,
      error: `Hermes has no provider configured. Run \`${hermesLoginLabel()}\` to sign in.`,
    };
  }
  return probeAcpSubscription(hermesAcpConfig(), "Hermes", cwd);
}

/** Stop a provider's ACP process, for example before an interactive login. */
export function shutdownSubscription(provider: string): void {
  const key = normalize(provider);
  if (key === "ANTIGRAVITY") shutdownAntigravityAcp();
  else if (key === CODEX_PROVIDER_KEY) shutdownAcpProvider(CODEX_PROVIDER_KEY);
  else if (key === CLAUDE_CODE_PROVIDER_KEY) shutdownAcpProvider(CLAUDE_CODE_PROVIDER_KEY);
  else if (key === OPENCODE_PROVIDER_KEY) shutdownAcpProvider(OPENCODE_PROVIDER_KEY);
  else if (key === HERMES_PROVIDER_KEY) shutdownAcpProvider(HERMES_PROVIDER_KEY);
}

/**
 * Run the vendor CLI's interactive sign-in.
 *
 * The caller must suspend any full-screen renderer first: the vendor CLI owns
 * the terminal for the duration.
 */
export async function loginSubscription(
  provider: string,
  cwd = process.cwd(),
): Promise<SubscriptionLoginResult> {
  const key = normalize(provider);
  if (!key) return { ok: false, error: `Unknown subscription provider: ${provider}` };

  // Drop any unauthenticated ACP process so the post-login probe starts fresh.
  shutdownSubscription(key);

  if (key === "ANTIGRAVITY") {
    const result = await runAntigravityAcpLogin({ cwd });
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  }

  let login: { ok: boolean; error?: string };
  if (key === CODEX_PROVIDER_KEY) {
    // ACP-only: never launch Codex browser/PKCE login flow from Tensor.
    // Use existing Codex CLI/ACP authentication managed outside Tensor.
    login = { ok: true };
  }
  else if (key === CLAUDE_CODE_PROVIDER_KEY) login = await runClaudeCodeLogin(cwd);
  else if (key === OPENCODE_PROVIDER_KEY) login = await runOpenCodeLogin(cwd);
  else login = await runHermesLogin(cwd);
  if (!login.ok) return login;

  // Confirm the login is usable through the same path inference will use.
  const probe = await probeSubscription(key, cwd);
  return probe.ok ? { ok: true } : { ok: false, error: probe.error };
}
