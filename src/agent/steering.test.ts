import { describe, expect, test } from "bun:test";
import { SteeringQueue, steeringNotice } from "./steering";

describe("SteeringQueue", () => {
  test("drains corrections oldest first", () => {
    const q = new SteeringQueue();
    q.enqueue("use the other file");
    q.enqueue("and run the tests");
    expect(q.drain()).toEqual(["use the other file", "and run the tests"]);
    expect(q.drain()).toEqual([]);
  });

  test("ignores blank text and trims the rest", () => {
    const q = new SteeringQueue();
    q.enqueue("   ");
    q.enqueue("\n stop, wrong branch \n");
    expect(q.pending).toEqual(["stop, wrong branch"]);
    expect(q.size).toBe(1);
  });

  test("clear drops everything", () => {
    const q = new SteeringQueue();
    q.enqueue("a");
    q.clear();
    expect(q.size).toBe(0);
  });

  test("notice names the correction", () => {
    expect(steeringNotice("run typecheck")).toBe("- Steering: run typecheck\n");
  });
});
