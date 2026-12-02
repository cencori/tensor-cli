import { describe, expect, test } from "bun:test";
import { intentMismatch, normalizeIntent } from "./tool-routing";

describe("operation intent", () => {
  test("normalizes case and whitespace", () => {
    expect(normalizeIntent(" change ")).toBe("CHANGE");
    expect(normalizeIntent("RUN")).toBe("RUN");
    expect(normalizeIntent("delete")).toBeNull();
    expect(normalizeIntent(undefined)).toBeNull();
  });

  test("accepts CHANGE through shell and file tools", () => {
    for (const tool of ["edit", "write", "append", "shell"]) {
      expect(intentMismatch("CHANGE", tool)).toBeNull();
    }
  });

  test("rejects CHANGE through an unrelated tool", () => {
    const message = intentMismatch("CHANGE", "grep");
    expect(message).toContain("CHANGE must use edit or write");
    expect(message).toContain("Nothing ran");
  });

  test("rejects RUN through a file tool", () => {
    expect(intentMismatch("RUN", "edit")).toContain("RUN must use shell or bg");
  });

  test("accepts RUN through shell and the bg group", () => {
    for (const tool of ["shell", "bg", "bg_start", "bg_logs", "bg_list", "bg_kill"]) {
      expect(intentMismatch("RUN", tool)).toBeNull();
    }
  });

  test("find/read/ask are not over-enforced, and finishing is never a mismatch", () => {
    expect(intentMismatch("FIND", "read")).toBeNull();
    expect(intentMismatch("READ", "grep")).toBeNull();
    expect(intentMismatch("ASK", "edit")).toBeNull();
    expect(intentMismatch("CHANGE", null)).toBeNull();
    expect(intentMismatch(null, "shell")).toBeNull();
  });
});
