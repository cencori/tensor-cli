// Message component
import { RGBA, SyntaxStyle } from "@opentui/core";
import { memo, useMemo, useState } from "react";
import type { ThemeTokens } from "../../../theme";
import { THINKING_WORDS, toPastTense, toPastTenseText } from "../../constants/thinkingWord";
import { useMinimalist } from "../../providers/MinimalistProvider";
import { useThemePicker } from "../../providers/ThemePickerProvider";
import { orchestrator } from "../../tools/harness-orchestrator";
import { type InvestigationReport, parseSegments, type ToolEvent } from "../../tools/toolMarkers";
import { describe, InlineDiff } from "../DiffView";
import type { Attachment } from "../InputBar";
import { useSessions } from "../../providers/SessionProvider";
import { formatDuration } from "../utils";
import { groupShellRuns } from "./shell-groups";

function normalizeAssistantText(text: string): string {
  const t = (text ?? "").trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return text;
  try {
    const obj = JSON.parse(t);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return text;
    const msg = typeof (obj as any).message === "string" ? (obj as any).message.trim() : "";
    const note = typeof (obj as any).note === "string" ? (obj as any).note.trim() : "";
    // Only unwrap simple status envelopes; leave normal JSON/code alone.
    if (msg && ("ok" in (obj as any) || "note" in (obj as any) || "status" in (obj as any))) {
      return note && note !== msg ? `${msg}\n\n_${note}_` : msg;
    }
  } catch {}
  return text;
}

export type MessageType = {
  msg: string;
  type?: "user" | "error" | "bot" | "notice" | null;
  model?: string;
  id: number;
  attachments?: Attachment[];
  /** Isolated handoff bubble message - visible in transcript, excluded from normal model context. */
  handoffBubbleId?: string;
  handoffBubbleSource?: string;
  /** Internal placeholder to keep session transcript state populated; never rendered. */
  hidden?: boolean;
  /** Visible in transcript but excluded from model context (e.g. compacted history). */
  excludeFromContext?: boolean;
  /** Clickable sub-agent transcript card (fanout disabled / transcript mode). */
  subagentSessionId?: string;
  subagentLabel?: string;
  subagentState?: "running" | "completed" | "failed" | "stopped";
};

/** Reports start collapsed; clicking the block toggles the full text. */
const REPORT_PREVIEW_LINES = 14;

const clipReport = (text: string, maxLines: number): { preview: string; hidden: number } => {
  const lines = text.trim().split("\n");
  if (lines.length <= maxLines) return { preview: text.trim(), hidden: 0 };
  return { preview: lines.slice(0, maxLines).join("\n"), hidden: lines.length - maxLines };
};

/** Every checkpoint section is always present, even when it has no entries. */
const listOrNone = (items?: string[], empty = "None recorded."): string[] =>
  items && items.length > 0 ? items.map((item) => `- ${item}`) : [`- ${empty}`];

const investigationMarkdown = (report: InvestigationReport): string => {
  const lines: string[] = ["**Investigation**"];
  lines.push("", "**Objective**", report.objective?.trim() || "Not recorded.");
  lines.push("", "**Requirements**", ...listOrNone(report.requirements));
  lines.push("", "**Decisions**", ...listOrNone(report.decisions));
  lines.push("", "**Work State**");
  lines.push("", "**Completed**", ...listOrNone(report.done));
  lines.push("", "**Active**", report.active?.trim() || "Nothing active.");
  lines.push("", "**Blocked**", ...listOrNone(report.blocked, "None."));
  lines.push("", "**Next Move**", report.nextMove?.trim() || "Not recorded.");
  lines.push(
    "",
    `**Relevant Files (${report.files.length})**`,
    ...(report.files.length > 0
      ? report.files.map((f) => `- \`${f.path}\` — ${f.summary}`)
      : ["- None identified."]),
  );
  if (report.steps.length > 0) {
    lines.push("", "**Plan**", ...report.steps.map((s, i) => `${i + 1}. ${s}`));
  }
  if (report.risks.length > 0) {
    lines.push("", "**Risks**", ...report.risks.map((r) => `- ${r}`));
  }
  return lines.join("\n");
};

const safeHex = (hex?: string, fallback = "#ffffff") => {
  try {
    return RGBA.fromHex(hex || fallback);
  } catch {
    return RGBA.fromHex(fallback);
  }
};
const DISPLAY: Record<string, string> = {
  read: "Read",
  edit: "Update",
  append: "Update",
  write: "Write",
  shell: "Bash",
  web_search: "WebSearch",
  semantic_search: "Search",
  lsp: "LSP",
  lsp_install: "LSP install",
  bg: "Background",
  ui: "UI",
  bg_start: "Start",
  bg_list: "Processes",
  bg_logs: "Logs",
  bg_kill: "Stop",
  browser: "Browser",
  figma: "Figma",
  design_compare: "Compare",
  mcp: "MCP",
  ask_user_question: "Ask",
};

