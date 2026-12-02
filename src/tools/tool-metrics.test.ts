import { beforeEach, describe, expect, test } from "bun:test";
import {
  formatToolCallMetrics,
  recordToolMetric,
  resetToolMetrics,
  toolCallMetrics,
  toolCallTotal,
} from "./tool-metrics";

describe("tool-call metrics", () => {
  beforeEach(() => {
    resetToolMetrics();
  });

  test("counts calls and computes each tool's share", () => {
    recordToolMetric("read");
    recordToolMetric("read");
    recordToolMetric("bg_start");
    recordToolMetric("design_compare");

    expect(toolCallTotal()).toBe(4);
    const metrics = toolCallMetrics();
    expect(metrics[0]).toEqual({ tool: "read", calls: 2, share: 0.5 });
    expect(metrics.map((m) => m.tool)).toEqual(["read", "bg_start", "design_compare"]);
  });

  test("ignores blank names", () => {
    recordToolMetric("");
    expect(toolCallTotal()).toBe(0);
    expect(formatToolCallMetrics()).toBe("tool metrics: no calls recorded");
  });

  test("formats a table with counts and percentages", () => {
    recordToolMetric("write");
    recordToolMetric("write");
    recordToolMetric("ui");
    const text = formatToolCallMetrics();
    expect(text).toContain("tool metrics (3 calls)");
    expect(text).toContain("write");
    expect(text).toContain("66.7%");
    expect(text).toContain("33.3%");
  });

  test("reset clears the counters", () => {
    recordToolMetric("shell");
    resetToolMetrics();
    expect(toolCallMetrics()).toEqual([]);
    expect(toolCallTotal()).toBe(0);
  });
});
