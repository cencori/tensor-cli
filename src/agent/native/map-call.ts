/**
 * Provider tool call -> harness decision.
 *
 * Native tool calling hands the model a JSON Schema per tool, but models (and
 * OpenAI-compatible gateways) still spell the same argument several ways:
 * `file_path`, `filePath`, `filename`; `old_string`, `oldText`, `old_str`.
 * This module is the single place that normalises those spellings and derives
 * the two fields the harness used to ask the model for:
 *
 *  - `intent` is derived from the tool, never supplied;
 *  - `reasoning` is the assistant's own text (see `reasoning.ts`).
 *
 * It also validates the required arguments per tool, so a malformed call comes
 * back as one actionable tool error instead of reaching the file layer.
 */

import { isRecord } from "../../tools/harness-core";

// Some models leak tool-markup tokens (DSML/function-call fragments) into JSON
// string args. Strip obvious markers so paths/commands don't become garbage.
const DSML_GARBAGE_RE =
  /[\uFF5C|]{2,}\s*DSML\s*[\uFF5C|]{2,}>?|<\|?\s*[\uFF5C|]?\s*DSML\s*[\uFF5C|]?\s*\|?>|<\/?\s*[\uFF5C|]?\s*DSML\s*[\uFF5C|]?\s*\|?>/gi;
const sanitizeDsml = (value: string): string => value.replace(DSML_GARBAGE_RE, "").trim();
const sanitizeArgsDeep = (value: unknown): unknown => {
  if (typeof value === "string") return sanitizeDsml(value);
  if (Array.isArray(value)) return value.map(sanitizeArgsDeep);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeArgsDeep(v);
    return out;
  }
  return value;
};

export type NativeIntent = "FIND" | "READ" | "CHANGE" | "RUN" | "ASK";

export type NativeWriteMode = "overwrite" | "append" | "create";
export type NativeEditMode = "replace" | "symbol" | "range" | "multi";
export type NativeReadMode = "full" | "symbol" | "range" | "outline";

/** One operation inside an `edit` call with `mode: "multi"`. */
export type NativeEditOperation = {
  targetFile: string | null;
  target: string | null;
  replacement: string;
  mode: "replace" | "symbol" | "range";
  symbol: string | null;
  startLine: number | null;
  endLine: number | null;
  expectedHash: string | null;
};

export type NativeRawCall = {
  id: string;
  name: string;
  /** JSON object encoded as a string, exactly as returned by the provider. */
  arguments: string;
};

export type NativeDecision = {
  tool: string;
  targetFile: string | null;
  content: string | null;
  target: string | null;
  replacement: string | null;
  cmd: string | null;
  operation: string | null;
  mode: NativeWriteMode | null;
  editMode: NativeEditMode | null;
  readMode: NativeReadMode | null;
  symbol: string | null;
  startLine: number | null;
  endLine: number | null;
  expectedHash: string | null;
  edits: NativeEditOperation[] | null;
  includeWarnings: boolean;
  force: boolean;
  action: string | null;
  line: number | null;
  character: number | null;
  reasoning: string;
  conclusion: string;
  requires_confirmation: boolean;
};

export type MappedNativeCall = {
  id: string;
  /** The provider's tool name, echoed into the tool result. */
  name: string;
  intent: NativeIntent;
  decision: NativeDecision;
  /** Raw parsed arguments, retained for tool-specific handling (questions, agents). */
  args: Record<string, unknown>;
};

export type MapNativeResult =
  | { ok: true; value: MappedNativeCall }
  | { ok: false; error: string; id: string; name: string };

const pickString = (args: Record<string, unknown>, ...keys: string[]): string | null => {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
};

const pickNumber = (args: Record<string, unknown>, ...keys: string[]): number | null => {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return null;
};

const pathArg = (args: Record<string, unknown>): string | null =>
  pickString(
    args,
    "path",
    "file_path",
    "filePath",
    "filename",
    "file",
    "target_file",
    "targetFile",
  );

