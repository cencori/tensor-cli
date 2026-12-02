/**
 * Provider routing for model calls.
 *
 * This is deliberately a standalone service instead of a slice of the
 * orchestrator: routing state (the short-lived cache, per-turn pins and the
 * Cencori client pool) is process-wide and can be shared by every concurrent
 * agent session. A session only needs a reference to one router.
 */

import { Cencori } from "cencori";
import { getTensorPlanModelRestriction } from "../../auth/tensor-plan-access";
import type { ChatClient } from "../../server/inference";
import { retryingCencoriClient, tensorModels, usesTensorPlan } from "../../server/inference";
import { errorMessage } from "../harness-core";
import { readProviderStore } from "../harness-utils";
import {
  activeProviderNames,
  findServingProviderKeys,
  invalidateProviderCatalogs,
  orderProvidersForRouting,
  providerApiKey,
} from "../providers";
import { geminiSupportsNativeTools } from "../providers/google/plugin";
import {
  CLAUDE_CODE_MODEL_PREFIX,
  CLAUDE_CODE_PROVIDER_KEY,
} from "../providers/subscriptions/claude-code";
import { CODEX_MODEL_PREFIX, CODEX_PROVIDER_KEY } from "../providers/subscriptions/codex";
import { HERMES_MODEL_PREFIX, HERMES_PROVIDER_KEY } from "../providers/subscriptions/hermes";
import { OPENCODE_MODEL_PREFIX, OPENCODE_PROVIDER_KEY } from "../providers/subscriptions/opencode";

export type ProviderResolution = { providerName: string; apiKey: string };

/**
 * Tensor-only prefixes that identify a CLI-subscription model id.
 *
 * Routing by prefix keeps headless runs working for a user who signed in with
 * the vendor CLI but never opened the TUI: `activeProviderNames()` only sees
 * providers with a store entry, while an explicit `codex-…` / `claude-code-…`
 * model is an unambiguous request for that provider.
 */
const SUBSCRIPTION_MODEL_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  [CODEX_PROVIDER_KEY, CODEX_MODEL_PREFIX],
  [CLAUDE_CODE_PROVIDER_KEY, CLAUDE_CODE_MODEL_PREFIX],
  [OPENCODE_PROVIDER_KEY, OPENCODE_MODEL_PREFIX],
  [HERMES_PROVIDER_KEY, HERMES_MODEL_PREFIX],
];

/**
 * A provider may serve a request when it has no store entry (headless use of a
 * vendor CLI that is already signed in) or when `/providers` has it enabled.
 * A store entry with `status_active: false` is an explicit "do not route
 * through this provider", so even an explicitly prefixed model must fall back
 * to Tensor instead.
 */
const providerMayRoute = (provider: string): boolean => {
  const store = readProviderStore();
  const entryKey = Object.keys(store).find((name) => name.toUpperCase() === provider.toUpperCase());
  return entryKey === undefined || store[entryKey]?.status_active === true;
};

export class ProviderRouter {
  private static readonly CACHE_TTL_MS = 15_000;

