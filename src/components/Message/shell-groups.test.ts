import { describe, expect, test } from "bun:test";
import type { Segment, ToolEvent } from "../../tools/toolMarkers";
import { groupShellRuns, type RenderUnit } from "./shell-groups";

let nextId = 1;
const tool = (name: string): Segment => {
  const event: ToolEvent = { id: nextId++, name, arg: `${name} arg`, status: "ok" };
  return { kind: "tool", key: `tool${event.id}`, tool: event };
};
const text = (value: string): Segment => ({ kind: "text", key: `text-${value}`, text: value });

const kinds = (units: RenderUnit[]): string[] =>
  units.map((u) => (u.kind === "shell-group" ? `shells(${u.tools.length})` : u.seg.kind));

describe("groupShellRuns", () => {
  test("groups consecutive shell calls into one unit", () => {
    const units = groupShellRuns([tool("shell"), tool("shell"), tool("shell")]);
    expect(kinds(units)).toEqual(["shells(3)"]);
    if (units[0]?.kind !== "shell-group") throw new Error("expected a group");
    expect(units[0].tools.map((t) => t.arg)).toEqual(["shell arg", "shell arg", "shell arg"]);
  });

  test("leaves a single shell call as its own row", () => {
    expect(kinds(groupShellRuns([tool("shell")]))).toEqual(["tool"]);
  });

  test("does not group across a different tool", () => {
    const units = groupShellRuns([tool("shell"), tool("read"), tool("shell")]);
    expect(kinds(units)).toEqual(["tool", "tool", "tool"]);
  });

  test("does not group across prose", () => {
    const units = groupShellRuns([tool("shell"), text("done"), tool("shell")]);
    expect(kinds(units)).toEqual(["tool", "text", "tool"]);
  });

  test("keeps original segment indices for streaming text", () => {
    const units = groupShellRuns([text("before"), tool("shell"), tool("shell"), text("after")]);
    expect(kinds(units)).toEqual(["text", "shells(2)", "text"]);
    const last = units.at(-1);
    expect(last?.kind === "segment" ? last.index : -1).toBe(3);
  });

  test("groups non-adjacent runs separately", () => {
    const units = groupShellRuns([
      tool("shell"),
      tool("shell"),
      text("between"),
      tool("shell"),
      tool("shell"),
    ]);
    expect(kinds(units)).toEqual(["shells(2)", "text", "shells(2)"]);
  });
});