const patternArg = (args: Record<string, unknown>): string | null =>
  pickString(args, "pattern", "query", "regex", "search", "text", "content");

/** Like pickString, but accepts an empty string (deleting a range or target). */
const pickText = (args: Record<string, unknown>, ...keys: string[]): string | null => {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string") return value;
  }
  return null;
};

const pickBool = (args: Record<string, unknown>, ...keys: string[]): boolean => {
  for (const key of keys) {
    const value = args[key];
    if (value === true || value === "true") return true;
    if (value === false || value === "false") return false;
  }
  return false;
};

const normalizeWriteMode = (raw: string | null): NativeWriteMode => {
  const value = (raw ?? "").trim().toLowerCase();
  return value === "append" || value === "create" ? value : "overwrite";
};

const normalizeEditMode = (raw: string | null): NativeEditMode => {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "symbol" || value === "range" || value === "multi") return value;
  return "replace";
};

const normalizeReadMode = (raw: string | null): NativeReadMode => {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "symbol" || value === "range" || value === "outline") return value;
  return "full";
};

const parseEditOperations = (raw: unknown): NativeEditOperation[] | null => {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: NativeEditOperation[] = [];
  for (const value of raw) {
    if (!isRecord(value)) return null;
    const replacement = pickText(
      value,
      "new_string",
      "newString",
      "newText",
      "new_str",
      "replacement",
      "replace",
      "new",
    );
    if (replacement === null) return null;
    const mode = normalizeEditMode(pickString(value, "mode", "edit_mode", "editMode"));
    if (mode === "multi") return null;
    out.push({
      targetFile: pathArg(value),
      target: pickString(
        value,
        "old_string",
        "oldString",
        "oldText",
        "old_str",
        "target",
        "find",
        "old",
      ),
      replacement,
      mode,
      symbol: pickString(value, "symbol", "name"),
      startLine: pickNumber(value, "start_line", "startLine", "line"),
      endLine: pickNumber(value, "end_line", "endLine"),
      expectedHash: pickString(value, "expected_hash", "expectedHash", "hash"),
    });
  }
  return out;
};

const emptyDecision = (tool: string): NativeDecision => ({
  tool,
  targetFile: null,
  content: null,
  target: null,
  replacement: null,
  cmd: null,
  operation: null,
  mode: null,
  editMode: null,
  readMode: null,
  symbol: null,
  startLine: null,
  endLine: null,
  expectedHash: null,
  edits: null,
  includeWarnings: false,
  force: false,
  action: null,
  line: null,
  character: null,
  reasoning: "",
  conclusion: "",
  requires_confirmation: false,
});

/** Intent is a property of the tool, not a model decision. */
export const intentForTool = (tool: string): NativeIntent => {
  switch (tool) {
    case "read":
    case "lsp":
    case "mcp":
    case "load_skill":
    case "tool_help":
    case "browser":
    case "figma":
    case "design_compare":
      return "READ";
    case "grep":
    case "glob":
    case "web_search":
      return "FIND";
    case "edit":
    case "delete":
    case "write":
    case "append":
      return "CHANGE";
    case "shell":
    case "bg":
    case "bg_start":
    case "bg_list":
    case "bg_logs":
    case "bg_kill":
    case "check":
    case "invoke_agent":
    case "handoff_task":
    case "read_session":
      return "RUN";
    case "ask_user_question":
    case "question":
    case "ask":
      return "ASK";
    default:
      return "READ";
  }
};

const fail = (raw: NativeRawCall, error: string): MapNativeResult => ({
  ok: false,
  error,
  id: raw.id,
  name: raw.name,
});

/**
 * Map one provider tool call. Unknown names fail closed: the harness never
 * guesses that `rm` was meant to be `shell`.
 */
