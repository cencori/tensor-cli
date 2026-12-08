/**
 * Decision-response parsing.
 *
 * The loop asks the model for exactly one JSON object. In practice models
 * sometimes wrap it in a ```json fence, truncate it mid-object, or emit a
 * decision-shaped object with missing fields. This module owns that tolerance
 * so the loop body only ever handles a small tagged result.
 *
 * No provider, filesystem or TUI dependency.
 */

import {
  extractFirstJsonObject,
  isRecord,
  salvagePartialDecision,
  VALID_TOOLS,
} from "../tools/harness-core";

/** Fields a weak model may omit without failing the whole step. */
export const NEXT_STEP_DEFAULTS = {
  intent: null,
  tool: null,
  targetFile: null,
  content: null,
  target: null,
  replacement: null,
  cmd: null,
  operation: null,
  line: null,
  character: null,
  plan: null,
  requires_confirmation: false,
  reasoning: "",
  conclusion: "",
  calls: null,
  need_more_steps: false,
} as const;

/** Tools that may be batched into one read-only step. */
const BATCHABLE_CALL_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "glob",
  "lsp",
  "mcp",
  "tool_help",
]);

/** MCP listing/discovery operations are read-only; `call` is not. */
const READ_ONLY_MCP_CALL_OPS: ReadonlySet<string> = new Set([
  "servers",
  "tools",
  "find",
  "describe",
  "result",
  "resources",
  "resource",
  "prompts",
  "prompt",
  "stats",
]);

const isBatchableCall = (call: unknown): boolean => {
  if (!isRecord(call) || typeof call.tool !== "string") return false;
  if (!BATCHABLE_CALL_TOOLS.has(call.tool)) return false;
  if (call.tool !== "mcp") return true;
  const operation =
    typeof call.operation === "string" ? call.operation.trim().toLowerCase() : "servers";
  return READ_ONLY_MCP_CALL_OPS.has(operation);
};

/** Remove a cosmetic markdown fence around a decision object. */
export function stripDecisionFence(raw: string): string {
  return raw.replace(/^\s*```(?:json)?\s*/i, "").replace(/```\s*$/, "");
}

/**
 * Tool-call dialects other models emit instead of Tensor's `{"tool": ...}`.
 * The observed leak was `{"action":"dts_run_command","action_input":{...}}`;
 * mapping it to `shell` performs the intended call instead of silently ending
 * the step. Unknown actions are left alone and become `{"tool": null}`.
 */
const ACTION_TOOL_ALIASES: Readonly<Record<string, string>> = {
  run_command: "shell",
  dts_run_command: "shell",
  execute_command: "shell",
  execute: "shell",
  bash: "shell",
  shell: "shell",
  read_file: "read",
  view_file: "read",
  open_file: "read",
  write_file: "write",
  create_file: "write",
  edit_file: "edit",
  replace_in_file: "edit",
  search: "grep",
  grep: "grep",
  glob: "glob",
  list_files: "glob",
  web_search: "web_search",
  search_web: "web_search",
};

/** Read a string field from one of several possible argument keys. */
function pickString(input: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

/** Copy an alternative tool-call shape into Tensor's flat decision fields. */
function normalizeActionDecision(merged: Record<string, unknown>): void {
  if (merged.tool != null) return;
  if (typeof merged.action !== "string") return;
  const action = merged.action.trim().toLowerCase();
  const tool = ACTION_TOOL_ALIASES[action] ?? (VALID_TOOLS.has(action) ? action : null);
  if (!tool) return;

  let input: Record<string, unknown> = {};
  for (const field of ["action_input", "input", "arguments", "parameters"]) {
    const raw = merged[field];
    if (isRecord(raw)) {
      input = raw;
      break;
    }
    if (typeof raw === "string") {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) {
          input = parsed;
          break;
        }
      } catch {
        /* not JSON: fall back to the other fields */
      }
    }
  }

  // `??=` would write `undefined` over the schema's `null` defaults when the
  // alternative shape does not carry that field, and `targetFile` rejects
  // `undefined`. Only assign fields the input actually supplied.
  const setIfPresent = (field: string, ...keys: string[]) => {
    const value = pickString(input, ...keys);
    if (value !== undefined) merged[field] = value;
  };

  merged.tool = tool;
  setIfPresent("cmd", "cmd", "command");
  setIfPresent("targetFile", "path", "file", "file_path", "target_file", "targetFile");
  setIfPresent("content", "content", "query", "pattern", "text");
  setIfPresent("target", "old_string", "old", "target");
  setIfPresent("replacement", "new_string", "new", "replacement");
  setIfPresent("operation", "operation");
  if (!merged.reasoning) {
    merged.reasoning = `Normalized ${merged.action} to ${tool}.`;
  }
}

