/**
 * Provider choices shown by the TUI provider pickers.
 *
 * The values are the provider keys used by the routing table and the provider
 * store; only the labels differ. Subscription providers are presented with
 * their vendor names so it is obvious that choosing one starts a vendor
 * sign-in instead of asking for an API key.
 */

import {
  isSubscriptionProviderKey,
  SUBSCRIPTION_PROVIDER_KEYS,
} from "../tools/providers/subscriptions/keys";

export const ANTIGRAVITY_PROVIDER_KEY = "ANTIGRAVITY";
export const CODEX_PROVIDER_KEY = "CODEX";
export const CLAUDE_CODE_PROVIDER_KEY = "CLAUDE_CODE";
export const OPENCODE_PROVIDER_KEY = "OPENCODE";
export const HERMES_PROVIDER_KEY = "HERMES";

/** Providers offered by `/config`, in the order they should be listed. */
export const TUI_PROVIDER_KEYS = [
  CODEX_PROVIDER_KEY,
  CLAUDE_CODE_PROVIDER_KEY,
  OPENCODE_PROVIDER_KEY,
  HERMES_PROVIDER_KEY,
  ANTIGRAVITY_PROVIDER_KEY,
  "GOOGLE",
  "CENCORI",
  "VENICE",
  "OPENAI",
  "DEEPSEEK",
  "ANTHROPIC",
  "GROQ",
] as const;

const PROVIDER_LABELS: Record<string, string> = {
  ANTIGRAVITY: "GOOGLE ANTIGRAVITY",
  CODEX: "CODEX CLI (CHATGPT)",
  CLAUDE_CODE: "CLAUDE CODE (SUBSCRIPTION)",
  OPENCODE: "OPENCODE CLI",
  HERMES: "HERMES AGENT (NOUS)",
  GOOGLE: "GOOGLE GEMINI (API KEY)",
};

/** Human-readable label for a provider key. Unknown keys are shown as-is. */
export const tuiProviderLabel = (provider: string): string =>
  PROVIDER_LABELS[provider.toUpperCase()] ?? provider.toUpperCase();

/** True when the picker value selects the Google Antigravity subscription. */
export const isAntigravityProvider = (provider: string): boolean =>
  provider.trim().toUpperCase() === ANTIGRAVITY_PROVIDER_KEY;

/** True when the picker value is a CLI subscription driven over ACP. */
export const isAcpSubscriptionProvider = (provider: string): boolean =>
  isSubscriptionProviderKey(provider);

export { SUBSCRIPTION_PROVIDER_KEYS };
