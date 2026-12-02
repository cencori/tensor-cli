import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Plan/build is a session setting, but a user should not have to re-select it
 * on every launch. It lives beside the other `~/.tensor` preferences:
 *
 *   ~/.tensor/MODE.json   `{ "mode": "build" }`
 *
 * The file is read once at startup and rewritten on every toggle. A missing or
 * corrupt file falls back to plan mode, the safe default: an unattended build
 * turn can edit the workspace, while a plan turn cannot.
 */

export type AgentMode = "plan" | "build";

export const DEFAULT_MODE: AgentMode = "plan";

export const MODE_FILE = "MODE.json";

/** `TENSOR_MODE_FILE` makes the path testable and lets a profile pin it. */
export const modeStoragePath = (): string =>
  process.env.TENSOR_MODE_FILE || path.join(os.homedir(), ".tensor", MODE_FILE);

const fromValue = (value: unknown): AgentMode => {
  if (typeof value === "string") return value.trim().toLowerCase() === "build" ? "build" : "plan";
  if (value && typeof value === "object") {
    const stored = (value as { mode?: unknown }).mode;
    if (typeof stored === "string") {
      return stored.trim().toLowerCase() === "build" ? "build" : "plan";
    }
  }
  return DEFAULT_MODE;
};

/** Read the saved mode. Never throws: a bad file means the default. */
export const readSavedMode = (): AgentMode => {
  try {
    const file = modeStoragePath();
    if (!fs.existsSync(file)) return DEFAULT_MODE;
    return fromValue(JSON.parse(fs.readFileSync(file, "utf-8")));
  } catch {
    return DEFAULT_MODE;
  }
};

/** Persist the mode. A failed write must not take down the session. */
export const saveMode = (mode: AgentMode): void => {
  try {
    const file = modeStoragePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mode }), "utf-8");
  } catch (error) {
    console.error("Failed to save mode:", error);
  }
};

/** `true` when the saved mode means plan mode. */
export const readSavedPlanMode = (): boolean => readSavedMode() === "plan";
