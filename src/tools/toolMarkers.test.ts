import { describe, expect, test } from "bun:test";
import { stripMarkers } from "./marker-decode";
import {
  encodeApproachMarker,
  encodeInvestigationMarker,
  encodeNoteMarker,
  type InvestigationReport,
  parseSegments,
  stripToolMarkers,
} from "./toolMarkers";

const report: InvestigationReport = {
  objective: "add a guard to the request handler",
  requirements: ["reject invalid input"],
  decisions: ["keep the existing handler shape"],
  nextMove: "Edit src/foo.ts to add the guard",
  files: [{ path: "src/foo.ts", summary: "the request handler" }],
  steps: ["edit the handler", "run the tests"],
  risks: ["the caller may rely on the old shape"],
  done: ["Read src/foo.ts"],
  active: "Edit src/foo.ts to add the guard",
  blocked: ["the caller contract is undocumented"],
};

describe("investigation marker", () => {
  test("parses into an investigation segment between text", () => {
    const segments = parseSegments(`Investigating...\n${encodeInvestigationMarker(report)}done`);
    expect(segments.map((s) => s.kind)).toEqual(["text", "investigation", "text"]);
    const investigation = segments.find((s) => s.kind === "investigation");
    expect(investigation?.kind === "investigation" && investigation.report).toEqual(report);
  });

  test("is removed from text sent back to the model", () => {
    expect(stripToolMarkers(`before\n${encodeInvestigationMarker(report)}\nafter`)).toBe(
      "before\n\nafter",
    );
  });

  test("is dropped by the headless decoder", () => {
    const stripped = stripMarkers(`before\n${encodeInvestigationMarker(report)}\nafter`);
    expect(stripped).toContain("before");
    expect(stripped).toContain("after");
    expect(stripped).not.toContain("investigation");
  });

  test("holds back a marker that is still streaming", () => {
    const full = encodeInvestigationMarker(report);
    const segments = parseSegments(`before\n${full.slice(0, 20)}`);
    expect(segments.some((s) => s.kind === "investigation")).toBe(false);
    expect(segments.map((s) => s.kind)).toEqual(["text"]);
  });
});

describe("approach marker", () => {
  const conclusion =
    "[Completion gate] The turn cannot end yet.\n\nThis is the same failure as before.";

  test("parses into an approach segment between text", () => {
    const segments = parseSegments(`Working...\n${encodeApproachMarker(conclusion)}`);
    expect(segments.map((s) => s.kind)).toEqual(["text", "approach"]);
    const approach = segments.find((s) => s.kind === "approach");
    expect(approach?.kind === "approach" && approach.text).toBe(conclusion);
  });

  test("is removed from text sent back to the model", () => {
    expect(stripToolMarkers(`before\n${encodeApproachMarker(conclusion)}\nafter`)).toBe(
      "before\n\nafter",
    );
  });

  test("is dropped by the headless decoder", () => {
    const stripped = stripMarkers(`before\n${encodeApproachMarker(conclusion)}\nafter`);
    expect(stripped).toContain("before");
    expect(stripped).toContain("after");
    expect(stripped).not.toContain("approach");
  });
});

describe("note marker", () => {
  const reason = "You claimed to read src/a.ts, but the session ledger has not seen it.";

  test("parses into a note segment with its kind", () => {
    const segments = parseSegments(`Working...\n${encodeNoteMarker("read-claim", reason)}`);
    expect(segments.map((s) => s.kind)).toEqual(["text", "note"]);
    const note = segments.find((s) => s.kind === "note");
    expect(note?.kind === "note" && note.noteKind).toBe("read-claim");
    expect(note?.kind === "note" && note.text).toBe(reason);
  });

  test("keeps each note in order", () => {
    const segments = parseSegments(
      `${encodeNoteMarker("read-claim", "first")}${encodeNoteMarker("continuation", "second")}`,
    );
    expect(segments.map((s) => s.kind === "note" && s.noteKind)).toEqual([
      "read-claim",
      "continuation",
    ]);
  });

  test("is removed from text sent back to the model", () => {
    expect(stripToolMarkers(`before\n${encodeNoteMarker("continuation", reason)}\nafter`)).toBe(
      "before\n\nafter",
    );
  });

  test("is dropped by the headless decoder", () => {
    const stripped = stripMarkers(`before\n${encodeNoteMarker("read-claim", reason)}\nafter`);
    expect(stripped).toContain("before");
    expect(stripped).toContain("after");
    expect(stripped).not.toContain("read-claim");
  });
});
