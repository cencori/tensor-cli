/**
 * Operation-intent validation.
 *
 * The routing block asks the model to commit to FIND / READ / CHANGE / RUN /
 * ASK before naming a tool. Only the two pairs that can damage the workspace
 * are enforced: CHANGE must be a file tool (or shell), RUN must execute a
 * program. A mismatch is rejected instead of silently running the wrong class
 * of action.
 */

export const OPERATION_INTENTS = ["FIND", "READ", "CHANGE", "RUN", "ASK"] as const;
export type OperationIntent = (typeof OPERATION_INTENTS)[number];

const CHANGE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "append", "shell"]);
const RUN_TOOLS: ReadonlySet<string> = new Set([
  "shell",
  "bg",
  "bg_start",
  "bg_logs",
  "bg_list",
  "bg_kill",
]);

export const normalizeIntent = (value: unknown): OperationIntent | null => {
  if (typeof value !== "string") return null;
  const upper = value.trim().toUpperCase();
  return (OPERATION_INTENTS as readonly string[]).includes(upper)
    ? (upper as OperationIntent)
    : null;
};

/**
 * Return a corrective message when the committed intent and the chosen tool
 * disagree, or null when the pair is acceptable. `null` tools end the turn and
 * are never a mismatch.
 */
export const intentMismatch = (
  intent: OperationIntent | null | undefined,
  tool: string | null | undefined,
): string | null => {
  if (!intent || !tool) return null;
  if (intent === "CHANGE" && !CHANGE_TOOLS.has(tool)) {
    return (
      `intent "CHANGE" does not match tool "${tool}". CHANGE must use edit or write ` +
      `(mode overwrite or append), or shell; RUN is for programs and background work. ` +
      `Nothing ran — re-issue the decision with the right tool.`
    );
  }
  if (intent === "RUN" && !RUN_TOOLS.has(tool)) {
    return (
      `intent "RUN" does not match tool "${tool}". RUN must use shell or bg; ` +
      `file changes use edit, write, or shell. Nothing ran — re-issue the decision with the right tool.`
    );
  }
  return null;
};
