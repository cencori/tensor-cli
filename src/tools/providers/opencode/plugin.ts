/**
 * OpenCode CLI provider fetcher.
 *
 * The catalogue comes from the signed-in OpenCode ACP session, so the ids
 * reflect the providers and models the user's OpenCode install actually
 * serves.
 */

import { type AcpModelInfo, fetchAcpModels } from "../acp/backend";
import { opencodeAcpConfig, opencodeAcpEnabled } from "../subscriptions/opencode";

export type OpenCodeModelInfo = AcpModelInfo;

export async function fetchOpenCodeModels(_apiKey = ""): Promise<OpenCodeModelInfo[]> {
  if (!opencodeAcpEnabled()) return [];
  try {
    return await fetchAcpModels(opencodeAcpConfig());
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[opencode] Model catalogue unavailable: ${msg}`);
    return [];
  }
}
