import { describe, expect, test } from "bun:test";
import { isNetworkError } from "./harness-connection";

describe("isNetworkError", () => {
  test("still classifies real transport failures", () => {
    expect(isNetworkError(new Error("fetch failed"))).toBe(true);
    expect(isNetworkError(Object.assign(new Error("closed"), { code: "ECONNRESET" }))).toBe(true);
    expect(isNetworkError({ cause: new Error("getaddrinfo ENOTFOUND") })).toBe(true);
  });

  test("does not treat a dead local ACP adapter as an outage", () => {
    // The SDK's raw error, before Tensor wraps it.
    expect(
      isNetworkError(
        Object.assign(new Error("ACP connection closed"), { name: "ConnectionClosed" }),
      ),
    ).toBe(false);
    // Tensor's wrapped, actionable version.
    expect(
      isNetworkError(
        new Error("OpenCode ACP request failed: ACP connection closed\nadapter exited with code 7"),
      ),
    ).toBe(false);
    // An explicit marker wins even when the underlying code looks network-ish.
    expect(isNetworkError(Object.assign(new Error("boom"), { tensorAcp: true }))).toBe(false);
  });
});
