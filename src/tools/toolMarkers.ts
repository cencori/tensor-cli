export type ToolStatus = "running" | "ok" | "failed" | "refused" | "skipped" | "interrupted";

export type ToolEvent = {
  id: number;
  name: string;
  arg: string;
  status: ToolStatus;
  summary?: string;
};

export type Segment =
  | { kind: "text"; key: string; text: string }
  | { kind: "tool"; key: string; tool: ToolEvent }
  | { kind: "investigation"; key: string; report: InvestigationReport }
  | { kind: "approach"; key: string; text: string; elapsedMs?: number }
  | {
      kind: "note";
      key: string;
      noteKind: string;
      text: string;
      elapsedMs?: number;
    };

/** Mirror of `Investigation` in harness-core (kept local so the UI has no runtime tool dependency). */
export type InvestigationReport = {
  /** Optional so markers written by older Tensor versions still render. */
  objective?: string;
  requirements?: string[];
  decisions?: string[];
  files: { path: string; summary: string }[];
  steps: string[];
  risks: string[];
  nextMove: string;
  done: string[];
  active: string;
  blocked?: string[];
};

const OPEN = "⟦";
const CLOSE = "⟧";
export const TOOL_RE = /⟦tool:(.*?)⟧\n?/g;
export const INVESTIGATION_RE = /⟦investigation:(.*?)⟧\n?/g;
export const APPROACH_RE = /⟦approach:(.*?)⟧\n?/g;
export const NOTE_RE = /⟦note:(.*?)⟧\n?/g;

export const encodeToolMarker = (e: ToolEvent): string => {
  const safe = { ...e, arg: e.arg.replace(/\s+/g, " ").slice(0, 120) };
  // JSON.stringify escapes newlines, so a marker is always one line
  return `${OPEN}tool:${JSON.stringify(safe).replace(/[⟦⟧]/g, "")}${CLOSE}\n`;
};

/** The investigation brief travels as a marker so the transcript can style it as a block. */
export const encodeInvestigationMarker = (report: InvestigationReport): string =>
  `${OPEN}investigation:${JSON.stringify(report).replace(/[⟦⟧]/g, "")}${CLOSE}\n`;

/**
 * A "change approach" verdict, kept so older transcripts still decode and
 * collapse behind a thinking word. Nothing emits it any more.
 */
export const encodeApproachMarker = (text: string, elapsedMs?: number): string =>
  `${OPEN}approach:${JSON.stringify({ text, elapsedMs }).replace(/[⟦⟧]/g, "")}${CLOSE}\n`;

/**
 * A quiet harness aside (a read-claim correction, a continuation, …). Collapsed
 * behind a thinking word in the transcript; expanding reveals the full reason.
 * `elapsedMs` is how long the harness spent before emitting the note, shown
 * beside the past-tense label.
 */
export const encodeNoteMarker = (kind: string, text: string, elapsedMs?: number): string =>
  `${OPEN}note:${JSON.stringify({ kind, text, elapsedMs }).replace(/[⟦⟧]/g, "")}${CLOSE}\n`;

/**
 * Prose forms a model sometimes uses instead of the marker protocol, e.g.
 * `Tool Call: shell(cmd="ls")` or `CODE: running the verification test`.
 * They are reasoning scaffolding, not transcript text, so the renderer drops
 * them before a text segment reaches the chat.
 */
const TOOL_CALL_LINE_RE =
  /^\s*(?:●\s*)?(?:(?:tool|function)[\s_-]*call\s*[:：]\s*)?[a-z][a-z0-9_]*\s*\(.*\b[a-z_][a-z0-9_]*\s*=.*\)\s*$/i;
const TOOL_CALL_LABEL_RE = /^\s*(?:●\s*)?(?:tool|function)[\s_-]*call\s*[:：]\s*\S.*$/i;
const PHASE_REASONING_RE = /^\s*(?:●\s*)?(?:DESIGN|CODE|REVIEW|TEST)\s*[:：]\s*\S.*$/i;
const TOOL_XML_RE =
  /<(tool_call|tool_use|function)\b[^>]*>[\s\S]*?<\/\1>|<tool\s+calls\b[^>]*>[\s\S]*?<\/tool\s+calls>|<tool\s+invoke\b[^>]*>[\s\S]*?<\/tool\s+invoke>|<tool\s+parameter\b[^>]*>[\s\S]*?<\/tool\s+parameter>|<call\b[^>]*\btool\s*=[^>]*>[\s\S]*?<\/call>|<call\b[^>]*\btool\s*=[^>]*\/>|<\s*[|\uFF5C]\s*tool\s*[|\uFF5C]?\s*>[A-Za-z_$][\w$]*\s*(?:<\s*(?:[|\uFF5C]\s*\/|\/\s*[|\uFF5C])\s*tool\s*[|\uFF5C]?\s*>)?\s*(?:\{(?:[^{}]|\{[^{}]*\})*\})?\s*(?:<\s*(?:[|\uFF5C]\s*\/|\/\s*[|\uFF5C])\s*tool\s*[|\uFF5C]?\s*>)?|<(?:function|parameter)\s*=[^>]*>/gi;