/**
 * Map an OpenAI-style name in the `tool` field (`write_file`, `read_file`,
 * `edit_file`) to Tensor's internal tool, and copy the common argument keys.
 * Models that learned `write_file` otherwise write the call as prose or fall
 * back to `shell` with `sed -i`/`echo >>` when the decision is rejected.
 */
function normalizeToolAlias(merged: Record<string, unknown>): void {
  if (typeof merged.tool !== "string") return;
  const raw = merged.tool.trim().toLowerCase();
  const tool = ACTION_TOOL_ALIASES[raw];
  if (!tool || tool === raw) return;

  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = merged[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return undefined;
  };
  const setIfMissing = (field: string, ...keys: string[]) => {
    if (merged[field] != null) return;
    const value = pick(...keys);
    if (value !== undefined) merged[field] = value;
  };

  merged.tool = tool;
  setIfMissing("cmd", "cmd", "command");
  setIfMissing("targetFile", "path", "file", "file_path", "target_file", "targetFile");
  setIfMissing("content", "content", "query", "pattern", "text");
  setIfMissing("target", "old_string", "old", "target");
  setIfMissing("replacement", "new_string", "new", "replacement");
  setIfMissing("operation", "operation");
  if (!merged.reasoning) {
    merged.reasoning = `Normalized ${raw} to ${tool}.`;
  }
}

/**
 * Copy the common `old_string`/`new_string` spellings onto the canonical
 * `target`/`replacement` fields for the `edit` tool.
 *
 * Models choose `edit` directly but keep the OpenAI argument names. An empty
 * `new_string` is meaningful (delete the target/range), so this must accept it
 * instead of treating it as missing and asking the model for a new string.
 */
function normalizeEditArguments(merged: Record<string, unknown>): void {
  if (merged.tool !== "edit") return;
  const copyString = (field: string, ...keys: string[]) => {
    if (typeof merged[field] === "string") return;
    for (const key of keys) {
      const value = merged[key];
      if (typeof value === "string") {
        merged[field] = value;
        return;
      }
    }
  };
  copyString("target", "old_string", "old_str", "oldText", "old");
  copyString("replacement", "new_string", "new_str", "newText", "new", "replace");
}

/** Model-facing action values folded into the internal tool names. */
const BG_ACTIONS: Readonly<Record<string, string>> = {
  start: "bg_start",
  list: "bg_list",
  logs: "bg_logs",
  kill: "bg_kill",
};
const UI_ACTIONS: Readonly<Record<string, string>> = {
  browser: "browser",
  figma: "figma",
  compare: "design_compare",
  design_compare: "design_compare",
};

/**
 * Fold the model-facing surface into the internal names the runner uses:
 * `write` + `mode: append` -> `append`, `bg` + `action` -> `bg_*`, and
 * `ui` + `action` -> `browser` / `figma` / `design_compare`.
 *
 * The loop and the investigation phase call this before validation, so plan
 * mode, permissions and execution keep their existing internal-name checks.
 * Unknown actions are left alone: the deferred schema is returned instead of
 * guessing an action the model did not ask for.
 */
export function normalizeToolSurface(record: Record<string, unknown>): void {
  if (typeof record.tool !== "string") return;
  const tool = record.tool.trim().toLowerCase();
  const action = typeof record.action === "string" ? record.action.trim().toLowerCase() : "";

  if (tool === "bg") {
    const internal = BG_ACTIONS[action];
    if (internal) {
      record.tool = internal;
      // Keep the schema value lowercase too, so a later parse cannot reject it.
      record.action = action;
    }
    return;
  }
  if (tool === "ui") {
    const internal = UI_ACTIONS[action];
    if (internal) {
      record.tool = internal;
      record.action = action;
    }
    return;
  }
  if (tool === "write") {
    const mode = typeof record.mode === "string" ? record.mode.trim().toLowerCase() : "";
    if (mode === "append") {
      record.tool = "append";
      record.mode = mode;
    }
  }
}

/**
 * A shell decision whose `cmd` is really a pseudo call (`shell` +
 * `cmd: "fs.readFile('hello.ts')"`). Convert it to the matching tool so it is
 * not refused as an unknown read-only command.
 */
const normalizePseudoShell = (merged: Record<string, unknown>): void => {
  if (merged.tool !== "shell" || typeof merged.cmd !== "string") return;
  const text = merged.cmd.trim().replace(/^`+/, "").replace(/`+$/, "").trim();
  const open = text.indexOf("(");
  if (open <= 0 || !text.endsWith(")")) return;
  const callee = text.slice(0, open).trim();
  const known =
    /^(?:fs|fsp|Bun|Deno|default_api)\./i.test(callee) || !!PSEUDO_TOOL_NAMES[pseudoName(callee)];
  if (!known) return;
  const pseudo = parsePseudoToolCall(text);
  if (!pseudo) return;
  if (pseudo.tool === "shell") {
    if (typeof pseudo.cmd === "string" && pseudo.cmd.trim()) merged.cmd = pseudo.cmd;
    return;
  }
  Object.assign(merged, pseudo);
  merged.cmd = null;
};

