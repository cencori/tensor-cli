// Decodes the ⟦tool:{json}⟧, ⟦investigation:{json}⟧, ⟦approach:{json}⟧ and
// ⟦note:{json}⟧ markers the orchestrator embeds in its delta stream (see toolMarkers.ts).
//
// The delimiters are U+27E6 / U+27E7 (mathematical white square brackets), NOT ASCII "[[" "]]".
const TOOL_OPEN = "⟦tool:";
const INVESTIGATION_OPEN = "⟦investigation:";
const APPROACH_OPEN = "⟦approach:";
const NOTE_OPEN = "⟦note:";
const OPENS = [TOOL_OPEN, INVESTIGATION_OPEN, APPROACH_OPEN, NOTE_OPEN] as const;
const CLOSE = "⟧";

export type TextPiece = { type: "text"; text: string };
export type ToolPiece = {
  type: "tool";
  id?: number;
  name: string;
  arg?: string;
  status: string; // running | ok | failed | refused | skipped
  summary?: string;
};
export type Piece = TextPiece | ToolPiece;

/** Earliest position of any supported marker open, or -1. */
const markerStart = (s: string): { at: number; open: string } => {
  let at = -1;
  let open = "";
  for (const candidate of OPENS) {
    const found = s.indexOf(candidate);
    if (found !== -1 && (at === -1 || found < at)) {
      at = found;
      open = candidate;
    }
  }
  return { at, open };
};

/** Length of the longest suffix of `s` that is a proper prefix of any marker open (split across chunks). */
const partialOpen = (s: string): number => {
  const longest = Math.max(...OPENS.map((o) => o.length));
  for (let n = Math.min(longest - 1, s.length); n > 0; n--) {
    if (OPENS.some((open) => s.endsWith(open.slice(0, n)))) return n;
  }
  return 0;
};

/**
 * Stateful, so a marker split across two deltas still decodes.
 * push() returns everything that is complete; flush() returns whatever text is left at the end.
 */
export const createMarkerDecoder = () => {
  let buf = "";

  const push = (chunk: string): Piece[] => {
    buf += chunk;
    const out: Piece[] = [];
    for (;;) {
      const { at: start, open } = markerStart(buf);
      if (start === -1) {
        const hold = partialOpen(buf);
        const text = buf.slice(0, buf.length - hold);
        if (text) out.push({ type: "text", text });
        buf = buf.slice(buf.length - hold);
        return out;
      }
      if (start > 0) out.push({ type: "text", text: buf.slice(0, start) });
      const end = buf.indexOf(CLOSE, start + open.length);
      if (end === -1) {
        buf = buf.slice(start); // marker still arriving
        return out;
      }
      if (open === TOOL_OPEN) {
        try {
          const body: unknown = JSON.parse(buf.slice(start + TOOL_OPEN.length, end));
          if (body && typeof body === "object")
            out.push({ ...(body as object), type: "tool" } as ToolPiece);
        } catch {
          /* unparseable marker: drop it rather than print garbage */
        }
      }
      // Investigation, approach and note markers are transcript-only; the
      // answer has the brief / final conclusion already.
      buf = buf.slice(end + CLOSE.length);
    }
  };

  const flush = (): Piece[] => {
    const rest = buf;
    buf = "";
    if (!rest || OPENS.some((open) => rest.startsWith(open))) return []; // a truncated marker is noise, not text
    return [{ type: "text", text: rest }];
  };

  return { push, flush };
};

/** Text with every marker removed (used for the final answer, which can fall back to a marker-laden buffer). */
export const stripMarkers = (s: string): string => {
  const d = createMarkerDecoder();
  return [...d.push(s), ...d.flush()]
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("")
    .trim();
};

const clip = (s: string, n: number): string => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** One readable line per settled tool call. "running" renders nothing; the settled line replaces it. */
export const renderTool = (t: ToolPiece): string => {
  const call = `${t.name}(${clip(t.arg ?? "", 100)})`;
  const first = (t.summary ?? "").split("\n")[0] ?? "";
  if (t.status === "running") return "";
  if (t.status === "ok") return `✔ ${call}${first ? ` → ${clip(first, 120)}` : ""}\n`;
  if (t.status === "failed") return `✖ ${call} → ${clip(first || "failed", 160)}\n`;
  return `⚠ ${call} → ${t.status}${first ? `: ${clip(first, 120)}` : ""}\n`;
};
