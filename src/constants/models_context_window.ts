/**
 * Provider-served context limits, in tokens.
 *
 * `null` means the limit has not been verified; it does not mean unlimited.
 * Build the table from the application's existing model catalogs to avoid
 * maintaining a second, potentially stale list of supported models.
 */
export const CONTEXT_WINDOW_PROVIDERS = ["cencori", "google", "groq", "venice"] as const;

export type ContextWindowProvider = (typeof CONTEXT_WINDOW_PROVIDERS)[number];

export type ModelContextWindow = number | null;

export interface ModelContextMetadata {
  readonly contextWindow?: ModelContextWindow;
  readonly inputTokenLimit?: ModelContextWindow;
}

export type ModelDefinition =
  | string
  | (ModelContextMetadata &
      (
        | { readonly id: string; readonly name?: string }
        | { readonly id?: string; readonly name: string }
      ));

export type ModelCatalog =
  | readonly ModelDefinition[]
  | Readonly<Record<string, ModelContextMetadata | null>>;

export type ProviderModelCatalogs = Readonly<Record<ContextWindowProvider, ModelCatalog>>;

export type ModelsContextWindow = Readonly<
  Record<ContextWindowProvider, Readonly<Record<string, ModelContextWindow>>>
>;

/**
 * Only put provider-verified limits here. A model's upstream architectural
 * limit is not necessarily the limit exposed by its serving provider.
 */
export type VerifiedContextWindows = Readonly<
  Partial<Record<ContextWindowProvider, Readonly<Record<string, ModelContextWindow>>>>
>;

function normalizeContextWindow(value: unknown): ModelContextWindow {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function isModelList(catalog: ModelCatalog): catalog is readonly ModelDefinition[] {
  return Array.isArray(catalog);
}

function getModelEntries(
  catalog: ModelCatalog,
): Array<readonly [string, ModelContextMetadata | null]> {
  if (!isModelList(catalog)) {
    return Object.entries(catalog);
  }

  return catalog.map((model): readonly [string, ModelContextMetadata | null] => {
    if (typeof model === "string") {
      return [model, null];
    }

    const id = model.id ?? model.name;

    if (typeof id !== "string" || id.trim().length === 0) {
      throw new Error("Model metadata must include a non-empty id or name.");
    }

    return [id, model];
  });
}

/**
 * Includes every model in each supplied provider catalog.
 *
 * Pass the existing Google metadata directly as `catalogs.google`. Its
 * contextWindow or inputTokenLimit is reused rather than duplicated here.
 * Cencori, Groq, and Venice limits remain explicitly null unless supplied
 * through verifiedLimits. Limits are never copied between providers.
 *
 * An explicit verified override, including null, takes precedence over
 * Google metadata.
 */
export function createModelsContextWindow(
  catalogs: ProviderModelCatalogs,
  verifiedLimits: VerifiedContextWindows = {},
): ModelsContextWindow {
  const result = {} as Record<ContextWindowProvider, Readonly<Record<string, ModelContextWindow>>>;

  for (const provider of CONTEXT_WINDOW_PROVIDERS) {
    const windows: Record<string, ModelContextWindow> = Object.create(null);
    const overrides = verifiedLimits[provider];

    for (const [modelId, metadata] of getModelEntries(catalogs[provider])) {
      if (modelId.trim().length === 0) {
        throw new Error(`The ${provider} catalog contains an empty model id.`);
      }

      let limit: ModelContextWindow = null;

      if (overrides && Object.hasOwn(overrides, modelId)) {
        limit = normalizeContextWindow(overrides[modelId]);
      } else if (provider === "google" && metadata) {
        limit = normalizeContextWindow(metadata.contextWindow ?? metadata.inputTokenLimit);
      }

      windows[modelId] = limit;
    }

    result[provider] = Object.freeze(windows);
  }

  return Object.freeze(result);
}

/**
 * Unknown models have an unknown limit, never an assumed provider default.
 * Model identifiers are matched exactly as supplied in the source catalogs.
 */
export function getModelContextWindow(
  windows: ModelsContextWindow,
  provider: ContextWindowProvider,
  modelId: string,
): ModelContextWindow {
  const providerWindows = windows[provider];

  return Object.hasOwn(providerWindows, modelId) ? (providerWindows[modelId] ?? null) : null;
}
