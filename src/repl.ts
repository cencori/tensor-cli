/**
 * Text-mode interactive UI for terminals where OpenTUI cannot run.
 *
 * Native Termux/Android has no bionic `libopentui.so`, so the graphical TUI
 * cannot start there. This keeps Tensor usable: it drives the same orchestrator
 * and agent loop, streams the same marker-decoded output, and keeps a
 * multi-turn conversation. It is intentionally plain: no panes, no session
 * tabs, no mouse — just a prompt.
 *
 * It is selected by `tensor` only when OpenTUI is unavailable (or when
 * `TENSOR_TUI=repl`), so desktop behaviour is unchanged.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { finishBillingTurn, reserveBillingTurn } from "./auth/billing";
import { canUseTensorModels } from "./server/inference";
import type { ChatMessage } from "./server/Models";
import type { SubAgentRun } from "./tools/harness-invoke";
import { formatReportForUser } from "./tools/harness-invoke";
import { orchestrator } from "./tools/harness-orchestrator";
import { createMarkerDecoder, type Piece, renderTool } from "./tools/marker-decode";
import { noProviderMessage } from "./tools/provider-cli";
import { SUBAGENT_TIMEOUT_SEC } from "./tools/subagent-guard";
import { stripToolCallProse, stripToolMarkers } from "./tools/toolMarkers";

export type ReplOptions = {
  /** Model id from `-m` / `TENSOR_MODEL`; falls back to the saved TUI model. */
  model?: string;
  /** Start in plan mode instead of the saved/build mode. */
  plan?: boolean;
  /** Why the graphical TUI was not used (shown once, on Termux). */
  notice?: string;
};

type SavedModel = {
  id?: string;
  name?: string;
  provider?: string;
  providerLabel?: string;
  owned_by?: string;
  [key: string]: unknown;
};

type LineReader = {
  read(prompt: string): Promise<string | null>;
  close(): void;
  onInterrupt(fn: () => void): void;
};

const tensorDir = (env: NodeJS.ProcessEnv = process.env): string =>
  join(env.HOME?.trim() || homedir(), ".tensor");

const stateFile = (env: NodeJS.ProcessEnv = process.env): string =>
  join(tensorDir(env), env.ACTIVE_MODEL || "ACTIVE_AGENT.json");

const modeFile = (env: NodeJS.ProcessEnv = process.env): string =>
  join(tensorDir(env), "MODE.json");

function readJson<T>(path: string): T | null {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(path: string, value: unknown): void {
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  } catch {
    // Persistence is a convenience; a read-only home must not end the session.
  }
}

function savedModelId(): string | undefined {
  const saved = readJson<SavedModel>(stateFile());
  return typeof saved?.id === "string" && saved.id.trim() ? saved.id : undefined;
}

function saveModel(id: string): void {
  const current = readJson<SavedModel>(stateFile()) ?? {};
  writeJson(stateFile(), { ...current, object: "model", id });
}

function savedMode(): "build" | "plan" {
  return readJson<{ mode?: string }>(modeFile())?.mode === "plan" ? "plan" : "build";
}

function saveMode(mode: "build" | "plan"): void {
  writeJson(modeFile(), { mode });
}

/** Read one line; resolves to null on EOF/close. */
function lineReader(): LineReader {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY === true,
  });
  let closed = false;
  let interruptHandler: (() => void) | null = null;
  let pending: ((value: string | null) => void) | null = null;

  rl.on("close", () => {
    closed = true;
    pending?.(null);
    pending = null;
  });
  rl.on("SIGINT", () => {
    process.stdout.write("\n");
    interruptHandler?.();
  });

  return {
    read(prompt: string): Promise<string | null> {
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => {
        pending = resolve;
        rl.question(prompt, (answer) => {
          pending = null;
          resolve(answer);
        });
      });
    },
    close(): void {
      closed = true;
      rl.close();
    },
    onInterrupt(fn: () => void): void {
      interruptHandler = fn;
    },
  };
}

const HELP = `Commands:
  /help              show this help
  /model [id]        show or switch the model
  /plan              plan mode (read-only)
  /build             build mode (edits allowed)
  /yes               toggle auto-approval of side-effecting commands
  /clear             forget the conversation (keeps the model)
  /exit, /quit       leave

Ctrl+C stops the current turn; press it again at the prompt to exit.`;

