/**
 * Steering queue.
 *
 * While a turn is running the user can type a correction instead of waiting
 * for it to finish. Those messages are queued here and drained by the agent
 * loop at its next step boundary, so the model sees them before its next
 * decision without starting a second turn.
 *
 * Pure: no orchestrator, provider or TUI dependency.
 */
export class SteeringQueue {
  private items: string[] = [];

  /** Queue one correction. Blank text is ignored. */
  enqueue(text: string): void {
    const trimmed = text.trim();
    if (trimmed) this.items.push(trimmed);
  }

  /** Remove and return every queued correction, oldest first. */
  drain(): string[] {
    return this.items.splice(0);
  }

  /** Corrections still waiting to be picked up. */
  get pending(): readonly string[] {
    return this.items;
  }

  get size(): number {
    return this.items.length;
  }

  clear(): void {
    this.items = [];
  }
}

/** The context label that marks a user correction inside the transcript. */
export const STEERING_LABEL = "The user corrected you while you were working.";

/** One turn-visible line, so the user can see the correction was applied. */
export const steeringNotice = (text: string): string => `- Steering: ${text}\n`;
