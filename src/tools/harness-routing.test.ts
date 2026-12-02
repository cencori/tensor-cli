import { describe, expect, test } from "bun:test";
import { classifyConversational, hasConcreteAntecedent } from "./harness-core";

describe("approval after a plan runs the agent", () => {
  test("an approval phrase is vague, not chat", () => {
    for (const message of ["ok go", "go", "start", "okay proceed", "alright do it"]) {
      expect(classifyConversational(message)).toBe("vague");
    }
  });

  test("a prior plan counts as a concrete antecedent", () => {
    expect(
      hasConcreteAntecedent([
        {
          role: "assistant",
          content:
            "Plan:\n1. Read eval/src/bug-03-pagination/src/pagination.js.\n2. Write the fix.\n3. Run the test.",
        },
      ]),
    ).toBe(true);
  });

  test("a numbered next-step list counts even without the word Plan", () => {
    expect(
      hasConcreteAntecedent([
        { role: "assistant", content: "1. Patch the parser.\n2. Add a regression test." },
      ]),
    ).toBe(true);
  });

  test("ordinary chat has no concrete antecedent", () => {
    expect(hasConcreteAntecedent([{ role: "assistant", content: "Sure, happy to help." }])).toBe(
      false,
    );
  });
});
