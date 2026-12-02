import { resolveModelContextWindow } from "../../constants/model-context-window";
import { readProviderStore, writeProviderStore } from "../harness-utils";
import { withSubscriptionProvider } from "./acp/provider-entry";
import { fetchAnthropicModels } from "./anthropic/plugin";
import { fetchAntigravityModels } from "./antigravity/plugin";
import { withAntigravityProvider } from "./antigravity/provider-entry";
import { fetchClaudeCodeModels } from "./claude-code/plugin";
import { fetchCodexModels } from "./codex/plugin";
import { fetchDeepSeekModels } from "./deepseek/plugin";
import { fetchGeminiModels } from "./google/plugin";
import { fetchGroqModels } from "./groq/plugin";
import { fetchHermesModels } from "./hermes/plugin";
// import other provider fetchers as they're added, e.g.:
import { fetchOpenAiModels } from "./openai/plugin";
import { fetchOpenCodeModels } from "./opencode/plugin";
import { ensureOk, withJitteredRetry } from "./retry";
import {
  ANTIGRAVITY_API_KEY_SENTINEL,
  ANTIGRAVITY_PROVIDER_KEY,
  antigravityAvailable,
} from "./subscriptions/antigravity";
import {
  CLAUDE_CODE_API_KEY_SENTINEL,
  CLAUDE_CODE_PROVIDER_KEY,
  claudeCodeAvailable,
} from "./subscriptions/claude-code";
import { CODEX_API_KEY_SENTINEL, CODEX_PROVIDER_KEY, codexAvailable } from "./subscriptions/codex";
import {
  HERMES_API_KEY_SENTINEL,
  HERMES_PROVIDER_KEY,
  hermesAvailable,
} from "./subscriptions/hermes";
import {
  OPENCODE_API_KEY_SENTINEL,
  OPENCODE_PROVIDER_KEY,
  opencodeAvailable,
} from "./subscriptions/opencode";
import { fetchVeniceModels } from "./venice/plugin";

type ModelInfo = {
  id: string;
  name: string;
  description?: string;
  /** Provider-reported or statically resolved context limit, in tokens. */
  context_window?: number;
};

// One fetcher per provider folder under tools/providers/ — register the
// new one here whenever a provider gains its own plugin.ts.
const MODEL_FETCHERS: Record<string, (apiKey: string) => Promise<ModelInfo[]>> = {
  GOOGLE: fetchGeminiModels,
  GROQ: fetchGroqModels,
  VENICE: fetchVeniceModels,
  OPENAI: fetchOpenAiModels,
  ANTHROPIC: fetchAnthropicModels,
  DEEPSEEK: fetchDeepSeekModels,
  ANTIGRAVITY: fetchAntigravityModels,
  CODEX: fetchCodexModels,
  CLAUDE_CODE: fetchClaudeCodeModels,
  OPENCODE: fetchOpenCodeModels,
  HERMES: fetchHermesModels,
  CENCORI: async (apiKey: string) => {
    try {
      // A linked Cencori project key goes to the gateway directly. Without one, Tensor's own
      // models come from whichever backend serves the signed-in session (see inference.ts).
      if (!apiKey) {
        const { fetchSupportedModels } = await import("../../server/Models");
        const models = await fetchSupportedModels();
        return models.map((model) => ({
          id: model.id,
          name: model.name || model.id,
          description: "Tensor model",
        }));
      }

      const baseUrl = (process.env.CENCORI_BASE_URL || "https://api.cencori.com/v1").replace(
        /\/+$/,
        "",
      );
      const response = await withJitteredRetry(
        async () =>
          ensureOk(
            await fetch(`${baseUrl}/models`, {
              headers: { Authorization: `Bearer ${apiKey}` },
              // Catalogue discovery is on the routing path; never let a wedged connection hold it.
              signal: AbortSignal.timeout(10_000),
            }),
            "Cencori",
          ),
        { maxRetries: 2, baseDelayMs: 300 },
      );
      const payload = (await response.json()) as { data?: ModelInfo[] };
      return Array.isArray(payload.data) ? payload.data : [];
    } catch (error) {
      console.error("Failed to fetch Cencori models:", error);
      return [];
    }
  },
};

