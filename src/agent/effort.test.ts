import { describe, expect, test } from "bun:test";
import {
  DEFAULT_EFFORT,
  describeEffort,
  EFFORT_LEVELS,
  effortHelp,
  effortLabel,
  parseEffort,
} from "./effort";

describe("effort setting", () => {
  test("defaults to medium", () => {
    expect(DEFAULT_EFFORT).toBe("medium");
    expect(EFFORT_LEVELS).toEqual(["low", "medium", "high", "max", "ultra"]);
  });

  test("parses every level, case-insensitively and trimmed", () => {
    expect(parseEffort("low")).toBe("low");
    expect(parseEffort("MEDIUM")).toBe("medium");
    expect(parseEffort("  high ")).toBe("high");
    expect(parseEffort("MAX")).toBe("max");
    expect(parseEffort("Ultra")).toBe("ultra");
  });

  test("rejects anything else instead of falling back silently", () => {
    for (const value of ["", "minimal", "xhigh", "medium2", "highest", "maximum"]) {
      expect(parseEffort(value)).toBeNull();
    }
  });

  test("labels and describes each level", () => {
    expect(effortLabel("high")).toBe("high");
    expect(describeEffort("low")).toContain("lower provider reasoning effort");
    expect(describeEffort("medium")).toContain("default provider reasoning effort");
    expect(describeEffort("high")).toContain("higher provider reasoning effort");
    expect(describeEffort("max")).toContain("maximum provider reasoning effort");
    expect(describeEffort("ultra")).toContain("maximum provider reasoning effort");
  });

  test("help names the current level and the accepted values", () => {
    const help = effortHelp("low");
    expect(help).toContain("Current effort: low");
    expect(help).toContain("/effort low | medium | high | max | ultra");
  });
});
