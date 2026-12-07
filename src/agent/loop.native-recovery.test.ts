import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "../server/Models";
import type { AgentCtx, ToolLoopState } from "../tools/harness-core";
import { SearchBudget } from "../tools/webUtils/fireCrawlWebSearch";
import { type LoopHost, runToolLoop } from "./loop";

const POLICY_ALLOW = {
  action: "allow",
  reason: "test",
  stop: false,
  requiresConfirmation: false,
  approvalNote: null,
  settleNote: null,
  userMessage: null,
  contextMessage: null,
} as const;

describe("native tool-call recovery", () => {
  test("recovers malformed tool markup from a native reply with no toolCalls", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tensor-native-recovery-"));
    try {
      await writeFile(join(dir, "note.txt"), "hello from native recovery\n");
      const requests: ChatMessage[][] = [];
      const replies = [
        { content: 'I will read it.\n{"name":"read","parameters":{"path":"note.txt"}}', toolCalls: [] as any[] },
        { content: "The file says hello from native recovery.", toolCalls: [] as any[] },
      ];
      let i = 0;
      const host: LoopHost = {
        localDir: dir,
        maxSteps: 5,
        headless: false,
        autoApprove: true,
        noWeb: true,
        lastProviderError: null,
        isAnswered: true,
        subagents: { listAgents: async () => [], takeFinished: () => [], takePendingContext: () => [] } as any,
        procs: { consumeExitNotices: () => [] } as any,
        memoryMessages: () => [],
        applyPendingIgnore: function* () {},
        drainConnectionNotices: function* () {},
        routedChat: async () => ({ content: "" }),
        routedChatWithTools: async (_modelId, messages) => {
          requests.push(structuredClone(messages));
          return (replies[i++] ?? replies.at(-1)!) as any;
        },
        markRepoMapDirty: () => {},
        captureSnapshot: () => null,
        recordMutationDiff: () => {},
        recordToolCall: (step, call) => ({ id: step, at: Date.now(), step, tool: call.tool, targetFile: call.targetFile ?? null, cmd: call.cmd ?? null, status: "running" }),
        settleToolCall: () => {},
        emitTool: () => "",
        authorize: async () => POLICY_ALLOW,
        runAskTool: async function* () { yield { delta: "" }; return { stop: false }; },
        runInvokeTool: async function* () { yield { delta: "" }; return { ok: true, stop: false }; },
        runBgTool: async function* () { yield { delta: "" }; return { ok: true, stop: false }; },
        isPlanMode: () => false,
      };

      const ctx: AgentCtx = {
        taskDescription: "Read note.txt",
        modelId: "test/model",
        result: "",
        escalate: false,
        priorMessages: [],
        contextMessages: [],
        isPlanMode: false,
        completedActions: [],
        userTask: "Read note.txt",
        gitDetail: false,
        plan: [],
        touchedFiles: [],
        contextBudgetChars: 1_000_000,
      };
      const state: ToolLoopState = {
        executedReads: new Set(),
        writeCountByFile: new Map(),
        searchBudget: new SearchBudget(),
        heavyMeta: new WeakMap(),
        mutationCount: 0,
        bgSatisfied: new Set(),
      };

      const out: string[] = [];
      for await (const chunk of runToolLoop(host, ctx, state, "test/model", false, true)) out.push(chunk.delta);
      const text = out.join("");
      expect(text).toContain("hello from native recovery");
      expect(text).not.toContain("<tool_call>");
      expect(text).not.toContain('"parameters"');
      // second request should include tool result from recovered execution
      const second = requests[1] ?? [];
      expect(second.some((m) => m.role === "tool" && String(m.content).includes("hello from native recovery"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
