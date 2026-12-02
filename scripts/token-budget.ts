/**
 * Per-turn prompt budget benchmark.
 *
 * Measures the payload resent on every model call of a turn. Run with:
 *
 *   bun run scripts/token-budget.ts
 *
 * The loop is now one cycle: system prompt -> model -> tool calls -> tool
 * results -> model. The prompt is therefore tiny and constant; the budget is
 * dominated by the transcript the model reads back.
 */

import { buildTextToolPrompt } from "../src/agent/loop";
import { nativeToolDefinitions } from "../src/agent/native/tool-schemas";
import {
  CHARS_PER_TOKEN,
  estimateTextTokens,
  HEAVY_KEEP_CHARS,
  MEMORY_CHAR_CAP,
  TOOL_OUTPUT_CHAR_CAP,
} from "../src/tools/harness-core";
import { buildNativeToolPrompt } from "../src/tools/harness-prompts";

/** A representative turn: ten tool-loop steps. */
const EXEC_STEPS = 10;
const RECENT_MESSAGES = 10;
const AVG_MESSAGE_CHARS = 500;
const TASK_BLOB_CHARS = 4_600;

const tokensFromChars = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN);

const nativeTools = nativeToolDefinitions({
  planMode: false,
  hasAgents: true,
  allowWebSearch: true,
});
const nativeToolsPlan = nativeToolDefinitions({
  planMode: true,
  hasAgents: true,
  allowWebSearch: true,
});

const nativePrompt = buildNativeToolPrompt();
const textPrompt = buildTextToolPrompt(nativeTools);

const after = {
  nativePrompt: estimateTextTokens(nativePrompt),
  textPrompt: estimateTextTokens(textPrompt),
  nativeSchemas: estimateTextTokens(JSON.stringify(nativeTools)),
  nativeSchemasPlan: estimateTextTokens(JSON.stringify(nativeToolsPlan)),
  toolCount: nativeTools.length,
  toolCountPlan: nativeToolsPlan.length,
  heavyKeepChars: HEAVY_KEEP_CHARS,
  toolOutputChars: TOOL_OUTPUT_CHAR_CAP,
  memoryChars: MEMORY_CHAR_CAP,
};

const taskBlobTokens = tokensFromChars(TASK_BLOB_CHARS);
const contextPerStep =
  tokensFromChars(after.heavyKeepChars) +
  tokensFromChars(after.toolOutputChars) +
  tokensFromChars(RECENT_MESSAGES * AVG_MESSAGE_CHARS) +
  tokensFromChars(after.memoryChars);
const total = EXEC_STEPS * (after.nativePrompt + contextPerStep) + taskBlobTokens;

const row = (label: string, value: number): string =>
  `${label.padEnd(34)} ${String(value).padStart(9)}`;

console.log("Per-call payload (tokens)");
console.log(row("Native system prompt", after.nativePrompt));
console.log(row("Text fallback prompt", after.textPrompt));
console.log(row("Native tool schemas", after.nativeSchemas));
console.log(row("Native tool schemas (plan)", after.nativeSchemasPlan));
console.log(row("Tools offered (build/plan)", after.toolCount + after.toolCountPlan));
console.log(`  (${after.toolCount} tools in build, ${after.toolCountPlan} in plan mode)`);

console.log("\nContext caps (chars)");
console.log(row("Heavy context kept", after.heavyKeepChars));
console.log(row("Tool output cap", after.toolOutputChars));
console.log(row("Memory", after.memoryChars));

console.log("\nRepresentative turn (10 steps, git-free)");
console.log(row("Modeled context per step", contextPerStep));
console.log(row("Task blob (seeded once)", taskBlobTokens));
console.log(row("TOTAL", total));
