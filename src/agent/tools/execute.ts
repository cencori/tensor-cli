/**
 * Built-in tool execution.
 *
 * The loop decides *what* to run; this module owns *how* each built-in tool
 * runs and reports back a small, uniform result. It never touches provider or
 * TUI code, only the filesystem, the shell and the workspace services it is
 * handed.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runBrowserTool } from "../../tools/browser";
import { runDesignCompareTool } from "../../tools/design-compare";
import { runFigmaTool } from "../../tools/figma";
import { appendFileContent, editFileContent, writeFileContent } from "../../tools/fileHandler";
import {
  countLines,
  DEBUG_TRACE,
  errorMessage,
  readCappedStream,
  SHELL_TIMEOUT_MS,
  TOOL_OUTPUT_CHAR_CAP,
  type ToolName,
  truncateForContext,
  VALID_TOOLS,
  WEB_SEARCH_FAILED_RE,
} from "../../tools/harness-core";
import { runMcpTool } from "../../tools/mcp";
import { type SearchBudget, webSearch } from "../../tools/webUtils/fireCrawlWebSearch";
import { type ChangeTracker, noChangeFeedback } from "../integrity/falsification";
import { formatReadRange, hashContent } from "../integrity/read-ledger";
import { BRANCH_CREATE_PATTERN, TREE_MUTATING_SHELL } from "../state";
import { resolveWorkspacePath } from "../../tools/harness-utils";
import { isMutatingLspOperation, lspSymbolImpact, lspSymbolRange, runLspTool } from "./lsp";
import { runCheckTool } from "./check";
import { installLspServer } from "./lsp-install";
import { globWorkspace, grepWorkspace } from "./search";

export interface BuiltinEditOp {
  targetFile: string | null;
  target: string | null;
  replacement: string;
  mode: "replace" | "symbol" | "range";
  symbol: string | null;
  startLine: number | null;
  endLine: number | null;
  expectedHash: string | null;
}

export interface BuiltinToolCall {
  tool: ToolName;
  targetFile: string | null;
  displayPath: string;
  filePath: string;
  content: string | null;
  target: string | null;
  replacement: string | null;
  cmd: string | null;
  /** LSP operation (diagnostics default). */
  operation?: string | null;
  /** 1-based LSP position. */
  line?: number | null;
  character?: number | null;
  /** Pre-read body for `read`, so the loop can keep its read-before-marker ordering. */
  readBody?: string | null;
  /** Why the pre-read failed, when it did; surfaced instead of a generic "failed". */
  readError?: string | null;
  mode?: string | null;
  editMode?: "replace" | "symbol" | "range" | "multi" | null;
  readMode?: "full" | "symbol" | "range" | "outline" | null;
  symbol?: string | null;
  startLine?: number | null;
  endLine?: number | null;
  expectedHash?: string | null;
  edits?: BuiltinEditOp[] | null;
  includeWarnings?: boolean;
  force?: boolean;
}

export interface ExecuteDeps {
  localDir: string;
  /** Appended to as tools succeed; the final answer is grounded in this list. */
  completedActions: string[];
  searchBudget: SearchBudget;
  markRepoMapDirty(): void;
  /** Called when a command created a git task branch. */
  onTaskBranch(): void;
  /** True once the user interrupted the turn; long-running shell calls are killed. */
  isCancelled?: () => boolean;
  /** Plan mode must not install a missing language server. */
  isPlanMode?: boolean;
  /** Loads a saved skill body and returns the text shown to the model. */
  loadSkill?: (name: string) => Promise<string>;
  /** Hash-backed proof that a write/edit actually changed the file. */
  changeTracker?: ChangeTracker;
}

