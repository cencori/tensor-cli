import { env } from "node:process";
import { connectionWatcher } from "../../harness-connection"; // adjust to where you put harness-connection.ts
import { ensureOk, ProviderHttpError, withJitteredRetry } from "../retry";

// Documented in cencori.com/llm.txt (Vision Endpoints): POST {api}/vision/describe
const DEFAULT_API_URL = "https://api.cencori.com/v1";
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * false: image description only ever uses the user's own Cencori key, so your
 * bundled CENCORI_API_KEY is never billed for their images.
 * true: fall back to the bundled key when the user has no Cencori provider set up.
 */
const ALLOW_BUNDLED_KEY_FALLBACK = false;

export interface DescribeImageOptions {
  imageUrl?: string;
  imageBase64?: string;
  mimeType?: string;
  prompt?: string;
  /** Cencori-side vision model. This is NOT the user's chat model. Omit to use Cencori's default. */
  model?: string;
  maxTokens?: number;
  temperature?: number;
  /** Overrides CENCORI_API_KEY. */
  apiKey?: string;
  /** Lets an interrupt end a reconnect wait. */
  isCancelled?: () => boolean;
}

interface DescribeImageResponse {
  description?: string;
  model: string;
  provider: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  cost?: number;
}

/**
 * Describe an image using Cencori's vision describe endpoint.
 * Accepts either a URL or base64-encoded image data.
 *
 * Env is read per call (not at import time) so a key exported or changed after
 * startup is picked up. Transport failures wait for the connection to return
 * and retry; HTTP errors (4xx/5xx) are thrown immediately.
 */
export async function describeImage(options: DescribeImageOptions): Promise<string> {
  // The user's own Cencori key (passed in from the provider store) wins. The key
  // bundled in env is only a fallback when ALLOW_BUNDLED_KEY_FALLBACK is turned on.
  const apiKey = options.apiKey || (ALLOW_BUNDLED_KEY_FALLBACK ? (env.CENCORI_API_KEY ?? "") : "");
  const apiUrl = (env.CENCORI_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, "");

  if (!apiKey) {
    throw new Error("no Cencori API key configured (add Cencori as a provider)");
  }

  const {
    imageUrl,
    imageBase64,
    mimeType = "image/png",
    prompt,
    model,
    maxTokens,
    temperature,
  } = options;

  if (!imageUrl && !imageBase64) {
    throw new Error("Either imageUrl or imageBase64 must be provided");
  }

  const body: Record<string, unknown> = {};

  if (imageUrl) {
    body.image_url = imageUrl;
  } else if (imageBase64) {
    body.image_base64 = imageBase64;
    body.mime_type = mimeType;
  }

  if (prompt) body.prompt = prompt;
  if (model) body.model = model;
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
  if (temperature !== undefined) body.temperature = temperature;

  const payload = JSON.stringify(body);

  return connectionWatcher.run(
    async () => {
      const response = await withJitteredRetry(
        async () =>
          ensureOk(
            await fetch(`${apiUrl}/vision/describe`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                // llm.txt shows the CENCORI_API_KEY header in this endpoint's curl, but says
                // api.cencori.com/v1/* uses Bearer elsewhere. Sending both is harmless.
                CENCORI_API_KEY: apiKey,
                Authorization: `Bearer ${apiKey}`,
              },
              body: payload,
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            }),
            "Cencori vision",
          ),
        {
          baseDelayMs: 400,
          // Transport failures are the connection watcher's job; this layer only
          // retries provider-side status errors so the two do not stack.
          shouldRetry: (error) => error instanceof ProviderHttpError && error.retryable,
        },
      );

      const data = (await response.json()) as DescribeImageResponse;
      const description = data.description?.trim();
      if (!description) {
        throw new Error("Cencori vision describe API returned an empty description");
      }
      return description;
    },
    { isCancelled: options.isCancelled },
  );
}
