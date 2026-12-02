import { describe, expect, test } from "bun:test";
import {
  classifyError,
  ensureOk,
  isAbortError,
  jitteredDelay,
  ProviderHttpError,
  parseRetryAfterMs,
  retryDefaults,
  withJitteredRetry,
} from "./retry";

const httpError = (status: number, body = "") => new ProviderHttpError("Test", status, body);

describe("classifyError", () => {
  test("retries transient status codes", () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504]) {
      expect(classifyError(httpError(status)).retryable).toBe(true);
    }
  });

  test("does not retry client errors", () => {
    for (const status of [400, 401, 403, 404, 422]) {
      expect(classifyError(httpError(status)).retryable).toBe(false);
    }
  });

  test("treats 402 as exhausted usage", () => {
    const verdict = classifyError(httpError(402, "payment required"));
    expect(verdict.retryable).toBe(false);
    expect(verdict.quotaExhausted).toBe(true);
  });

  test("stops on a 429 that reports exhausted quota", () => {
    const verdict = classifyError(
      httpError(
        429,
        '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
      ),
    );
    expect(verdict.retryable).toBe(false);
    expect(verdict.quotaExhausted).toBe(true);
  });

  test("still retries a plain 429 rate limit", () => {
    const verdict = classifyError(httpError(429, "rate limit exceeded, try again later"));
    expect(verdict.retryable).toBe(true);
    expect(verdict.quotaExhausted).toBe(false);
  });

  test("reads status from SDK-shaped errors", () => {
    expect(classifyError({ status: 503, message: "unavailable" }).retryable).toBe(true);
    expect(classifyError({ response: { status: 500 }, message: "boom" }).retryable).toBe(true);
    expect(classifyError({ code: 429, message: "slow down" }).retryable).toBe(true);
  });

  test("classifies gRPC-style codes", () => {
    expect(classifyError({ message: "RESOURCE_EXHAUSTED: quota" }).retryable).toBe(true);
    expect(classifyError({ message: "UNAVAILABLE: try later" }).retryable).toBe(true);
    expect(classifyError({ message: "INVALID_ARGUMENT: bad model" }).retryable).toBe(false);
    expect(classifyError({ message: "PERMISSION_DENIED" }).retryable).toBe(false);
  });

  test("never retries an abort", () => {
    const abort = new DOMException("Aborted", "AbortError");
    expect(isAbortError(abort)).toBe(true);
    expect(classifyError(abort).retryable).toBe(false);
  });

  test("retries network failures", () => {
    expect(classifyError(new TypeError("fetch failed")).retryable).toBe(true);
    expect(
      classifyError(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })).retryable,
    ).toBe(true);
  });
});

describe("jitteredDelay", () => {
  test("grows exponentially and stays under the cap", () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const delay = jitteredDelay(attempt, 100, 1_000);
      expect(delay).toBeGreaterThanOrEqual(25);
      expect(delay).toBeLessThanOrEqual(1_000);
    }
  });

  test("is actually jittered", () => {
    const samples = new Set(Array.from({ length: 20 }, () => jitteredDelay(3, 100, 10_000)));
    expect(samples.size).toBeGreaterThan(1);
  });

  test("honours Retry-After", () => {
    expect(jitteredDelay(0, 100, 10_000, 2_000)).toBeGreaterThanOrEqual(2_000);
    expect(jitteredDelay(0, 100, 10_000, 2_000)).toBeLessThanOrEqual(2_300);
  });
});

describe("parseRetryAfterMs", () => {
  test("parses seconds and dates", () => {
    expect(parseRetryAfterMs("2")).toBe(2_000);
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs("not-a-date")).toBeUndefined();
  });
});

describe("retryDefaults", () => {
  test("reads the env knobs", () => {
    const previous = {
      retries: process.env.TENSOR_API_RETRIES,
      base: process.env.TENSOR_API_RETRY_BASE_MS,
      max: process.env.TENSOR_API_RETRY_MAX_MS,
    };
    try {
      process.env.TENSOR_API_RETRIES = "0";
      process.env.TENSOR_API_RETRY_BASE_MS = "250";
      process.env.TENSOR_API_RETRY_MAX_MS = "4000";
      expect(retryDefaults()).toEqual({ maxRetries: 0, baseDelayMs: 250, maxDelayMs: 4_000 });
    } finally {
      for (const [key, value] of Object.entries({
        TENSOR_API_RETRIES: previous.retries,
        TENSOR_API_RETRY_BASE_MS: previous.base,
        TENSOR_API_RETRY_MAX_MS: previous.max,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("falls back when a knob is invalid", () => {
    process.env.TENSOR_API_RETRIES = "nonsense";
    expect(retryDefaults().maxRetries).toBe(2);
    delete process.env.TENSOR_API_RETRIES;
  });
});

describe("withJitteredRetry", () => {
  test("returns immediately on success", async () => {
    let calls = 0;
    const value = await withJitteredRetry(
      async () => {
        calls += 1;
        return "ok";
      },
      { baseDelayMs: 1 },
    );
    expect(value).toBe("ok");
    expect(calls).toBe(1);
  });

  test("retries a transient failure and then succeeds", async () => {
    let calls = 0;
    const value = await withJitteredRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw httpError(503);
        return calls;
      },
      { baseDelayMs: 1, maxRetries: 3 },
    );
    expect(value).toBe(3);
    expect(calls).toBe(3);
  });

  test("stops at the retry budget", async () => {
    let calls = 0;
    await expect(
      withJitteredRetry(
        async () => {
          calls += 1;
          throw httpError(500);
        },
        { baseDelayMs: 1, maxRetries: 2 },
      ),
    ).rejects.toThrow("Test API error (500)");
    expect(calls).toBe(3);
  });

  test("does not retry a client error", async () => {
    let calls = 0;
    await expect(
      withJitteredRetry(
        async () => {
          calls += 1;
          throw httpError(401);
        },
        { baseDelayMs: 1, maxRetries: 5 },
      ),
    ).rejects.toThrow("401");
    expect(calls).toBe(1);
  });

  test("does not retry exhausted usage", async () => {
    let calls = 0;
    await expect(
      withJitteredRetry(
        async () => {
          calls += 1;
          throw httpError(429, "insufficient_quota");
        },
        { baseDelayMs: 1, maxRetries: 5 },
      ),
    ).rejects.toThrow("429");
    expect(calls).toBe(1);
  });

  test("reports each retry", async () => {
    const seen: number[] = [];
    await withJitteredRetry(
      async () => {
        throw httpError(503);
      },
      { baseDelayMs: 1, maxRetries: 2, onRetry: (attempt) => seen.push(attempt) },
    ).catch(() => undefined);
    expect(seen).toEqual([0, 1]);
  });

  test("stops when the signal aborts", async () => {
    const controller = new AbortController();
    let calls = 0;
    const promise = withJitteredRetry(
      async () => {
        calls += 1;
        controller.abort(new DOMException("Aborted", "AbortError"));
        throw httpError(503);
      },
      { baseDelayMs: 100, maxRetries: 5, signal: controller.signal },
    );
    await expect(promise).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe("ensureOk", () => {
  test("passes a successful response through", async () => {
    const response = new Response("ok", { status: 200 });
    expect(await ensureOk(response, "Test")).toBe(response);
  });

  test("throws a classified error with the body", async () => {
    const response = new Response("overloaded", { status: 503 });
    try {
      await ensureOk(response, "Test");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderHttpError);
      const err = error as ProviderHttpError;
      expect(err.status).toBe(503);
      expect(err.retryable).toBe(true);
      expect(err.message).toContain("overloaded");
    }
  });
});