export interface ExecuteResult {
  output: string;
  mutationSucceeded: boolean;
  /** A mutating tool ran and the file's bytes were unchanged afterwards. */
  noChange: boolean;
  /** Lines in the file read, for the one-line tool summary; null for other tools. */
  readLines: number | null;
  /** True when a `read` completed, so the loop can mark its read key. */
  readOk: boolean;
  /** True when the read output was capped, so the ledger cannot call it full. */
  readTruncated: boolean;
  /** Lines actually shown to the model (equals `readLines` when not truncated). */
  readShownLines: number | null;
  /** Model-facing range header, e.g. "[a.ts: lines 1-200 of 900]". */
  readRange: string | null;
  /** Truncated post-write contents to verify without re-reading, or null. */
  verifiedContent: string | null;
  /** Hash of the read/mutated content, for dedupe and stale-write checks. */
  contentHash: string | null;
  failed: boolean;
}

const failedOutput = (tool: ToolName, output: string): boolean =>
  /^(Failed|Edit failed|Delete failed|Unknown tool|Write skipped|Append skipped|No change detected|LSP failed|LSP install (?:failed|needs manual|unsupported)|check [a-z]+: FAIL)/.test(
    output,
  ) ||
  WEB_SEARCH_FAILED_RE.test(output) ||
  (tool === "shell" && /^Exit code (?!0\b)/.test(output));

const clampLine = (n: number, total: number): number => Math.min(Math.max(1, Math.floor(n)), Math.max(1, total));

const sliceRange = (
  body: string,
  startLine: number,
  endLine: number,
): { text: string; start: number; end: number; total: number } => {
  const lines = body.split("\n");
  const total = lines.length;
  const start = clampLine(startLine, total);
  const end = Math.max(start, clampLine(endLine, total));
  return { text: lines.slice(start - 1, end).join("\n"), start, end, total };
};

const assertExpectedHash = async (
  filePath: string,
  displayPath: string,
  expectedHash: string | null | undefined,
): Promise<string | null> => {
  if (!expectedHash) return null;
  if (!existsSync(filePath)) return `Failed: ${displayPath} does not exist; cannot verify expected_hash.`;
  const current = hashContent(await readFile(filePath, "utf8"));
  if (current !== expectedHash) {
    return `Failed: ${displayPath} changed since it was last read (expected hash ${expectedHash.slice(0, 12)}, got ${current.slice(0, 12)}). Read it again before mutating.`;
  }
  return null;
};

/**
 * Confirm the bytes actually moved after a write/edit/append. When a tracker is
 * present and the hash is unchanged, the tool did not land and the model gets a
 * nudge instead of a success message.
 */
const verifyChange = async (
  deps: ExecuteDeps,
  filePath: string,
  displayPath: string,
  successOutput: string,
): Promise<{ output: string; changed: boolean }> => {
  if (!deps.changeTracker) return { output: successOutput, changed: true };
  try {
    const check = await deps.changeTracker.compare(filePath);
    if (check.changed) return { output: successOutput, changed: true };
    return { output: noChangeFeedback(check, displayPath), changed: false };
  } catch (e: unknown) {
    // A hash failure must not hide a successful edit; say so and keep going.
    return {
      output: `${successOutput}\n[Change check] Could not compare file hashes: ${errorMessage(e)}`,
      changed: true,
    };
  }
};

/**
 * Execute one built-in tool call.
 *
 * Yields user-facing notices (e.g. shell failures) at the same point the old
 * inline switch did, then returns the uniform result.
 */
