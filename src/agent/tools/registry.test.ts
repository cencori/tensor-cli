import { describe, expect, test } from "bun:test";
import {
  isMutatingTool,
  isToolAllowedInPlanMode,
  isToolBlockedWhileQuestionsPending,
  requiresTargetFile,
  requiresWrittenPlan,
  toolPolicy,
} from "./registry";

describe("tool policy", () => {
  test("mutating tools match the canonical set", () => {
    for (const tool of ["write", "edit", "append"]) {
      expect(isMutatingTool(tool)).toBe(true);
    }
    for (const tool of [
      "read",
      "grep",
      "glob",
      "lsp",
      "shell",
      "web_search",
      "bg_list",
      "ask_user_question",
    ]) {
      expect(isMutatingTool(tool)).toBe(false);
    }
  });

  test("plan mode only permits read-only tools", () => {
    for (const tool of [
      "read",
      "grep",
      "glob",
      "lsp",
      "web_search",
      "bg_list",
      "bg_logs",
      "ask_user_question",
    ]) {
      expect(isToolAllowedInPlanMode(tool)).toBe(true);
    }
    for (const tool of ["write", "edit", "append", "shell", "bg_start", "bg_kill"]) {
      expect(isToolAllowedInPlanMode(tool)).toBe(false);
    }
  });

  test("mutations and shell are held while questions are pending", () => {
    for (const tool of ["write", "edit", "append", "shell", "bg_start"]) {
      expect(isToolBlockedWhileQuestionsPending(tool)).toBe(true);
    }
    for (const tool of [
      "read",
      "grep",
      "glob",
      "lsp",
      "web_search",
      "bg_list",
      "ask_user_question",
    ]) {
      expect(isToolBlockedWhileQuestionsPending(tool)).toBe(false);
    }
  });

  test("folded bg/ui fallbacks are conservative before an action is normalised", () => {
    // A malformed bg action is denied in plan mode; ui stays read-only and is
    // held while questions are pending.
    expect(isToolAllowedInPlanMode("bg")).toBe(false);
    expect(isToolAllowedInPlanMode("ui")).toBe(true);
    expect(isToolBlockedWhileQuestionsPending("bg")).toBe(true);
    expect(isToolBlockedWhileQuestionsPending("ui")).toBe(true);
    expect(requiresTargetFile("bg")).toBe(false);
    expect(requiresTargetFile("ui")).toBe(false);
  });

  test("a written plan is required before mutations", () => {
    for (const tool of ["write", "edit", "append", "bg_start"]) {
      expect(requiresWrittenPlan(tool)).toBe(true);
    }
    expect(requiresWrittenPlan("read")).toBe(false);
    expect(requiresWrittenPlan("shell")).toBe(false);
  });

  test("target-file requirements match the file tools", () => {
    expect(requiresTargetFile("read")).toBe(true);
    expect(requiresTargetFile("write")).toBe(true);
    expect(requiresTargetFile("lsp")).toBe(true);
    expect(requiresTargetFile("grep")).toBe(false);
    expect(requiresTargetFile("glob")).toBe(false);
    expect(requiresTargetFile("shell")).toBe(false);
    expect(requiresTargetFile("web_search")).toBe(false);
  });

  test("unknown tools have no policy", () => {
    expect(toolPolicy("does_not_exist")).toBeUndefined();
    expect(isMutatingTool("does_not_exist")).toBe(false);
    expect(isToolAllowedInPlanMode("does_not_exist")).toBe(false);
  });
});