  /**
   * Resolve a model to the provider that should serve it.
   *
   * An active linked provider key wins, on a Tensor plan or off it: the model
   * picker lists that key's models alongside the plan's, tagged with the
   * provider, so the route follows the tag. With no key serving the id the call
   * falls through to Tensor (the plan when signed in, the gateway/development
   * key otherwise) via the empty-key CENCORI fallback below.
   */
  async resolve(modelId: string, providerOverride?: string): Promise<ProviderResolution> {
    if (providerOverride) {
      const overrideKey = providerApiKey(providerOverride);
      if (overrideKey && providerMayRoute(providerOverride)) {
        return { providerName: providerOverride, apiKey: overrideKey };
      }
    }

    // A prefixed subscription model is an explicit request for that provider,
    // even when it has no store entry yet (vendor-CLI sign-in without the TUI).
    // Subscription models must never fall through to Cencori/OpenAI API.
    const lowerModelId = modelId.toLowerCase();
    for (const [key, prefix] of SUBSCRIPTION_MODEL_PREFIXES) {
      if (!lowerModelId.startsWith(prefix)) continue;
      if (!providerMayRoute(key)) {
        throw new Error(`${key} is disabled in /providers.`);
      }
      return { providerName: key, apiKey: providerApiKey(key) ?? "" };
    }

    const pinned = this.pins.get(modelId);
    if (pinned) return pinned.result;

    const cached = this.cache.get(modelId);
    if (cached && cached.expiresAt > Date.now()) return cached.result;

    // PERF: the TTL cache was never swept, so a long-lived process with many
    // model ids accumulated dead entries forever. Drop expired keys on access.
    if (this.cache.size > 32) {
      const now = Date.now();
      for (const [key, value] of this.cache) {
        if (value.expiresAt <= now) this.cache.delete(key);
      }
    }

    const activeProviders = activeProviderNames();

    // Cencori proxies many of the same ids the user's own providers serve
    // (gpt-5*, gemini*, llama*), and it sits in the store before OPENAI.
    // First-match would always hand those models to the gateway and silently
    // ignore a key the user just added for that provider, so try native
    // providers first and fall back to the gateway last.
    const orderedProviders = orderProvidersForRouting(activeProviders);
    const servingProviders = await findServingProviderKeys(orderedProviders, modelId);
    const firstServing = servingProviders?.[0];
    const result: ProviderResolution = !firstServing
      ? { providerName: "CENCORI", apiKey: "" }
      : { providerName: firstServing, apiKey: providerApiKey(firstServing) ?? "" };

    // Tensor plan enforcement: only for models routed through Tensor endpoint,
    // not linked provider keys, ACP, or dev-key gateway usage.
    if (result.providerName === "CENCORI" && !result.apiKey && (await usesTensorPlan())) {
      const restriction = await getTensorPlanModelRestriction(modelId);
      if (!restriction.allowed && restriction.reason) {
        throw new Error(restriction.reason);
      }
    }

    this.cache.set(modelId, {
      result,
      expiresAt: Date.now() + ProviderRouter.CACHE_TTL_MS,
    });
    return result;
  }

  /**
   * Pin a model's provider for the duration of one run. Nested runs that pin
   * the same model share the entry, so a child agent cannot route differently
   * from its parent while both are active.
   */
  async pin(modelId: string): Promise<void> {
    const existing = this.pins.get(modelId);
    if (existing) {
      existing.refCount++;
      return;
    }
    const result = await this.resolve(modelId);
    this.pins.set(modelId, { result, refCount: 1 });
  }

  unpin(modelId: string): void {
    const existing = this.pins.get(modelId);
    if (!existing) return;
    existing.refCount--;
    if (existing.refCount <= 0) this.pins.delete(modelId);
  }

  invalidate(): void {
    this.cache.clear();
    // Sign-in state and linked keys may have changed; catalogues cached for
    // routing must not outlive that change.
    invalidateProviderCatalogs();
  }

  /**
   * True when the active provider accepts a native `tools` array.
   *
   * This is the only gate for the native loop. A provider that is not listed
   * here keeps the JSON decision loop, so adding a transport never breaks a
   * model that cannot emit tool calls.
   *
   * Google is native because its text-only path cannot work: a prompt that
   * describes tools in prose makes Gemini 3 attempt a function call, and with
   * no `tools` array declared the request ends as `MALFORMED_FUNCTION_CALL`
   * with empty text. Gemma models on the same API do not support function
   * calling, so only `gemini-*` ids take the native path.
   */
  nativeToolSupport(providerName: string, modelId: string): boolean {
    const provider = providerName.toUpperCase();
    if (provider === "GOOGLE") return geminiSupportsNativeTools(modelId);
    return provider === "OPENAI" || provider === "DEEPSEEK" || provider === "ANTHROPIC";
  }

