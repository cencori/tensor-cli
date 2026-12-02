import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADHOC_PERSONA,
  buildSubAgentPrompt,
  detectInvokeIntent,
  ensureSubAgentReport,
  formatFinished,
  formatReportForUser,
  invokeRulesMessage,
  isSubAgentAccessFailure,
  parseInvokeDecision,
  prepareSubAgentRun,
  SUBAGENT_REPORT_MARKER,
  SUBAGENT_REPORT_TEMPLATE,
  type SubAgentRun,
} from "./harness-invoke";
import { SUBAGENT_MAX_STEPS, SUBAGENT_RESULT_CHARS } from "./harness-subagents";

const makeRun = (overrides: Partial<SubAgentRun> = {}): SubAgentRun => ({
  id: "a1",
  procId: "p1",
  agent: "reviewer",
  startedAt: Date.now() - 5_000,
  finishedAt: Date.now(),
  status: "done",
  report: "",
  background: true,
  delivered: false,
  shown: false,
  ...overrides,
});

describe("buildSubAgentPrompt", () => {
  test("makes the final report compulsory and includes the template", () => {
    const prompt = buildSubAgentPrompt({
      name: "reviewer",
      persona: "Review code carefully.",
      userTask: "Review the change.",
      assignment: "Focus on auth.",
    });

    expect(prompt).toContain("FINAL REPORT IS COMPULSORY");
    expect(prompt).toContain(SUBAGENT_REPORT_TEMPLATE);
    expect(prompt).toContain("===== YOUR PERSONA");
    expect(prompt).toContain("===== HANDOFF BRIEF (YOUR ASSIGNMENT) =====");
  });

  test("still starts with the guard's expected prefix", () => {
    const prompt = buildSubAgentPrompt({
      name: "reviewer",
      persona: "P",
      userTask: "U",
      assignment: null,
    });
    expect(prompt.startsWith('You are the sub-agent "')).toBe(true);
  });

  test("carries the parent plan into the child instead of the transcript", () => {
    const prompt = buildSubAgentPrompt({
      name: "reviewer",
      persona: "P",
      userTask: "U",
      assignment: "A",
      parentPlan: ["read src/a.ts", "   ", "edit src/a.ts"],
    });

    expect(prompt).toContain("===== PARENT PLAN =====");
    expect(prompt).toContain("1. read src/a.ts\n2. edit src/a.ts");
    expect(prompt).toContain("do not repeat steps it has completed");
    // The plan sits before the assignment so the child reads it as context.
    expect(prompt.indexOf("===== PARENT PLAN =====")).toBeLessThan(
      prompt.indexOf("===== HANDOFF BRIEF (YOUR ASSIGNMENT) ====="),
    );
  });

  test("omits the parent plan section when the parent has none", () => {
    const prompt = buildSubAgentPrompt({
      name: "reviewer",
      persona: "P",
      userTask: "U",
      assignment: "A",
      parentPlan: [],
    });
    expect(prompt).not.toContain("===== PARENT PLAN =====");
  });
});

describe("parseInvokeDecision", () => {
  test("keeps a plan supplied as an array or a numbered block", () => {
    expect(
      parseInvokeDecision({ tool: "invoke_agent", agent: "a", plan: ["one", " two "] })?.plan,
    ).toEqual(["one", "two"]);
    expect(
      parseInvokeDecision({ tool: "invoke_agent", agent: "a", plan: "1. one\n2. two" })?.plan,
    ).toEqual(["one", "two"]);
  });

  test("returns a null plan when the model supplies none", () => {
    expect(parseInvokeDecision({ tool: "invoke_agent", agent: "a" })?.plan).toBeNull();
  });
});

describe("isSubAgentAccessFailure", () => {
  test("treats auth, paywall and unknown-model errors as fallback-worthy", () => {
    expect(isSubAgentAccessFailure("401 Unauthorized: invalid api key")).toBe(true);
    expect(isSubAgentAccessFailure("Payment required — plan limit reached")).toBe(true);
    expect(isSubAgentAccessFailure("404 model not found")).toBe(true);
    expect(isSubAgentAccessFailure("Unknown model: gemini-9")).toBe(true);
    expect(isSubAgentAccessFailure("TypeError: cannot read properties of undefined")).toBe(false);
  });
});

