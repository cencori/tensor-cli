/**
 * Target-file detection for a user turn.
 *
 * The user usually names the file they want changed ("remove the line from
 * `hello.ts`"). Hashing those files at the start of the turn gives the final
 * answer something to be checked against: if the model says it changed the
 * file but the hash never moved, the change did not happen.
 */

import { filePathsIn } from "./claims";

/** File-looking paths named in the user's message, de-duplicated. */
export function findTargetFiles(message: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const sentence of message.split(/\n+/)) {
    for (const candidate of filePathsIn(sentence)) {
      const normalized = candidate.replace(/^\.\//, "");
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}
