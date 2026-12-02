/**
 * models.ts
 *
 * Core module for interacting with Cencori's model API.
 * Handles the model catalog, listing supported models, and streaming chat queries.
 */

import { MODEL_CONTEXT_WINDOWS } from "../constants/model-defaults";
import { fetchModelCatalog, tensorModels } from "./inference";

// No API key is needed to start: signed-in users reach Tensor models through Tensor's backend,
// and a CENCORI_API_KEY in the environment is only the development shortcut (see inference.ts).

/**
 * Shape of a model object as returned by the Cencori /models endpoint.
 */
export type Model = {
  id: string;
  object: string;
  created?: number;
  owned_by: string;
  name?: string;
  type?: string[];
  /** Registry capability tags. The registry sends these alongside, or instead of, `type`. */
  types?: string[];
  context_window?: number;
  description?: string;
  /**
   * Registry availability. `false` means the registry lists the model but the plan cannot invoke
   * it (no pricing, no allowed model, or a provider connection it needs). Such models are never
   * offered.
   */
  available?: boolean;
  /**
   * Origin when merged from a linked provider's catalog (e.g. 'GOOGLE', 'CENCORI', 'GROQ').
   * Tensor's own catalog also reports the upstream vendor here; routing never reads this field.
   */
  provider?: string;
  /** Human-readable provider label (e.g. 'Google', 'Cencori', 'Groq'). */
  providerLabel?: string;
};

/**
 * Capability tags the picker can actually run. Mirrors the desktop's picker filter
 * (`apps/desktop/src/renderer/src/models.ts`): image, search and judgment models are listed by
 * the registry but are not chat targets for the agent.
 */
const CHAT_MODEL_TYPES = new Set([
  "chat",
  "code",
  "coding",
  "reasoning",
  "text",
  "text-generation",
]);

/** Capability tags, preferring the registry's `types` array over the legacy single `type`. */
export const catalogModelTypes = (model: Model): string[] => {
  const record = model as Record<string, unknown>;
  const raw = record.types ?? record.type;
  if (Array.isArray(raw)) return raw.filter((entry): entry is string => typeof entry === "string");
  return typeof raw === "string" ? [raw] : [];
};

/**
 * Whether the registry entry can be offered as a model: invokable on the current plan and a
 * capability the agent can use. `?available=true` already asks for invokable-only, but the
 * registry may ignore it (older deployments do), so filter defensively like the desktop does.
 */
export const isOfferedModel = (model: Model): boolean =>
  model.available !== false &&
  catalogModelTypes(model).some((type) => CHAT_MODEL_TYPES.has(type.toLowerCase()));

/**
 * Models Basecode offers that `/v1/models` does not advertise.
 *
 * The gateway decides what it will bill and lists only that, but a model can be
 * routable before it is listed — both of these answer normally today while being
 * absent from the catalog, so without this the TUI picker could never reach them.
 * The desktop app carries the same two ids in `OFFERED_MODEL_IDS`
 * (`apps/desktop/src/shared/ai.ts`); this keeps the two clients in step.
 *
 * A seed, not a catalog: when the gateway starts listing one of these, its own
 * entry wins in the merge below and the metadata here stops being consulted. Drop
 * an id from this list once `/v1/models` carries it.
 *
 * A signed-in Tensor plan does not get these: the plan's `available=true` catalog
 * is authoritative, so a seed the plan does not list is omitted (see
 * `fetchSupportedModels({ includeUnlisted: false })`).
 */
export const UNLISTED_OFFERED_MODELS: readonly Model[] = [
  {
    id: "glm-5.3-flash",
    object: "model",
    owned_by: "zhipu",
    name: "GLM 5.3 Flash",
    type: ["chat", "reasoning", "code"],
    context_window: 1_000_000,
    description: "Fast 1M-context reasoning model. Not listed by /v1/models; routable today.",
  },
  {
    id: "deepseek-v4-flash",
    object: "model",
    owned_by: "deepseek",
    name: "DeepSeek V4 Flash",
    type: ["chat", "reasoning", "code"],
    context_window: 1_000_000,
    description: "Fast 1M-context reasoning model. Not listed by /v1/models; routable today.",
  },
];