describe("ensureSubAgentReport", () => {
  test("keeps a structured report and drops leading chatter", () => {
    const raw = `progress line\n${SUBAGENT_REPORT_MARKER}\nSummary: all good\nFindings:\n- one`;
    expect(ensureSubAgentReport(makeRun(), raw)).toBe(
      `${SUBAGENT_REPORT_MARKER}\nSummary: all good\nFindings:\n- one`,
    );
  });

  test("synthesizes a report when a done run produced no output", () => {
    const report = ensureSubAgentReport(makeRun(), "(no output yet)");
    expect(report).toContain(SUBAGENT_REPORT_MARKER);
    expect(report).toContain("reviewer finished.");
    expect(report).toContain("No findings were reported.");
  });

  test("synthesizes a report for a failed run", () => {
    const report = ensureSubAgentReport(
      makeRun({ status: "failed" }),
      "Exited with code 1\npartial output",
    );
    expect(report).toContain("failed before completing the assignment");
    expect(report).toContain("partial output");
  });

  test("synthesizes a report for a killed run with no output", () => {
    const report = ensureSubAgentReport(makeRun({ status: "killed" }), "");
    expect(report).toContain("was stopped before completing the assignment");
    expect(report).toContain("No findings were reported.");
  });

  test("wraps unstructured output so it is still a report", () => {
    const report = ensureSubAgentReport(makeRun(), "I looked at the code and found a bug.");
    expect(report).toContain(SUBAGENT_REPORT_MARKER);
    expect(report).toContain("I looked at the code and found a bug.");
    expect(report).toContain("did not use the requested report format");
  });

  test("does not accept a bare heading as a report", () => {
    const report = ensureSubAgentReport(makeRun(), `${SUBAGENT_REPORT_MARKER}\n`);
    expect(report).toContain("No findings were reported.");
    expect(report).not.toBe(SUBAGENT_REPORT_MARKER);
  });
});

describe("report formatting", () => {
  test("formatFinished never emits an empty body", () => {
    const text = formatFinished(makeRun({ report: "" }));
    expect(text).toContain('Sub-agent "reviewer"');
    expect(text).toContain(SUBAGENT_REPORT_MARKER);
    expect(text).toContain("No findings were reported.");
  });

  test("formatReportForUser never emits an empty body", () => {
    const text = formatReportForUser(makeRun({ status: "failed", report: "" }));
    expect(text).toContain("failed after");
    expect(text).toContain(SUBAGENT_REPORT_MARKER);
  });

  test("caps a verbose report before it reaches the parent", () => {
    const text = formatFinished(makeRun({ report: "x".repeat(SUBAGENT_RESULT_CHARS + 500) }));
    expect(text.length).toBeLessThan(SUBAGENT_RESULT_CHARS + 400);
    expect(text).toContain("report truncated");
  });
});

describe("detectInvokeIntent", () => {
  const agents = [{ name: "reviewer", file: "agents/reviewer.md", summary: "" }];

  test("stays quiet for an ordinary coding task", () => {
    expect(detectInvokeIntent("Fix the failing login test", agents)).toBeNull();
  });

  test("honours an explicit @name", () => {
    expect(detectInvokeIntent("Ask @reviewer to look at auth", agents)).toEqual({
      strong: true,
      names: ["reviewer"],
    });
  });

  test("honours a named agent next to an invoke verb", () => {
    expect(detectInvokeIntent("invoke reviewer on the auth diff", agents)).toEqual({
      strong: true,
      names: ["reviewer"],
    });
  });

  test("honours a generic sub-agent request without a name", () => {
    expect(detectInvokeIntent("use a sub-agent to review this change", agents)).toEqual({
      strong: true,
      names: [],
    });
    expect(detectInvokeIntent("delegate this task", agents)).toEqual({
      strong: true,
      names: [],
    });
  });

  test("does not treat a mention of the module as delegation", () => {
    expect(detectInvokeIntent("what does the reviewer module do", agents)).toBeNull();
  });

  test("recognises ad-hoc delegation by model with no saved agents", () => {
    expect(detectInvokeIntent("spawn a gemini sub-agent to write tests", [])).toEqual({
      strong: true,
      names: [],
    });
    expect(detectInvokeIntent("have deepseek review this module", [])).toEqual({
      strong: true,
      names: [],
    });
    expect(detectInvokeIntent("use glm for the refactor", [])).toEqual({
      strong: true,
      names: [],
    });
  });

  test("does not treat a plain model mention as delegation", () => {
    expect(detectInvokeIntent("which model is cheaper, gemini or claude?", [])).toBeNull();
  });
});

