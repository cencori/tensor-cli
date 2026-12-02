/**
 * Response repetition guard.
 *
 * The model sometimes ends a turn with the same answer it already gave — most
 * often after a continuation round or a retry. Showing that again is noise, so
 * the last few final answers are fingerprinted with `hashText` (SHA-256 from
 * `harness-hash.ts`) and an exact word-for-word repeat is not streamed to the
 * user.
 *
 * Only a small, recent window is kept. The stream wrapper holds back only the
 * prefix that could still turn into a repeat: a fresh answer diverges almost
 * immediately and streams normally, while a full repeat is never yielded.
 */

import { hashText } from "../../tools/harness-hash";

/** How many recent final answers are remembered. */
export const RESPONSE_HISTORY_SIZE = 5;

export type ResponseRecord = {
  /** Whitespace-normalised answer text. */
  text: string;
  /** SHA-256 of `text`. */
  hash: string;
};

/** Word-for-word comparison ignores leading/trailing and repeated whitespace. */
export function normalizeResponse(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export class ResponseHistory {
  private readonly recent: ResponseRecord[] = [];

  constructor(private readonly limit: number = RESPONSE_HISTORY_SIZE) {}

  /** Recent responses, oldest first. */
  entries(): readonly ResponseRecord[] {
    return this.recent;
  }

  /** True when the text is word-for-word one of the recent responses. */
  isDuplicate(text: string): boolean {
    const normalized = normalizeResponse(text);
    if (!normalized) return false;
    const hash = hashText(normalized);
    return this.recent.some((entry) => entry.hash === hash);
  }

  /** Remember a response that was actually shown to the user. */
  record(text: string): void {
    const normalized = normalizeResponse(text);
    if (!normalized) return;
    const hash = hashText(normalized);
    if (this.recent.some((entry) => entry.hash === hash)) return;
    this.recent.push({ text: normalized, hash });
    while (this.recent.length > this.limit) this.recent.shift();
  }

  clear(): void {
    this.recent.length = 0;
  }
}

/**
 * Wrap a final-answer stream so an exact repeat of a recent answer is dropped.
 *
 * The prefix is buffered only while it is still a prefix of a remembered
 * answer. Once it diverges the buffer is flushed and the rest streams through.
 * If the stream ends on an exact match, nothing is yielded and nothing is
 * recorded.
 */
export async function* suppressRepeatedResponse(
  history: ResponseHistory,
  stream: AsyncGenerator<{ delta: string }, void, void>,
): AsyncGenerator<{ delta: string }, void, void> {
  const candidates = history.entries().map((entry) => entry.text);
  let buffer = "";
  let full = "";
  let decided = false;
  let suppressed = false;
  let completed = false;

  const flush = (): { delta: string } | null => {
    if (!buffer) return null;
    const delta = buffer;
    buffer = "";
    return { delta };
  };

  try {
    for await (const chunk of stream) {
      full += chunk.delta;
      if (decided) {
        yield chunk;
        continue;
      }
      buffer += chunk.delta;
      const normalized = normalizeResponse(buffer);
      // Still a possible repeat only while the new text is a prefix of a
      // remembered answer. A longer or different text can never match exactly.
      if (!candidates.some((candidate) => candidate.startsWith(normalized))) {
        decided = true;
        const out = flush();
        if (out) yield out;
      }
    }

    completed = true;
    if (!decided) {
      const normalized = normalizeResponse(buffer);
      if (normalized && history.isDuplicate(normalized)) {
        suppressed = true;
      } else {
        const out = flush();
        if (out) yield out;
      }
    }
  } finally {
    if (completed && !suppressed && full.trim()) history.record(full);
  }
}
