import { describe, expect, test } from "bun:test";
import { findUndoBoundary } from "./undo-boundary";

describe("findUndoBoundary", () => {
  test("returns -1 when the transcript has no user message", () => {
    expect(findUndoBoundary([])).toEqual({ index: -1, answered: false });
    expect(findUndoBoundary([{ type: "bot" }, { type: "notice" }])).toEqual({
      index: -1,
      answered: false,
    });
  });

  test("finds the last user message and sees its answer", () => {
    expect(
      findUndoBoundary([
        { type: "user" },
        { type: "bot" },
        { type: "user" },
        { type: "bot" },
        { type: "notice" },
      ]),
    ).toEqual({ index: 2, answered: true });
  });

  test("an error message counts as an answer", () => {
    expect(findUndoBoundary([{ type: "user" }, { type: "error" }])).toEqual({
      index: 0,
      answered: true,
    });
  });

  test("a queued prompt with no answer is removable without touching files", () => {
    expect(findUndoBoundary([{ type: "bot" }, { type: "user" }])).toEqual({
      index: 1,
      answered: false,
    });
  });

  test("a notice after a queued prompt is not an answer", () => {
    expect(findUndoBoundary([{ type: "user" }, { type: "notice" }])).toEqual({
      index: 0,
      answered: false,
    });
  });

  test("stops at the newest user message even when older turns were answered", () => {
    expect(
      findUndoBoundary([{ type: "user" }, { type: "bot" }, { type: "user" }, { type: "notice" }]),
    ).toEqual({ index: 2, answered: false });
  });
});
