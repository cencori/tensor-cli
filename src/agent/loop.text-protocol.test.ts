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

/**
 * A text-only backend (Cencori and the other non-native providers) must see a
 * plain chat transcript. Native `tool_calls` and `role: "tool"` messages are an
 * OpenAI/DeepSeek/Anthropic wire shape the text protocol never declared, and a
 * gateway model can answer them by repeating the call forever.
 */
describe("text-only tool protocol", () => {
  test("a read result is replayed as plain text, never as a native tool message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tensor-text-loop-"));
    try {
      await writeFile(join(dir, "note.txt"), "hello from cencori\n");

      const requests: ChatMessage[][] = [];
      const replies = [
        '{"tool":"read","args":{"path":"note.txt"}}',
        "The file contains: hello from cencori.",
      ];
      let replyIndex = 0;

      const host: LoopHost = {
        localDir: dir,
        maxSteps: 5,
        headless: false,
        autoApprove: true,
        noWeb: true,
        lastProviderError: null,
        isAnswered: true,
        subagents: {
          listAgents: async () => [],
          takeFinished: () => [],
          takePendingContext: () => [],
        } as unknown as LoopHost["subagents"],
        procs: {
          consumeExitNotices: () => [],
        } as unknown as LoopHost["procs"],
        memoryMessages: () => [],
        applyPendingIgnore: function* () {},
        drainConnectionNotices: function* () {},
        routedChat: async (_modelId, messages) => {
          requests.push(structuredClone(messages));
          return { content: replies[replyIndex++] ?? replies.at(-1) ?? "" };
        },
        markRepoMapDirty: () => {},
        captureSnapshot: () => null,
        recordMutationDiff: () => {},
        recordToolCall: (step, call) => ({
          id: step,
          at: Date.now(),
          step,
          tool: call.tool,
          targetFile: call.targetFile ?? null,
          cmd: call.cmd ?? null,
          status: "running",
        }),
        settleToolCall: () => {},
        emitTool: () => "",
        authorize: async () => POLICY_ALLOW,
        runAskTool: async function* () {
          yield { delta: "" };
          return { stop: false };
        },
        runInvokeTool: async function* () {
          yield { delta: "" };
          return { ok: true, stop: false };
        },
        runBgTool: async function* () {
          yield { delta: "" };
          return { ok: true, stop: false };
        },
        isPlanMode: () => false,
      };

      const ctx: AgentCtx = {
        taskDescription: "Read note.txt and tell me what it contains.",
        modelId: "test/model",
        result: "",
        escalate: false,
        priorMessages: [],
        contextMessages: [],
        isPlanMode: false,
        completedActions: [],
        userTask: "Read note.txt and tell me what it contains.",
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
      for await (const chunk of runToolLoop(host, ctx, state, "test/model", false, false)) {
        out.push(chunk.delta);
      }

      expect(requests).toHaveLength(2);
      const second = requests[1] ?? [];
      expect(second.some((m) => m.role === "tool")).toBe(false);
      expect(second.some((m) => (m.tool_calls?.length ?? 0) > 0)).toBe(false);
      expect(second.some((m) => m.content.includes("hello from cencori"))).toBe(true);
      expect(out.join("")).toContain("hello from cencori");
      expect(ctx.lastSynthesis).toContain("hello from cencori");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
