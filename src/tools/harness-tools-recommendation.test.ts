import { describe, expect, test } from "bun:test";
import { recommendTools } from "./harness-tools-recommendation";

describe("rule-based tool recommendation", () => {
  test("maps the documented example sentences to tool families", () => {
    expect(recommendTools("edit this file hello.ts to have a comment")).toEqual(["edit", "write"]);
    expect(recommendTools("create a new file utils.ts")).toEqual(["write"]);
    expect(recommendTools("run the tests")).toEqual(["shell", "bg"]);
    expect(recommendTools("start the dev server")).toEqual(["bg", "shell"]);
    expect(recommendTools("what's the weather")).toEqual([]);
  });

  test("merges clauses in order without duplicates", () => {
    expect(recommendTools("edit hello.ts then run the tests")).toEqual([
      "edit",
      "write",
      "shell",
      "bg",
    ]);
    expect(recommendTools("run the tests then run the build")).toEqual(["shell", "bg"]);
    expect(recommendTools("edit hello.ts; run the tests")).toEqual([
      "edit",
      "write",
      "shell",
      "bg",
    ]);
  });

  test("is deterministic for case and whitespace", () => {
    const expected = recommendTools("edit hello.ts then run the tests");
    expect(recommendTools("  EDIT   hello.ts THEN run the tests ")).toEqual(expected);
    expect(recommendTools("edit hello.ts then run the tests")).toEqual(expected);
  });

  test("plan mode never recommends a mutating or process-starting tool", () => {
    expect(recommendTools("edit hello.ts then run the tests", { planMode: true })).toEqual([]);
    expect(
      recommendTools("append this to the end of the file src/a.ts", { planMode: true }),
    ).toEqual([]);
    expect(recommendTools("read src/a.ts", { planMode: true })).toEqual(["read"]);
  });

  test("a mutating family is filtered per tool, not per clause", () => {
    // The append rule lists append/edit/write; all three are blocked in plan
    // mode, while the read clause survives independently.
    expect(
      recommendTools("read src/a.ts then append this to the end of src/b.ts", {
        planMode: true,
      }),
    ).toEqual(["read"]);
  });
});
