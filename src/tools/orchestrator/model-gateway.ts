/**
 * Model transport gateway.
 *
 * Everything that turns a message array into provider bytes lives here:
 * direct calls, streaming calls, native tool calls, reconnect handling and the
 * per-request token hooks. The agent session supplies policy (cancellation,
 * effort, workspace) through {@link ModelGatewayHost}; routing and accounting
 * are delegated to their own services.
 */

import type { Effort } from "../../agent/effort";
import type { NativeToolDefinition } from "../../agent/native/tool-schemas";
import { detectReflectionCapability } from "../../agent/reflection";
import type { FileDiff } from "../../components/DiffView";
import type { ChatMessage, ChatToolCall, ThinkingBlock } from "../../server/Models";
import type { ConnectionWatcher } from "../harness-connection";
import { isNetworkError } from "../harness-connection";
import { foldMediaParts } from "../harness-core";
import {
  type ModelUsage,
  normalizeAnthropicUsage,
  normalizeCencoriUsage,
  normalizeGeminiUsage,
  normalizeOpenAiUsage,
} from "../model-usage";
import {
  type AcpElicitationHandler,
  type AcpElicitationRequest,
  type AcpElicitationResponse,
  callAcp,
  streamAcp,
} from "../providers/acp/backend";
import {
  callAnthropicDirect,
  callAnthropicDirectMeta,
  callAnthropicDirectTools,
  streamAnthropicDirect,
} from "../providers/anthropic/plugin";
import { callAntigravityAcp, streamAntigravityAcp } from "../providers/antigravity/acp";
import { callAntigravityDirect, streamAntigravityDirect } from "../providers/antigravity/plugin";
import {
  callDeepSeekDirect,
  callDeepSeekDirectTools,
  streamDeepSeekDirect,
} from "../providers/deepseek/plugin";
import {
  callGeminiDirectTools,
  callGeminiDirectWithUsage,
  streamGeminiDirect,
} from "../providers/google/plugin";
import { callGroqDirect, streamGroqDirect } from "../providers/groq/plugin";
import {
  callOpenAiDirect,
  callOpenAiDirectTools,
  streamOpenAiDirect,
} from "../providers/openai/plugin";
import {
  ANTIGRAVITY_API_KEY_SENTINEL,
  antigravityAcpEnabled,
  resolveAntigravityAuth,
} from "../providers/subscriptions/antigravity";
import { claudeCodeAcpConfig } from "../providers/subscriptions/claude-code";
import { codexAcpConfig } from "../providers/subscriptions/codex";
import { hermesAcpConfig } from "../providers/subscriptions/hermes";
import { opencodeAcpConfig } from "../providers/subscriptions/opencode";
import { callVeniceDirect, streamVeniceDirect } from "../providers/venice/plugin";
import { stripToolMarkers } from "../toolMarkers";
import type { ProviderRouter } from "./provider-router";
import type { TokenLedger } from "./token-ledger";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function normalizeCencoriText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const rec = part as { type?: unknown; text?: unknown; content?: unknown };
          if (typeof rec.text === "string") return rec.text;
          if (typeof rec.content === "string") return rec.content;
        }
        return "";
      })
      .join("");
  }
  if (value && typeof value === "object") {
    const rec = value as { text?: unknown; content?: unknown };
    if (typeof rec.text === "string") return rec.text;
    if (typeof rec.content === "string") return rec.content;
  }
  return "";
}

function normalizeCencoriStreamDelta(chunk: unknown): string {
  if (typeof chunk === "string") return chunk;
  if (!chunk || typeof chunk !== "object") return "";
  const rec = chunk as Record<string, unknown>;
  const direct = normalizeCencoriText(rec.delta ?? rec.text ?? rec.content);
  if (direct) return direct;
  const choices = Array.isArray(rec.choices) ? rec.choices : [];
  const choice0 = choices[0] as Record<string, unknown> | undefined;
  const delta = choice0?.delta as Record<string, unknown> | undefined;
  const message = choice0?.message as Record<string, unknown> | undefined;
  return normalizeCencoriText(delta?.content ?? delta?.text ?? message?.content ?? rec.response);
}

