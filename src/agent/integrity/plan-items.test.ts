import { describe, expect, test } from "bun:test";
import { isReadOnlyPlanItem, isReportOnlyPlanItem, unfinishedPlanItems } from "./plan-items";

describe("plan items", () => {
  test("prose plan steps count as unfinished until a completed action covers them", () => {
    const plan = ["edit src/a.ts", "run bun test", "- [x] already done", "write docs/DONE"];

    // Nothing done yet: every prose step is open.
    expect(unfinishedPlanItems(plan)).toEqual(["edit src/a.ts", "run bun test"]);

    // Completed actions that cover the work remove it from the open set.
    expect(unfinishedPlanItems(plan, ["Edited src/a.ts", "Ran: bun test"])).toEqual([]);
  });

  test("a plan item is still open when the completed action does not match", () => {
    expect(unfinishedPlanItems(["run bun test"], ["Edited src/a.ts"])).toEqual(["run bun test"]);
  });

  test("report-only plan steps are satisfied by the final answer", () => {
    const plan = [
      "Report the result to the user",
      "Summarize the change for the user",
      "Tell the user how to run it",
      "edit src/a.ts",
    ];
    expect(unfinishedPlanItems(plan)).toEqual(["edit src/a.ts"]);
    expect(isReportOnlyPlanItem("Report the result to the user")).toBe(true);
    expect(isReportOnlyPlanItem("Explain how to edit src/a.ts")).toBe(false);
  });

  test("only inspection steps are safe to auto-run in plan mode", () => {
    for (const item of [
      "Review the existing files under src/providers/",
      "Summarize each provider file's purpose based on its implementation",
      "Verify that all providers are covered",
      "Inspect the config and list the routes",
    ]) {
      expect(isReadOnlyPlanItem(item)).toBe(true);
    }

    for (const item of [
      "Edit src/a.ts to add the guard",
      "Run bun test",
      "Create the new provider",
      "Fix the failing parser",
    ]) {
      expect(isReadOnlyPlanItem(item)).toBe(false);
    }
  });
});
