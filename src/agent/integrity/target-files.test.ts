import { describe, expect, test } from "bun:test";
import { findTargetFiles } from "./target-files";

describe("findTargetFiles", () => {
  test("finds file names and relative paths in the user message", () => {
    expect(findTargetFiles("Remove the console.log line from hello.ts.")).toEqual(["hello.ts"]);
    expect(findTargetFiles("Fix the bug in `src/agent/loop.ts` and update README.md")).toEqual([
      "src/agent/loop.ts",
      "README.md",
    ]);
  });

  test("de-duplicates the same path written twice", () => {
    expect(findTargetFiles("hello.ts is broken; open hello.ts and fix it.")).toEqual(["hello.ts"]);
  });

  test("ignores URLs and ordinary prose", () => {
    expect(findTargetFiles("See https://example.com/hello.ts for details.")).toEqual([]);
    expect(findTargetFiles("Make the app faster.")).toEqual([]);
  });
});
