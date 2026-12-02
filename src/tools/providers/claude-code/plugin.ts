/**
 * Claude Code provider fetcher.
 *
 * The catalogue comes from the signed-in Claude Code ACP session, so the ids
 * reflect the models the user's Claude subscription actually serves.
 */

import { type AcpModelInfo, fetchAcpModels } from "../acp/backend";
import { claudeCodeAcpConfig, claudeCodeAcpEnabled } from "../subscriptions/claude-code";

export type ClaudeCodeModelInfo = AcpModelInfo;

export async function fetchClaudeCodeModels(_apiKey = ""): Promise<ClaudeCodeModelInfo[]> {
  if (!claudeCodeAcpEnabled()) return [];
  try {
    return await fetchAcpModels(claudeCodeAcpConfig());
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[claude-code] Model catalogue unavailable: ${msg}`);
    return [];
  }
}
