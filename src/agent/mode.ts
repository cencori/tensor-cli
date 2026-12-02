/**
 * Mode awareness.
 *
 * Plan/build can be toggled mid-turn, so the model is reminded of the current
 * mode on every decision and told explicitly when it changes. Without this the
 * model keeps asking the user to restate the task in build mode, or reaches for
 * a disabled tool in plan mode.
 */

/** The mode contract the model sees on every decision. */
export const modeReminder = (isPlanMode: boolean): string =>
  isPlanMode
    ? "CURRENT MODE: PLAN. Only read-only tools are available (read, grep, glob, lsp, web_search, bg with action list or logs, read-only mcp, ask_user_question). shell and every write/edit tool are disabled. Do not claim a change was made; inspect the workspace, finish the read-only steps, and present the plan."
    : "CURRENT MODE: BUILD. You have full tool access (read, grep, glob, lsp, write with mode overwrite or append, edit, shell, web_search, bg, ui, mcp, ask_user_question, and invoke_agent when available). You may change files and run commands now; continue the task without asking the user to restate it or to confirm the mode.";

/** A one-off note pushed into context when the user flips the mode mid-turn. */
export const modeChangeNote = (isPlanMode: boolean): string =>
  isPlanMode
    ? "[System] MODE CHANGED TO PLAN. From now on only read-only tools are available; shell and write/edit are disabled. Do not claim any change was made. Finish any read-only inspection, then present the plan."
    : "[System] MODE CHANGED TO BUILD. You now have full tool access; shell and write/edit are available. Continue the task immediately — do not ask the user to restate it or to confirm the mode.";