export async function runRepl(options: ReplOptions = {}): Promise<number> {
  const resolvedModel = options.model ?? process.env.TENSOR_MODEL ?? savedModelId();
  if (!resolvedModel) {
    console.error(
      "tensor: no model selected. Run `tensor -m <model>` the first time, or pass -m with a command.",
    );
    return 2;
  }
  let model: string = resolvedModel;

  let plan = options.plan ?? savedMode() === "plan";
  let autoApprove = false;
  let turnActive = false;
  let idleInterrupts = 0;
  const history: ChatMessage[] = [];
  const interrupted = { current: false };

  // Interactive: `headless` stays false so ask_user_question reaches the user.
  // CONFIRM-tier calls pause on `approvalHandler` below.
  orchestrator.headless = false;
  orchestrator.autoApprove = false;
  orchestrator.noWeb = false;
  orchestrator.noMemory = false;

  if (options.notice) process.stdout.write(`\x1b[2m${options.notice}\x1b[0m\n`);
  process.stdout.write(
    "\x1b[2mTensor text mode — /help for commands, /exit to leave.\x1b[0m\n" +
      `\x1b[2mmodel: ${model} · mode: ${plan ? "plan" : "build"}\x1b[0m\n\n`,
  );

  const io = lineReader();
  const write = (text: string): void => {
    if (text) process.stdout.write(text);
  };

  io.onInterrupt(() => {
    if (turnActive) {
      interrupted.current = true;
      write("\n\x1b[2mstopping…\x1b[0m\n");
      return;
    }
    idleInterrupts += 1;
    if (idleInterrupts >= 2) {
      io.close();
      return;
    }
    write("\x1b[2m(no turn running — press Ctrl+C again to exit)\x1b[0m\n");
  });

  orchestrator.approvalHandler = async (request) => {
    const label = request.cmd?.trim() || request.targetFile?.trim() || request.tool;
    const answer = await io.read(`\n\x1b[33mAllow ${request.tool}: ${label}? [y/N]\x1b[0m › `);
    return /^y(es)?$/i.test((answer ?? "").trim());
  };

  void orchestrator.init(process.cwd()).catch((error: unknown) => {
    console.error("workspace init failed:", error);
  });

  const emit = (piece: Piece): void => {
    if (piece.type === "text") write(piece.text);
    else write(renderTool(piece));
  };

  async function collectAnswers(): Promise<boolean> {
    const pending = orchestrator.unansweredQuestions();
    if (pending.length === 0) return false;

    write("\n\x1b[33mThe agent needs an answer:\x1b[0m\n");
    for (const [index, question] of orchestrator.questions.entries()) {
      if ((question.answer ?? "").trim()) continue;
      write(`\n${index + 1}. ${question.question}\n`);
      question.options.forEach((option, optionIndex) => {
        write(`   ${optionIndex + 1}) ${option}\n`);
      });
      const answer = (await io.read("   answer › "))?.trim() ?? "";
      if (answer === "/skip") {
        orchestrator.ignoreQuestions();
        write("\x1b[2mQuestions dismissed.\x1b[0m\n\n");
        return false;
      }
      if (!answer) {
        write("\x1b[2mLeft unanswered.\x1b[0m\n\n");
        return false;
      }
      const choice = Number(answer);
      const picked =
        Number.isInteger(choice) && choice >= 1 && choice <= question.options.length
          ? question.options[choice - 1]
          : undefined;
      orchestrator.answerQuestion(index, picked ?? answer);
    }
    write("\n");
    return true;
  }

  async function runTurn(task: string): Promise<number> {
    interrupted.current = false;
    turnActive = true;

    try {
      const provider = await orchestrator.providerFor(model);
      if (!provider.hasKey && !(await canUseTensorModels())) {
        write(`\x1b[31m${noProviderMessage(model)}\x1b[0m\n\n`);
        turnActive = false;
        return 2;
      }
    } catch {
      // A catalogue/network hiccup is reported by the turn itself.
    }

    const prior = history.slice();
    history.push({ role: "user", content: task });

    const decoder = createMarkerDecoder();
    let answer = "";
    let billingKey: string | null = null;
    let code = 0;
    const stopReports = orchestrator.subagents.onReport((run: SubAgentRun) => {
      write(`\n${formatReportForUser(run)}\n`);
    });

    try {
      if (!(await orchestrator.providerFor(model)).hasKey) {
        const reservation = await reserveBillingTurn(model);
        if (!reservation.allowed) throw new Error(reservation.error);
        billingKey = reservation.key;
      }

      const stream = orchestrator.runAgent(task, model, prior, [], undefined, interrupted, plan);
      for await (const { delta } of stream) {
        for (const piece of decoder.push(delta)) emit(piece);
      }
      for (const piece of decoder.flush()) emit(piece);

      // Detached sub-agents can outlive the turn; wait for their reports.
      const deadline = Date.now() + SUBAGENT_TIMEOUT_SEC * 1_000;
      while (orchestrator.subagents.running().length > 0 && Date.now() < deadline) {
        await orchestrator.subagents.waitForAny(2_000, () => interrupted.current);
      }
      orchestrator.subagents.deliverNow();

      answer = orchestrator.lastAnswer.trim();
      if (answer) {
        // Keep the transcript clean for the next turn: markers and tool-call
        // prose are UI details, not conversation.
        const clean = stripToolCallProse(stripToolMarkers(answer)).trim();
        if (clean) history.push({ role: "assistant", content: clean });
      } else if (!interrupted.current) {
        code = 1;
      }
    } catch (error) {
      if (interrupted.current) {
        code = 130;
      } else {
        code = 1;
        write(`\n\x1b[31m${error instanceof Error ? error.message : String(error)}\x1b[0m\n`);
      }
    } finally {
      stopReports();
      if (billingKey) await finishBillingTurn(billingKey);
      turnActive = false;
    }

    const providerError = orchestrator.lastProviderError;
    if (providerError && !interrupted.current) {
      write(`\x1b[31m${providerError}\x1b[0m\n`);
      code ||= 1;
    }

    write(code === 130 ? "\x1b[2m(stopped)\x1b[0m\n\n" : "\n");
    return code;
  }

  let exitCode = 0;
  for (;;) {
    const input = await io.read("\x1b[36m›\x1b[0m ");
    if (input === null) break;
    const text = input.trim();
    if (!text) continue;

    if (text === "/exit" || text === "/quit") break;
    if (text === "/help") {
      write(`${HELP}\n\n`);
      continue;
    }
    if (text === "/clear") {
      history.length = 0;
      orchestrator.ignoreQuestions();
      write("\x1b[2mConversation cleared.\x1b[0m\n\n");
      continue;
    }
    if (text === "/plan" || text === "/build") {
      plan = text === "/plan";
      saveMode(plan ? "plan" : "build");
      write(`\x1b[2mmode: ${plan ? "plan" : "build"}\x1b[0m\n\n`);
      continue;
    }
    if (text === "/yes") {
      autoApprove = !autoApprove;
      orchestrator.autoApprove = autoApprove;
      write(
        autoApprove
          ? "\x1b[33mAuto-approval ON: side-effecting commands may run without asking.\x1b[0m\n\n"
          : "\x1b[2mAuto-approval off.\x1b[0m\n\n",
      );
      continue;
    }
    if (text === "/model" || text.startsWith("/model ")) {
      const next = text.slice("/model".length).trim();
      if (next) {
        model = next;
        saveModel(model);
      }
      write(`\x1b[2mmodel: ${model}\x1b[0m\n\n`);
      continue;
    }
    if (text.startsWith("/")) {
      write(`\x1b[2mUnknown command ${text}. /help lists them.\x1b[0m\n\n`);
      continue;
    }

    const result = await runTurn(text);
    if (result === 130) {
      exitCode = 0; // an interrupted turn is not a failed session
      continue;
    }
    exitCode = result;

    // The agent may stop its turn to ask questions. Collect the answers and
    // continue automatically, otherwise the user would have to send a message
    // just to say "here are the answers".
    if (await collectAnswers()) {
      const resume = await runTurn("Continue.");
      if (resume === 130) exitCode = 0;
    }
    idleInterrupts = 0;
  }

  io.close();
  orchestrator.approvalHandler = null;
  await Promise.race([
    orchestrator.shutdown().catch(() => {}),
    new Promise<void>((resolve) => {
      setTimeout(resolve, 15_000).unref();
    }),
  ]);
  return exitCode;
}