// Human-readable labels for the "(via X)" suffix. Anything not listed here
// falls back to a naive Title Case of the stored provider key.
const PROVIDER_LABELS: Record<string, string> = {
  GOOGLE: "Google",
  OPENAI: "OpenAI",
  ANTHROPIC: "Anthropic",
  GROQ: "Groq",
  VENICE: "Venice",
  DEEPSEEK: "DeepSeek",
  ANTIGRAVITY: "Antigravity",
  CODEX: "Codex CLI",
  CLAUDE_CODE: "Claude Code",
  OPENCODE: "OpenCode",
  HERMES: "Hermes",
};

const labelForProvider = (provider: string): string =>
  PROVIDER_LABELS[provider] ?? provider.charAt(0) + provider.slice(1).toLowerCase();

const providerStoreKey = (provider: string): string | undefined => {
  const store = readProviderStore();
  const exact = store[provider];
  if (exact?.api_key) return exact.api_key;
  const slot = Object.keys(store).find((key) => key.toUpperCase() === provider.toUpperCase());
  return slot ? store[slot]?.api_key : undefined;
};

/**
 * CLI subscription providers.
 *
 * A subscription has no API key. Routing only asks whether a value exists, so
 * each provider gets a sentinel; the vendor CLI resolves the real credential at
 * call time.
 *
 * `autoActivate` means the provider is exposed when its CLI/runner is
 * available, even with no store entry. Antigravity needs this for its legacy
 * direct transport; OpenCode needs it so its free ACP models are usable
 * without sign-in and signed-in catalogues auto-populate. Other subscription
 * providers stay store-gated because merely having the CLI installed should
 * not make every TUI start and probe them.
 */
const SUBSCRIPTION_PROVIDERS: Record<
  string,
  { sentinel: string; available: () => boolean; autoActivate: boolean }
> = {
  [ANTIGRAVITY_PROVIDER_KEY]: {
    sentinel: ANTIGRAVITY_API_KEY_SENTINEL,
    available: antigravityAvailable,
    autoActivate: true,
  },
  [CODEX_PROVIDER_KEY]: {
    sentinel: CODEX_API_KEY_SENTINEL,
    available: codexAvailable,
    autoActivate: false,
  },
  [CLAUDE_CODE_PROVIDER_KEY]: {
    sentinel: CLAUDE_CODE_API_KEY_SENTINEL,
    available: claudeCodeAvailable,
    autoActivate: false,
  },
  [OPENCODE_PROVIDER_KEY]: {
    sentinel: OPENCODE_API_KEY_SENTINEL,
    available: opencodeAvailable,
    // Free OpenCode models work without sign-in; signed-in installs expose the
    // user's linked providers/keys through the same ACP catalogue.
    autoActivate: true,
  },
  [HERMES_PROVIDER_KEY]: {
    sentinel: HERMES_API_KEY_SENTINEL,
    available: hermesAvailable,
    autoActivate: false,
  },
};

/**
 * The value routing hands to a provider plugin.
 *
 * For a subscription this is a sentinel, not a secret: the real credential is
 * owned by the vendor CLI. `undefined` means unavailable.
 */
export const providerApiKey = (provider: string): string | undefined => {
  const key = provider.toUpperCase();
  const subscription = SUBSCRIPTION_PROVIDERS[key];
  if (subscription) {
    return providerStoreKey(key) ?? (subscription.available() ? subscription.sentinel : undefined);
  }
  return providerStoreKey(provider);
};

/** Active provider keys, including subscription providers available now. */
export const activeProviderNames = (): string[] => {
  const store = readProviderStore();
  const names = Object.entries(store)
    .filter(([, data]) => data.status_active)
    .map(([name]) => name);
  // A subscription provider with no store entry is activated only when it has
  // a credential source outside the store (Antigravity's direct transport).
  // The other subscription providers get their entry from the sign-in flow.
  for (const [key, subscription] of Object.entries(SUBSCRIPTION_PROVIDERS)) {
    const entry = Object.keys(store).find((name) => name.toUpperCase() === key);
    if (subscription.autoActivate && subscription.available() && entry === undefined) {
      names.push(key);
    }
  }
  return names;
};

/**
 * Persist a subscription provider as enabled after a successful sign-in.
 *
 * The sentinel only marks the provider as configured so it appears in
 * `/providers`, where the user can enable or disable it like any other
 * provider. Routing resolves the real credential at call time.
 */
export const enableSubscriptionProvider = (provider: string): void => {
  const key = provider.toUpperCase();
  const subscription = SUBSCRIPTION_PROVIDERS[key];
  if (!subscription) throw new Error(`Unknown subscription provider: ${provider}`);
  writeProviderStore(withSubscriptionProvider(readProviderStore(), key, subscription.sentinel));
};