/**
 * Fill missing decision fields and normalise a plan supplied as text or a
 * numbered list. Unknown fields are preserved.
 */
export function withStepDefaults(parsed: unknown): unknown {
  if (!isRecord(parsed)) return parsed;
  const merged: Record<string, unknown> = { ...NEXT_STEP_DEFAULTS, ...parsed };
  if (merged.tool === "none" || merged.tool === "") merged.tool = null;
  normalizeToolAlias(merged);
  normalizeEditArguments(merged);
  normalizeActionDecision(merged);
  normalizePseudoShell(merged);
  normalizeToolSurface(merged);
  // The routing block asks for an uppercase operation word; tolerate lowercase
  // or padded input rather than failing the whole decision.
  if (typeof merged.intent === "string") {
    const upper = merged.intent.trim().toUpperCase();
    merged.intent = ["FIND", "READ", "CHANGE", "RUN", "ASK"].includes(upper) ? upper : null;
  }
  // Tolerate a plan written as text or as a numbered block instead of an array.
  if (merged.plan != null && !Array.isArray(merged.plan)) {
    merged.plan =
      typeof merged.plan === "string"
        ? merged.plan
            .split(/\n+/)
            .map((s) => s.replace(/^\s*(?:\d+[.)]|[-*])\s*/, "").trim())
            .filter(Boolean)
        : null;
  }
  if (Array.isArray(merged.plan)) {
    merged.plan = merged.plan
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .map((s) => s.replace(/^\s*(?:\d+[.)]|[-*])\s*/, "").trim())
      .filter(Boolean)
      .slice(0, 8);
  }
  // `calls` is an optimisation, never a reason to lose the whole decision. A
  // malformed array, or one containing a mutation, is dropped so the single
  // `tool` field still runs.
  if (merged.calls != null) {
    const calls = merged.calls;
    const batchable = Array.isArray(calls) && calls.length >= 2 && calls.every(isBatchableCall);
    merged.calls = batchable ? (calls as unknown[]).slice(0, 8) : null;
  }
  return merged;
}

export type ParsedDecision =
  | { kind: "json"; value: unknown; raw: string }
  | { kind: "salvaged"; value: Record<string, unknown>; label: string; raw: string }
  | { kind: "unparseable"; raw: string };

/** Normalize a function name for the pseudo-call table. */
const pseudoName = (name: string): string => name.replace(/_/g, "").toLowerCase();

/**
 * Raw calls some models emit in a `tool_code` block instead of the decision
 * JSON. `fs.readFile(...)` is the observed shape; the aliases cover the common
 * `fs`/Python-style spellings so the intended action still runs.
 */
const PSEUDO_TOOL_NAMES: Readonly<Record<string, string>> = {
  read: "read",
  readfile: "read",
  readfilesync: "read",
  viewfile: "read",
  openfile: "read",
  write: "write",
  writefile: "write",
  writefilesync: "write",
  createfile: "write",
  append: "append",
  appendfile: "append",
  appendfilesync: "append",
  edit: "edit",
  editfile: "edit",
  replaceinfile: "edit",
  glob: "glob",
  listfiles: "glob",
  readdir: "glob",
  readdirsync: "glob",
  grep: "grep",
  search: "grep",
  exec: "shell",
  execsync: "shell",
  spawn: "shell",
  spawnsync: "shell",
  runcommand: "shell",
  bash: "shell",
  shell: "shell",
};

const PSEUDO_CALL_RE = /([A-Za-z_$][\w$]*)\s*\(/g;

/** Split a call argument list on top-level commas, respecting quotes/brackets. */
const splitCallArgs = (text: string): string[] => {
  const out: string[] = [];
  let current = "";
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === "\\") {
        current += text[++i] ?? "";
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      current += ch;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      out.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
};

const unquote = (value: string): string => {
  const text = value.trim();
  if (text.length < 2) return text;
  const first = text[0];
  const last = text[text.length - 1];
  if ((first === '"' || first === "'" || first === "`") && first === last) {
    const inner = text.slice(1, -1);
    if (first === '"') {
      try {
        return JSON.parse(text) as string;
      } catch {
        return inner;
      }
    }
    return inner.replace(/\\(.)/g, "$1");
  }
  return text;
};

/** Split `key=value` at the first top-level `=`, ignoring `==` and quoted text. */
const splitNamedArg = (arg: string): { key: string; value: string } | null => {
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "=" && depth === 0 && arg[i + 1] !== "=" && arg[i - 1] !== "=") {
      return { key: arg.slice(0, i).trim(), value: arg.slice(i + 1).trim() };
    }
  }
  return null;
};