/** The old `╷ / └─ read(path)` annotation that used to be emitted as text. */
const TOOL_ANNOTATION_RE = /^\s*(?:╷|└─\s*[a-z][a-z0-9_]*\s*\(.*\))\s*$/i;

/** A fenced block opener, optionally with a language tag. */
const FENCE_OPEN_RE = /^```[a-z0-9_+-]*\s*$/i;
/** A fenced block closer. */
const FENCE_CLOSE_RE = /^```\s*$/;

/**
 * The `tool_code` header some models print before a raw function call:
 *
 *     tool_code
 *     fs.readFile('hello.ts', 'utf8')
 *
 * It is a pseudo call, not prose, and used to survive as visible text.
 */
const TOOL_CODE_HEADER_RE = /^\s*`{0,3}tool_code`{0,3}\s*[:：]?\s*(.*)$/i;
/** A fenced block explicitly tagged `tool_code`. */
const FENCE_TOOL_CODE_RE = /^```tool_code\s*$/i;

/** True for a line that belongs to a `tool_code` body rather than prose. */
const looksLikeToolCode = (line: string): boolean => {
  const s = line.trim();
  if (!s) return false;
  if (FENCE_OPEN_RE.test(s) || FENCE_CLOSE_RE.test(s)) return true;
  if (TOOL_CODE_HEADER_RE.test(s)) return true;
  return (
    /[(){}=;[\]]/.test(s) ||
    /^(?:const|let|var|await|import|export|function|return|if|for|while|try|catch|async)\b/.test(
      s,
    ) ||
    /^(?:\/\/|#)/.test(s) ||
    /\b(?:fs|fsp|Deno|Bun)\./.test(s)
  );
};

/**
 * Remove the presentation wrapper a model puts around a pseudo call: a list
 * marker, a code fence, or inline-code backticks. Models write calls as
 * `` `write_file(path="a.ts", content="…")` `` and ```write(...)```, and those
 * wrappers used to hide the call from the line-start regexes.
 */
const unwrapCallLine = (line: string): string => {
  let out = line.trim();
  // Bullet or numbered list marker.
  out = out.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, "");
  // Leftover transcript decoration.
  out = out.replace(/^●\s*/, "");
  // Fence opener with an optional language tag, then any inline-code ticks.
  out = out.replace(/^```[a-z0-9_+-]*\s*/i, "");
  out = out.replace(/^`+/, "").replace(/`+$/, "");
  return out.trim();
};

/** True when the (possibly wrapped) line is a tool call written as prose. */
const isToolCallLine = (line: string): boolean => {
  const bare = unwrapCallLine(line);
  return TOOL_CALL_LINE_RE.test(bare) || TOOL_CALL_LABEL_RE.test(bare);
};

const TOOL_VERBS =
  "(?:read|open|inspect|check|look at|review|examine|view|browse|grep|search|run|execute|test|write|edit|update|modify|patch|fix)";
/**
 * First-person narration of a tool call ("I am going to read X", "I'll open
 * Y", "Let me inspect Z"). The tool block already shows the action, so these
 * lines are never user-facing text.
 */
const TOOL_NARRATION_RE = new RegExp(
  "^(?:" +
    `(?:I(?:'m| am)\\s+)?(?:going to|about to)\\s+${TOOL_VERBS}\\b` +
    `|I(?:'ll| will| shall)\\s+${TOOL_VERBS}\\b` +
    `|I(?:'m| am)\\s+(?:now\\s+)?(?:reading|opening|inspecting|checking|looking at|reviewing|examining|viewing|browsing|grepping|searching|running|executing|testing|writing|editing|updating|modifying|patching|fixing)\\b` +
    `|(?:Now|Next|First|Then)[,:]?\\s+(?:I(?:'ll| will)|let me)\\s+${TOOL_VERBS}\\b` +
    `|(?:Let|Allow)\\s+me\\s+${TOOL_VERBS}\\b` +
    `|I\\s+(?:need|have|want)\\s+to\\s+${TOOL_VERBS}\\b` +
    ")",
  "i",
);

