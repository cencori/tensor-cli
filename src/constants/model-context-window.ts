/**
 * Static context-window resolution for a model id/name.
 *
 * Catalogue entries carry a `context_window` when the provider reports one.
 * Many providers (notably the ACP subscription backends) only report a model
 * id and a display name, so this module maps those onto the static family
 * tables. It is deliberately pure and free of UI imports so provider backends
 * can use it too.
 */

import {
  getAnthropicModelContextWindow,
  isAnthropicModel,
} from "./anthropic-models-contex-window";
import { getGoogleModelContextWindow, isGoogleModel } from "./google-models-context-window";
import { getGrokModelContextWindow, isGrokModel } from "./grok-models-context-window";
import { getOpenSourceModelContextWindow, isOpenSourceModel } from "./open-source-models-context-window";
import { getOpenAIModelContextWindow, isOpenAIModel } from "./openai-models-context-window";

/** The fields the resolver reads; a catalogue entry or a picker model both fit. */
export type ContextWindowModel = {
  id?: string;
  name?: string;
  context_window?: number;
  provider?: string;
  owned_by?: string;
};

/**
 * ACP providers decorate both halves of a model:
 *   name: `Claude Sonnet 4.6 (Claude Code)` / `5.6 Luna (medium) (Codex)`
 *   id:   `claude-code-claude-sonnet-4-6` / `codex-gpt-5.6-luna[medium]`
 * Hermes keeps a `provider:model` id. The tables only understand the bare
 * upstream id/name, so peel those layers off before asking a detector.
 */
const ACP_PROVIDER_LABEL = /\s*\((?:codex|claude code|antigravity|opencode|hermes)\)\s*$/i;
const ACP_EFFORT_QUALIFIER = /\s*\((?:none|minimal|low|medium|high|max|xhigh|extra high)\)\s*$/i;
const ACP_MODEL_PREFIX = /^(?:codex|claude-code|antigravity|opencode|hermes)-/i;
const ACP_EFFORT_SUFFIX = /\s*\[[^\]]*\]\s*$/;

const stripProviderLabel = (value: string): string => {
  // ACP appends the provider label and, for Codex, the reasoning effort:
  // `5.6 Luna (medium) (Codex)`. Either may come first, so peel repeatedly.
  let out = value.trim();
  for (let pass = 0; pass < 3; pass += 1) {
    const next = out.replace(ACP_PROVIDER_LABEL, "").replace(ACP_EFFORT_QUALIFIER, "").trim();
    if (next === out) break;
    out = next;
  }
  return out;
};

const stripAcpDecorations = (value: string): string =>
  value.replace(ACP_MODEL_PREFIX, "").replace(ACP_EFFORT_SUFFIX, "").trim();

const uniqueCandidates = (values: Array<string | undefined>): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    // Hermes ids are `provider:model`; the family detectors read `/` better.
    const slashed = trimmed.replace(/:/g, "/");
    if (slashed !== trimmed && !seen.has(slashed)) {
      seen.add(slashed);
      out.push(slashed);
    }
  }
  return out;
};

type ContextWindowResolver = {
  check: (value: string) => boolean;
  getWindow: (value: string) => number;
};

const CONTEXT_WINDOW_RESOLVERS: ContextWindowResolver[] = [
  { check: isGoogleModel, getWindow: getGoogleModelContextWindow },
  { check: isAnthropicModel, getWindow: getAnthropicModelContextWindow },
  { check: isOpenAIModel, getWindow: getOpenAIModelContextWindow },
  { check: isGrokModel, getWindow: getGrokModelContextWindow },
  { check: isOpenSourceModel, getWindow: getOpenSourceModelContextWindow },
];

export function resolveModelContextWindow(activeModel: ContextWindowModel): number {
  const { name, id, context_window, provider, owned_by } = activeModel ?? {};

  // The catalog's reported window is authoritative. Static family tables only
  // fill in when the registry did not return a usable number.
  if (typeof context_window === "number" && Number.isFinite(context_window) && context_window > 0) {
    return Math.floor(context_window);
  }

  const candidates = uniqueCandidates([
    // Most specific first: ACP decorations removed, then the originals.
    name ? stripProviderLabel(name) : undefined,
    id ? stripAcpDecorations(id) : undefined,
    name,
    id,
  ]);

  if (candidates.length === 0) return 0;

  // ACP ids/labels carry the origin family (`codex-`, `claude-code-`). Trust it
  // so models whose display name omits the vendor (e.g. "5.6 Luna") still map
  // to the right table.
  const hint = [provider, owned_by, id, name].filter(Boolean).join(" ").toLowerCase();
  const preferAnthropic = /claude|anthropic/.test(hint);
  const preferCodex = /codex|openai/.test(hint);

  // Some ACP display names drop the vendor ("Sonnet 4.6" instead of "Claude
  // Sonnet 4.6"). Restore it so the family table still resolves the model.
  const hasAnthropicName = candidates.some((candidate) => /claude|anthropic/i.test(candidate));
  const hasOpenAIName = candidates.some((candidate) =>
    /(^|[\s/_-])(gpt|codex|openai|o[1-9])([\s/_-]|$)/i.test(candidate),
  );
  if (preferCodex && !hasOpenAIName) {
    candidates.push(...candidates.map((candidate) => `gpt-${candidate}`));
  } else if (preferAnthropic && !hasAnthropicName) {
    candidates.push(...candidates.map((candidate) => `claude-${candidate}`));
  }

  const resolvers = [...CONTEXT_WINDOW_RESOLVERS];
  if (preferCodex) {
    const openai = resolvers.findIndex((resolver) => resolver.check === isOpenAIModel);
    if (openai > 0) resolvers.unshift(...resolvers.splice(openai, 1));
  } else if (preferAnthropic) {
    const anthropic = resolvers.findIndex((resolver) => resolver.check === isAnthropicModel);
    if (anthropic > 0) resolvers.unshift(...resolvers.splice(anthropic, 1));
  }

  for (const candidate of candidates) {
    for (const { check, getWindow } of resolvers) {
      if (check(candidate)) return getWindow(candidate);
    }
  }

  // The family is known even though the detector did not recognise the bare
  // candidate (unusual/renamed ACP model): use that family's fallback window.
  if (preferCodex) return getOpenAIModelContextWindow(candidates[0] ?? "");
  if (preferAnthropic) return getAnthropicModelContextWindow(candidates[0] ?? "");

  return 0;
}