/** Content inside the parenthesis that starts at `open`. */
const callArguments = (line: string, open: number): string => {
  let start = open;
  let quote: string | null = null;
  let depth = 0;
  for (let i = open; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      depth++;
      if (depth === 1) start = i;
      continue;
    }
    if (ch === ")") {
      depth--;
      if (depth === 0) return line.slice(start + 1, i);
    }
  }
  return line.slice(start + 1);
};

/** Turn one pseudo-call line into a decision, or null when it is not a call. */
const parsePseudoCallLine = (line: string): Record<string, unknown> | null => {
  for (const match of line.matchAll(PSEUDO_CALL_RE)) {
    const name = match[1] ?? "";
    const tool = PSEUDO_TOOL_NAMES[pseudoName(name)];
    if (!tool) continue;

    const open = (match.index ?? 0) + (match[0]?.lastIndexOf("(") ?? 0);
    const args = splitCallArgs(callArguments(line, open));
    const named: Record<string, string> = {};
    const positional: string[] = [];
    for (const arg of args) {
      const pair = splitNamedArg(arg);
      if (pair) named[pair.key] = unquote(pair.value);
      else positional.push(unquote(arg));
    }
    const pick = (...keys: string[]): string | undefined => {
      for (const key of keys) {
        if (named[key] !== undefined && named[key] !== "") return named[key];
      }
      return undefined;
    };

    const path = pick("path", "file", "file_path", "targetFile", "target_file") ?? positional[0];
    const content = pick("content", "text", "data") ?? positional[1];
    const target = pick("old_string", "old", "target") ?? positional[1];
    const replacement = pick("new_string", "new", "replacement") ?? positional[2];
    const cmd = pick("cmd", "command") ?? positional[0];
    const pattern = pick("query", "pattern", "content") ?? positional[0];

    const reasoning = `Recovered ${name}(...) from a tool_code pseudo call.`;
    switch (tool) {
      case "read":
        return path ? { tool, targetFile: path, reasoning } : null;
      case "write":
      case "append":
        return path ? { tool, targetFile: path, content: content ?? "", reasoning } : null;
      case "edit":
        return path && target !== undefined && replacement !== undefined
          ? { tool, targetFile: path, target, replacement, reasoning }
          : null;
      case "glob":
        return pattern ? { tool, content: pattern, targetFile: path, reasoning } : null;
      case "grep":
        return pattern ? { tool, content: pattern, targetFile: path, reasoning } : null;
      case "shell":
        return cmd ? { tool, cmd, reasoning } : null;
      default:
        return null;
    }
  }
  return null;
};

/**
 * Recover a call written as a `tool_code` block or a bare `fs.*` line. Models
 * that learned that dialect otherwise fail the JSON parse and retry until the
 * step budget runs out, leaving a fake call in the transcript.
 */