  /**
   * Headless preflight: whether a linked provider key serves this model, or the
   * call runs on a signed-in Tensor plan (`hasKey: false` in the plan case, as
   * Tensor needs no provider key).
   */
  async providerFor(modelId: string): Promise<{ providerName: string; hasKey: boolean }> {
    const { providerName, apiKey } = await this.resolve(modelId);
    return { providerName, hasKey: apiKey !== "" };
  }

  /**
   * Turn a provider failure into one sentence the user can act on. Providers
   * answer a rejected key / missing model / empty balance with an HTTP status,
   * so report that status (401/403/404/429) plus the provider's own text rather
   * than a generic line.
   */
  describeFailure(err: unknown): string {
    const raw = errorMessage(err).replace(/\s+/g, " ").trim();
    // ACP adapters are local processes. A dead adapter is not "couldn't reach
    // the provider — check your connection", and its install/exit hint is more
    // useful than a generic network sentence. Show the diagnostic as-is.
    if (
      /ACP (?:connection closed|request failed|initialize failed|session\/new failed|request timed out|process exited)/i.test(
        raw,
      )
    ) {
      return raw.length > 400 ? `${raw.slice(0, 400)}…` : raw;
    }
    const detail = raw.slice(0, 200);
    const code = detail.match(/\b(400|401|403|404|429)\b/)?.[1] ?? "";
    // Distinguish "slow down" from "you are out of usage": only the latter is
    // terminal, and the message should say so instead of inviting a pointless
    // retry.
    const exhausted =
      /insufficient[_\s-]?quota|exceeded your (?:current )?quota|quota[_\s-]?(?:exceeded|exhausted|reached)|individual quota reached|usage exhausted|credit balance|out of credits|no credits|payment required|billing[_\s-]?(?:hard[_\s-]?)?limit|spend limit|monthly limit reached|upgrade your subscription|resets? in\s+\d/i.test(
        detail,
      );
    const emptyResponse =
      /empty response|empty stream|sent back nothing|no content|content was empty/i.test(detail);
    const hint = exhausted
      ? "your usage is exhausted — top up, switch provider, or wait for the reset (retrying will not help)"
      : emptyResponse
        ? "the model returned an empty response — retry, or switch model/provider"
        : code === "401" || /unauthor|invalid.{0,10}key|api[\s_-]?key/i.test(detail)
          ? "your API key was rejected (401) — re-link it with /provider"
          : code === "403" || /forbidden|permission|not allowed/i.test(detail)
            ? "access denied (403) — this key has no access to that model"
            : code === "404" || /not found|does not exist/i.test(detail)
              ? "model or endpoint not found (404) — pick another model with /model"
              : code === "429" ||
                  /rate.?limit|quota|insufficient|credit|balance|payment/i.test(detail)
                ? "rate limited (429) — retried with backoff; retry shortly or switch model"
                : /\babort|timed? ?out|timeout|etimedout|\b50[0234]\b/i.test(detail)
                  ? "the provider did not answer in time — retry, or switch model with /model"
                  : "couldn't reach the provider — check your API key, credits, or connection";
    return `${hint}${detail ? ` (${detail})` : ""}`;
  }

  /**
   * Client for a Cencori key the user linked; with no linked key, Tensor's own
   * models (Tensor's backend when signed in, or the gateway with the opt-in
   * TENSOR_DEV=1 key).
   */
  client(apiKey: string): ChatClient {
    if (!apiKey) return tensorModels();
    let client = this.cencoriClients.get(apiKey);
    if (!client) {
      client = retryingCencoriClient(new Cencori({ apiKey }) as unknown as ChatClient);
      this.cencoriClients.set(apiKey, client);
    }
    return client;
  }

  // PERF: resolve() was being called on every single model call. Two layers
  // now: a hard "pin" for the duration of one run, plus a short-TTL cache as a
  // fallback for calls made outside a pinned turn.
  private readonly cache = new Map<string, { result: ProviderResolution; expiresAt: number }>();
  private readonly pins = new Map<string, { result: ProviderResolution; refCount: number }>();
  private readonly cencoriClients = new Map<string, ChatClient>();
}

/** Shared by every agent session in the process. */
export const defaultProviderRouter = new ProviderRouter();