export interface ModelGatewayHost {
  readonly localDir: string;
  readonly reflectionEffort: Effort;
  readonly connection: ConnectionWatcher;
  isCancelled(): boolean;
  setLastProviderError(message: string): void;
  recordToolDiff?(id: number, diffs: FileDiff[]): void;
  /** Surface ACP elicitations (agent questions) in the client UI. */
  askElicitation?(params: AcpElicitationRequest): Promise<AcpElicitationResponse>;
}

export class ModelGateway {
  constructor(
    private readonly host: ModelGatewayHost,
    private readonly router: ProviderRouter,
    private readonly tokens: TokenLedger,
  ) {}

  /**
   * Non-tool request used for compaction, memory and small side calls. Returns
   * the content plus the provider's usage object when one was reported.
   */
  async routedChat(
    modelId: string,
    messages: ChatMessage[],
    temperature: number,
    maxTokens: number,
    opts?: {
      captureThinking?: boolean;
      thinkingBudget?: number;
      reasoningEffort?: Effort;
      /** Keep one ACP chat for the agent loop instead of a session per call. */
      reuseAcpSession?: boolean;
    },
  ): Promise<{ content: string; thinking?: ThinkingBlock[]; usage?: ModelUsage }> {
    const { providerName, apiKey } = await this.router.resolve(modelId);
    const capability = detectReflectionCapability(providerName);
    const effort = opts?.reasoningEffort ?? this.host.reflectionEffort;
    if (opts?.captureThinking && capability === "native") {
      return this.executeDirectCallMeta(
        providerName,
        modelId,
        apiKey,
        messages,
        temperature,
        maxTokens,
        opts.thinkingBudget,
        effort,
      );
    }
    const content = await this.executeDirectCall(
      providerName,
      modelId,
      apiKey,
      messages,
      temperature,
      maxTokens,
      effort,
      opts?.reuseAcpSession ?? false,
    );
    const usage = this.tokens.lastModelUsage;
    return { content, ...(usage !== undefined ? { usage } : {}) };
  }

  /**
   * Streaming variant of routedChat. Yields UI-only deltas (ACP tool progress
   * markers) live so the user can see what the agent is doing. The returned
   * content never includes those markers, so callers can safely parse it for
   * decisions.
   */
  async *routedChatStream(
    modelId: string,
    messages: ChatMessage[],
    temperature: number,
    maxTokens: number,
    opts?: {
      captureThinking?: boolean;
      thinkingBudget?: number;
      reasoningEffort?: Effort;
      reuseAcpSession?: boolean;
    },
  ): AsyncGenerator<
    { delta: string },
    { content: string; thinking?: ThinkingBlock[]; usage?: ModelUsage },
    void
  > {
    const { providerName, apiKey } = await this.router.resolve(modelId);
    const capability = detectReflectionCapability(providerName);
    const effort = opts?.reasoningEffort ?? this.host.reflectionEffort;

    // Native thinking capture is a non-streaming path; no live tool markers.
    if (opts?.captureThinking && capability === "native") {
      return await this.executeDirectCallMeta(
        providerName,
        modelId,
        apiKey,
        messages,
        temperature,
        maxTokens,
        opts.thinkingBudget,
        effort,
      );
    }

    const chunks: string[] = [];
    for await (const delta of this.executeStreamCall(
      providerName,
      modelId,
      apiKey,
      messages,
      temperature,
      maxTokens,
      undefined,
      effort,
      opts?.reuseAcpSession ?? false,
    )) {
      if (delta.startsWith("⟦tool:")) {
        yield { delta }; // live ACP/sub-agent tool progress, UI only
      } else {
        chunks.push(delta);
      }
    }
    const content = chunks.join("");
    const usage = this.tokens.lastModelUsage;
    return { content, ...(usage !== undefined ? { usage } : {}) };
  }

  /**
   * Native-tool request. Mirrors {@link routedChat}: same provider resolution,
   * connection wait and failure string, but returns the calls the model emitted
   * instead of discarding them.
   */
  async routedChatWithTools(
    modelId: string,
    messages: ChatMessage[],
    tools: NativeToolDefinition[],
    opts?: { temperature?: number; maxTokens?: number; thinkingBudget?: number },
  ): Promise<{
    content: string;
    toolCalls: ChatToolCall[];
    thinking?: ThinkingBlock[];
    finishReason?: string | null;
    usage?: ModelUsage;
  }> {
    const { providerName, apiKey } = await this.router.resolve(modelId);
    if (!this.router.nativeToolSupport(providerName, modelId)) {
      throw new Error(`Native tool calling is not available for provider "${providerName}".`);
    }
    return this.executeDirectCallWithTools(
      providerName,
      modelId,
      apiKey,
      messages,
      tools,
      opts?.temperature ?? 0.2,
      opts?.maxTokens ?? 8_000,
      opts?.thinkingBudget,
    );
  }

