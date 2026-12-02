import { describe, expect, test } from "bun:test";
import { buildNextStepPrompt } from "./harness-prompts";

const parsed = (toolRouting: boolean) =>
  JSON.parse(
    buildNextStepPrompt("src/a.ts", "pointer", {
      gitDetail: false,
      toolRouting,
    }),
  ) as Record<string, unknown>;

describe("tool routing flag", () => {
  test("routing is on by default", () => {
    const out = parsed(true);
    expect(out.routing).toBeDefined();
    expect(Object.keys(out.outputSchema as Record<string, unknown>)).toContain("intent");
  });

  test("off removes the routing block and the intent field", () => {
    const out = parsed(false);
    expect(out.routing).toBeUndefined();
    expect(Object.keys(out.outputSchema as Record<string, unknown>)).not.toContain("intent");
    expect(JSON.stringify(out)).not.toContain("Never use shell to write files");
  });
});
