import { describe, expect, test } from "bun:test";
import { sidebarLayout } from "./sidebar";

describe("sidebarLayout", () => {
  test("hidden when no children", () => {
    expect(sidebarLayout(120, false, true)).toBe("hidden");
  });
  test("collapses at narrow widths", () => {
    expect(sidebarLayout(100, true, true)).toBe("collapsed");
  });
  test("collapses when toggled closed", () => {
    expect(sidebarLayout(140, true, false)).toBe("collapsed");
  });
  test("open when wide and enabled", () => {
    expect(sidebarLayout(140, true, true)).toBe("open");
  });
});