/**
 * Union the catalog with the offered-but-unlisted models above.
 *
 * The catalog names a model better than this file can, so a gateway entry wins
 * wherever both describe the same id. Unlisted models lead the list: the picker
 * shows five rows at a time out of ~68, so appending them would bury them.
 */
export const mergeOfferedModels = (catalog: readonly Model[]): Model[] => {
  const listed = new Set(catalog.map((model) => model.id));
  return [...UNLISTED_OFFERED_MODELS.filter((model) => !listed.has(model.id)), ...catalog];
};

/**
 * Fetch the list of models supported by the Cencori API.
 *
 * Registry entries the plan cannot invoke (`available === false`) and entries that cannot serve
 * chat (image, search, judgment) are dropped, mirroring the desktop picker.
 *
 * @param options.includeUnlisted Add the offered-but-unlisted seeds (default true). Set false for
 *        a Tensor plan, where the plan's own catalog is authoritative and a seed the plan does
 *        not list would be a model the user cannot actually run.
 * @returns A promise resolving to an array of supported models.
 * @throws If the network call fails, the API returns an error status, or the user is signed out.
 */
export const fetchSupportedModels = async (
  options: { includeUnlisted?: boolean } = {},
): Promise<Model[]> => {
  const catalog = ((await fetchModelCatalog()) as Model[]).filter(isOfferedModel);
  const models = options.includeUnlisted === false ? catalog : mergeOfferedModels(catalog);
  return models.map((model) => ({
    ...model,
    type: catalogModelTypes(model),
    context_window: model.context_window || MODEL_CONTEXT_WINDOWS[model.id],
  }));
};

/** Role a chat message can take in a conversation. */
export type ChatRole = "user" | "assistant" | "system" | "tool";

/**
 * A provider-native reasoning block.
 *
 * Anthropic returns these with the assistant message that also carries the
 * tool call. They must be replayed verbatim (including signatures) for the
 * in-flight cycle or the provider rejects the follow-up request. Other
 * providers use the prompt-level `reasoning` fallback instead.
 */
export type ThinkingBlock =
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data: string };

/**
 * One provider-native tool call.
 *
 * This is the wire shape shared by the OpenAI-compatible and Anthropic
 * transports. It is deliberately identical to the plugin types so a message can
 * be handed to either provider without a translation copy.
 */
export type ChatToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    /** JSON object encoded as a string, exactly as the provider returned it. */
    arguments: string;
  };
  /**
   * Gemini-only: the `thoughtSignature` returned alongside this function call.
   * Gemini 3 rejects a replayed call that omits it.
   */
  thought_signature?: string;
};

/** A single message within a chat conversation. */
export type ChatMessage = {
  role: ChatRole;
  content: string;
  /** Native reasoning blocks, assistant messages only, in-flight cycle only. */
  thinking?: ThinkingBlock[];
  /**
   * Assistant-only, native tool calling only: the tool calls this message
   * requested. Exactly one `role: "tool"` message with the matching
   * `tool_call_id` follows each call. The text protocol never sets this; it
   * stores the raw JSON reply as ordinary assistant text and answers it with a
   * `user` message.
   */
  tool_calls?: ChatToolCall[];
  /** Native tool-result-only: which assistant tool call this message answers. */
  tool_call_id?: string;
  /** Native tool-result-only: the tool name the result answers. */
  name?: string;
};

/**
 * Stream a chat completion from the selected model.
 *
 * If no messages are provided, a default system message is injected to
 * describe the harness running the model.
 *
 * @param data Configuration for the request: model id, conversation history,
 *             temperature, and max tokens.
 * @returns The streaming result from the Cencori chat API.
 */
export const queryModelStream = async (data: {
  model_id: string;
  session_messages: ChatMessage[];
  temp: number;
  maxTokens: number;
}) => {
  const messages = data.session_messages.map((m) => ({
    role: m.role,
    content: m.content,
  }));

  if (messages.length === 0) {
    messages.push({
      role: "system",
      content: `You are [fill with your model info] running in the basecode agent harness built by Cencori, an AI infrastructure company.`,
    });
  }

  return tensorModels().ai.chatStream({
    model: data.model_id,
    messages: messages,
    temperature: data.temp,
    maxTokens: data.maxTokens,
  });
};