const ToolCall = ({ tool }: { tool: ToolEvent }) => {
  const { currentTheme: t } = useThemePicker();

  const files = useMemo(() => {
    const diffs = orchestrator.getToolDiff(tool.id);
    if (!diffs || diffs.length === 0) return [];
    // git paths are repo-root-relative; the arg may be cwd-relative. Keep every
    // diff for the call so a shell command that touched several files shows all
    // of them, not just the first match.
    const matched = diffs.filter((f) => f.path.endsWith(tool.arg) || tool.arg.endsWith(f.path));
    return matched.length > 0 ? [...matched, ...diffs.filter((f) => !matched.includes(f))] : diffs;
  }, [tool.id, tool.status, tool.arg]);

  const bad = tool.status === "failed" || tool.status === "refused";
  const dot = tool.status === "ok" ? "#4ade80" : bad ? t.accentRed : t.inkFaint;
  const summary =
    files.length > 1
      ? `${files.length} files changed`
      : files.length === 1 && files[0]
        ? describe(files[0])
        : tool.summary;
  const name = DISPLAY[tool.name] ?? tool.name;

  return (
    <box flexDirection="column" paddingX={2} paddingTop={1}>
      <box flexDirection="row" gap={1}>
        <text fg={dot}>●</text>
        <text fg={t.inkStrong}>{`${name}(${tool.arg})`}</text>
      </box>
      {summary ? (
        <box flexDirection="row" gap={1} paddingLeft={2}>
          <text fg={t.inkFaint}>⎿</text>
          <text fg={bad ? t.accentRed : t.inkMuted}>{summary}</text>
        </box>
      ) : null}
      {files.map((file) => (
        <box key={file.path} flexDirection="column">
          {files.length > 1 ? <text fg={t.inkFaint}>{file.path}</text> : null}
          <InlineDiff file={file} />
        </box>
      ))}
    </box>
  );
};

/**
 * Consecutive shell calls collapse to one countable row. Clicking lists the
 * commands (with their summaries and diffs) and clicking again hides them.
 */
const ShellCommands = ({ tools }: { tools: ToolEvent[] }) => {
  const { currentTheme: t } = useThemePicker();
  const [expanded, setExpanded] = useState(false);
  const failed = tools.some((tool) => tool.status === "failed" || tool.status === "refused");
  const dot = failed ? t.accentRed : "#4ade80";
  const changed = useMemo(() => {
    const paths = new Set<string>();
    for (const tool of tools) {
      for (const file of orchestrator.getToolDiff(tool.id) ?? []) paths.add(file.path);
    }
    return paths.size;
  }, [tools]);
  const toggle = () => setExpanded((value) => !value);

  return (
    <box flexDirection="column" width="100%">
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithMouseEvents: OpenTUI renderables expose terminal mouse events, not DOM roles. */}
      <box flexDirection="row" gap={1} paddingX={2} paddingTop={1} onMouseUp={toggle}>
        <text fg={dot}>●</text>
        <text fg={t.inkStrong}>{`Ran ${tools.length} shell commands`}</text>
        <text fg={t.inkFaint}>{expanded ? "▾" : "▸"}</text>
        <text fg={t.inkFaint}>{expanded ? "click to hide" : "click to show"}</text>
      </box>
      {!expanded && changed > 0 ? (
        <box flexDirection="row" gap={1} paddingLeft={4}>
          <text fg={t.inkFaint}>⎿</text>
          <text fg={t.inkMuted}>
            {changed === 1 ? "1 file changed" : `${changed} files changed`}
          </text>
        </box>
      ) : null}
      {expanded ? tools.map((tool) => <ToolCall key={tool.id} tool={tool} />) : null}
    </box>
  );
};

const buildSyntaxStyle = (t: ThemeTokens) =>
  SyntaxStyle.fromStyles({
    default: { fg: safeHex(t.ink) },
    "markup.heading": { fg: safeHex(t.inkStrong), bold: true },
    "markup.list": { fg: safeHex(t.inkMuted) },
    "markup.quote": { fg: safeHex(t.inkMuted), italic: true },
    "markup.raw": { fg: safeHex(t.codeInk) },
    "markup.raw.block": { fg: safeHex(t.codeInk) },
    "markup.strong": { fg: safeHex(t.inkStrong), bold: true },
    "markup.italic": { italic: true },
    "markup.strikethrough": { fg: safeHex(t.inkFaint) },
    "markup.link": { fg: safeHex(t.accentBlue) },
    "markup.link.label": { fg: safeHex(t.accentBlue) },
    "markup.link.url": { fg: safeHex(t.inkMuted) },
  });

