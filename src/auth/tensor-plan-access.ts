/**
 * Tensor plan model access policy.
 *
 * Restricts which models Tensor users can use through the Tensor endpoint,
 * based on their billing plan tier. This only applies to Tensor-routed models
 * (the user's Tensor plan). Models served by a linked provider key, ACP, or
 * other external/subscription providers are not restricted here.
 *
 * Requested policy:
 * - Starter/builder/pro plan restrictions include Claude Opus and Astra.
 * - Frontier open-weight models are capped from Starter, except DeepSeek is
 *   allowed on Starter; frontier open-weight models are allowed on Builder+.
 */

import { fetchBillingSnapshot, type BillingPlan } from "./billing";
import { getAccessToken } from "./session";

export type TensorPlanTier = NonNullable<BillingPlan["tier"]> | "unknown";

type PlanAccess = {
  tier: TensorPlanTier;
  /** 0 = unknown/unfetched */
  fetchedAt: number;
};

let cached: PlanAccess | null = null;
let inflight: Promise<PlanAccess> | null = null;
const TTL_MS = 30_000;

const normalizeTier = (plan: BillingPlan | null | undefined): TensorPlanTier => {
  const tier = plan?.tier;
  if (
    tier === "trial" ||
    tier === "starter" ||
    tier === "builder" ||
    tier === "pro" ||
    tier === "enterprise"
  ) {
    return tier;
  }
  // Legacy fallback: plan.code "free" without tier is treated as starter/trial-like;
  // be conservative and classify as starter for restrictions.
  if (plan?.code === "free") return "starter";
  if (plan?.code === "builder") return "builder";
  if (plan?.code === "pro") return "pro";
  if (plan?.code === "enterprise") return "enterprise";
  return "unknown";
};

export const getTensorPlanAccess = async (options?: { force?: boolean }): Promise<PlanAccess> => {
  if (!options?.force && cached && Date.now() - cached.fetchedAt < TTL_MS) return cached;
  if (!options?.force && inflight) return inflight;

  inflight = (async () => {
    try {
      const token = await getAccessToken();
      if (!token) {
        const next = { tier: "unknown" as const, fetchedAt: Date.now() };
        cached = next;
        return next;
      }
      const result = await fetchBillingSnapshot();
      const next: PlanAccess = result.ok
        ? { tier: normalizeTier(result.snapshot.plan), fetchedAt: Date.now() }
        : { tier: "unknown", fetchedAt: Date.now() };
      cached = next;
      return next;
    } catch {
      const next = { tier: "unknown" as const, fetchedAt: Date.now() };
      cached = next;
      return next;
    } finally {
      inflight = null;
    }
  })();

  return inflight;
};

export const clearTensorPlanAccessCache = (): void => {
  cached = null;
  inflight = null;
};

const normalizeModelId = (modelId: string): string => modelId.trim().toLowerCase();

export const isClaudeOpusModel = (modelId: string): boolean => {
  const id = normalizeModelId(modelId);
  return id.includes("claude") && id.includes("opus");
};

export const isAstraModel = (modelId: string): boolean => {
  const id = normalizeModelId(modelId);
  return id.includes("astra");
};

export const isDeepSeekModel = (modelId: string, ownedBy?: string): boolean => {
  const id = normalizeModelId(modelId);
  return id.startsWith("deepseek") || id.includes("/deepseek") || ownedBy?.toLowerCase() === "deepseek";
};

const OPEN_WEIGHT_OWNERS = new Set([
  "deepseek",
  "meta",
  "meta-llama",
  "llama",
  "qwen",
  "alibaba",
  "mistral",
  "mistralai",
  "google",
  "microsoft",
  "zhipu",
  "z-ai",
  "zai",
  "moonshot",
  "moonshotai",
  "minimax",
  "nvidia",
  "openai", // gpt-oss open-weight family
  "bytedance",
  "tencent",
  "baidu",
  "01-ai",
  "yi",
  "allenai",
  "cohere",
  "databricks",
  "ibm",
]);

