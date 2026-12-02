/**
 * Codex CLI provider fetcher.
 *
 * The catalogue comes from the signed-in Codex ACP session, so the ids reflect
 * the models the user's ChatGPT plan actually serves.
 */

import { type AcpModelInfo, fetchAcpModels } from "../acp/backend";
import { codexAcpConfig, codexAcpEnabled } from "../subscriptions/codex";

export type CodexModelInfo = AcpModelInfo;

export async function fetchCodexModels(_apiKey = ""): Promise<CodexModelInfo[]> {
  if (!codexAcpEnabled()) return [];
  try {
    return await fetchAcpModels(codexAcpConfig());
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[codex] Model catalogue unavailable: ${msg}`);
    return [];
  }
}