/**
 * Shared report surface for sub-agent notices and the investigation brief.
 * Collapsed by default; a click on the block (or the hint) toggles the full text.
 */
const CollapsibleReport = ({
  content,
  backgroundColor,
}: {
  content: string;
  backgroundColor: string;
}) => {
  const { currentTheme: t } = useThemePicker();
  const syntaxStyle = useMemo(() => buildSyntaxStyle(t), [t]);
  const [expanded, setExpanded] = useState(false);
  const { preview, hidden } = useMemo(() => clipReport(content, REPORT_PREVIEW_LINES), [content]);
  const toggle = () => setExpanded((value) => !value);

  return (
    <box
      flexDirection="column"
      width="100%"
      backgroundColor={backgroundColor}
      paddingX={2}
      paddingTop={1}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithMouseEvents: OpenTUI renderables expose terminal mouse events, not DOM roles. */}
      <box flexDirection="row" gap={2} width="100%" onMouseUp={toggle}>
        <text fg={t.inkFaint}>◆</text>
        <box flexGrow={1}>
          <markdown
            content={expanded ? content.trim() : preview}
            syntaxStyle={syntaxStyle}
            conceal
            flexGrow={1}
            streaming={false}
          />
        </box>
      </box>
      {hidden > 0 && (
        // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithMouseEvents: OpenTUI renderables expose terminal mouse events, not DOM roles.
        <box flexDirection="row" gap={1} paddingLeft={3} onMouseUp={toggle}>
          <text fg={t.inkFaint}>{expanded ? "▾" : "▸"}</text>
          <text fg={t.inkFaint}>
            {expanded ? "click to collapse" : `${hidden} more lines — click to expand`}
          </text>
        </box>
      )}
    </box>
  );
};

/**
 * A quiet harness aside — a "change approach" verdict, a read-claim correction,
 * a continuation — collapsed behind one of the same words the computing line
 * uses. Clicking reveals the full reasoning.
 */
const thinkingWord = (text: string): string => {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
  return THINKING_WORDS[Math.abs(hash) % THINKING_WORDS.length] ?? "Simmering";
};

/** Expanded labels for the non-approach note kinds. */
const NOTE_LABELS: Record<string, string> = {
  "read-claim": "on a read claim",
  continuation: "on more work",
};

const ThinkingNote = ({
  text,
  label,
  elapsedMs,
}: {
  text: string;
  label: string;
  elapsedMs?: number;
}) => {
  const { currentTheme: t } = useThemePicker();
  const syntaxStyle = useMemo(() => buildSyntaxStyle(t), [t]);
  const [expanded, setExpanded] = useState(false);
  // A note describes something that already happened, so it reads "Conjured",
  // not "Conjuring", with how long the turn took beside it.
  const word = useMemo(() => toPastTense(thinkingWord(text)), [text]);
  const pastText = useMemo(() => toPastTenseText(text), [text]);
  const elapsed = typeof elapsedMs === "number" && elapsedMs > 0 ? formatDuration(elapsedMs) : "";
  const toggle = () => setExpanded((value) => !value);

  return (
    <box flexDirection="column" width="100%" paddingX={2} paddingTop={1}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithMouseEvents: OpenTUI renderables expose terminal mouse events, not DOM roles. */}
      <box flexDirection="row" gap={1} onMouseUp={toggle}>
        <text fg={t.inkFaint}>{expanded ? "▾" : "▸"}</text>
        <text fg={t.inkMuted}>{expanded ? `${word} ${label}` : word}</text>
        {elapsed ? (
          <>
            <text fg={t.inkFaint}>·</text>
            <text fg={t.inkFaint}>{elapsed}</text>
          </>
        ) : null}
      </box>
      {expanded && (
        <box paddingLeft={3} paddingTop={1}>
          <markdown
            content={pastText.trim()}
            syntaxStyle={syntaxStyle}
            conceal
            flexGrow={1}
            streaming={false}
          />
        </box>
      )}
    </box>
  );
};

const ApproachNote = ({ text, elapsedMs }: { text: string; elapsedMs?: number }) => (
  <ThinkingNote text={text} label="on a new approach" elapsedMs={elapsedMs} />
);

const NoteAside = ({
  kind,
  text,
  elapsedMs,
}: {
  kind: string;
  text: string;
  elapsedMs?: number;
}) => (
  <ThinkingNote
    text={text}
    label={NOTE_LABELS[kind] ?? "on a harness note"}
    elapsedMs={elapsedMs}
  />
);