export function parsePseudoToolCall(raw: string): Record<string, unknown> | null {
  const lines = raw.split("\n");
  const fenced = /^\s*```tool_code\s*$/i;
  const header = /^\s*`{0,3}tool_code`{0,3}\s*[:：]?\s*$/i;
  const bare = /^\s*(?:await\s+)?(?:fs|fsp|Bun|Deno|default_api)\.[\w$]+\s*\(/i;

  let inFence = false;
  let sawToolCode = false;
  for (const line of lines) {
    if (fenced.test(line)) {
      inFence = !inFence;
      sawToolCode = true;
      continue;
    }
    if (header.test(line)) {
      sawToolCode = true;
      continue;
    }
    const trimmed = line.trim();
    const callLine = trimmed
      .replace(/^\s*\[?\s*(?:tool|function)[\s_-]*call\s*[:：]\s*/i, "")
      .replace(/^`+/, "")
      .replace(/`+$/, "")
      .trim();
    const callee = callLine.slice(0, callLine.indexOf("(")).trim();
    const standalone =
      callLine.endsWith(")") &&
      /^[A-Za-z_$][\w$]*$/.test(callee) &&
      !!PSEUDO_TOOL_NAMES[pseudoName(callee)];
    if (!inFence && !sawToolCode && !bare.test(line) && !standalone) continue;
    const decision = parsePseudoCallLine(line);
    if (decision) return decision;
  }
  return null;
}

/** Decode the handful of XML entities a tool-call template may escape. */
const decodeXmlEntities = (text: string): string =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

/** Read `name="value"`, `name='value'` or `name=value` from a tag's attribute text. */
const xmlAttr = (attrs: string, name: string): string | null => {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const match = re.exec(attrs);
  if (!match) return null;
  return decodeXmlEntities(match[1] ?? match[2] ?? match[3] ?? "").trim();
};

/** End index (exclusive) of the balanced `{...}` starting at `start`, or -1. */
const jsonValueEnd = (text: string, start: number): number => {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
};

/**
 * Read a JSON-valued attribute such as `args={"path":"a.ts"}`.
 *
 * Gateways emit the object unquoted, so a normal attribute regex would stop at
 * the first inner quote. Scan balanced braces instead, and accept quoted forms
 * (`args='{"path":"a.ts"}'`) too.
 */
const xmlJsonAttr = (attrs: string, name: string): string | null => {
  const match = new RegExp(`\\b${name}\\s*=\\s*`, "i").exec(attrs);
  if (!match) return null;
  const start = (match.index ?? 0) + match[0].length;
  const quote = attrs[start];
  if (quote === '"' || quote === "'") {
    const end = attrs.indexOf(quote, start + 1);
    return decodeXmlEntities(attrs.slice(start + 1, end < 0 ? undefined : end)).trim();
  }
  if (attrs[start] === "{") {
    const end = jsonValueEnd(attrs, start);
    return end < 0 ? attrs.slice(start) : attrs.slice(start, end);
  }
  return decodeXmlEntities((attrs.slice(start).split(/[\s>]/)[0] ?? "").trim());
};

/**
 * Rewrite a pipe-delimited namespace tag to a plain XML tag.
 *
 * Some models emit `<| | DSML | | invoke name="read">` (ASCII pipes, often
 * space-separated) and DeepSeek uses fullwidth bars in its special tokens:
 * `<｜DSML｜invoke name="read">`. Both normalise to `<invoke name="read">` so
 * one parser handles the DSML and Anthropic-style dialects at the same time.
 */
const normalizeXmlToolTags = (raw: string): string => {
  // Recognised DSML tags become plain XML so one parser handles every dialect.
  let text = raw.replace(
    /<\s*(\/?)\s*[|\uFF5C][ \t|\uFF5C]*DSM?L[ \t|\uFF5C]*[|\uFF5C][ \t|\uFF5C]*(calls|invoke|parameter)\b/gi,
    "<$1$2",
  );
  // A bare DSML delimiter (no tag name) is punctuation, not an argument value.
  // DeepSeek sometimes closes a parameter with `</｜｜DSML｜｜>`; strip it so it never
  // becomes part of the pattern/command passed to a tool.
  text = text.replace(
    /[ \t]*<\s*\/?\s*[|\uFF5C][ \t|\uFF5C]*DSM?L[ \t|\uFF5C]*[|\uFF5C][ \t|\uFF5C]*>[ \t]*/gi,
    "",
  );
  // Cencori / generic gateways spell the tags out: <tool calls>, <tool invoke>,
  // <tool parameter>. Normalise the spaces so the invoke/parameter parser sees
  // the same shape as Anthropic's <function_calls> block.
  return text
    .replace(/<\s*(\/?)\s*tool\s+calls\b[^>]*>/gi, "<$1calls>")
    .replace(/<\s*(\/?)\s*tool\s+invoke\b([^>]*)>/gi, "<$1invoke$2>")
    .replace(/<\s*(\/?)\s*tool\s+parameter\b([^>]*)>/gi, "<$1parameter$2>");
};

const resolveXmlToolName = (name: string): string | null => {
  // Some templates prefix the function with a namespace (`functions.glob`).
  const cleaned = name.trim().replace(/^(?:functions?|tools?)\./i, "");
  if (!cleaned) return null;
  return PSEUDO_TOOL_NAMES[pseudoName(cleaned)] ?? (VALID_TOOLS.has(cleaned) ? cleaned : null);
};

/**
 * Read `<parameter name="...">value</parameter>` children into an argument map.
 * A truncated block may omit the closing tag; stop at the next parameter, the
 * enclosing invoke/call, or the end of the text.
 */
const parseXmlParameters = (body: string): Record<string, unknown> => {
  const args: Record<string, unknown> = {};
  for (const match of body.matchAll(
    /<parameter\b([^>]*)>([\s\S]*?)(?:<\/parameter>|(?=<parameter\b)|(?=<\/?(?:invoke|call)\b)|$)/gi,
  )) {
    const attrs = match[1] ?? "";
    const key = xmlAttr(attrs, "name");
    if (!key) continue;
    const rawValue = decodeXmlEntities(match[2] ?? "");
    let value: unknown = rawValue.trim() === "" ? (xmlAttr(attrs, "value") ?? rawValue) : rawValue;
    // DSML marks non-string parameters with string="false"; decode JSON so
    // numbers and objects reach the tool with their real types.
    if (xmlAttr(attrs, "string") === "false" && typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        /* keep the raw text */
      }
    }
    args[key] = value;
  }
  // Self-closing parameters: <parameter name="line" value="12" />
  for (const match of body.matchAll(/<parameter\b([^>]*)\/>/gi)) {
    const attrs = match[1] ?? "";
    const key = xmlAttr(attrs, "name");
    if (!key || key in args) continue;
    args[key] = xmlAttr(attrs, "value") ?? "";
  }
  return args;
};

/**
 * Parse the pipe-delimited call dialect some gateways emit:
 *
 *   <| tool |>shell</| tool | >{"command":"ls -la"}</| tool | >
 *
 * The name sits between the markers and the arguments are the JSON object that
 * follows. One reply can contain several calls.
 */
const parseAnglePipeToolCalls = (
  text: string,
): Array<{ name: string; args: Record<string, unknown> }> => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  for (const match of text.matchAll(/<\s*[|\uFF5C]\s*tool\s*[|\uFF5C]?\s*>/gi)) {
    let pos = (match.index ?? 0) + match[0].length;
    const named = /^\s*([A-Za-z_$][\w$]*)/.exec(text.slice(pos));
    if (!named) continue;
    const name = resolveXmlToolName(named[1] ?? "");
    pos += named[0].length;
    if (!name) continue;
    const close = /^\s*<\s*(?:[|\uFF5C]\s*\/|\/\s*[|\uFF5C])\s*tool\s*[|\uFF5C]?\s*>/.exec(
      text.slice(pos),
    );
    if (close) pos += close[0].length;
    const after = text.slice(pos);
    const brace = after.indexOf("{");
    let args: Record<string, unknown> = {};
    if (brace >= 0 && after.slice(0, brace).trim() === "") {
      const end = jsonValueEnd(after, brace);
      if (end > brace) {
        try {
          const parsed = JSON.parse(after.slice(brace, end));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          /* keep empty args; mapNativeCall reports the missing field */
        }
      }
    }
    calls.push({ name, args });
  }
  return calls;
};

/**
 * Recover every tool call written as XML instead of the compact JSON protocol.
 *
 * Supported shapes:
 *
 *   <| | DSML | | calls><| | DSML | | invoke name="glob">
 *     <| | DSML | | parameter name="pattern">**\/*.ts<.../parameter>
 *   </.../invoke></.../calls>
 *
 *   <tool calls><tool invoke name="shell">
 *     <tool parameter name="command" string="true">ls</tool parameter>
 *   </tool invoke></tool calls>
 *
 *   <call tool="read" args={"path":"a.ts"}></call>
 *
 *   <function_calls><invoke name="read"><parameter name="path">a.ts</parameter></invoke></function_calls>
 *
 *   <tool_call>glob<arg_key>pattern</arg_key><arg_value>**\/*.ts</arg_value></tool_call>
 *
 *   <tool_call><function=glob><parameter=pattern>**\/*.ts</parameter></function></tool_call>
 *
 * Arguments keep their template names; `mapNativeCall` normalises aliases and
 * validates required fields.
 */
export function parseXmlToolCalls(
  raw: string,
): Array<{ name: string; args: Record<string, unknown> }> {
  const text = normalizeXmlToolTags(raw);
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];

  // Cencori / generic gateways: <| tool |>name</| tool | >{...}.
  const pipeCalls = parseAnglePipeToolCalls(text);
  if (pipeCalls.length > 0) return pipeCalls;

  // Cencori / generic gateways: <call tool="read" args={"path":"a.ts"}>.
  // The args object is often unquoted, so read it with a balanced-brace scan.
  for (const match of text.matchAll(/<call\b([^>]*?)(?:\/>|>([\s\S]*?)(?:<\/call>|$))/gi)) {
    const attrs = match[1] ?? "";
    const name = resolveXmlToolName(xmlAttr(attrs, "tool") ?? xmlAttr(attrs, "name") ?? "");
    if (!name) continue;
    const body = match[2] ?? "";
    const rawArgs = xmlJsonAttr(attrs, "args") ?? xmlJsonAttr(attrs, "arguments") ?? body.trim();
    let args: Record<string, unknown> | null = null;
    if (rawArgs) {
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        /* fall back to parameter children below */
      }
    }
    calls.push({ name, args: args ?? parseXmlParameters(body) });
  }
  if (calls.length > 0) return calls;

  // Anthropic / DSML: <invoke name="..."> ... <parameter name="...">value</parameter>
  // A truncated reply may omit the closing tags; parse what arrived instead of
  // falling through to a final answer.
  for (const match of text.matchAll(/<invoke\b([^>]*?)(?:\/>|>([\s\S]*?)(?:<\/invoke>|$))/gi)) {
    const name = resolveXmlToolName(xmlAttr(match[1] ?? "", "name") ?? "");
    if (!name) continue;
    calls.push({ name, args: parseXmlParameters(match[2] ?? "") });
  }
  if (calls.length > 0) return calls;

  // GLM: <tool_call>name<arg_key>key</arg_key><arg_value>value</arg_value></tool_call>
  for (const match of text.matchAll(
    /<tool_call\b[^>]*>\s*([A-Za-z_$][\w$]*)\s*([\s\S]*?)<\/tool_call>/gi,
  )) {
    const name = resolveXmlToolName(match[1] ?? "");
    if (!name) continue;
    const args: Record<string, unknown> = {};
    for (const arg of (match[2] ?? "").matchAll(
      /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/gi,
    )) {
      const key = decodeXmlEntities(arg[1] ?? "").trim();
      if (key) args[key] = decodeXmlEntities(arg[2] ?? "");
    }
    calls.push({ name, args });
  }
  if (calls.length > 0) return calls;

  // Qwen-style: <tool_call><function=name><parameter=key>value</parameter></function>
  for (const match of text.matchAll(/<function=([A-Za-z_$][\w$]*)\s*>([\s\S]*?)<\/function>/gi)) {
    const name = resolveXmlToolName(match[1] ?? "");
    if (!name) continue;
    const args: Record<string, unknown> = {};
    for (const arg of (match[2] ?? "").matchAll(
      /<parameter=([A-Za-z_$][\w$]*)\s*>([\s\S]*?)<\/parameter>/gi,
    )) {
      args[decodeXmlEntities(arg[1] ?? "").trim()] = decodeXmlEntities(arg[2] ?? "");
    }
    calls.push({ name, args });
  }

  return calls;
}

/** First XML tool call in `raw`, for callers that execute one call per step. */
export function parseXmlToolCall(
  raw: string,
): { name: string; args: Record<string, unknown> } | null {
  return parseXmlToolCalls(raw)[0] ?? null;
}

const isWordChar = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch);

/**
 * Find the first tool name that is followed by call-like syntax within a short
 * window. A name that merely appears in prose ("I will read the file") is not
 * followed by `args: {` / `(`, so it is ignored.
 */
function findCallLikeToolName(
  text: string,
  names: readonly string[],
): { name: string; index: number } | null {
  const lower = text.toLowerCase();
  let best: { name: string; index: number } | null = null;
  for (const name of names) {
    let from = 0;
    while (from < lower.length) {
      const index = lower.indexOf(name, from);
      if (index < 0) break;
      from = index + name.length;
      if (index > 0 && isWordChar(lower[index - 1] ?? "")) continue;
      if (isWordChar(lower[index + name.length] ?? "")) continue;
      const window = lower.slice(index + name.length, index + name.length + 100);
      if (
        /(?:"|'|`)?\s*(?:,|:)?\s*(?:args?|arguments|input|parameters|params)\b/.test(window) ||
        /^\s*(?:\(|:\s*\{|\{)/.test(window) ||
        /^\s*[^\n]{0,20}?"?\s*:\s*\{/.test(window)
      ) {
        if (!best || index < best.index) best = { name, index };
        break;
      }
    }
  }
  return best;
}

/** Read the first JSON object after `searchFrom`, preferring an `args`-like key. */
function extractToolArgs(text: string, searchFrom: number): Record<string, unknown> | null {
  const base = Math.max(0, searchFrom - 20);
  const tail = text.slice(base);
  const key = /(?:"|'|`)?\b(?:args?|arguments|input|parameters|params)\b(?:"|'|`)?\s*[:=]\s*\{/i.exec(
    tail,
  );
  const starts: number[] = [];
  if (key) starts.push(base + key.index + key[0].length - 1);
  const brace = text.indexOf("{", searchFrom);
  if (brace >= 0) starts.push(brace);

  for (const start of starts) {
    const end = jsonValueEnd(text, start);
    if (end <= start) continue;
    try {
      const value: unknown = JSON.parse(text.slice(start, end));
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // Not valid JSON at this brace; try the next candidate.
    }
  }
  return null;
}

/**
 * Recover a tool call that an LLM wrote in a nonstandard, broken dialect that
 * the structured parsers above do not recognise.
 *
 * Observed leaks include raw template tokens and a missing object prefix:
 *
 *   <|placeholder_no_186|>glob","args":{"pattern":"src/**\/*.ts"}}
 *
 * `preferredName` is used when Jev already classified the intended tool; it
 * takes priority over the text scan so a preceding word that happens to be a
 * tool name cannot hijack the call.
 */
export function recoverMalformedToolCall(
  raw: string,
  options: { toolNames?: readonly string[]; preferredName?: string | null } = {},
): { name: string; args: Record<string, unknown> } | null {
  const text = raw ?? "";
  const trimmed = text.trim();
  if (!trimmed) return null;
  const names = [
    ...new Set(
      (options.toolNames && options.toolNames.length > 0
        ? options.toolNames
        : [...VALID_TOOLS]
      )
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (names.length === 0) return null;

  // Bare JSON tool payload (model emitted args without {"tool":...} wrapper).
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const rec = obj as Record<string, unknown>;
        const has = (k: string) => Object.prototype.hasOwnProperty.call(rec, k);
        if (typeof rec.tool === "string" && rec.args && typeof rec.args === "object") {
          const n = rec.tool.trim().toLowerCase();
          if (names.includes(n)) return { name: n, args: rec.args as Record<string, unknown> };
        }
        const infer = (): { name: string; args: Record<string, unknown> } | null => {
          if (names.includes("invoke_agent") && (has("agent") || has("task") || has("prompt")) && (has("task") || has("prompt") || has("description") || has("model"))) {
            const args = { ...rec };
            // normalize prompt->task for invoke_agent
            if (!has("task") && typeof rec.prompt === "string") { (args as any).task = rec.prompt; delete (args as any).prompt; }
            delete (args as any).description; // not part of invoke_agent tool schema
            return { name: "invoke_agent", args };
          }
          if (names.includes("shell") && typeof rec.command === "string") return { name: "shell", args: rec };
          if (names.includes("read") && typeof rec.path === "string" && !has("content") && !has("oldString") && !has("newString")) return { name: "read", args: rec };
          if (names.includes("write") && typeof rec.path === "string" && typeof rec.content === "string") return { name: "write", args: rec };
          if (names.includes("edit") && typeof rec.path === "string" && has("oldString") && has("newString")) return { name: "edit", args: rec };
          return null;
        };
        const inferred = infer();
        if (inferred) return inferred;
      }
    } catch {
      // continue to text recovery
    }
  }

  const preferred = options.preferredName?.trim().toLowerCase();
  let name = preferred && names.includes(preferred) ? preferred : null;
  let nameAt = -1;
  if (name) {
    const match = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").exec(
      text,
    );
    nameAt = match?.index ?? -1;
  } else {
    const found = findCallLikeToolName(text, names);
    if (!found) return null;
    name = found.name;
    nameAt = found.index;
  }

  const args = extractToolArgs(text, nameAt >= 0 ? nameAt + name.length : 0);
  if (!args) return null;
  return { name, args };
}

