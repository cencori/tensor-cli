import type { Segment, ToolEvent } from "../../tools/toolMarkers";

/**
 * One render unit of a bot message.
 *
 * A run of two or more consecutive shell calls becomes a single `shell-group`
 * so a noisy turn shows `Ran 3 shell commands` instead of three rows. Every
 * other segment keeps its own renderer and its original index (the index is
 * what decides which text block is still streaming).
 */
export type RenderUnit =
  | { kind: "segment"; seg: Segment; index: number }
  | { kind: "shell-group"; key: string; tools: ToolEvent[] };

/** Minimum run length worth collapsing; one command is already one row. */
export const MIN_SHELL_GROUP = 2;

export const groupShellRuns = (segments: Segment[]): RenderUnit[] => {
  const units: RenderUnit[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;

    if (seg.kind === "tool" && seg.tool.name === "shell") {
      const tools: ToolEvent[] = [seg.tool];
      let j = i + 1;
      while (j < segments.length) {
        const next = segments[j];
        if (next?.kind !== "tool" || next.tool.name !== "shell") break;
        tools.push(next.tool);
        j++;
      }
      if (tools.length >= MIN_SHELL_GROUP) {
        units.push({ kind: "shell-group", key: `shells${i}`, tools });
        i = j - 1;
        continue;
      }
    }

    units.push({ kind: "segment", seg, index: i });
  }

  return units;
};