const isLeakedToolLine = (line: string): boolean =>
  isToolCallLine(line) ||
  PHASE_REASONING_RE.test(unwrapCallLine(line)) ||
  TOOL_ANNOTATION_RE.test(unwrapCallLine(line)) ||
  TOOL_NARRATION_RE.test(line);

/**
 * A pseudo tool call the model wrote as prose, with or without a `[...]`
 * wrapper, a list marker, or inline-code backticks. Matches the start of a
 * call so the multi-line consumer can swallow a payload that contains literal
 * newlines.
 */
const PSEUDO_TOOL_CALL_START_RE =
  /^\s*\[?\s*(?:(?:tool|function)[\s_-]*call\s*[:：]\s*)?[a-z][a-z0-9_]*\s*\(.*\b[a-z_][a-z0-9_]*\s*=/i;

/**
 * Track whether a line leaves a quoted string or bracket open. Used to consume
 * a multi-line pseudo tool call whose `content`/`cmd` argument contains a
 * literal newline (models do this instead of `\n` escaping).
 */
const scanOpenState = (line: string, state: { quote: boolean; depth: number }): void => {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\") {
      i++; // skip the escaped character
      continue;
    }
    if (ch === '"') {
      state.quote = !state.quote;
      continue;
    }
    if (state.quote) continue;
    if (ch === "(" || ch === "[") state.depth++;
    else if (ch === ")" || ch === "]") state.depth = Math.max(0, state.depth - 1);
  }
};

/** Drop tool-call prose and phase reasoning from text that is about to render. */
export const stripToolCallProse = (text: string): string => {
  // A decorative bullet before a tool-call marker is part of the leak, not prose.
  const normalized = text.replace(
    /(^|\n)([ \t]*)●[ \t]*(?=<\s*(?:[|\uFF5C]\s*tool\s*[|\uFF5C]?\s*>|[|\uFF5C][ \t|\uFF5C]*DSM?L|tool_call\b|tool_use\b|function_calls\b|tool\s+calls\b|tool\s+invoke\b|call\b[^>]*\btool\s*=))/gi,
    "$1$2",
  );
  const lines = normalized.replace(TOOL_XML_RE, "").split("\n");
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    // A ```tool_code fence is always a pseudo call, whatever its body looks
    // like. Drop the opener, the body and the closing fence together.
    if (FENCE_TOOL_CODE_RE.test(line.trim())) {
      let close = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (FENCE_CLOSE_RE.test((lines[j] ?? "").trim())) {
          close = j;
          break;
        }
      }
      i = close === -1 ? lines.length : close;
      continue;
    }

    // A `tool_code` header followed by raw function calls ("fs.readFile(...)").
    // Drop the header and every code line up to a blank line or prose.
    if (TOOL_CODE_HEADER_RE.test(unwrapCallLine(line))) {
      let end = i;
      while (end + 1 < lines.length) {
        const next = lines[end + 1] ?? "";
        if (next.trim() === "" || !looksLikeToolCode(next)) break;
        end++;
      }
      i = end;
      continue;
    }

    // A fenced block whose body is only pseudo calls is not a real code
    // sample; drop the fence and the body together. A mixed block keeps the
    // fence and its real lines, and only the call lines are removed below.
    if (FENCE_OPEN_RE.test(line.trim())) {
      let close = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (FENCE_CLOSE_RE.test((lines[j] ?? "").trim())) {
          close = j;
          break;
        }
      }
      if (close !== -1) {
        const body = lines.slice(i + 1, close).filter((l) => l.trim() !== "");
        const onlyCalls =
          body.length > 0 &&
          body.every((l) => isToolCallLine(l) || PSEUDO_TOOL_CALL_START_RE.test(unwrapCallLine(l)));
        if (onlyCalls) {
          i = close;
          continue;
        }
      }
      kept.push(line);
      continue;
    }

    if (
      PSEUDO_TOOL_CALL_START_RE.test(unwrapCallLine(line)) ||
      /^\s*(?:await\s+)?(?:fs|fsp|Bun|Deno|default_api)\.[\w$]+\s*\(/i.test(line)
    ) {
      // Consume the whole block: a shell/write payload can span many lines.
      const state = { quote: false, depth: 0 };
      let end = i;
      for (; end < lines.length; end++) {
        scanOpenState(unwrapCallLine(lines[end] ?? ""), state);
        if (!state.quote && state.depth <= 0) break;
      }
      i = end;
      continue;
    }

    if (isLeakedToolLine(line)) continue;
    kept.push(line);
  }

  return kept.join("\n");
};

/**
 * True when a message contains an action written as prose instead of the
 * marker protocol. The turn pipeline uses this to re-enter the tool loop:
 * prose is not executed, so a pseudo call must be turned into a real one.
 */