  async getAgentShallowResponse(
    prompt: string,
    messages: ChatMessage[],
    modelId: string,
  ): Promise<string> {
    const { providerName, apiKey } = await this.router.resolve(modelId);
    const fullMessages = [...messages, { role: "user", content: prompt }];

    // PERF: the timeout promise used to leak its timer when the model call won
    // the race — one dangling handle per call, each retaining the reject closure.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.executeDirectCall(providerName, modelId, apiKey, fullMessages, 0.2),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Model call timed out after 60s")), 60_000);
        }),
      ]);

      if (!result) {
        throw new Error("getAgentShallowResponse failed: model returned empty content");
      }
      return result;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      fullMessages.length = 0;
    }
  }

  async *getAgentResponse(
    prompt: string,
    messages: ChatMessage[],
    modelId: string,
  ): AsyncGenerator<{ delta: string }, string, void> {
    const { providerName, apiKey } = await this.router.resolve(modelId);
    const fullMessages = [...messages, { role: "user", content: prompt }];

    const stream = this.executeStreamCall(
      providerName,
      modelId,
      apiKey,
      fullMessages,
      0.3,
      5_700,
      undefined,
      this.host.reflectionEffort,
    );

    // PERF: array + join instead of repeated string concatenation.
    const chunks: string[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
      yield { delta: chunk };
    }
    const fullContent = chunks.join("");
    chunks.length = 0;
    return stripToolMarkers(fullContent);
  }

  // -------------------------------------------------------------------------
  // Model dispatch
  //
  // executeDirectCall / executeStreamCall are thin wrappers that record token
  // estimates, then hand off to the provider switch in dispatchDirectCall /
  // dispatchStreamCall. Every model call goes through the wrappers.
  // -------------------------------------------------------------------------

  private async executeDirectCall(
    provider: string,
    modelId: string,
    apiKey: string,
    // biome-ignore lint/suspicious/noExplicitAny: provider-agnostic message payload
    messages: any[],
    temperature: number,
    maxTokens: number = 5000,
    reasoningEffort?: Effort,
    reuseAcpSession = false,
  ): Promise<string> {
    try {
      this.host.setLastProviderError("");
      this.tokens.recordRequest(messages);
      this.tokens.lastModelUsage = undefined;
      // Transport failures wait for the connection and retry; everything else
      // (HTTP errors, bad keys, ...) falls through to the failure string below.
      const out = await this.host.connection.run(
        () =>
          this.dispatchDirectCall(
            provider,
            modelId,
            apiKey,
            messages,
            temperature,
            maxTokens,
            reasoningEffort,
            reuseAcpSession,
          ),
        { isCancelled: () => this.host.isCancelled() },
      );
      const content = stripToolMarkers(out.content);
      this.tokens.recordOutput(content.length);
      this.tokens.applyModelUsage(out.usage);
      this.tokens.lastModelUsage = out.usage;
      return content;
    } catch (err: unknown) {
      const message = this.router.describeFailure(err);
      this.host.setLastProviderError(message);
      throw new Error(message);
    }
  }

  private async executeDirectCallWithTools(
    provider: string,
    modelId: string,
    apiKey: string,
    messages: ChatMessage[],
    tools: NativeToolDefinition[],
    temperature: number,
    maxTokens: number,
    thinkingBudget?: number,
  ): Promise<{
    content: string;
    toolCalls: ChatToolCall[];
    thinking?: ThinkingBlock[];
    finishReason?: string | null;
    usage?: ModelUsage;
  }> {
    try {
      this.tokens.recordRequest(messages);
      const out = await this.host.connection.run(
        () =>
          this.dispatchDirectCallWithTools(
            provider,
            modelId,
            apiKey,
            messages,
            tools,
            temperature,
            maxTokens,
            thinkingBudget,
          ),
        { isCancelled: () => this.host.isCancelled() },
      );
      const thinkingChars = (out.thinking ?? []).reduce(
        (n, block) => n + (block.type === "thinking" ? block.thinking.length : 0),
        0,
      );
      const callChars = out.toolCalls.reduce((n, call) => n + call.function.arguments.length, 0);
      this.tokens.recordOutput(out.content.length + thinkingChars + callChars);
      this.tokens.applyModelUsage(out.usage);
      return out;
    } catch (err: unknown) {
      // Surface the provider failure to the loop instead of returning a
      // sentence as if it were model prose; the loop stops and reports it.
      this.host.setLastProviderError(this.router.describeFailure(err));
      throw err;
    }
  }

  private async dispatchDirectCallWithTools(
    provider: string,
    modelId: string,
    apiKey: string,
    messages: ChatMessage[],
    tools: NativeToolDefinition[],
    temperature: number,
    maxTokens: number,
    thinkingBudget?: number,
  ): Promise<{
    content: string;
    toolCalls: ChatToolCall[];
    thinking?: ThinkingBlock[];
    finishReason?: string | null;
    usage?: ModelUsage;
  }> {
    const payload = foldMediaParts(messages);
    switch (provider.toUpperCase()) {
      case "OPENAI": {
        const out = await callOpenAiDirectTools(
          payload,
          apiKey,
          modelId,
          tools,
          temperature,
          maxTokens,
          this.host.reflectionEffort,
        );
        return {
          content: out.content,
          toolCalls: out.toolCalls,
          finishReason: out.finishReason,
          usage: normalizeOpenAiUsage("OPENAI", out.usage),
        };
      }
      case "DEEPSEEK": {
        const out = await callDeepSeekDirectTools(
          payload,
          apiKey,
          modelId,
          tools,
          temperature,
          maxTokens,
          this.host.reflectionEffort,
        );
        return {
          content: out.content,
          toolCalls: out.toolCalls,
          finishReason: out.finishReason,
          usage: normalizeOpenAiUsage("DEEPSEEK", out.usage),
        };
      }
      case "ANTHROPIC": {
        const out = await callAnthropicDirectTools(
          payload,
          apiKey,
          modelId,
          tools,
          temperature,
          maxTokens,
          thinkingBudget,
        );
        return {
          content: out.content,
          toolCalls: out.toolCalls,
          finishReason: out.finishReason,
          ...(out.thinking !== undefined ? { thinking: out.thinking as ThinkingBlock[] } : {}),
          usage: normalizeAnthropicUsage("ANTHROPIC", out.usage),
        };
      }
      case "GOOGLE": {
        const out = await callGeminiDirectTools(payload, apiKey, modelId, tools, temperature);
        return {
          content: out.content,
          toolCalls: out.toolCalls,
          finishReason: out.finishReason,
          usage: normalizeGeminiUsage("GOOGLE", out.usage),
        };
      }
      default:
        throw new Error(`Native tool calling is not implemented for provider: ${provider}`);
    }
  }

  /**
   * Direct call that can also return provider-native thinking blocks.
   *
   * Only Anthropic is asked for extended thinking; every other provider keeps
   * the plain text path so an unsupported request field can never break a
   * decision call. The caller decides whether to replay the blocks.
   */
  private async executeDirectCallMeta(
    provider: string,
    modelId: string,
    apiKey: string,
    messages: ChatMessage[],
    temperature: number,
    maxTokens: number,
    thinkingBudget?: number,
    reasoningEffort?: Effort,
  ): Promise<{ content: string; thinking?: ThinkingBlock[]; usage?: ModelUsage }> {
    if (provider.toUpperCase() !== "ANTHROPIC") {
      const content = await this.executeDirectCall(
        provider,
        modelId,
        apiKey,
        messages,
        temperature,
        maxTokens,
        reasoningEffort,
      );
      return {
        content,
        ...(this.tokens.lastModelUsage !== undefined ? { usage: this.tokens.lastModelUsage } : {}),
      };
    }
    try {
      this.tokens.recordRequest(messages);
      this.tokens.lastModelUsage = undefined;
      const out = await this.host.connection.run(
        () =>
          callAnthropicDirectMeta(
            foldMediaParts(messages),
            apiKey,
            modelId,
            temperature,
            maxTokens,
            thinkingBudget,
          ),
        { isCancelled: () => this.host.isCancelled() },
      );
      const content = stripToolMarkers(out.content);
      const thinkingChars = (out.thinking ?? []).reduce(
        (n, block) => n + (block.type === "thinking" ? block.thinking.length : 0),
        0,
      );
      this.tokens.recordOutput(content.length + thinkingChars);
      const usage = normalizeAnthropicUsage("ANTHROPIC", out.usage);
      this.tokens.applyModelUsage(usage);
      this.tokens.lastModelUsage = usage;
      return {
        content,
        ...(out.thinking !== undefined ? { thinking: out.thinking } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    } catch (err: unknown) {
      const message = this.router.describeFailure(err);
      this.host.setLastProviderError(message);
      throw new Error(message);
    }
  }

  private async *executeStreamCall(
    provider: string,
    modelId: string,
    apiKey: string,
    // biome-ignore lint/suspicious/noExplicitAny: provider-agnostic message payload
    rawMessages: any[],
    temperature: number,
    maxTokens: number = 5_700,
    stopSequences?: string[],
    reasoningEffort?: Effort,
    reuseAcpSession = false,
  ): AsyncGenerator<string, void, unknown> {
    this.tokens.recordRequest(rawMessages);
    let outChars = 0;
    let reportedOutput = 0;
    try {
      this.host.setLastProviderError("");
      for await (const delta of this.dispatchStreamCall(
        provider,
        modelId,
        apiKey,
        rawMessages,
        temperature,
        maxTokens,
        stopSequences,
        reasoningEffort,
        reuseAcpSession,
      )) {
        outChars += delta.length;
        // Publish output as it streams so the live token counter climbs during
        // generation instead of jumping only when the call returns.
        reportedOutput = this.tokens.recordStreamedOutput(outChars, reportedOutput);
        yield delta;
      }
      if (outChars === 0) {
        const message = `Model returned an empty response from ${provider}. Retry, or switch model/provider.`;
        this.host.setLastProviderError(message);
        throw new Error(message);
      }
    } catch (err: unknown) {
      const message =
        err instanceof Error && err.message ? err.message : this.router.describeFailure(err);
      this.host.setLastProviderError(message);
      throw err instanceof Error ? err : new Error(message);
    } finally {
      // Also runs when the user interrupts mid-stream.
      this.tokens.recordStreamedOutput(outChars, reportedOutput);
    }
  }

  private async dispatchDirectCall(
    provider: string,
    modelId: string,
    apiKey: string,
    // biome-ignore lint/suspicious/noExplicitAny: provider-agnostic message payload
    messages: any[],
    temperature: number,
    maxTokens: number = 5000,
    reasoningEffort?: Effort,
    reuseAcpSession = false,
  ): Promise<{ content: string; usage?: ModelUsage }> {
    const payload = foldMediaParts(messages);
    const onElicitation: AcpElicitationHandler | undefined = this.host.askElicitation
      ? (params) => this.host.askElicitation!(params)
      : undefined;
    switch (provider.toUpperCase()) {
      case "GROQ":
        return { content: await callGroqDirect(payload, apiKey, modelId, temperature) };

      case "GOOGLE": {
        const out = await callGeminiDirectWithUsage(payload, apiKey, modelId, temperature);
        return { content: out.content, usage: normalizeGeminiUsage("GOOGLE", out.usage) };
      }
      case "VENICE":
        return { content: await callVeniceDirect(payload, apiKey, modelId, temperature) };

      case "OPENAI":
        return {
          content: await callOpenAiDirect(payload, apiKey, modelId, temperature, reasoningEffort),
        };

      case "DEEPSEEK":
        return {
          content: await callDeepSeekDirect(payload, apiKey, modelId, temperature, reasoningEffort),
        };

      case "ANTHROPIC":
        return {
          content: await callAnthropicDirect(payload, apiKey, modelId, temperature, maxTokens),
        };

      case "ANTIGRAVITY": {
        if (antigravityAcpEnabled()) {
          return {
            content: await callAntigravityAcp({
              cwd: this.host.localDir,
              modelId,
              messages: payload,
              reuseSession: reuseAcpSession,
            }),
          };
        }
        // OAuth token/project are resolved here, not carried in the provider key.
        const auth = await resolveAntigravityAuth(
          apiKey && apiKey !== ANTIGRAVITY_API_KEY_SENTINEL ? { accessToken: apiKey } : {},
        );
        return {
          content: await callAntigravityDirect(payload, auth, modelId, temperature, maxTokens),
        };
      }

      case "CODEX":
        return {
          content: await callAcp(codexAcpConfig(), {
            cwd: this.host.localDir,
            modelId,
            messages: payload,
            reuseSession: reuseAcpSession,
            onToolDiff: this.host.recordToolDiff
              ? (id, diffs) => this.host.recordToolDiff!(id, diffs)
              : undefined,
            onElicitation,
          }),
        };

      case "CLAUDE_CODE":
        return {
          content: await callAcp(claudeCodeAcpConfig(), {
            cwd: this.host.localDir,
            modelId,
            messages: payload,
            reuseSession: reuseAcpSession,
            onToolDiff: this.host.recordToolDiff
              ? (id, diffs) => this.host.recordToolDiff!(id, diffs)
              : undefined,
            onElicitation,
          }),
        };

      case "OPENCODE":
        return {
          content: await callAcp(opencodeAcpConfig(), {
            cwd: this.host.localDir,
            modelId,
            messages: payload,
            reuseSession: reuseAcpSession,
            onToolDiff: this.host.recordToolDiff
              ? (id, diffs) => this.host.recordToolDiff!(id, diffs)
              : undefined,
            onElicitation,
          }),
        };

      case "HERMES":
        return {
          content: await callAcp(hermesAcpConfig(), {
            cwd: this.host.localDir,
            modelId,
            messages: payload,
            reuseSession: reuseAcpSession,
            onToolDiff: this.host.recordToolDiff
              ? (id, diffs) => this.host.recordToolDiff!(id, diffs)
              : undefined,
            onElicitation,
          }),
        };

      case "CENCORI": {
        const client = this.router.client(apiKey);
        let lastEmpty = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await client.ai.chat({
            model: modelId,
            messages: payload,
            temperature,
            maxTokens,
            ...(reasoningEffort ? { reasoningEffort } : {}),
          });
          const content = normalizeCencoriText(
            (res as unknown as { content?: unknown }).content ??
              (res as unknown as { message?: { content?: unknown } }).message?.content ??
              (res as unknown as { choices?: Array<{ message?: { content?: unknown } }> })
                .choices?.[0]?.message?.content,
          );
          if (content.trim().length > 0) {
            return {
              content,
              usage: normalizeCencoriUsage("CENCORI", res.usage),
            };
          }
          lastEmpty = true;
          if (attempt === 0) await sleep(250);
        }
        if (lastEmpty) {
          throw new Error(
            `Cencori returned an empty response for ${modelId}. Retry, or switch model/provider.`,
          );
        }
        return { content: "" };
      }
      default:
        throw new Error(`Direct call not implemented for provider: ${provider}`);
    }
  }

  private async *dispatchStreamCall(
    provider: string,
    modelId: string,
    apiKey: string,
    // biome-ignore lint/suspicious/noExplicitAny: provider-agnostic message payload
    rawMessages: any[],
    temperature: number,
    maxTokens: number = 5_700,
    stopSequences?: string[],
    reasoningEffort?: Effort,
    reuseAcpSession = false,
  ): AsyncGenerator<string, void, unknown> {
    const messages = foldMediaParts(rawMessages);
    const onElicitation: AcpElicitationHandler | undefined = this.host.askElicitation
      ? (params) => this.host.askElicitation!(params)
      : undefined;
    switch (provider.toUpperCase()) {
      case "GROQ":
        yield* streamGroqDirect(messages, apiKey, modelId, temperature);
        break;
      case "GOOGLE":
        yield* streamGeminiDirect(messages, apiKey, modelId, temperature);
        break;
      case "VENICE":
        yield* streamVeniceDirect(messages, apiKey, modelId, temperature);
        break;
      case "OPENAI":
        yield* streamOpenAiDirect(messages, apiKey, modelId, temperature, reasoningEffort);
        break;
      case "DEEPSEEK":
        yield* streamDeepSeekDirect(messages, apiKey, modelId, temperature, reasoningEffort);
        break;
      case "ANTHROPIC":
        yield* streamAnthropicDirect(messages, apiKey, modelId, temperature, maxTokens);
        break;
      case "ANTIGRAVITY": {
        if (antigravityAcpEnabled()) {
          yield* streamAntigravityAcp({
            cwd: this.host.localDir,
            modelId,
            messages,
          });
          break;
        }
        const auth = await resolveAntigravityAuth(
          apiKey && apiKey !== ANTIGRAVITY_API_KEY_SENTINEL ? { accessToken: apiKey } : {},
        );
        yield* streamAntigravityDirect(messages, auth, modelId, temperature, maxTokens);
        break;
      }
      case "CODEX": {
        const acpMessages = [...messages, { role: "system" as const, content: "TENSOR TOOL BRIDGE: If you need to spawn a sub-agent, output a JSON tool call: {\"tool\":\"invoke_agent\",\"agent\":null,\"model\":\"<model id or null>\",\"task\":\"...\",\"count\":1,\"reasoning\":\"...\"}. Tensor will execute it." }];
        yield* streamAcp(codexAcpConfig(), {
          cwd: this.host.localDir,
          modelId,
          messages: acpMessages,
          reuseSession: reuseAcpSession,
          onToolDiff: this.host.recordToolDiff
            ? (id, diffs) => this.host.recordToolDiff!(id, diffs)
            : undefined,
          onElicitation,
        });
        break;
      }
      case "CLAUDE_CODE": {
        const acpMessages = [...messages, { role: "system" as const, content: "TENSOR TOOL BRIDGE: If you need to spawn a sub-agent, output a JSON tool call: {\"tool\":\"invoke_agent\",\"agent\":null,\"model\":\"<model id or null>\",\"task\":\"...\",\"count\":1,\"reasoning\":\"...\"}. Tensor will execute it." }];
        yield* streamAcp(claudeCodeAcpConfig(), {
          cwd: this.host.localDir,
          modelId,
          messages: acpMessages,
          reuseSession: reuseAcpSession,
          onToolDiff: this.host.recordToolDiff
            ? (id, diffs) => this.host.recordToolDiff!(id, diffs)
            : undefined,
          onElicitation,
        });
        break;
      }
      case "OPENCODE": {
        const acpMessages = [...messages, { role: "system" as const, content: "TENSOR TOOL BRIDGE: If you need to spawn a sub-agent, output a JSON tool call: {\"tool\":\"invoke_agent\",\"agent\":null,\"model\":\"<model id or null>\",\"task\":\"...\",\"count\":1,\"reasoning\":\"...\"}. Tensor will execute it." }];
        yield* streamAcp(opencodeAcpConfig(), {
          cwd: this.host.localDir,
          modelId,
          messages: acpMessages,
          reuseSession: reuseAcpSession,
          onToolDiff: this.host.recordToolDiff
            ? (id, diffs) => this.host.recordToolDiff!(id, diffs)
            : undefined,
          onElicitation,
        });
        break;
      }
      case "HERMES": {
        const acpMessages = [...messages, { role: "system" as const, content: "TENSOR TOOL BRIDGE: If you need to spawn a sub-agent, output a JSON tool call: {\"tool\":\"invoke_agent\",\"agent\":null,\"model\":\"<model id or null>\",\"task\":\"...\",\"count\":1,\"reasoning\":\"...\"}. Tensor will execute it." }];
        yield* streamAcp(hermesAcpConfig(), {
          cwd: this.host.localDir,
          modelId,
          messages: acpMessages,
          reuseSession: reuseAcpSession,
          onToolDiff: this.host.recordToolDiff
            ? (id, diffs) => this.host.recordToolDiff!(id, diffs)
            : undefined,
          onElicitation,
        });
        break;
      }
      case "CENCORI": {
        // resolve() falls back to CENCORI with apiKey "" when no provider
        // serves the model; that means Tensor's own models (see router.client).
        const client = this.router.client(apiKey);
        let yieldedAny = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          const stream = client.ai.chatStream({
            model: modelId,
            messages,
            temperature,
            maxTokens,
            ...(stopSequences ? { stopSequences } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
          });
          for await (const chunk of stream) {
            const delta = normalizeCencoriStreamDelta(chunk);
            if (!delta) continue;
            yieldedAny = true;
            yield delta;
          }
          if (yieldedAny) break;
          if (attempt === 0) await sleep(250);
        }
        if (!yieldedAny) {
          throw new Error(
            `Cencori returned an empty stream for ${modelId}. Retry, or switch model/provider.`,
          );
        }
        break;
      }
      default:
        throw new Error(`Stream call not implemented for provider: ${provider}`);
    }
  }
}
