/**
 * Hermes Agent provider fetcher.
 *
 * The catalogue comes from the signed-in Hermes ACP session, so the ids
 * reflect the providers and models the user's Hermes install actually serves.
 */

import { type AcpModelInfo, fetchAcpModels } from "../acp/backend";
import { hermesAcpConfig, hermesAcpEnabled } from "../subscriptions/hermes";

export type HermesModelInfo = AcpModelInfo;

export async function fetchHermesModels(_apiKey = ""): Promise<HermesModelInfo[]> {
  if (!hermesAcpEnabled()) return [];
  try {
    return await fetchAcpModels(hermesAcpConfig());
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[hermes] Model catalogue unavailable: ${msg}`);
    return [];
  }
}
