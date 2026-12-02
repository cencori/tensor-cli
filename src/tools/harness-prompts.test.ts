import { describe, expect, test } from "bun:test";
import { buildTextToolPrompt } from "../agent/loop";
import { nativeToolDefinitions } from "../agent/native/tool-schemas";
import { estimateTextTokens } from "./harness-core";
import {
  buildInvestigationPrompt,
  buildNativeToolPrompt,
  buildNextStepPrompt,
} from "./harness-prompts";
import { recommendTools } from "./tool-recommend";

/**
 * The decision prompt is resent on every step. These budgets catch the slow
 * growth that made it ~16.4k tokens before the compaction: a single added
 * policy paragraph should be a deliberate trade, not an accident.
 */
describe("decision prompt budget", () => {
  test("stays compact enough to resend on every step", () => {
    expect(estimateTextTokens(buildNextStepPrompt("", "", { gitDetail: false }))).toBeLessThan(
      3_300,
    );
    expect(estimateTextTokens(buildNextStepPrompt("", "", { gitDetail: true }))).toBeLessThan(
      3_900,
    );
  });

  test("the recon prompt stays much smaller than the execution prompt", () => {
    const recon = estimateTextTokens(buildInvestigationPrompt("", ""));
    expect(recon).toBeLessThan(600);
    expect(recon).toBeLessThan(
      estimateTextTokens(buildNextStepPrompt("", "", { gitDetail: false })),
    );
  });

  test("stays valid JSON and keeps the safety-critical rules", () => {
    const prompt = buildNextStepPrompt("", "", { gitDetail: true });
    const spec = JSON.parse(prompt.slice(prompt.indexOf("{"))) as {
      outputSchema: { tool: unknown[] };
      gitPolicy: { identityRules: { neverWrite: string } };
      commandTiers: { BLOCKED: string; rule: string };
      workflow: { loopLimit: string };
    };

    expect(spec.outputSchema.tool).toContain("edit");
    expect(spec.outputSchema.tool).toContain("invoke_agent");
    expect(spec.gitPolicy.identityRules.neverWrite).toContain("NEVER");
    expect(spec.commandTiers.BLOCKED).toContain("Never emit");
    expect(spec.commandTiers.rule).toContain("requires_confirmation");
    expect(spec.workflow.loopLimit).toContain("3 failed fixes");
  });
});

describe("shell write boundary", () => {
  test("execution prompt allows shell writes but prefers write/edit", () => {
    const spec = JSON.parse(buildNextStepPrompt("", "", { gitDetail: false })) as {
      routing: { CHANGE: string };
      toolRules: string[];
    };
    expect(spec.routing.CHANGE).toContain("shell may also write/edit");
    expect(spec.routing.CHANGE).toContain("write mode:append");
    expect(spec.toolRules.join(" ")).toContain("may read, write, edit or delete files");
    expect(spec.toolRules.join(" ")).toContain("rm/rmdir/unlink");
  });

  test("recon prompt keeps shell read-only and points at write/edit after recon", () => {
    const spec = JSON.parse(buildInvestigationPrompt("", "")) as {
      toolRules: string[];
      phase: string;
    };
    expect(spec.toolRules.join(" ")).toContain("read-only inspection only during recon");
    expect(spec.toolRules.join(" ")).toContain("cannot write or edit a file here");
    expect(spec.toolRules.join(" ")).toContain("echo and all bash edit commands are disabled");
    expect(spec.toolRules.join(" ")).toContain("write/edit");
    expect(spec.phase).toContain("use echo");
    expect(spec.phase).toContain("write/edit");
  });
});

describe("deterministic tool recommendation", () => {
  test("the prompt leads with the computed shortlist", () => {
    const recommendation = recommendTools("rename parseConfig to loadConfig");
    const spec = JSON.parse(buildNextStepPrompt("", "", { gitDetail: false, recommendation })) as {
      recommendedTools?: {
        first: string;
        likely: string[];
        avoid: string[];
        because: string;
      };
      description: string;
    };

    expect(spec.recommendedTools?.first).toBe("lsp");
    expect(spec.recommendedTools?.likely).toContain("lsp");
    expect(spec.recommendedTools?.because).toContain("language-server");
    expect(spec.description).toContain("recommendedTools.first");
  });

  test("no recommendation leaves the block out", () => {
    const spec = JSON.parse(buildNextStepPrompt("", "", { gitDetail: false })) as {
      recommendedTools?: unknown;
    };
    expect(spec.recommendedTools).toBeUndefined();
  });

  test("task families ride in the prompt as an ordered sequence", () => {
    const spec = JSON.parse(
      buildNextStepPrompt("", "", {
        gitDetail: false,
        taskTools: ["edit", "write", "shell", "bg"],
      }),
    ) as {
      taskTools?: { sequence: string[] };
      description: string;
      finalReminder: string;
    };

    expect(spec.taskTools?.sequence).toEqual(["edit", "write", "shell", "bg"]);
    expect(spec.description).toContain("taskTools.sequence");
    expect(spec.finalReminder).toContain("taskTools.sequence");
  });

  test("an empty task-family list leaves the block out", () => {
    const spec = JSON.parse(buildNextStepPrompt("", "", { gitDetail: false, taskTools: [] })) as {
      taskTools?: unknown;
      finalReminder: string;
    };
    expect(spec.taskTools).toBeUndefined();
    expect(spec.finalReminder).not.toContain("taskTools.sequence");
  });
});

