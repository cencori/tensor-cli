import { describe, expect, test } from "bun:test";
import type { ProviderKeyStore } from "../../harness-utils";
import { ANTIGRAVITY_API_KEY_SENTINEL } from "../subscriptions/antigravity";
import { withAntigravityProvider } from "./provider-entry";

describe("withAntigravityProvider", () => {
  test("adds an active Antigravity entry with the OAuth sentinel", () => {
    const store: ProviderKeyStore = {
      GOOGLE: { api_key: "google-key", status_active: true },
    };

    expect(withAntigravityProvider(store)).toEqual({
      GOOGLE: { api_key: "google-key", status_active: true },
      ANTIGRAVITY: {
        api_key: ANTIGRAVITY_API_KEY_SENTINEL,
        status_active: true,
      },
    });
  });

  test("reuses an existing entry regardless of casing and re-enables it", () => {
    const store: ProviderKeyStore = {
      Antigravity: { api_key: "old-key", status_active: false },
    };

    const next = withAntigravityProvider(store);

    expect(Object.keys(next)).toEqual(["Antigravity"]);
    expect(next.Antigravity).toEqual({
      api_key: ANTIGRAVITY_API_KEY_SENTINEL,
      status_active: true,
    });
  });
});