const KNOWN_FRONTIER_OPEN_WEIGHT_PATTERNS: RegExp[] = [
  /\bdeepseek\b/,
  /\bllama[-_ ]?3\.1[-_ ]?405b\b/,
  /\bllama[-_ ]?3\.3[-_ ]?70b\b/,
  /\bllama[-_ ]?4\b/,
  /\bqwen3?[-_ ]?235b\b/,
  /\bqwen3?[-_ ]?coder[-_ ]?480b\b/,
  /\bqwen[-_ ]?2\.5[-_ ]?72b\b/,
  /\bqwen3?[-_ ]?72b\b/,
  /\bmistral[-_ ]?large\b/,
  /\bmixtral[-_ ]?8x22b\b/,
  /\bkimi[-_ ]?k[23]\b/,
  /\bglm[-_ ]?[45]\b/,
  /\bminimax[-_ ]?m[23]\b/,
  /\bgpt[-_ ]?oss[-_ ]?120b\b/,
  /\bcommand[-_ ]?a\b/,
  /\bgemma[-_ ]?3[-_ ]?27b\b/,
];

export const isFrontierOpenWeightModel = (modelId: string, ownedBy?: string): boolean => {
  const id = normalizeModelId(modelId);
  const owner = ownedBy?.toLowerCase();
  const looksOpenWeight =
    (owner ? OPEN_WEIGHT_OWNERS.has(owner) : false) ||
    KNOWN_FRONTIER_OPEN_WEIGHT_PATTERNS.some((p) => p.test(id));
  if (!looksOpenWeight) return false;
  // DeepSeek is explicitly called out by policy as frontier open-weight.
  if (isDeepSeekModel(id, ownedBy)) return true;
  return KNOWN_FRONTIER_OPEN_WEIGHT_PATTERNS.some((p) => p.test(id));
};

export type TensorModelRestriction = {
  allowed: boolean;
  reason?: string;
  tier: TensorPlanTier;
};

const tierRank: Record<TensorPlanTier, number> = {
  unknown: -1,
  trial: 0,
  starter: 1,
  builder: 2,
  pro: 3,
  enterprise: 4,
};

const planLabel = (tier: TensorPlanTier): string => {
  if (tier === "unknown") return "your current plan";
  if (tier === "trial") return "Tensor Trial";
  return `Tensor ${tier.charAt(0).toUpperCase()}${tier.slice(1)}`;
};

const requiredPlanFor = (modelId: string, ownedBy?: string): "builder" | "pro" | null => {
  if (isClaudeOpusModel(modelId) || isAstraModel(modelId)) return "pro";
  if (isFrontierOpenWeightModel(modelId, ownedBy)) {
    // DeepSeek is allowed on Starter; other frontier open-weight requires Builder+.
    if (isDeepSeekModel(modelId, ownedBy)) return null;
    return "builder";
  }
  return null;
};

/**
 * Evaluate Tensor plan access for a model ID. This is intended for models routed
 * through the Tensor endpoint. Do not use it for linked provider keys/ACP/subagents
 * that run on external providers.
 */
export const evaluateTensorPlanModelAccess = (
  modelId: string,
  tier: TensorPlanTier,
  ownedBy?: string,
): TensorModelRestriction => {
  if (tier === "unknown" || tier === "enterprise") return { allowed: true, tier };

  // Trial is treated like starter for restrictions unless explicitly upgraded.
  const effectiveTier = tier === "trial" ? "starter" : tier;

  if (isClaudeOpusModel(modelId) || isAstraModel(modelId)) {
    if (tierRank[effectiveTier] < tierRank.pro) {
      const label = isAstraModel(modelId) ? "Astra models" : "Claude Opus";
      return {
        allowed: false,
        tier,
        reason: `${label} require Tensor Pro on the Tensor endpoint. ${planLabel(tier)} cannot use ${modelId}. Switch to Tensor Pro, or use a linked provider key/ACP provider that serves this model.`,
      };
    }
  }

  if (isFrontierOpenWeightModel(modelId, ownedBy)) {
    if (isDeepSeekModel(modelId, ownedBy)) {
      // DeepSeek is allowed on Starter and Builder+ per policy.
      return { allowed: true, tier };
    }
    if (tierRank[effectiveTier] < tierRank.builder) {
      return {
        allowed: false,
        tier,
        reason: `Frontier open-weight models like ${modelId} require Tensor Builder or Pro. ${planLabel(tier)} can use DeepSeek on the Tensor endpoint, but not this model. Upgrade your plan, or use a linked provider key/ACP provider that serves this model.`,
      };
    }
  }

  return { allowed: true, tier };
};

export const getTensorPlanModelRestriction = async (
  modelId: string,
  ownedBy?: string,
): Promise<TensorModelRestriction> => {
  const { tier } = await getTensorPlanAccess();
  return evaluateTensorPlanModelAccess(modelId, tier, ownedBy);
};