describe("MCP priority", () => {
  const inventory = "figma · 1 tools · get_design_context(nodeId?:string) — Read the frame";

  test("connected tools are listed and preferred over builtins", () => {
    const prompt = buildNextStepPrompt("", "", { gitDetail: false, mcpInventory: inventory });
    const spec = JSON.parse(prompt) as {
      context: { mcpServers?: string };
      mcpPolicy: { priority: string; fallback: string };
      criticalRules: string[];
    };

    expect(spec.context.mcpServers).toContain("get_design_context");
    expect(spec.mcpPolicy.priority).toContain("MCP BEFORE BUILTINS");
    expect(spec.mcpPolicy.priority).toContain("ui");
    expect(spec.mcpPolicy.fallback).toContain("builtin");
    expect(spec.criticalRules.join(" ")).toContain("MCP comes before builtins");
  });

  test("no inventory keeps the prompt free of MCP policy", () => {
    const spec = JSON.parse(buildNextStepPrompt("", "", { gitDetail: false })) as {
      context: { mcpServers?: string };
      mcpPolicy?: unknown;
    };
    expect(spec.mcpPolicy).toBeUndefined();
    expect(spec.context.mcpServers).toBeUndefined();
  });
});

describe("LSP-first guidance", () => {
  const tools = nativeToolDefinitions({ planMode: false, hasAgents: false, allowWebSearch: true });

  test("the native prompt leads file work with lsp", () => {
    const prompt = buildNativeToolPrompt();
    expect(prompt).toContain("Working with files — LSP first");
    expect(prompt).toContain("lsp references");
    expect(prompt).toContain("lsp rename");
    expect(prompt).toContain("lsp diagnostics");
  });

  test("the text protocol prompt carries the same lsp guidance", () => {
    const prompt = buildTextToolPrompt(tools);
    expect(prompt).toContain("Working with files — LSP first");
    expect(prompt).toContain("lsp diagnostics");
    expect(prompt).toContain("lsp references");
  });

  test("the JSON routing prefers lsp for symbol work", () => {
    const spec = JSON.parse(buildNextStepPrompt("", "", { gitDetail: false })) as {
      routing: { FIND: string; READ: string; CHANGE: string };
      criticalRules: string[];
    };
    expect(spec.routing.FIND).toContain("lsp");
    expect(spec.routing.READ).toContain("lsp");
    expect(spec.routing.CHANGE).toContain("lsp rename");
    expect(spec.criticalRules.join(" ")).toContain("lsp");
  });
});

describe("Plan mode LSP grounding", () => {
  const tools = nativeToolDefinitions({ planMode: true, hasAgents: false, allowWebSearch: true });

  test("native prompt includes plan-mode LSP research guidance", () => {
    const prompt = buildNativeToolPrompt({ planMode: true });
    expect(prompt).toContain("Plan mode (active)");
    expect(prompt).toContain("lsp symbols");
    expect(prompt).toContain("lsp definition/references");
    expect(prompt).toContain("lsp hover");
    expect(prompt).toContain("lsp diagnostics");
    expect(prompt).toContain("Ground every plan step in evidence");
    expect(prompt).toContain("Do not mutate the workspace");
  });

  test("text protocol prompt includes plan-mode LSP research guidance", () => {
    const prompt = buildTextToolPrompt(tools, true);
    expect(prompt).toContain("Plan mode (active)");
    expect(prompt).toContain("lsp symbols");
    expect(prompt).toContain("lsp diagnostics");
    expect(prompt).toContain("Ground every plan step in evidence");
  });

  test("JSON prompt includes planMode block and LSP-grounded plan instruction", () => {
    const spec = JSON.parse(buildNextStepPrompt("", "", { gitDetail: false, planMode: true })) as {
      planMode?: { active: boolean; lspFirst: string; evidence: string; output: string };
      turnState: { plan: string };
      criticalRules: string[];
    };
    expect(spec.planMode?.active).toBe(true);
    expect(spec.planMode?.lspFirst).toContain("lsp symbols");
    expect(spec.planMode?.evidence).toContain("lsp");
    expect(spec.turnState.plan).toContain("LSP evidence");
    expect(spec.criticalRules.join(" ")).toContain("Plan mode is active");
    expect(spec.criticalRules.join(" ")).toContain(
      "lsp symbols/definition/references/implementation/typeDefinition/hover/workspaceSymbol/diagnostics",
    );
  });

  test("planMode block is absent when plan mode is off", () => {
    const spec = JSON.parse(buildNextStepPrompt("", "", { gitDetail: false, planMode: false })) as {
      planMode?: unknown;
    };
    expect(spec.planMode).toBeUndefined();
  });
});