export const mapNativeCall = (raw: NativeRawCall): MapNativeResult => {
  const name = raw.name.trim();
  let args: Record<string, unknown> = {};
  const text = raw.arguments.trim();
  if (text !== "") {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) return fail(raw, `${name}: arguments must be a JSON object.`);
      args = sanitizeArgsDeep(parsed) as Record<string, unknown>;
    } catch {
      return fail(raw, `${name}: arguments were not valid JSON. Send a JSON object.`);
    }
  }

  const decision = emptyDecision(name);

  switch (name) {
    case "read": {
      const path = pathArg(args);
      if (!path) return fail(raw, "read requires `path`.");
      decision.targetFile = path;
      decision.readMode = normalizeReadMode(pickString(args, "mode", "read_mode", "readMode"));
      decision.symbol = pickString(args, "symbol", "name");
      decision.startLine = pickNumber(args, "start_line", "startLine", "line");
      decision.endLine = pickNumber(args, "end_line", "endLine");
      if (decision.readMode === "symbol" && !decision.symbol) {
        return fail(raw, "read mode symbol requires `symbol`.");
      }
      if (
        decision.readMode === "range" &&
        (decision.startLine === null || decision.endLine === null)
      ) {
        return fail(raw, "read mode range requires `start_line` and `end_line`.");
      }
      break;
    }
    case "grep":
    case "glob": {
      const pattern = patternArg(args);
      if (!pattern) return fail(raw, `${name} requires \`pattern\`.`);
      decision.content = pattern;
      decision.targetFile = pathArg(args);
      break;
    }
    case "lsp": {
      const path = pathArg(args);
      if (!path) return fail(raw, "lsp requires `path`.");
      decision.targetFile = path;
      decision.operation = pickString(args, "operation") ?? "diagnostics";
      decision.line = pickNumber(args, "line");
      decision.character = pickNumber(args, "character", "column");
      decision.replacement = pickString(args, "new_name", "newName", "replacement", "name");
      break;
    }
    case "edit": {
      const path = pathArg(args);
      if (!path) return fail(raw, "edit requires `path`.");
      const editMode = normalizeEditMode(pickString(args, "mode", "edit_mode", "editMode"));
      const replacement = pickText(
        args,
        "new_string",
        "newString",
        "newText",
        "new_str",
        "replacement",
        "replace",
        "new",
      );
      decision.targetFile = path;
      decision.editMode = editMode;
      decision.symbol = pickString(args, "symbol", "name");
      decision.startLine = pickNumber(args, "start_line", "startLine", "line");
      decision.endLine = pickNumber(args, "end_line", "endLine");
      decision.expectedHash = pickString(args, "expected_hash", "expectedHash", "hash");

      if (editMode === "multi") {
        const edits = parseEditOperations(args.edits ?? args.operations);
        if (!edits) return fail(raw, "edit mode multi requires a non-empty `edits` array.");
        decision.edits = edits;
        break;
      }
      if (replacement === null) {
        return fail(raw, "edit requires `new_string` (send an empty string to delete).");
      }
      decision.replacement = replacement;
      if (editMode === "replace") {
        const target = pickString(
          args,
          "old_string",
          "oldString",
          "oldText",
          "old_str",
          "target",
          "find",
          "old",
        );
        if (target === null) return fail(raw, "edit requires `old_string`.");
        decision.target = target;
      } else if (editMode === "symbol") {
        if (!decision.symbol) return fail(raw, "edit mode symbol requires `symbol`.");
      } else if (decision.startLine === null || decision.endLine === null) {
        return fail(raw, "edit mode range requires `start_line` and `end_line`.");
      }
      break;
    }
    case "write": {
      const path = pathArg(args);
      const content = typeof args.content === "string" ? args.content : null;
      if (!path) return fail(raw, "write requires `path`.");
      if (content === null || content.trim() === "") {
        return fail(raw, "write requires non-empty `content`; author the file body in the call.");
      }
      const mode = normalizeWriteMode(pickString(args, "mode"));
      decision.tool = mode === "append" ? "append" : "write";
      decision.targetFile = path;
      decision.content = content;
      decision.mode = mode;
      decision.expectedHash = pickString(args, "expected_hash", "expectedHash", "hash");
      break;
    }
    case "delete": {
      const path = pathArg(args);
      if (!path) return fail(raw, "delete requires `path`.");
      decision.targetFile = path;
      decision.force = pickBool(args, "force");
      decision.expectedHash = pickString(args, "expected_hash", "expectedHash", "hash");
      break;
    }
    case "shell": {
      const cmd = pickString(args, "command", "cmd", "script");
      if (!cmd) return fail(raw, "shell requires `command`.");
      decision.cmd = cmd;
      break;
    }
    case "check": {
      decision.operation = pickString(args, "kind", "operation", "check") ?? "auto";
      decision.targetFile = pathArg(args);
      break;
    }
    case "web_search": {
      const query = pickString(args, "query", "pattern", "search");
      if (!query) return fail(raw, "web_search requires `query`.");
      decision.content = query;
      break;
    }
    case "browser": {
      decision.operation = pickString(args, "operation", "action", "op") ?? "snapshot";
      decision.content = pickString(args, "content", "url", "selector", "script", "key", "tab");
      decision.target = pickString(args, "target", "text", "value");
      break;
    }
    case "figma": {
      const content = pickString(args, "content", "url", "file", "node", "figma_url", "figmaUrl");
      if (!content) return fail(raw, "figma requires `content` (the Figma URL).");
      decision.operation = pickString(args, "operation", "action", "op") ?? "node";
      decision.content = content;
      decision.target = pickString(args, "target", "frame", "node_id", "nodeId");
      break;
    }
    case "design_compare": {
      const content = pickString(args, "content", "url", "figma", "figma_url", "figmaUrl");
      const target = pickString(args, "target", "live", "live_url", "liveUrl");
      if (!content) return fail(raw, "design_compare requires `content` (the Figma URL).");
      if (!target) return fail(raw, "design_compare requires `target` (the live page URL).");
      decision.content = content;
      decision.target = target;
      decision.replacement = pickString(args, "replacement", "selector", "css");
      break;
    }
    case "mcp": {
      decision.operation = pickString(args, "operation") ?? "servers";
      decision.content = pickString(args, "server", "content");
      decision.target = pickString(args, "tool", "target");
      const rawArgs = args.arguments ?? args.args;
      decision.replacement =
        typeof rawArgs === "string"
          ? rawArgs
          : rawArgs === undefined || rawArgs === null
            ? null
            : JSON.stringify(rawArgs);
      break;
    }
    case "load_skill": {
      const skill = pickString(args, "name", "skill", "content");
      if (!skill) return fail(raw, "load_skill requires `name`.");
      decision.content = skill;
      break;
    }
    case "tool_help": {
      const names = args.names ?? args.content;
      const list = Array.isArray(names)
        ? names.filter((n): n is string => typeof n === "string")
        : typeof names === "string"
          ? names.split(/[\s,]+/)
          : [];
      if (list.length === 0) return fail(raw, "tool_help requires `names`.");
      decision.content = list.join(",");
      break;
    }
    case "bg": {
      const action = pickString(args, "action") ?? "list";
      if (!["start", "list", "logs", "kill"].includes(action)) {
        return fail(raw, "bg action must be start, list, logs or kill.");
      }
      decision.tool = `bg_${action}`;
      decision.action = action;
      decision.cmd = pickString(args, "command", "cmd");
      decision.target = pickString(args, "target", "id", "name", "label");
      if (action === "start" && !decision.cmd) return fail(raw, "bg start requires `command`.");
      break;
    }
    case "ask_user_question":
    case "question":
    case "ask": {
      const question = pickString(args, "question", "questions", "text", "prompt");
      if (!question) return fail(raw, "ask_user_question requires `question`.");
      decision.content = question;
      break;
    }
    case "invoke_agent": {
      const agent = pickString(args, "agent", "name") ?? "";
      const model = pickString(args, "model", "modelId", "model_id");
      if (!agent && !model) {
        return fail(raw, "invoke_agent requires `agent` (saved sub-agent) or `model` (ad-hoc).");
      }
      decision.content = agent;
      decision.target = pickString(args, "task", "brief");
      break;
    }
    case "handoff_task": {
      const sessionId = pickString(args, "session_id", "sessionId", "session", "target_session");
      const task = pickString(args, "task", "brief", "content");
      if (!sessionId) return fail(raw, "handoff_task requires `session_id`.");
      if (!task) return fail(raw, "handoff_task requires `task`.");
      decision.content = sessionId;
      decision.target = task;
      decision.replacement = pickString(args, "reason");
      break;
    }
    case "read_session": {
      const sessionId = pickString(args, "session_id", "sessionId", "session");
      if (!sessionId) return fail(raw, "read_session requires `session_id`.");
      decision.content = sessionId;
      decision.startLine = pickNumber(args, "limit");
      decision.replacement = pickString(args, "handoff_id", "handoffId", "bubble_id", "bubbleId");
      break;
    }
    default:
      return fail(raw, `Unknown tool "${name}". Call one of the tools in the current tool list.`);
  }

  return {
    ok: true,
    value: {
      id: raw.id,
      name,
      intent: intentForTool(decision.tool),
      decision,
      args,
    },
  };
};

