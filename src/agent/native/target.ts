/**
 * Target resolution for a native tool call.
 *
 * Native argument names are close to the JSON loop's, but the path rules are
 * not uniform: file tools require a workspace path, search tools accept an
 * optional scope, and tools such as shell, web_search, mcp and the UI tools
 * have no path at all. This module is the single place that decides, so the
 * loop never accidentally rejects a pathless tool or snapshots the workspace
 * root as if it were a file.
 */

import { errorMessage } from "../../tools/harness-core";
import { resolveWorkspacePath } from "../../tools/harness-utils";
import type { MappedNativeCall } from "./map-call";

/** Tools whose first argument must be an existing workspace file. */
const PATH_REQUIRED: ReadonlySet<string> = new Set([
  "read",
  "lsp",
  "edit",
  "write",
  "append",
  "delete",
]);

/** Search tools: a path is an optional scope, not a requirement. */
const PATH_OPTIONAL: ReadonlySet<string> = new Set(["grep", "glob"]);

export type NativeTarget = { filePath: string; displayPath: string } | { error: string };

/**
 * Resolve a call's workspace path. Pathless tools return the workspace root as
 * their working directory and an empty display path; the caller must use their
 * own label (command, query, URL) instead of `displayPath`.
 */
export const resolveNativeTarget = (localDir: string, mapped: MappedNativeCall): NativeTarget => {
  const targetFile = mapped.decision.targetFile;
  if (!targetFile) {
    if (PATH_REQUIRED.has(mapped.name)) {
      return { error: `${mapped.name} requires a workspace path.` };
    }
    return { filePath: localDir, displayPath: PATH_OPTIONAL.has(mapped.name) ? "." : "" };
  }
  try {
    const resolved = resolveWorkspacePath(localDir, targetFile);
    return { filePath: resolved.fullPath, displayPath: resolved.displayPath };
  } catch (e: unknown) {
    return { error: `Cannot resolve "${targetFile}": ${errorMessage(e)}` };
  }
};
