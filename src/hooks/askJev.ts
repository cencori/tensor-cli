// askJev.ts
import axios from "axios";

interface TypesafeQuestion {
  type: "choice" | "score" | "noul";
  instructions: string;
  criteria?: Record<string, string> | string[];
}

interface TypesafeRequest {
  state: string;
  model: string;
  questions: Record<string, TypesafeQuestion>;
}

export interface TypesafeAnswer {
  type: "choice" | "score" | "noul";
  choice?: string;
  probabilities?: Record<string, number>;
  score?: number;
  legend?: Record<string, string>;
  noul?: number;
  confidence?: number;
}

interface TypesafeResponse {
  model: string;
  answers: Record<string, TypesafeAnswer>;
  usage: { input_tokens: number; output_tokens: number };
}

/**
 * Jev is a best-effort router/classifier: every caller has a safe fallback when
 * it is unavailable. Bound the request so a slow classifier can never become
 * the latency of a whole turn, and trip a short circuit breaker after one
 * failure so the remaining steps do not each pay the same timeout.
 */
const REQUEST_TIMEOUT_MS = 4_000;
const CIRCUIT_COOLDOWN_MS = 30_000;
let disabledUntil = 0;

const askJev = async (body: TypesafeRequest): Promise<TypesafeResponse> => {
  if (Date.now() < disabledUntil) {
    throw new Error("Jev temporarily unavailable after a failed request");
  }

  try {
    const res = await axios.post<TypesafeResponse>(`${process.env.JEV_API_BASE_URL}`, body, {
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        Authorization: `Bearer ${process.env.JEV_API_KEY}`,
        "Content-Type": "application/json",
      },
    });
    disabledUntil = 0;
    return res.data;
  } catch (error) {
    disabledUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
    throw error;
  }
};

export default askJev;
