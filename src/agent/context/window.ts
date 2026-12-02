/**
 * Context window management.
 *
 * Three related jobs, all pure with respect to the orchestrator:
 *
 *  1. elide stale heavy messages (file reads, verified blocks, big shell output)
 *     once the transcript crosses the prune watermark;
 *  2. supersede older copies of a file when a newer verified copy arrives;
 *  3. hand the decision model the live transcript, trimmed only when it would
 *     overflow the compaction watermark.
 *
 * The functions mutate `ctx.contextMessages` in place (that is the shared
 * transcript) but touch nothing else.
 */

import type { ChatMessage } from "../../server/Models";
import { messageText } from "../../tools/harness-condense";
import { type AgentCtx, HEAVY_KEEP_CHARS, type ToolLoopState } from "../../tools/harness-core";
import type { ReadLedger } from "../integrity/read-ledger";
import { MAX_CONTEXT_CHARS, MAX_CONTEXT_MESSAGES } from "../state";

/**
 * Limits passed to `condenseContext`.
 *
 * The character limit follows the compaction watermark when the host knows the
 * model window (`ctx.contextCompactAtChars`), then the working budget, and
 * finally the fixed fallback for unknown models. The message limit scales with
 * the character limit so a long session of small messages is not compacted
 * before the token watermark is reached.
 */
export function contextLimits(ctx: AgentCtx): { maxMessages: number; maxChars: number } {
  const maxChars = ctx.contextCompactAtChars ?? ctx.contextBudgetChars ?? MAX_CONTEXT_CHARS;
  return {
    maxMessages: Math.max(MAX_CONTEXT_MESSAGES, Math.ceil(maxChars / 4_000)),
    maxChars,
  };
}

/**
 * Trim a transcript to a character budget without splitting a message.
 *
 * The newest message always survives verbatim, even when it alone exceeds the
 * budget: one oversized tool output is more useful than nothing the agent can
 * act on. Older messages are dropped whole, oldest first, so what remains is a
 * contiguous tail of the real conversation instead of a set of head/tail stubs
 * that no longer match the file on disk.
 */
export function boundedHistory(messages: ChatMessage[], maxChars: number): ChatMessage[] {
  const sizes = messages.map((m) => messageText(m).length);
  let total = 0;
  for (const size of sizes) total += size;
  if (total <= maxChars) return messages.slice();

  const out: ChatMessage[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    const size = sizes[i] ?? 0;
    if (out.length > 0 && used + size > maxChars) break;
    out.push(message);
    used += size;
  }
  return out.reverse();
}

/**
 * Replace the oldest heavy messages with one-line stubs. The newest heavy
 * message is always kept, however large, so the agent can still see the file it
 * just read. Eliding a read releases its `read:` key so it may be read again.
 *
 * Pruning is watermark-driven: when the host sets `ctx.contextPruneAtChars`,
 * nothing is elided until the transcript reaches it. That lets the context grow
 * naturally instead of being trimmed on every step.
 */
export function compactHeavyContext(
  ctx: AgentCtx,
  state: ToolLoopState,
  ledger?: ReadLedger,
): void {
  const msgs = ctx.contextMessages;
  const trigger = ctx.contextPruneAtChars ?? 0;
  if (trigger > 0) {
    let total = 0;
    for (const m of msgs) total += messageText(m).length;
    if (total < trigger) return;
  }

  const keepChars = ctx.contextPruneKeepChars ?? ctx.contextKeepChars ?? HEAVY_KEEP_CHARS;
  let kept = 0;
  let budget = keepChars;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    const meta = m ? state.heavyMeta.get(m) : undefined;
    if (!m || !meta || meta.elided) continue;

    // The newest heavy message is always kept, however large.
    if (kept === 0 || meta.chars <= budget) {
      kept++;
      budget -= meta.chars;
      continue;
    }

    if (meta.kind === "read") {
      m.content = `[Tool Output — ${meta.label}]: (${meta.chars} chars, elided to save context — "read" the file again if you need its contents.)`;
    } else if (meta.kind === "verified") {
      m.content = `[Verified current contents of ${meta.label}]: (${meta.chars} chars, elided to save context — "read" the file again before editing it.)`;
    } else {
      const head = typeof m.content === "string" ? m.content.slice(0, 500) : "";
      m.content = `${head}\n…[${meta.chars} chars elided to save context]`;
    }
    meta.elided = true;
    if (meta.kind !== "shell") state.executedReads.delete(`read:${meta.file}`);
  }

  if (ledger) {
    // Whatever is still verbatim stays in context; everything else must be
    // re-read before it can be edited or claimed.
    const inContext: string[] = [];
    for (const m of msgs) {
      const meta = state.heavyMeta.get(m);
      if (!meta || meta.elided || meta.kind === "shell" || !meta.file) continue;
      inContext.push(meta.file);
    }
    const invalidated = ledger.markOutOfContextExcept(inContext);
    if (invalidated > 0) {
      ctx.contextMessages.push({ role: "user", content: `[System] ${ledger.summary()}` });
    }
  }
}

/** A newer copy of a file's contents makes every earlier copy stale and misleading. */
export function supersedeHeavyContext(ctx: AgentCtx, state: ToolLoopState, file: string): void {
  for (const m of ctx.contextMessages) {
    const meta = state.heavyMeta.get(m);
    if (!meta || meta.elided || meta.kind === "shell" || meta.file !== file) continue;
    m.content = `[Earlier contents of ${meta.label} — superseded by the newer version below]`;
    meta.elided = true;
  }
}

/** Append the post-write verified contents of a file and register it as heavy. */
export function pushVerifiedContext(
  ctx: AgentCtx,
  state: ToolLoopState,
  file: string,
  displayPath: string,
  body: string,
): void {
  supersedeHeavyContext(ctx, state, file);
  const msg: ChatMessage = {
    role: "user",
    content:
      `[Verified current contents of ${displayPath} after your last action]:\n` +
      `${body}\n\n` +
      `If this satisfies the task, return {"tool": null}.`,
  };
  ctx.contextMessages.push(msg);
  state.heavyMeta.set(msg, {
    kind: "verified",
    file,
    label: displayPath,
    chars: body.length,
    elided: false,
  });
}

/**
 * The slice of context sent to the decision model.
 *
 * Append-only by design: this returns the live transcript unchanged. Provider
 * prefix caching keys on every earlier byte, so trimming one message per step
 * (the old `boundedHistory` behaviour) invalidated the cache on every step.
 * Batch condensation (`condenseContext`) is the only operation allowed to cut
 * early history; it runs at the step boundary when the transcript crosses the
 * compaction watermark.
 */
export function decisionWindow(ctx: AgentCtx): ChatMessage[] {
  return ctx.contextMessages;
}