export async function* executeBuiltinTool(
  call: BuiltinToolCall,
  deps: ExecuteDeps,
): AsyncGenerator<{ delta: string }, ExecuteResult, void> {
  const { tool, displayPath, filePath, cmd } = call;
  let output = "";
  let mutationSucceeded = false;
  let readLines: number | null = null;
  let readOk = false;
  let readTruncated = false;
  let readShownLines: number | null = null;
  let readRange: string | null = null;
  let verifiedContent: string | null = null;
  let contentHash: string | null = null;
  /** A mutating tool ran but the file's bytes were identical afterwards. */
  let noChange = false;

  switch (tool) {
    case "read": {
      const body = call.readBody ?? null;
      if (body === null) {
        output = call.readError
          ? `Failed to read file: ${call.readError}. Use glob to locate the correct path; do not retry the same path.`
          : "Failed to read file.";
        break;
      }
      contentHash = hashContent(body);
      const readMode = call.readMode ?? "full";
      readLines = countLines(body);

      if (readMode === "outline") {
        const symbols = await runLspTool({
          root: deps.localDir,
          file: filePath,
          displayPath,
          operation: "symbols",
          allowInstall: !deps.isPlanMode,
        });
        readRange = `[${displayPath}: outline, ${readLines} lines, hash ${contentHash.slice(0, 12)}]`;
        output = symbols.startsWith("LSP failed") ? `${readRange}\n${symbols}` : `${readRange}\n${symbols}`;
        readOk = true;
        readShownLines = 0;
        break;
      }

      if (readMode === "symbol") {
        const symbol = (call.symbol ?? "").trim();
        if (!symbol) {
          output = "Failed to read: symbol mode requires `symbol`.";
          break;
        }
        const range = await lspSymbolRange(deps.localDir, filePath, symbol);
        if (!range) {
          output = `Failed to read: symbol "${symbol}" not found in ${displayPath}. Use read mode outline or lsp symbols.`;
          break;
        }
        const sliced = sliceRange(body, range.startLine, range.endLine);
        readRange = `[${displayPath}: ${range.name} lines ${sliced.start}-${sliced.end} of ${sliced.total}, hash ${contentHash.slice(0, 12)}]`;
        output = `${readRange}\n${sliced.text}`;
        readOk = true;
        readShownLines = countLines(sliced.text);
        readTruncated = false;
        break;
      }

      if (readMode === "range") {
        const startLine = call.startLine;
        const endLine = call.endLine;
        if (startLine === null || startLine === undefined || endLine === null || endLine === undefined) {
          output = "Failed to read: range mode requires `start_line` and `end_line`.";
          break;
        }
        const sliced = sliceRange(body, startLine, endLine);
        readRange = `[${displayPath}: lines ${sliced.start}-${sliced.end} of ${sliced.total}, hash ${contentHash.slice(0, 12)}]`;
        output = `${readRange}\n${sliced.text}`;
        readOk = true;
        readShownLines = countLines(sliced.text);
        readTruncated = false;
        break;
      }

      const totalLen = body.length;
      readTruncated = totalLen > TOOL_OUTPUT_CHAR_CAP;
      const shown = readTruncated ? body.slice(0, TOOL_OUTPUT_CHAR_CAP) : body;
      readShownLines = readTruncated ? countLines(shown) : readLines;
      readRange = formatReadRange(displayPath, 1, readShownLines, readLines, readTruncated);
      output = readTruncated
        ? `${shown}\n…[truncated: file is ${totalLen} chars; use read mode range/symbol or shell "sed -n 'START,ENDp' <file>"]`
        : body;
      output += `\n\n[hash ${contentHash.slice(0, 12)}]`;
      readOk = true;
      break;
    }
    case "write": {
      const content = call.content ?? "";
      if (content.trim() === "") {
        output = `Write skipped on ${displayPath}: empty content payload.`;
        break;
      }
      try {
        const existed = existsSync(filePath);
        const mode = call.mode === "create" ? "create" : call.mode === "append" ? "append" : "overwrite";
        if (mode === "create" && existed) {
          output = `Write skipped on ${displayPath}: file already exists (mode=create).`;
          break;
        }
        if (existed) {
          const hashErr = await assertExpectedHash(filePath, displayPath, call.expectedHash);
          if (hashErr) {
            output = hashErr;
            break;
          }
        }
        await deps.changeTracker?.snapshot(filePath);
        await writeFileContent(filePath, content, { overwrite: mode !== "create" });
        const nextHash = hashContent(content);
        const change = await verifyChange(
          deps,
          filePath,
          displayPath,
          `Successfully wrote ${content.length} characters to ${displayPath} (hash ${nextHash.slice(0, 12)})`,
        );
        output = change.output;
        if (change.changed) {
          if (!existed) deps.markRepoMapDirty();
          deps.completedActions.push(`Wrote ${content.length} characters to ${displayPath}`);
          mutationSucceeded = true;
          verifiedContent = truncateForContext(content);
          contentHash = nextHash;
        } else {
          noChange = true;
          contentHash = nextHash;
        }
      } catch (e: unknown) {
        output = `Failed to write file: ${errorMessage(e)}`;
      }
      break;
    }
    case "edit": {
      const editMode = call.editMode ?? "replace";
      try {
        if (editMode === "multi") {
          const ops = call.edits ?? [];
          if (ops.length === 0) {
            output = "Edit failed: multi mode requires a non-empty `edits` array.";
            break;
          }
          type Planned = { filePath: string; displayPath: string; before: string; after: string; hash: string };
          const planned: Planned[] = [];
          for (const op of ops) {
            const targetRaw = op.targetFile ?? call.targetFile;
            if (!targetRaw) {
              output = "Edit failed: every multi edit operation needs `targetFile` or a top-level path.";
              planned.length = 0;
              break;
            }
            let resolved: { fullPath: string; displayPath: string };
            try {
              resolved = resolveWorkspacePath(deps.localDir, targetRaw);
            } catch (e: unknown) {
              output = `Edit failed: ${errorMessage(e)}`;
              planned.length = 0;
              break;
            }
            if (!existsSync(resolved.fullPath)) {
              output = `Edit failed: ${resolved.displayPath} does not exist.`;
              planned.length = 0;
              break;
            }
            const before = await readFile(resolved.fullPath, "utf8");
            if (op.expectedHash && hashContent(before) !== op.expectedHash) {
              output = `Edit failed: ${resolved.displayPath} changed since expected_hash. Read it again.`;
              planned.length = 0;
              break;
            }
            let after = before;
            if (op.mode === "replace") {
              if (!op.target) {
                output = `Edit failed: replace operation on ${resolved.displayPath} requires target.`;
                planned.length = 0;
                break;
              }
              const occ = before.split(op.target).length - 1;
              if (occ !== 1) {
                output = `Edit failed: target is ${occ === 0 ? "not found" : `not unique (${occ} matches)`} in ${resolved.displayPath}.`;
                planned.length = 0;
                break;
              }
              after = before.replace(op.target, op.replacement);
            } else if (op.mode === "symbol") {
              const sym = (op.symbol ?? "").trim();
              const range = sym ? await lspSymbolRange(deps.localDir, resolved.fullPath, sym) : null;
              if (!range) {
                output = `Edit failed: symbol "${sym}" not found in ${resolved.displayPath}.`;
                planned.length = 0;
                break;
              }
              const sliced = sliceRange(before, range.startLine, range.endLine);
              after =
                before.slice(0, before.indexOf(sliced.text)) +
                op.replacement +
                before.slice(before.indexOf(sliced.text) + sliced.text.length);
              if (after === before) {
                // fallback: reconstruct by lines
                const lines = before.split("\n");
                lines.splice(range.startLine - 1, range.endLine - range.startLine + 1, op.replacement);
                after = lines.join("\n");
              }
            } else if (op.mode === "range") {
              if (op.startLine === null || op.endLine === null) {
                output = `Edit failed: range operation on ${resolved.displayPath} requires startLine/endLine.`;
                planned.length = 0;
                break;
              }
              const lines = before.split("\n");
              const start = clampLine(op.startLine, lines.length);
              const end = Math.max(start, clampLine(op.endLine, lines.length));
              lines.splice(start - 1, end - start + 1, op.replacement);
              after = lines.join("\n");
            }
            planned.push({
              filePath: resolved.fullPath,
              displayPath: resolved.displayPath,
              before,
              after,
              hash: hashContent(after),
            });
          }
          if (planned.length !== ops.length) break;
          const changed: Planned[] = [];
          for (const p of planned) {
            if (p.before === p.after) continue;
            await deps.changeTracker?.snapshot(p.filePath);
            await writeFileContent(p.filePath, p.after, { overwrite: true });
            const cmp = await verifyChange(deps, p.filePath, p.displayPath, "ok");
            if (cmp.changed) {
              deps.completedActions.push(`Edited ${p.displayPath}`);
              changed.push(p);
            }
          }
          if (changed.length === 0) {
            output = `No change detected: multi edit produced identical content in ${planned.length} file(s).`;
            noChange = true;
            break;
          }
          mutationSucceeded = true;
          deps.markRepoMapDirty();
          output = `Applied ${changed.length} edit(s): ${changed.map((c) => `${c.displayPath}#${c.hash.slice(0, 12)}`).join(", ")}`;
          contentHash = changed[changed.length - 1]?.hash ?? null;
          break;
        }

        if (editMode !== "replace") {
          const hashErr = await assertExpectedHash(filePath, displayPath, call.expectedHash);
          if (hashErr) {
            output = hashErr;
            break;
          }
        }

        await deps.changeTracker?.snapshot(filePath);
        let nextContent: string | null = null;
        if (editMode === "replace") {
          if (!call.target) {
            output =
              `Edit failed: missing target string to replace. Use mode symbol/range for structural edits, or provide exact target.`;
            yield { delta: `- Failed edit on ${displayPath}: missing target\n\n` };
            break;
          }
          const before = existsSync(filePath) ? await readFile(filePath, "utf8") : null;
          if (before !== null) {
            if (call.expectedHash && hashContent(before) !== call.expectedHash) {
              output = `Failed: ${displayPath} changed since expected_hash. Read it again.`;
              break;
            }
            const occ = before.split(call.target).length - 1;
            if (occ !== 1) {
              output = `Edit failed: target is ${occ === 0 ? "not found" : `not unique (${occ} matches)`} in ${displayPath}. Use mode symbol/range or include more context.`;
              break;
            }
            nextContent = before.replace(call.target, call.replacement ?? "");
          }
          if (nextContent === null) {
            await editFileContent(filePath, call.target, call.replacement ?? "");
          } else {
            await writeFileContent(filePath, nextContent, { overwrite: true });
          }
        } else if (editMode === "symbol") {
          const sym = (call.symbol ?? "").trim();
          if (!sym) {
            output = "Edit failed: symbol mode requires `symbol`.";
            break;
          }
          if (call.replacement === null || call.replacement === undefined) {
            output = "Edit failed: symbol mode requires `new_string`.";
            break;
          }
          const before = await readFile(filePath, "utf8");
          const range = await lspSymbolRange(deps.localDir, filePath, sym);
          if (!range) {
            output = `Edit failed: symbol "${sym}" not found in ${displayPath}. Use lsp symbols or read mode outline.`;
            break;
          }
          const lines = before.split("\n");
          lines.splice(range.startLine - 1, range.endLine - range.startLine + 1, call.replacement);
          nextContent = lines.join("\n");
          await writeFileContent(filePath, nextContent, { overwrite: true });
        } else if (editMode === "range") {
          if (call.startLine === null || call.startLine === undefined || call.endLine === null || call.endLine === undefined) {
            output = "Edit failed: range mode requires `start_line` and `end_line`.";
            break;
          }
          if (call.replacement === null || call.replacement === undefined) {
            output = "Edit failed: range mode requires `new_string`.";
            break;
          }
          const before = await readFile(filePath, "utf8");
          const lines = before.split("\n");
          const start = clampLine(call.startLine, lines.length);
          const end = Math.max(start, clampLine(call.endLine, lines.length));
          lines.splice(start - 1, end - start + 1, call.replacement);
          nextContent = lines.join("\n");
          await writeFileContent(filePath, nextContent, { overwrite: true });
        }

        const afterBody = await readFile(filePath, "utf8").catch(() => null);
        contentHash = afterBody !== null ? hashContent(afterBody) : null;
        const change = await verifyChange(
          deps,
          filePath,
          displayPath,
          `Successfully edited ${displayPath}${contentHash ? ` (hash ${contentHash.slice(0, 12)})` : ""}`,
        );
        output = change.output;
        if (change.changed) {
          deps.completedActions.push(`Edited ${displayPath}`);
          mutationSucceeded = true;
        } else {
          noChange = true;
        }
      } catch (e: unknown) {
        output = `Failed to edit file: ${errorMessage(e)}`;
      }
      break;
    }
    case "append": {
      const content = call.content ?? "";
      if (content.trim() === "") {
        output = `Append skipped on ${displayPath}: empty content payload.`;
        break;
      }
      try {
        const existed = existsSync(filePath);
        if (existed) {
          const hashErr = await assertExpectedHash(filePath, displayPath, call.expectedHash);
          if (hashErr) {
            output = hashErr;
            break;
          }
        }
        await deps.changeTracker?.snapshot(filePath);
        await appendFileContent(filePath, content);
        const nextBody = await readFile(filePath, "utf8").catch(() => null);
        const nextHash = nextBody !== null ? hashContent(nextBody) : null;
        const change = await verifyChange(
          deps,
          filePath,
          displayPath,
          `Successfully appended ${content.length} characters to ${displayPath}${nextHash ? ` (hash ${nextHash.slice(0, 12)})` : ""}`,
        );
        output = change.output;
        if (change.changed) {
          if (!existed) deps.markRepoMapDirty();
          deps.completedActions.push(`Appended ${content.length} characters to ${displayPath}`);
          mutationSucceeded = true;
          contentHash = nextHash;
        } else {
          noChange = true;
          contentHash = nextHash;
        }
      } catch (e: unknown) {
        output = `Failed to append file: ${errorMessage(e)}`;
      }
      break;
    }
    case "delete": {
      if (!existsSync(filePath)) {
        output = `Delete failed: ${displayPath} does not exist.`;
        break;
      }
      try {
        const st = await stat(filePath);
        if (st.isDirectory()) {
          if (!call.force) {
            output = `Delete failed: ${displayPath} is a directory. Pass force=true to remove recursively.`;
            break;
          }
          await rm(filePath, { recursive: true, force: true });
          deps.markRepoMapDirty();
          deps.completedActions.push(`Deleted directory ${displayPath}`);
          output = `Deleted directory ${displayPath}.`;
          mutationSucceeded = true;
          break;
        }

        const hashErr = await assertExpectedHash(filePath, displayPath, call.expectedHash);
        if (hashErr) {
          output = hashErr;
          break;
        }

        // LSP impact check: refuse if other files reference exported symbols.
        if (!call.force) {
          try {
            const body = await readFile(filePath, "utf8");
            const exportNames = Array.from(
              new Set(
                [
                  ...body.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g),
                  ...body.matchAll(/export\s+(?:class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/g),
                  ...body.matchAll(/export\s*\{([^}]+)\}/g).flatMap((m) =>
                    (m[1] ?? "")
                      .split(",")
                      .map((s) => s.trim().split(/\s+as\s+/)[0]?.trim() ?? "")
                      .filter(Boolean),
                  ),
                ].map((m) => (typeof m === "string" ? m : m[1] ?? "")).filter(Boolean),
              ),
            ).slice(0, 8);
            for (const name of exportNames) {
              const impact = await lspSymbolImpact(deps.localDir, filePath, name);
              if (impact && impact.externalFiles.length > 0) {
                output =
                  `Delete failed: ${displayPath} exports "${name}" referenced by ${impact.externalFiles.length} file(s): ${impact.externalFiles.join(", ")}. ` +
                  "Update callers or pass force=true.";
                break;
              }
            }
            if (output) break;
          } catch {
            // Best-effort: if LSP/export scan fails, proceed with normal delete.
          }
        }

        await deps.changeTracker?.snapshot(filePath);
        await rm(filePath, { force: true });
        deps.markRepoMapDirty();
        deps.completedActions.push(`Deleted ${displayPath}`);
        output = `Deleted ${displayPath}.`;
        mutationSucceeded = true;
      } catch (e: unknown) {
        output = `Delete failed: ${errorMessage(e)}`;
      }
      break;
    }
    case "shell": {
      const command = cmd as string;
      try {
        const proc = Bun.spawn(["bash", "-lc", command], {
          cwd: deps.localDir,
          stdout: "pipe",
          stderr: "pipe",
        });
        const timer = setTimeout(() => {
          try {
            proc.kill();
          } catch {}
        }, SHELL_TIMEOUT_MS);
        // A tool step is awaited, so the loop cannot see the interrupt flag
        // until the command exits. Kill it as soon as the user stops the turn.
        const cancelPoll = deps.isCancelled
          ? setInterval(() => {
              if (deps.isCancelled?.()) {
                try {
                  proc.kill();
                } catch {}
              }
            }, 100)
          : null;

        const [stdout, stderr, exitCode] = await Promise.all([
          readCappedStream(proc.stdout as ReadableStream<Uint8Array>),
          readCappedStream(proc.stderr as ReadableStream<Uint8Array>),
          proc.exited,
        ]);
        clearTimeout(timer);
        if (cancelPoll !== null) clearInterval(cancelPoll);

        // Cap before join so combined never holds two full uncapped buffers.
        const combined = [stdout, stderr].filter(Boolean).join("\n").trim() || "(no output)";
        output = `Exit code ${exitCode}\n${truncateForContext(combined)}`;

        if (exitCode === 0) {
          deps.completedActions.push(`Ran: ${command.slice(0, 120)}`);
          if (TREE_MUTATING_SHELL.test(command)) deps.markRepoMapDirty();
          if (BRANCH_CREATE_PATTERN.test(command)) deps.onTaskBranch();
        } else {
          yield { delta: `- Shell exited ${exitCode}\n\n` };
        }
      } catch (e: unknown) {
        output = `Failed to run command: ${errorMessage(e)}`;
        yield { delta: `- Failed shell: ${errorMessage(e)}\n\n` };
      }
      break;
    }
    case "grep": {
      const pattern = (call.content ?? "").trim();
      const scope = displayPath || ".";
      if (!pattern) {
        output = `Failed to grep: "content" must hold the search pattern.`;
        break;
      }
      output = await grepWorkspace(deps.localDir, pattern, scope);
      if (!output.startsWith("Failed")) {
        deps.completedActions.push(`Grepped ${scope}: ${pattern.slice(0, 120)}`);
      }
      break;
    }
    case "glob": {
      const pattern = (call.content ?? "").trim();
      const scope = displayPath || ".";
      if (!pattern) {
        output = `Failed to glob: "content" must hold the file pattern.`;
        break;
      }
      output = await globWorkspace(deps.localDir, pattern, scope);
      if (!output.startsWith("Failed")) {
        deps.completedActions.push(`Globbed ${scope}: ${pattern.slice(0, 120)}`);
      }
      break;
    }
    case "lsp": {
      const operation = (call.operation ?? "diagnostics").trim() || "diagnostics";
      output = await runLspTool({
        root: deps.localDir,
        file: filePath,
        displayPath,
        operation,
        line: call.line ?? null,
        character: call.character ?? null,
        newName: call.replacement ?? null,
        allowInstall: !deps.isPlanMode,
      });
      if (!output.startsWith("LSP failed")) {
        deps.completedActions.push(`Ran LSP ${operation} on ${displayPath}`);
        // format / organizeImports / rename write to disk, so the loop must
        // snapshot before, diff after, re-index and re-check them like a write.
        // They never add or remove paths, so the repo map is already accurate.
        if (isMutatingLspOperation(operation)) {
          mutationSucceeded = /^LSP (applied|organized|renamed)\b/.test(output);
        }
      }
      break;
    }
    case "check": {
      const result = await runCheckTool({
        localDir: deps.localDir,
        kind: call.operation ?? "auto",
        scope: call.targetFile ?? null,
        isCancelled: deps.isCancelled,
      });
      output = result.output;
      if (result.ok) deps.completedActions.push(`Checked ${result.kind}`);
      break;
    }
    case "lsp_install": {
      const query = (call.content ?? "").trim();
      if (!query) {
        output = `LSP install failed: "content" must hold a language or server id (e.g. rust, pyright).`;
        break;
      }
      const result = await installLspServer({ query, root: deps.localDir });
      output = result.message;
      if (result.ok) {
        deps.completedActions.push(`Installed LSP server: ${result.id ?? query}`);
      }
      break;
    }
    case "browser": {
      const result = await runBrowserTool({
        localDir: deps.localDir,
        operation: call.operation ?? "snapshot",
        content: call.content,
        target: call.target,
      });
      output = result.ok ? result.output : `Failed: ${result.output}`;
      if (result.ok) {
        const op = (call.operation ?? "snapshot").trim() || "snapshot";
        deps.completedActions.push(
          `Browser ${op}${result.artifact ? ` → ${result.artifact}` : ""}`,
        );
      }
      break;
    }
    case "figma": {
      const result = await runFigmaTool({
        localDir: deps.localDir,
        operation: call.operation ?? "node",
        content: call.content,
        target: call.target,
      });
      output = result.ok ? result.output : `Failed: ${result.output}`;
      if (result.ok) {
        deps.completedActions.push(
          `Figma ${(call.operation ?? "node").trim() || "node"}${
            result.artifact ? ` → ${result.artifact}` : ""
          }`,
        );
      }
      break;
    }
    case "design_compare": {
      const result = await runDesignCompareTool({
        localDir: deps.localDir,
        content: call.content,
        target: call.target,
        replacement: call.replacement,
      });
      output = result.ok ? result.output : `Failed: ${result.output}`;
      if (result.ok) {
        deps.completedActions.push(
          `Compared Figma frame with the live page${result.artifact ? ` → ${result.artifact}` : ""}`,
        );
      }
      break;
    }
    case "mcp": {
      const result = await runMcpTool({
        localDir: deps.localDir,
        operation: call.operation ?? "servers",
        content: call.content,
        target: call.target,
        replacement: call.replacement,
      });
      output = result.ok ? result.output : `Failed: ${result.output}`;
      if (result.ok) {
        const op = (call.operation ?? "servers").trim() || "servers";
        const artifacts = result.artifacts?.length
          ? result.artifacts
          : result.artifact
            ? [result.artifact]
            : [];
        deps.completedActions.push(
          `MCP ${op}${call.content ? ` ${call.content}` : ""}${
            call.target ? `/${call.target}` : ""
          }${artifacts.length > 0 ? ` → ${artifacts.join(", ")}` : ""}`,
        );
      }
      break;
    }
    case "load_skill": {
      const name = (call.content ?? call.target ?? call.targetFile ?? "").trim();
      if (!name) {
        output =
          "Failed to load skill: name a skill from the AVAILABLE STASHED SKILLS block in content.";
        break;
      }
      if (!deps.loadSkill) {
        output = "Failed to load skill: skill loading is not available in this session.";
        break;
      }
      try {
        output = await deps.loadSkill(name);
      } catch (e: unknown) {
        output = `Failed to load skill: ${errorMessage(e)}`;
      }
      break;
    }
    case "web_search": {
      const query = (call.content ?? "").trim();
      output = await webSearch(query, deps.searchBudget);
      if (WEB_SEARCH_FAILED_RE.test(output)) {
        // Firecrawl is rate-limited or down. Say so plainly instead of letting
        // the failure scroll by as a one-line tool summary. Gated on the
        // failure signature only, so a legitimately empty result set is quiet.
        yield {
          delta:
            "- Web search is experiencing high demand right now — please retry in about 3 minutes.\n\n",
        };
      } else {
        deps.completedActions.push(`Searched the web: ${query.slice(0, 120)}`);
      }
      break;
    }
    default: {
      // model-facing only; keep the "Unknown tool" prefix so the failure check flags it
      output = `Unknown tool requested. Valid tools: ${[...VALID_TOOLS].join(", ")}.`;
      if (DEBUG_TRACE) yield { delta: `[debug] unknown tool requested\n` };
      break;
    }
  }

  return {
    output,
    mutationSucceeded,
    noChange,
    readLines,
    readOk,
    readTruncated,
    readShownLines,
    readRange,
    verifiedContent,
    contentHash,
    failed: failedOutput(tool, output),
  };
}
