// Pure helpers for `tensor --list-providers` / `tensor --set-provider`.
// Imports no UI and no orchestrator, so the CLI can run these without scanning the repo or loading OpenTUI.
//
// writeProviderStore is a placeholder: import whatever the TUI's /provider command calls to save keys.
// If that logic lives inline in a component, move it into harness-utils so the TUI and the CLI share one writer.
import { readProviderStore, writeProviderStore } from "./harness-utils";
import { antigravityAvailable } from "./providers/subscriptions/antigravity";

export const SUPPORTED_PROVIDERS = [
  "ANTHROPIC",
  "ANTIGRAVITY",
  "CENCORI",
  "DEEPSEEK",
  "GOOGLE",
  "GROQ",
  "OPENAI",
  "VENICE",
] as const;

const mask = (key: string): string => (key.length > 8 ? `…${key.slice(-4)}` : "****");

export const listProviders = (): string => {
  const store = readProviderStore();
  const rows = Object.entries(store).map(([name, entry]) => {
    const key = entry.api_key
      ? mask(entry.api_key)
      : name.toUpperCase() === "ANTIGRAVITY"
        ? "(Google OAuth)"
        : "(no key)";
    return `  ${name.toUpperCase().padEnd(10)} ${entry.status_active ? "active  " : "inactive"} ${key}`;
  });
  // Antigravity is sign-in backed, so it has no provider-store key to show.
  if (
    antigravityAvailable() &&
    !Object.keys(store).some((name) => name.toUpperCase() === "ANTIGRAVITY")
  ) {
    rows.push(`  ${"ANTIGRAVITY".padEnd(10)} active   (Google sign-in)`);
  }
  return [
    "Configured providers:",
    ...(rows.length > 0 ? rows : ["  (none)"]),
    "",
    `Supported: ${SUPPORTED_PROVIDERS.join(", ")}`,
  ].join("\n");
};

export const setProvider = (
  name: string,
  apiKey: string,
): { ok: true; name: string } | { ok: false; error: string } => {
  const upper = name.trim().toUpperCase();
  if (!(SUPPORTED_PROVIDERS as readonly string[]).includes(upper)) {
    return {
      ok: false,
      error: `unknown provider "${name}". Supported: ${SUPPORTED_PROVIDERS.join(", ")}`,
    };
  }
  const key = apiKey.trim();
  if (!key || /\s/.test(key))
    return { ok: false, error: "the API key is empty or contains whitespace" };

  const store = readProviderStore();
  // reuse an existing entry whatever its casing, so "Google" and "GOOGLE" never become two entries
  const slot = Object.keys(store).find((k) => k.toUpperCase() === upper) ?? upper;
  writeProviderStore({ ...store, [slot]: { ...store[slot], api_key: key, status_active: true } });
  return { ok: true, name: slot };
};

export const noProviderMessage = (model: string): string =>
  [
    `tensor: no active provider is configured for model "${model}".`,
    "",
    listProviders(),
    "",
    "Set one with:",
    '  tensor --set-provider GOOGLE --api-key "AE-d..."',
    "",
    "Use an Antigravity subscription (headless):",
    '  tensor -p "<prompt>" --antigravity-auth -m antigravity-gemini-3-pro',
    "",
    "Check what is configured with:  tensor --list-providers",
  ].join("\n");