const Index = ({ msg, type, attachments, hidden, subagentSessionId, subagentLabel, subagentState }: MessageType) => {
  if (hidden) return null;
  const { currentTheme: t } = useThemePicker();
  const { isMinimalist } = useMinimalist();
  const { openChildSession } = useSessions();
  const syntaxStyle = useMemo(() => buildSyntaxStyle(t), [t]);
  // Minimalist mode lets the terminal paint behind the transcript; the palette is still slate.
  const canvas = isMinimalist ? "transparent" : t.canvas;
  const surface = isMinimalist ? "transparent" : t.surface;
  const surfaceRaised = isMinimalist ? "transparent" : t.surfaceRaised;

  const segments = useMemo(() => (type === "bot" ? parseSegments(msg) : []), [msg, type]);
  // Runs of two or more shell calls render as one collapsible row.
  const units = useMemo(() => groupShellRuns(segments), [segments]);

  if (subagentSessionId) {
    const state = subagentState ?? "running";
    const color = state === "completed" ? t.accentGreen : state === "failed" ? t.accentRed : state === "running" ? t.accentBlue : t.inkFaint;
    const glyph = state === "completed" ? "✓" : state === "failed" ? "!" : state === "running" ? "●" : "•";
    return (
      <box width="100%" marginBottom={1}>
        <box
          backgroundColor={surface}
          paddingX={2}
          paddingY={1}
          border
          borderColor={t.line}
          onMouseDown={() => { void openChildSession(subagentSessionId); }}
        >
          <text fg={t.inkMuted}><strong>Sub-agent</strong> <span fg={color}>{glyph}</span> <span fg={t.ink}>{subagentLabel ?? "sub-agent"}</span></text>
          <text fg={t.inkFaint}>{msg || "Click to open sub-agent chat"}</text>
          <text fg={t.inkFaint}><em>Click to open this sub-agent session</em></text>
        </box>
      </box>
    );
  }

  // A sub-agent's finished report, pushed by the host pump (not part of the model's answer).
  // Collapsed by default so a long report stays a quiet aside; click to expand.
  if (type === "notice") {
    return <CollapsibleReport content={msg} backgroundColor={surface} />;
  }

  if (type === "bot") {
    const lastTextIdx = segments.map((s) => s.kind).lastIndexOf("text");
    // Only the latest approach change matters; earlier ones are superseded.
    const lastApproachIdx = segments.map((s) => s.kind).lastIndexOf("approach");
    return (
      <box flexDirection="column" width="100%" backgroundColor={canvas}>
        {units.map((unit) => {
          if (unit.kind === "shell-group") {
            return <ShellCommands key={unit.key} tools={unit.tools} />;
          }
          const seg = unit.seg;
          const i = unit.index;
          return seg.kind === "tool" ? (
            <ToolCall key={seg.key} tool={seg.tool} />
          ) : seg.kind === "investigation" ? (
            <CollapsibleReport
              key={seg.key}
              content={investigationMarkdown(seg.report)}
              backgroundColor={surface}
            />
          ) : seg.kind === "approach" ? (
            i === lastApproachIdx ? (
              <ApproachNote key={seg.key} text={seg.text} elapsedMs={seg.elapsedMs} />
            ) : null
          ) : seg.kind === "note" ? (
            <NoteAside
              key={seg.key}
              kind={seg.noteKind}
              text={seg.text}
              elapsedMs={seg.elapsedMs}
            />
          ) : (
            <box key={seg.key} flexDirection="row" gap={2} paddingX={2} paddingTop={1} width="100%">
              <text fg={t.ink}>●</text>
              <box flexGrow={1}>
                <markdown
                  content={normalizeAssistantText(seg.text)}
                  syntaxStyle={syntaxStyle}
                  conceal
                  flexGrow={1}
                  streaming={i === lastTextIdx}
                />
              </box>
            </box>
          );
        })}
      </box>
    );
  }
  return (
    <box width="100%">
      <box
        flexDirection="row"
        gap={2}
        paddingY={type === "user" || type === "error" ? 0 : 1}
        paddingX={2}
        marginTop={1}
        width="100%"
        backgroundColor={type === "user" ? surfaceRaised : type === "error" ? surface : canvas}
      >
        {(type === "user" || type === "error") && (
          <text fg={type === "user" ? t.inkMuted : t.accentRed}>❯</text>
        )}
        <text flexGrow={1} fg={type === "error" ? t.accentRed : t.ink}>
          {msg}
        </text>
      </box>
      {(attachments?.length ?? 0) > 0 && (
        <box flexDirection="row" paddingX={2}>
          <text>{"╷\n└─"}</text>
          {attachments?.map((a) => (
            <box key={a.id} flexDirection="row" border borderColor={t.line}>
              <text fg={t.ink}>
                {a.kind === "image" ? "🖼 " : a.kind === "pdf" ? "📄 " : "📎 "}
                {a.name}
              </text>
            </box>
          ))}
        </box>
      )}
    </box>
  );
};

export default memo(Index);
