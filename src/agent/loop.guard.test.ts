import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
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

const makeHost = (dir: string, requests: ChatMessage[][], reply: string): LoopHost => ({
  localDir: dir,
  maxSteps: 50,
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
    return { content: reply };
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
});

const makeCtx = (): AgentCtx => ({
  taskDescription: "Read missing.txt and fix it.",
  modelId: "test/model",
  result: "",
  escalate: false,
  priorMessages: [],
  contextMessages: [],
  isPlanMode: false,
  completedActions: [],
  userTask: "Read missing.txt and fix it.",
  gitDetail: false,
  plan: [],
  touchedFiles: [],
  contextBudgetChars: 1_000_000,
});

const makeState = (): ToolLoopState => ({
  executedReads: new Set(),
  writeCountByFile: new Map(),
  searchBudget: new SearchBudget(),
  heavyMeta: new WeakMap(),
  mutationCount: 0,
  bgSatisfied: new Set(),
});

describe("tool loop guard", () => {
  test("stops a turn that repeats the same failing read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tensor-loop-guard-"));
    try {
      const requests: ChatMessage[][] = [];
      const host = makeHost(dir, requests, '{"tool":"read","args":{"path":"missing.txt"}}');
      const ctx = makeCtx();
      const state = makeState();

      const out: string[] = [];
      for await (const chunk of runToolLoop(host, ctx, state, "test/model", false, false)) {
        out.push(chunk.delta);
      }

      // The first two attempts execute; the rest are skipped locally and the
      // turn stops after five consecutive unsuccessful calls.
      expect(requests.length).toBe(5);
      expect(out.join("")).toContain("failure loop");
      expect(out.join("")).toContain("consecutive tool failures");
      expect(ctx.contextMessages.some((m) => m.content.includes("already failed"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