/** Backwards-compatible Antigravity helper. */
export const enableAntigravityProvider = (): void => {
  writeProviderStore(withAntigravityProvider(readProviderStore()));
};

export const enableCodexProvider = (): void => enableSubscriptionProvider(CODEX_PROVIDER_KEY);

export const enableClaudeCodeProvider = (): void =>
  enableSubscriptionProvider(CLAUDE_CODE_PROVIDER_KEY);

export const enableOpenCodeProvider = (): void => enableSubscriptionProvider(OPENCODE_PROVIDER_KEY);

export const enableHermesProvider = (): void => enableSubscriptionProvider(HERMES_PROVIDER_KEY);

// Google (and other providers) return resource names like
// "models/gemini-2.5-pro" in the model "id" field, but every modelId string
// used elsewhere in the app is bare.
const normalizeModelId = (id: string): string => id.replace(/^models\//, "");

/**
 * Catalogue cache for routing lookups.
 *
 * resolveActiveProvider asks "which key serves this model?" before a turn and again before
 * every decision step, and each answer used to mean a synchronous round-trip to every
 * provider's /models endpoint. On a slow link that turned a simple message into a multi-second
 * pause before the first token, and a wedged catalogue could hold routing open for minutes.
 * Catalogues change rarely, so reuse one for a short window; a newly linked key has a new
 * apiKey and therefore a new cache key automatically.
 */
const CATALOG_TTL_MS = 60_000;
const catalogCache = new Map<string, { expiresAt: number; models: ModelInfo[] }>();
const catalogInFlight = new Map<string, Promise<ModelInfo[]>>();

const fetchProviderCatalog = async (provider: string, apiKey: string): Promise<ModelInfo[]> => {
  const fetchModels = MODEL_FETCHERS[provider];
  if (!fetchModels) return [];

  const cacheKey = `${provider}:${apiKey}`;
  const cached = catalogCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.models;

  const inFlight = catalogInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const pending = (async () => {
    try {
      const models = await fetchModels(apiKey);
      // Do not cache an empty result: most fetchers swallow a transport failure and return [],
      // and a transient failure should not make the model look unsupported for the whole TTL.
      if (models.length > 0) {
        catalogCache.set(cacheKey, { models, expiresAt: Date.now() + CATALOG_TTL_MS });
      }
      return models;
    } catch (error) {
      console.error(`Failed to check model support for "${provider}":`, error);
      return [];
    } finally {
      catalogInFlight.delete(cacheKey);
    }
  })();
  catalogInFlight.set(cacheKey, pending);
  return pending;
};

/** Drop catalogues after provider keys change, so a new key is never served a stale list. */
export const invalidateProviderCatalogs = (): void => {
  catalogCache.clear();
  catalogInFlight.clear();
};

// Token-based Jaccard similarity estimator to handle arbitrary namespace/naming variations
const calculateSimilarity = (str1: string, str2: string): number => {
  const normalize = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]/g, " ")
      .split(/\s+/)
      .filter(Boolean);

  const tokens1 = new Set(normalize(str1));
  const tokens2 = new Set(normalize(str2));

  if (tokens1.size === 0 || tokens2.size === 0) return 0;

  let intersection = 0;
  for (const token of tokens1) {
    if (tokens2.has(token)) intersection++;
  }

  const union = new Set([...tokens1, ...tokens2]).size;
  return intersection / union;
};

const findMatchingModel = async (
  provider: string,
  modelName: string,
): Promise<ModelInfo | null> => {
  if (!MODEL_FETCHERS[provider]) {
    console.error(`No model fetcher registered for provider "${provider}"`);
    return null;
  }

  const apiKey = providerApiKey(provider);
  if (!apiKey) {
    console.error(`No API key stored for provider "${provider}"`);
    return null;
  }

  const models = await fetchProviderCatalog(provider, apiKey);
  const target = normalizeModelId(modelName);

  // 1. Try exact match first
  const exactMatch = models.find(
    (model) => normalizeModelId(model.id) === target || model.name === modelName,
  );
  if (exactMatch) return exactMatch;

  // 2. Fall back to fuzzy token similarity matching to account for namespaces or spacing variations
  let bestMatch: ModelInfo | null = null;
  let highestScore = 0;

  for (const model of models) {
    const score = calculateSimilarity(model.name || model.id, modelName);
    // 35% token overlap threshold or higher counts as a valid fuzzy match
    if (score > highestScore && score >= 0.35) {
      highestScore = score;
      bestMatch = model;
    }
  }

  return bestMatch;
};