/**
 * Classify a raw decision response.
 *
 * Order matters and mirrors the previous inline logic:
 *   1. strip a fence, take the first complete JSON object, parse it;
 *   2. if that fails, salvage a truncated object when it names a valid tool
 *      with enough information to act;
 *   3. recover a `tool_code` / raw `fs.*` call written instead of JSON;
 *   4. recover an XML/DSML tool call;
 *   5. otherwise report it as unparseable so the loop can retry.
 */
export function parseDecisionResponse(raw: string): ParsedDecision {
  const unfenced = stripDecisionFence(raw);
  const jsonText = extractFirstJsonObject(unfenced);

  if (jsonText) {
    try {
      return { kind: "json", value: JSON.parse(jsonText), raw };
    } catch {
      /* fall through to salvage */
    }
  }

  const salvaged = salvagePartialDecision(raw);
  const toolIsValid = !!salvaged?.tool && VALID_TOOLS.has(salvaged.tool);
  const hasEnoughInfo =
    toolIsValid && (salvaged?.tool === "shell" ? !!salvaged?.cmd : !!salvaged?.targetFile);

  if (toolIsValid && hasEnoughInfo) {
    const label =
      salvaged?.tool === "shell" ? `cmd=${salvaged?.cmd}` : `file=${salvaged?.targetFile}`;
    return {
      kind: "salvaged",
      label,
      raw,
      value: {
        tool: salvaged?.tool,
        targetFile: salvaged?.targetFile ?? null,
        content: "",
        target: salvaged?.target ?? null,
        replacement: salvaged?.replacement ?? null,
        cmd: salvaged?.cmd ?? null,
        reasoning: salvaged?.reasoning ?? "Recovered from truncated decision JSON.",
      },
    };
  }

  const pseudo = parsePseudoToolCall(raw);
  if (pseudo) {
    const label =
      pseudo.tool === "shell" ? `cmd=${pseudo.cmd}` : `file=${pseudo.targetFile ?? "?"}`;
    return { kind: "salvaged", label: `tool_code ${label}`, raw, value: pseudo };
  }

  const xml = parseXmlToolCall(raw);
  if (xml) {
    const args = xml.args;
    const value: Record<string, unknown> = {
      tool: xml.name,
      targetFile: args.path ?? args.file ?? args.file_path ?? args.targetFile ?? null,
      content: args.content ?? args.pattern ?? args.query ?? args.text ?? null,
      target: args.old_string ?? args.old ?? args.target ?? null,
      replacement: args.new_string ?? args.new ?? args.replacement ?? null,
      cmd: args.command ?? args.cmd ?? args.script ?? null,
      operation: args.operation ?? null,
      line: args.line ?? null,
      character: args.character ?? null,
      reasoning: "Recovered from an XML tool call.",
    };
    return { kind: "salvaged", label: `xml ${xml.name}`, raw, value };
  }

  return { kind: "unparseable", raw };
}

/** True when a decision explicitly asks the loop for more steps. */
export function decisionRequestsMoreSteps(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return Boolean(value.needs_more_steps || value.need_more_steps);
}
