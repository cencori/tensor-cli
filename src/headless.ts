import { finishBillingTurn, releaseStaleBillingTurns, reserveBillingTurn } from "./auth/billing";
import { canUseTensorModels } from "./server/inference";
import { formatReportForUser } from "./tools/harness-invoke";
import { orchestrator } from "./tools/harness-orchestrator";
import { createMarkerDecoder, type Piece, renderTool, stripMarkers } from "./tools/marker-decode";
import { noProviderMessage } from "./tools/provider-cli";
import { fetchAntigravityModelsViaAcp } from "./tools/providers/antigravity/acp";
import {
  fetchAntigravityModelCatalog,
  resolveAntigravityModelId,
  toAntigravityModelInfo,
} from "./tools/providers/antigravity/plugin";
import {
  antigravityAcpEnabled,
  isAntigravityModelId,
  resolveAntigravityAuth,
  toTensorAntigravityModelId,
} from "./tools/providers/subscriptions/antigravity";
import { SUBAGENT_TIMEOUT_SEC } from "./tools/subagent-guard";

export type HeadlessOpts = {
  task: string;
  model: string;
  decisionModel?: string;
  plan: boolean; // true = read-only plan mode, false = build mode
  json: boolean;
  yes: boolean;
  timeoutSec?: number;
  maxSteps?: number;
  noWeb: boolean;
  noMemory: boolean;
  investigation?: "auto" | "always" | "off";
  lazyTools?: boolean;
  toolRouting?: boolean;
  antigravityAuth?: boolean;
};

const SHUTDOWN_GRACE_MS = 15_000;