/** Build a `NextStepCall`-shaped object for the read-only batch executor. */
export const toNextStepCall = (mapped: MappedNativeCall): Record<string, unknown> => {
  const d = mapped.decision;
  return {
    tool: d.tool,
    targetFile: d.targetFile,
    content: d.content,
    target: d.target,
    replacement: d.replacement,
    cmd: d.cmd,
    operation: d.operation,
    mode: d.mode,
    editMode: d.editMode,
    readMode: d.readMode,
    symbol: d.symbol,
    startLine: d.startLine,
    endLine: d.endLine,
    expectedHash: d.expectedHash,
    edits: d.edits,
    includeWarnings: d.includeWarnings,
    force: d.force,
    action: d.action,
    line: d.line,
    character: d.character,
    reasoning: d.reasoning,
  };
};

/**
 * Turn the continuation stage's recovered pseudo call into a native call.
 *
 * The JSON loop executes `ctx.forcedDecision` verbatim instead of asking the
 * model to restate it. Native providers have the same recovery path, so this
 * converts that already-canonical object into the shape the native loop runs.
 * It is not provider input, which is why it bypasses `mapNativeCall`'s
 * alias table and validation: the continuation parser already produced a
 * decision with harness field names.
 */
export const fromForcedDecision = (
  raw: Record<string, unknown>,
  id: string,
): MappedNativeCall | null => {
  const text = (value: unknown): string | null =>
    typeof value === "string" && value.trim() !== "" ? value : null;
  const number = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;

  const tool = text(raw.tool);
  if (!tool) return null;

  const decision = emptyDecision(tool);
  decision.targetFile = text(raw.targetFile);
  decision.content = text(raw.content);
  decision.target = text(raw.target);
  decision.replacement = text(raw.replacement);
  decision.cmd = text(raw.cmd);
  decision.operation = text(raw.operation);
  decision.line = number(raw.line);
  decision.character = number(raw.character);
  decision.editMode = raw.editMode ? normalizeEditMode(text(raw.editMode)) : null;
  decision.readMode = raw.readMode ? normalizeReadMode(text(raw.readMode)) : null;
  decision.symbol = text(raw.symbol);
  decision.startLine = number(raw.startLine);
  decision.endLine = number(raw.endLine);
  decision.expectedHash = text(raw.expectedHash);
  decision.includeWarnings = raw.includeWarnings === true;
  decision.force = raw.force === true;
  decision.edits = parseEditOperations(raw.edits);
  decision.reasoning = text(raw.reasoning) ?? "";
  decision.conclusion = text(raw.conclusion) ?? "";

  if (tool === "write" || tool === "append") {
    decision.mode = tool === "append" ? "append" : normalizeWriteMode(text(raw.mode));
  }

  return {
    id,
    name: tool,
    intent: intentForTool(tool),
    decision,
    args: raw,
  };
};
