import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Persist the user's last selected model so it survives restarts.
 *
 * Stored at ~/.tensor/MODEL.json as `{ "modelId": "..." }`.
 * Missing/corrupt file returns null.
 */
export const MODEL_FILE = "MODEL.json";

export const modelStoragePath = (): string =>
  process.env.TENSOR_MODEL_FILE || path.join(os.homedir(), ".tensor", MODEL_FILE);

export const readSavedModelId = (): string | null => {
  try {
    const file = modelStoragePath();
    if (!fs.existsSync(file)) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    const id =
      typeof value === "string"
        ? value
        : value && typeof value === "object"
          ? (value as { modelId?: unknown; id?: unknown }).modelId ??
            (value as { modelId?: unknown; id?: unknown }).id
          : null;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
};

export const saveModelId = (modelId: string): void => {
  try {
    const id = modelId.trim();
    if (!id) return;
    const file = modelStoragePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ modelId: id }), "utf-8");
  } catch (error) {
    console.error("Failed to save model:", error);
  }
};
