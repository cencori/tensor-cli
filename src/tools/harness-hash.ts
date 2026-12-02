import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

export type EditResult =
  | { status: "created"; before: null; after: string } // file didn't exist, now does
  | { status: "changed"; before: string; after: string } // content differs, edit landed
  | { status: "unchanged"; before: string; after: string } // same content, nothing landed
  | { status: "deleted"; before: string; after: null } // file existed, now gone
  | { status: "absent"; before: null; after: null }; // didn't exist before or after

const isErrno = (error: unknown, code: string): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: unknown }).code === code;

/** SHA-256 of a text value. Used to fingerprint model responses. */
export const hashText = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

export class HarnessHash {
  // absolute path -> last known hash (null = file did not exist)
  private readonly baselines = new Map<string, string | null>();

  constructor(private readonly cwd: string = process.cwd()) {}

  /** Record the file's current hash as the baseline. Call this before an edit. */
  async snapshot(filePath: string): Promise<string | null> {
    const abs = this.resolve(filePath);
    const hash = await this.hashFile(abs);
    this.baselines.set(abs, hash);
    return hash;
  }

  /**
   * Compare the file's current hash against the baseline.
   * The baseline then moves to the new hash, so the next edit
   * is compared against the latest known state.
   */
  async compare(filePath: string): Promise<EditResult> {
    const abs = this.resolve(filePath);
    if (!this.baselines.has(abs)) {
      throw new Error(`No snapshot for ${filePath}. Call snapshot() before editing.`);
    }

    const before = this.baselines.get(abs) ?? null;
    const after = await this.hashFile(abs);
    this.baselines.set(abs, after);

    if (before === null) {
      if (after === null) return { status: "absent", before, after };
      return { status: "created", before, after };
    }
    if (after === null) return { status: "deleted", before, after };
    if (before === after) return { status: "unchanged", before, after };
    return { status: "changed", before, after };
  }

  /** Current hash without moving the baseline. */
  async current(filePath: string): Promise<string | null> {
    return this.hashFile(this.resolve(filePath));
  }

  /** Absolute path used for this workspace. */
  absolute(filePath: string): string {
    return this.resolve(filePath);
  }

  /**
   * Snapshot, run the edit, then compare. Handy wrapper for tool calls:
   *   const result = await h.trackEdit("src/a.ts", () => applyEdit(...));
   */
  async trackEdit(filePath: string, edit: () => Promise<unknown> | unknown): Promise<EditResult> {
    await this.snapshot(filePath);
    await edit();
    return this.compare(filePath);
  }

  // ---- internals ----

  private resolve(filePath: string): string {
    return path.resolve(this.cwd, filePath);
  }

  /** sha256 of file contents, streamed. Returns null if the file doesn't exist. */
  private async hashFile(abs: string): Promise<string | null> {
    try {
      const s = await stat(abs);
      if (!s.isFile()) return null;
    } catch (error: unknown) {
      if (isErrno(error, "ENOENT")) return null;
      throw error;
    }

    return new Promise((resolve, reject) => {
      const hash = createHash("sha256");
      const stream = createReadStream(abs);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", (error: unknown) => {
        if (isErrno(error, "ENOENT")) resolve(null);
        else reject(error);
      });
      stream.on("end", () => resolve(hash.digest("hex")));
    });
  }
}