export const providerServesModel = async (provider: string, modelName: string): Promise<boolean> =>
  (await findMatchingModel(provider, modelName)) !== null;

/**
 * Exact-id match for routing decisions.
 *
 * The model picker merges provider catalogue ids verbatim (only the `models/` prefix is
 * normalized), so a model labelled as coming from a provider must route to that provider, and a
 * Tensor model must not be claimed by a provider that merely shares a token in its name (for
 * example `gpt-6-astra` vs `gpt-6-sol`). Fuzzy matching would silently send a model to a key that
 * does not serve it.
 */
const findExactModel = async (provider: string, modelName: string): Promise<ModelInfo | null> => {
  if (!MODEL_FETCHERS[provider]) return null;

  const apiKey = providerApiKey(provider);
  if (!apiKey) return null;

  const models = await fetchProviderCatalog(provider, apiKey);
  const target = normalizeModelId(modelName);
  return models.find((model) => normalizeModelId(model.id) === target) ?? null;
};

// Checks providers sequentially based on the order of the `providers` array.
// Returns a formatted "<model display name> (via <Provider>)" string for
// ONLY the first provider that serves it, skipping the rest.
export const findProvidersServingModel = async (
  providers: string[],
  modelName: string,
): Promise<string[]> => {
  for (const provider of providers) {
    const model = await findMatchingModel(provider, modelName);

    if (model !== null) {
      // Short-circuit: return immediately upon finding the first match
      return [`${model.name} (via ${labelForProvider(provider)})`];
    }
  }

  // If no providers serve the model
  return [];
};

/**
 * Order active providers the way routing resolves them: native providers first, the Cencori
 * gateway last. The picker merges catalogues in this order too, so when two keys expose the same
 * id the one the label shows is the one the turn actually uses.
 */
export const orderProvidersForRouting = (providers: string[]): string[] =>
  [...providers].sort((a, b) => {
    const aGateway = a.toUpperCase() === "CENCORI";
    const bGateway = b.toUpperCase() === "CENCORI";
    return aGateway === bGateway ? 0 : aGateway ? 1 : -1;
  });

// Returns the raw provider key ("GOOGLE", "CENCORI", ...) whose catalogue serves the model.
// Sequential fallback: the first provider in the ordered list that serves the id wins.
export const findServingProviderKeys = async (
  providers: string[],
  modelName: string,
): Promise<string[]> => {
  for (const provider of providers) {
    const model = await findExactModel(provider, modelName);

    if (model !== null) {
      // Short-circuit: return the first matched key
      return [provider];
    }
  }

  return [];
};

// A model enriched with its origin provider metadata.
export type ProviderModel = ModelInfo & { provider: string; providerLabel: string };

/**
 * Fetches models from ALL active providers and returns a single merged list
 * tagged with provider origin.  This replaces the old fuzzy-matching approach
 * where Cencori models were matched against provider catalogs after the fact.
 *
 * Deduplication: when two providers expose the same normalized model id the
 * first one encountered wins (order follows the activeProviders array).
 */
export const fetchAllProviderModels = async (
  activeProviders: string[],
): Promise<ProviderModel[]> => {
  const results = await Promise.allSettled(
    activeProviders.map(async (provider) => {
      const apiKey = providerApiKey(provider);
      if (!apiKey) return [];

      const models = await fetchProviderCatalog(provider, apiKey);
      return models.map((model) => {
        const id = normalizeModelId(model.id);
        const contextWindow =
          model.context_window && model.context_window > 0
            ? model.context_window
            : resolveModelContextWindow({ id, name: model.name, provider, owned_by: provider });
        return {
          ...model,
          id,
          provider,
          providerLabel: labelForProvider(provider),
          ...(contextWindow > 0 ? { context_window: contextWindow } : {}),
        };
      });
    }),
  );

  const allModels: ProviderModel[] = [];
  const seenIds = new Set<string>();

  for (const result of results) {
    if (result.status === "fulfilled") {
      for (const model of result.value) {
        if (!seenIds.has(model.id)) {
          seenIds.add(model.id);
          allModels.push(model);
        }
      }
    }
  }

  return allModels;
};
