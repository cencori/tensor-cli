import { describe, expect, test } from "bun:test";
import { modeChangeNote, modeReminder } from "./mode";

describe("mode awareness", () => {
  test("plan mode says tools are read-only", () => {
    const note = modeReminder(true);
    expect(note).toContain("CURRENT MODE: PLAN");
    expect(note).toContain("Only read-only tools");
    expect(note).toContain("disabled");
  });

  test("build mode says full access without restating the task", () => {
    const note = modeReminder(false);
    expect(note).toContain("CURRENT MODE: BUILD");
    expect(note).toContain("full tool access");
    expect(note).toContain("without asking the user to restate it");
  });

  test("a mode change tells the model to act on the new mode", () => {
    expect(modeChangeNote(true)).toContain("MODE CHANGED TO PLAN");
    expect(modeChangeNote(true)).toContain("Do not claim any change was made");

    expect(modeChangeNote(false)).toContain("MODE CHANGED TO BUILD");
    expect(modeChangeNote(false)).toContain("Continue the task immediately");
  });
});
