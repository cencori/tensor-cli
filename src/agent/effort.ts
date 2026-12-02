/**
 * The session effort setting.
 *
 * `/effort` controls the provider's reasoning effort (`reasoning_effort`) for
 * models/providers that support it. It does not add a separate UI thinking mode.
 *
 * The parser is deliberately strict. A typo should say what the valid values
 * are, not silently fall back to the default, so the user can trust the label
 * shown in the header.
 */

export type Effort = "low" | "medium" | "high" | "max" | "ultra";

export const DEFAULT_EFFORT: Effort = "medium";

export const EFFORT_LEVELS: readonly Effort[] = ["low", "medium", "high", "max", "ultra"];

/** Parse a `/effort` argument. Returns null for anything that is not a level. */
export const parseEffort = (value: string): Effort | null => {
  const normalized = value.trim().toLowerCase();
  return EFFORT_LEVELS.find((level) => level === normalized) ?? null;
};

/** Short label for the header and toasts: "low", "medium", "high", "max", "ultra". */
export const effortLabel = (effort: Effort): string => effort;

/** One line describing what a level does, for the `/effort` help output. */
export const describeEffort = (effort: Effort): string => {
  if (effort === "low") return "low: lower provider reasoning effort";
  if (effort === "high") return "high: higher provider reasoning effort";
  if (effort === "max") return "max: maximum provider reasoning effort";
  if (effort === "ultra") return "ultra: maximum provider reasoning effort";
  return "medium: default provider reasoning effort";
};

/** The `/effort` help text, including the current value. */
export const effortHelp = (current: Effort): string =>
  [
    `Current effort: ${effortLabel(current)}`,
    "",
    "Usage: /effort low | medium | high | max | ultra",
  ].join("\n");