export const hasPseudoToolCall = (text: string): boolean => {
  if (
    /<\s*(?:tool_call|tool_use|function)\b|<\s*tool\s+calls\b|<\s*tool\s+invoke\b|<\s*call\b[^>]*\btool\s*=|<\s*[|\uFF5C]\s*tool\s*[|\uFF5C]?\s*>/i.test(
      text,
    )
  ) {
    return true;
  }
  return text.split("\n").some((line) => {
    const bare = unwrapCallLine(line);
    return (
      PSEUDO_TOOL_CALL_START_RE.test(bare) ||
      isToolCallLine(line) ||
      TOOL_ANNOTATION_RE.test(bare) ||
      TOOL_NARRATION_RE.test(line) ||
      FENCE_TOOL_CODE_RE.test(line.trim()) ||
      TOOL_CODE_HEADER_RE.test(bare) ||
      /^\s*(?:await\s+)?(?:fs|fsp|Deno|Bun)\.[a-z_$][\w$]*\s*\(/i.test(line)
    );
  });
};

/** Remove markers, including one still streaming in. Use at every model boundary. */
export const stripToolMarkers = (msg: string): string =>
  msg
    .replace(TOOL_RE, "")
    .replace(INVESTIGATION_RE, "")
    .replace(APPROACH_RE, "")
    .replace(NOTE_RE, "")
    .replace(/⟦(?:tool|investigation|approach|note):[^⟧]*$/, "");

/** Markers still 'running' after an interrupt or crash would spin forever. */
export const settleRunningMarkers = (msg: string): string =>
  msg.replace(TOOL_RE, (full, json: string) => {
    try {
      const t = JSON.parse(json) as ToolEvent;
      if (t.status !== "running") return full;
      return encodeToolMarker({ ...t, status: "interrupted", summary: "Interrupted" });
    } catch {
      return full;
    }
  });

export const parseSegments = (msg: string): Segment[] => {
  const segs: Segment[] = [];
  const toolAt = new Map<number, number>();
  let last = 0;

  const pushText = (text: string) => {
    const trimmed = stripToolCallProse(text).trim();
    if (trimmed) segs.push({ kind: "text", key: `t${segs.length}`, text: trimmed });
  };

  // One pass over both marker kinds, in the order they appear.
  const markerRe = /⟦(tool|investigation|approach|note):(.*?)⟧\n?/g;
  for (const m of msg.matchAll(markerRe)) {
    pushText(msg.slice(last, m.index));
    last = (m.index ?? 0) + m[0].length;

    if (m[1] === "investigation") {
      try {
        const report = JSON.parse(m[2] as string) as InvestigationReport;
        segs.push({ kind: "investigation", key: `investigation${segs.length}`, report });
      } catch {
        // unparseable marker: drop it rather than print raw JSON
      }
      continue;
    }

    if (m[1] === "approach") {
      try {
        const payload = JSON.parse(m[2] as string) as { text?: string; elapsedMs?: number };
        if (payload.text) {
          segs.push({
            kind: "approach",
            key: `approach${segs.length}`,
            text: payload.text,
            elapsedMs: typeof payload.elapsedMs === "number" ? payload.elapsedMs : undefined,
          });
        }
      } catch {
        // unparseable marker: drop it rather than print raw JSON
      }
      continue;
    }

    if (m[1] === "note") {
      try {
        const payload = JSON.parse(m[2] as string) as {
          kind?: string;
          text?: string;
          elapsedMs?: number;
        };
        if (payload.text) {
          segs.push({
            kind: "note",
            key: `note${segs.length}`,
            noteKind: payload.kind ?? "note",
            text: payload.text,
            elapsedMs: typeof payload.elapsedMs === "number" ? payload.elapsedMs : undefined,
          });
        }
      } catch {
        // unparseable marker: drop it rather than print raw JSON
      }
      continue;
    }

    let tool: ToolEvent;
    try {
      tool = JSON.parse(m[2] as string);
    } catch {
      continue;
    }
    const seg: Segment = { kind: "tool", key: `tool${tool.id}`, tool };
    const at = toolAt.get(tool.id);
    if (at !== undefined)
      segs[at] = seg; // same id again = status update
    else {
      toolAt.set(tool.id, segs.length);
      segs.push(seg);
    }
  }

  // Hold back a marker that is still streaming in so raw JSON never flashes.
  let rest = msg.slice(last);
  const open = rest.indexOf(OPEN);
  if (open !== -1) rest = rest.slice(0, open);
  pushText(rest);
  return segs;
};
