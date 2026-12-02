import { describe, expect, test } from "bun:test";
import type { ProviderKeyStore } from "../../harness-utils";
import { withSubscriptionProvider } from "./provider-entry";

describe("withSubscriptionProvider", () => {
  test("adds an active entry with the sentinel", () => {
    const store: ProviderKeyStore = {
      OPENAI: { api_key: "openai-key", status_active: true },
    };

    expect(withSubscriptionProvider(store, "CODEX", "codex-oauth")).toEqual({
      OPENAI: { api_key: "openai-key", status_active: true },
      CODEX: { api_key: "codex-oauth", status_active: true },
    });
  });

  test("reuses an existing entry regardless of casing and re-enables it", () => {
    const store: ProviderKeyStore = {
      Codex: { api_key: "old-key", status_active: false },
    };

    const next = withSubscriptionProvider(store, "CODEX", "codex-oauth");

    expect(Object.keys(next)).toEqual(["Codex"]);
    expect(next.Codex).toEqual({ api_key: "codex-oauth", status_active: true });
  });

  test("leaves unrelated entries untouched", () => {
    const store: ProviderKeyStore = {
      GOOGLE: { api_key: "google-key", status_active: false },
    };

    const next = withSubscriptionProvider(store, "CLAUDE_CODE", "claude-code-oauth");

    expect(next.GOOGLE).toEqual({ api_key: "google-key", status_active: false });
  });
});