describe("invokeRulesMessage", () => {
  test("tells the parent that a report is always produced", () => {
    const message = invokeRulesMessage([
      { name: "reviewer", file: "agents/reviewer.md", summary: "" },
    ]);
    expect(message.content).toContain("always produced");
    expect(message.content).toContain("reviewer");
    expect(message.content).toContain("plan is passed down");
    expect(message.content).toContain("child owns that task");
  });

  test("documents ad-hoc delegation when no saved agent exists", () => {
    const message = invokeRulesMessage([]);
    expect(message.content).toContain("ad-hoc");
    expect(message.content).toContain('omit "agent"');
    expect(message.content).toContain("No saved sub-agents");
  });
});

describe("prepareSubAgentRun", () => {
  test("spawns the child in the parent's plan/build mode and never widens approval", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "tensor-subagent-"));
    try {
      await mkdir(join(cwd, "agents"));
      await writeFile(join(cwd, "agents", "reviewer.md"), "Review code carefully.\n");

      const base = {
        cwd,
        agent: "reviewer",
        userTask: "Fix the failing test.",
        assignment: "Read the test first.",
        modelId: "test/model",
        noWeb: true,
        depth: 0,
      } as const;

      const plan = await prepareSubAgentRun({ ...base, plan: true, yes: false });
      expect(plan.ok).toBe(true);
      if (!plan.ok) return;
      expect(plan.cmd).toContain(" plan ");
      expect(plan.cmd).not.toContain("--yes");

      const build = await prepareSubAgentRun({ ...base, plan: false, yes: false });
      expect(build.ok).toBe(true);
      if (!build.ok) return;
      expect(build.cmd).toContain(" build ");
      expect(build.cmd).not.toContain("--yes");
      // The child must not inherit the headless 100-step default.
      expect(build.cmd).toContain(`--max-steps ${SUBAGENT_MAX_STEPS}`);

      const approved = await prepareSubAgentRun({ ...base, plan: false, yes: true });
      expect(approved.ok).toBe(true);
      if (!approved.ok) return;
      expect(approved.cmd).toContain(" build ");
      expect(approved.cmd).toContain("--yes");

      // Plan mode is stricter than --yes: the child must never gain approval
      // that the parent's read-only mode does not allow.
      const planApproved = await prepareSubAgentRun({ ...base, plan: true, yes: true });
      expect(planApproved.ok).toBe(true);
      if (!planApproved.ok) return;
      expect(planApproved.cmd).toContain(" plan ");
      expect(planApproved.cmd).not.toContain("--yes");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("spawns an ad-hoc sub-agent without an agents/*.md file", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "tensor-adhoc-"));
    try {
      const prepared = await prepareSubAgentRun({
        cwd,
        agent: "",
        name: "gemini",
        persona: ADHOC_PERSONA,
        userTask: "Write tests for the parser.",
        assignment: "Add tests to parser.test.ts.",
        modelId: "google/gemini-2.5-pro",
        plan: false,
        yes: false,
        noWeb: true,
        depth: 0,
      });
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) return;
      expect(prepared.name).toBe("gemini");
      // The generic persona is passed through, and no agent file is required.
      expect(prepared.cmd).toContain("general-purpose sub-agent");
      expect(prepared.cmd).toContain("google/gemini-2.5-pro");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
