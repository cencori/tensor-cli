/**
 * Subscription-backed providers that Tensor drives through a vendor CLI over
 * ACP. Kept dependency-free so both the TUI constants and the provider layer
 * can share the same predicate.
 */

export const SUBSCRIPTION_PROVIDER_KEYS = [
  "ANTIGRAVITY",
  "CODEX",
  "CLAUDE_CODE",
  "OPENCODE",
  "HERMES",
] as const;

export type SubscriptionProviderKey = (typeof SUBSCRIPTION_PROVIDER_KEYS)[number];

/** True when a provider key is a CLI subscription rather than an API key. */
export const isSubscriptionProviderKey = (provider: string): boolean =>
  (SUBSCRIPTION_PROVIDER_KEYS as readonly string[]).includes(provider.trim().toUpperCase());
