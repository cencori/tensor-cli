/**
 * One ACP conversation per provider.
 *
 * An ACP adapter keeps conversation state inside a session. Opening a fresh
 * session for every model call makes the vendor CLI record a new chat for every
 * Tensor step: the user's history fills with near-identical conversations and
 * each call re-sends the whole transcript. This tracker remembers what a
 * session has already seen and returns only the new tail.
 *
 * It is pure so the prefix rules can be tested without spawning a CLI. The host
 * owns the process and the session id; this class owns only the bookkeeping.
 */

/** The subset of a provider-neutral message the tracker needs. */
export type TrackerMessage = { role: string; content: unknown };

export type SessionPlan = {
  /** `new` = open the first session, `reset` = recreate, `reuse` = append. */
  action: "new" | "reuse" | "reset";
  /** Index in the caller's message array where the new tail begins. */
  deltaStart: number;
};

/** Deterministic JSON so key order and whitespace cannot hide a repeat. */
const canonical = (value: unknown): string => {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(",")}}`;
};

/** FNV-1a, 32-bit. Small and stable; collisions are not a security concern. */
const hash = (text: string): number => {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return value >>> 0;
};

/** Fingerprint of a message's role and content, ignoring transport-only fields. */
export const acpMessageFingerprint = (message: TrackerMessage): number =>
  hash(canonical({ role: message.role, content: message.content }));

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const pieces: string[] = [];
  for (const part of content) {
    if (typeof part === "string") pieces.push(part);
    else if (
      part !== null &&
      typeof part === "object" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      pieces.push((part as { text: string }).text);
    }
  }
  return pieces.join("\n");
};

export class AcpSessionTracker {
  /** Fingerprints of the messages the current session has already received. */
  private sent: number[] = [];
  /** The last text the session returned, so its own reply is not echoed back. */
  private output = "";
  private open = false;

  /** The host created a session and will keep it alive. */
  noteOpen(): void {
    this.open = true;
  }

  /** The session is gone: the next call must open a new one. */
  noteClosed(): void {
    this.open = false;
    this.sent = [];
    this.output = "";
  }

  /** Remember what the last prompt returned. */
  noteOutput(text: string): void {
    this.output = text;
  }

  /**
   * Record the messages the open session now holds. Called after a prompt is
   * accepted, so a failed prompt (which calls {@link noteClosed}) does not
   * leave the tracker claiming a transcript the adapter never saw.
   */
  noteSent(messages: readonly TrackerMessage[]): void {
    this.sent = messages.map(acpMessageFingerprint);
  }

  /**
   * Decide how to send `messages`.
   *
   * A session is reused only when its previous transcript is a prefix of the
   * new one. Anything else (a new turn that rewrites history, compaction, a
   * changed system prompt) resets the session so the adapter never sees two
   * contradictory histories in one chat. This method does not mutate state;
   * the caller records the transcript with {@link noteSent} once it is sent.
   */
  plan(messages: readonly TrackerMessage[]): SessionPlan {
    if (!this.open) return { action: "new", deltaStart: 0 };

    const fingerprints = messages.map(acpMessageFingerprint);
    const shared = Math.min(fingerprints.length, this.sent.length);
    let deltaStart = shared;
    for (let index = 0; index < shared; index++) {
      if (fingerprints[index] !== this.sent[index]) {
        deltaStart = -1;
        break;
      }
    }

    // A shorter transcript means compaction cut the prefix; a mismatch means
    // the conversation changed. Either way the session cannot append to it.
    if (deltaStart < 0 || fingerprints.length < this.sent.length) {
      return { action: "reset", deltaStart: 0 };
    }

    // The adapter produced this assistant message itself. Sending it back would
    // make it answer its own reply, so skip exactly that one echo.
    if (this.output && deltaStart < messages.length) {
      const next = messages[deltaStart];
      if (next?.role === "assistant" && textOf(next.content).trim() === this.output.trim()) {
        deltaStart++;
      }
    }

    return { action: "reuse", deltaStart };
  }
}
