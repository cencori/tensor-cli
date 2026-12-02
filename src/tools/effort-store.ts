import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_EFFORT, type Effort, parseEffort } from "../agent/effort";

/**
 * `/effort` is a session setting, but a user should not have to set it again on
 * every launch. It lives beside the other `~/.tensor` preferences:
 *
 *   ~/.tensor/EFFORT.json   `{ "effort": "high" }`
 *
 * The file is read once at startup and rewritten on every change. A missing or
 * corrupt file falls back to the default instead of failing the TUI.
 */

export const EFFORT_FILE = "EFFORT.json";

/** `TENSOR_EFFORT_FILE` makes the path testable and lets a profile pin it. */
export const effortStoragePath = (): string =>
  process.env.TENSOR_EFFORT_FILE || path.join(os.homedir(), ".tensor", EFFORT_FILE);

const fromValue = (value: unknown): Effort => {
  if (typeof value === "string") return parseEffort(value) ?? DEFAULT_EFFORT;
  if (value && typeof value === "object") {
    const stored = (value as { effort?: unknown }).effort;
    if (typeof stored === "string") return parseEffort(stored) ?? DEFAULT_EFFORT;
  }
  return DEFAULT_EFFORT;
};

/** Read the saved level. Never throws: a bad file means the default. */
export const readSavedEffort = (): Effort => {
  try {
    const file = effortStoragePath();
    if (!fs.existsSync(file)) return DEFAULT_EFFORT;
    return fromValue(JSON.parse(fs.readFileSync(file, "utf-8")));
  } catch {
    return DEFAULT_EFFORT;
  }
};

/** Persist the level. A failed write must not take down the session. */
export const saveEffort = (effort: Effort): void => {
  try {
    const file = effortStoragePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ effort }), "utf-8");
  } catch (error) {
    console.error("Failed to save effort:", error);
  }
};