export const runHeadless = async (o: HeadlessOpts): Promise<number> => {
  if (o.antigravityAuth) process.env.TENSOR_ANTIGRAVITY_AUTH = "1";
  orchestrator.headless = true;
  orchestrator.autoApprove = o.yes;
  orchestrator.noWeb = o.noWeb;
  orchestrator.noMemory = o.noMemory;
  if (o.investigation !== undefined) process.env.TENSOR_INVESTIGATION = o.investigation;
  if (o.lazyTools !== undefined) orchestrator.lazyTools = o.lazyTools;
  if (o.toolRouting !== undefined) orchestrator.toolRouting = o.toolRouting;
  if (o.maxSteps) orchestrator.maxSteps = o.maxSteps;

  // Resolve the subscription before routing so a missing/revoked credential is
  // reported as such, not as "no provider serves this model".
  if (o.antigravityAuth) {
    try {
      // The ACP backend delegates sign-in to the Antigravity CLI and reports
      // its signed-in catalogue. The direct path still uses Tensor's OAuth store.
      const catalog = antigravityAcpEnabled()
        ? await fetchAntigravityModelsViaAcp(process.cwd())
        : toAntigravityModelInfo(
            await fetchAntigravityModelCatalog(await resolveAntigravityAuth()),
          );
      if (catalog.length === 0) {
        throw new Error("Antigravity returned no available models for this account.");
      }

      // Accept both `-m gemini-3-pro` and the catalogue's prefixed id, and
      // normalize to a model the account actually advertises.
      const normalize = (id: string): string => {
        const exact = catalog.find((model) => model.id === id);
        if (exact) return exact.id;
        // ACP catalogues already use Tensor's `antigravity-` prefix; try the
        // bare id before applying the direct-provider tier defaults.
        const prefixed = catalog.find((model) => model.id === toTensorAntigravityModelId(id));
        if (prefixed) return prefixed.id;
        const resolved = toTensorAntigravityModelId(resolveAntigravityModelId(id));
        const match = catalog.find((model) => model.id === resolved);
        if (match) return match.id;
        if (isAntigravityModelId(id)) {
          throw new Error(
            `Antigravity model "${id}" is not available to this account. ` +
              `Available: ${catalog
                .slice(0, 8)
                .map((model) => model.id)
                .join(", ")}${catalog.length > 8 ? ", …" : ""}`,
          );
        }
        return id;
      };

      o.model = normalize(o.model);
      if (o.decisionModel) o.decisionModel = normalize(o.decisionModel);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      process.stderr.write(`tensor: ${message}\n`);
      if (o.json) {
        process.stdout.write(
          `${JSON.stringify({ type: "result", ok: false, error: "antigravity_auth", message })}\n`,
        );
      }
      return 2;
    }
  }

  // Fail fast and clearly when no provider can serve the model(s).
  for (const id of new Set([o.model, o.decisionModel ?? o.model])) {
    let p: { providerName: string; hasKey: boolean };
    try {
      p = await orchestrator.providerFor(id);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      process.stderr.write(`${message}\n`);
      if (o.json) {
        process.stdout.write(
          `${JSON.stringify({ type: "result", ok: false, error: "plan_restricted", message })}\n`,
        );
      }
      return 2;
    }
    // No linked key for it means Tensor's own models, which a signed-in user already has.
    if (p.hasKey || (await canUseTensorModels())) continue;
    const message = noProviderMessage(id);
    process.stderr.write(`${message}\n`);
    if (o.json) {
      process.stdout.write(
        `${JSON.stringify({ type: "result", ok: false, error: "no_provider", message })}\n`,
      );
    }
    return 2;
  }

  // ---- interrupt / timeout -------------------------------------------------
  const interrupted = { current: false };
  let code = 0;
  const forceExit = (c: number) => void orchestrator.procs.killAll().finally(() => process.exit(c));
  const stop = (c: number) => {
    if (interrupted.current) return forceExit(c); // second signal (or timeout after a signal): leave now
    code = c;
    interrupted.current = true; // checked between steps
    // in-flight model calls can't be aborted, so don't wait on them forever
    setTimeout(() => forceExit(c), 10_000).unref();
  };
  process.on("SIGINT", () => stop(130));
  process.on("SIGTERM", () => stop(143));
  if (o.timeoutSec) setTimeout(() => stop(124), o.timeoutSec * 1000).unref();

  // ---- output --------------------------------------------------------------
  // At a terminal: everything goes to stdout, in order, once.
  // Piped or --json: progress goes to stderr (or JSON lines to stdout) and the final answer to stdout.
  const human = !o.json && Boolean(process.stdout.isTTY);
  const sink = human ? process.stdout : process.stderr;
  const decoder = createMarkerDecoder();
  let lastChar = "\n";
  let streamedText = false;
  let fatalError: string | null = null;

  const write = (s: string) => {
    if (!s) return;
    sink.write(s);
    lastChar = s[s.length - 1] ?? lastChar;
  };

  // JSON mode: the decoder emits one piece per stream delta, which produced a
  // wall of `{"type":"text","text":"\n"}` lines. Coalesce consecutive text
  // deltas into one event per block and drop whitespace-only blocks.
  let jsonText = "";
  const flushJsonText = () => {
    if (!jsonText) return;
    if (jsonText.trim())
      process.stdout.write(`${JSON.stringify({ type: "text", text: jsonText })}\n`);
    jsonText = "";
  };

  const handle = (piece: Piece) => {
    if (o.json) {
      if (piece.type === "text") {
        jsonText += piece.text;
        return;
      }
      flushJsonText();
      process.stdout.write(`${JSON.stringify(piece)}\n`);
    } else if (piece.type === "text") {
      write(piece.text);
      if (piece.text.trim()) streamedText = true;
    } else {
      write(renderTool(piece));
    }
  };

  // ---- run -----------------------------------------------------------------
  // Sub-agent reports arrive out of band from the host pump (they are not part of the turn's
  // stream any more), so print each one as soon as it is claimed.
  orchestrator.subagents.onReport((run) => {
    const text = formatReportForUser(run);
    if (o.json) {
      flushJsonText(); // keep stream order: report after the text that preceded it
      process.stdout.write(`${JSON.stringify({ type: "text", text })}\n`);
    } else {
      write(text);
    }
  });

  try {
    // A run on Tensor's own models is on the user's plan: hold a lease for it, as the TUI does.
    let billingKey: string | null = null;
    if (!(await orchestrator.providerFor(o.model)).hasKey) {
      // A batch driver (the eval) kills runs on timeout, and a killed process cannot release its
      // lease. Start from a clean slate so one dead run doesn't refuse every run after it. This is
      // opt-in because releasing account-wide leases while another run is live would break its slot.
      if (process.env.TENSOR_RELEASE_STALE_LEASES === "1") await releaseStaleBillingTurns();
      const reservation = await reserveBillingTurn(o.model);
      if (!reservation.allowed) throw new Error(reservation.error);
      billingKey = reservation.key;
    }
    try {
      const stream = orchestrator.runAgent(
        o.task,
        o.model,
        [],
        [],
        undefined,
        interrupted,
        o.plan,
        o.decisionModel,
      );
      for await (const { delta } of stream) {
        for (const piece of decoder.push(delta)) handle(piece);
      }
      for (const piece of decoder.flush()) handle(piece);
      flushJsonText();

      // Sub-agents run detached, so a child started near the end of the turn can still be
      // working. Wait for it instead of letting shutdown() kill it with its report unread.
      const deadline = Date.now() + SUBAGENT_TIMEOUT_SEC * 1_000;
      while (orchestrator.subagents.running().length > 0 && Date.now() < deadline) {
        await orchestrator.subagents.waitForAny(2_000, () => interrupted.current);
      }
      orchestrator.subagents.deliverNow(); // flush anything the pump has not claimed yet
    } finally {
      if (billingKey) await finishBillingTurn(billingKey);
    }
  } catch (e) {
    code ||= 1;
    fatalError = e instanceof Error ? e.message : String(e);
    process.stderr.write(`fatal: ${fatalError}\n`);
  }

  const answer = stripMarkers(orchestrator.lastAnswer);
  let error = orchestrator.lastProviderError ?? fatalError;
  if (error) {
    process.stderr.write(`error: ${error}\n`);
    code ||= 1;
  }
  // A turn that produced no answer text is a failure, not a success: this is
  // exactly how the silent no-op loops used to be reported as ok:true.
  if (code === 0 && !answer && !interrupted.current) {
    code = 1;
    error ??= "empty response from model";
    process.stderr.write(`error: ${error}\n`);
  }

  if (o.json) {
    process.stdout.write(
      `${JSON.stringify({
        type: "result",
        ok: code === 0,
        answer,
        error,
        usage: orchestrator.getEstimatedTokens(),
      })}\n`,
    );
  } else if (human) {
    if (!streamedText && answer) write(answer); // nothing streamed: show the answer once
    if (lastChar !== "\n") write("\n");
  } else {
    process.stdout.write(`${answer}\n`); // stdout = the answer only
  }

  // Kills background processes, deletes the vendor ACP chats, and flushes the
  // memory writer, but never hangs the exit.
  await Promise.race([
    orchestrator.shutdown().catch(() => {}),
    new Promise<void>((resolve) => {
      setTimeout(resolve, SHUTDOWN_GRACE_MS).unref();
    }),
  ]);
  return code;
};
