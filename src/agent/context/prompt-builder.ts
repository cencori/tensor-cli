/**
 * Prompt assembly and prefix-drift detection.
 *
 * Providers cache the *start* of a request. Every agent step must therefore
 * send the same bytes in the same order:
 *
 *   tools -> system prompt -> append-only history -> this step's volatile tail
 *
 * `assemblePrompt` is the one place that order is expressed. The loop may
 * append to `history` (tool results, notices) but must never edit or reorder
 * what is already there; batch compaction is the only exception.
 *
 * `PromptDriftTracker` hashes the deterministic serialization of the tools and
 * every message. It reports the index of the first message that changed since
 * the previous step, which is exactly where a provider's prefix cache would
 * stop matching. The hash is a cheap FNV-1a over canonical JSON; it is for
 * diagnostics, not security.
 */

import type { ChatMessage } from "../../server/Models";
import type { NativeToolDefinition } from "../native/tool-schemas";

export type PromptRequest = {
  /** Serialized by the provider before the messages; frozen for the turn. */
  tools: readonly NativeToolDefinition[];
  /** The turn's system prompt. */
  systemPrompt: string;
  /**
   * Append-only transcript: prior turn text, memory, task, tool results and
   * per-step notices in the order they were created.
   */
  history: readonly ChatMessage[];
  /**
   * Optional messages that belong to this step only. They are appended after
   * history and stored by the caller exactly as sent.
   */
  volatile?: readonly ChatMessage[];
};

export type PromptDrift =
  | { kind: "tools"; index: -1 }
  | { kind: "message"; index: number };

/**
 * Deterministic JSON: object keys are sorted at every depth, arrays keep their
 * order. Two structurally equal values always produce the same string even if
 * their keys were inserted in a different order.
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** FNV-1a, 32-bit. Small, allocation-free and stable across runtimes. */
export function hashString(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** One stable fingerprint per message. */
export function messageFingerprint(message: ChatMessage): number {
  return hashString(canonicalJson(message));
}

export function toolFingerprint(tools: readonly NativeToolDefinition[]): number {
  return hashString(canonicalJson(tools));
}

/**
 * Build the exact message array for one request. The system prompt is always
 * first, followed by the append-only history and then any volatile tail.
 */
export function assemblePrompt(request: PromptRequest): ChatMessage[] {
  return [
    { role: "system", content: request.systemPrompt },
    ...request.history,
    ...(request.volatile ?? []),
  ];
}

/**
 * Compare this step's prefix with the previous one.
 *
 * Returns `null` on the first observation (there is nothing to compare) and
 * whenever the whole prefix is identical. A tools change is reported before a
 * message change because tools sit before the system prompt on the wire.
 */
export class PromptDriftTracker {
  private tools = 0;
  private messages: number[] = [];
  private observed = false;

  observe(request: PromptRequest): PromptDrift | null {
    const tools = toolFingerprint(request.tools);
    const messages = assemblePrompt(request).map(messageFingerprint);
    const previousTools = this.tools;
    const previousMessages = this.messages;
    const hadPrevious = this.observed;

    this.tools = tools;
    this.messages = messages;
    this.observed = true;

    if (!hadPrevious) return null;
    if (tools !== previousTools) return { kind: "tools", index: -1 };

    const shared = Math.min(messages.length, previousMessages.length);
    for (let i = 0; i < shared; i++) {
      if (messages[i] !== previousMessages[i]) return { kind: "message", index: i };
    }
    // History only grows between compactions, so a shorter prefix means the
    // compaction cut it at this index.
    if (messages.length < previousMessages.length) return { kind: "message", index: messages.length };
    return null;
  }

  reset(): void {
    this.tools = 0;
    this.messages = [];
    this.observed = false;
  }
}

/** One-line diagnostic used by the loop under `BASECODE_DEBUG`. */
export function describeDrift(step: number, drift: PromptDrift): string {
  return drift.kind === "tools"
    ? `[prompt-cache] step ${step}: tools changed before the system prompt`
    : `[prompt-cache] step ${step}: first changed message at index ${drift.index}`;
}
