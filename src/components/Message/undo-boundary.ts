/** The smallest shape /undo needs from a transcript message. */
type BoundaryMessage = { type?: string | null };

export type UndoBoundary = {
  /** Index of the last user message, or -1 when the transcript has none. */
  index: number;
  /** That user message has an assistant answer (bot or error) after it. */
  answered: boolean;
};

/**
 * Find where /undo starts removing messages. Responses after the last user
 * message belong to it; notices do not count as an answer, because they can
 * arrive from a child agent before the turn itself has started.
 */
export const findUndoBoundary = (messages: ReadonlyArray<BoundaryMessage>): UndoBoundary => {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.type !== "user") continue;
    const answered = messages
      .slice(i + 1)
      .some((message) => message.type === "bot" || message.type === "error");
    return { index: i, answered };
  }
  return { index: -1, answered: false };
};
