import type { ProviderKeyStore } from "../../harness-utils";
import { withSubscriptionProvider } from "../acp/provider-entry";
import {
  ANTIGRAVITY_API_KEY_SENTINEL,
  ANTIGRAVITY_PROVIDER_KEY,
} from "../subscriptions/antigravity";

/**
 * Mark Antigravity as a configured, active provider in the provider store.
 *
 * Antigravity has no real API key: the sentinel only marks the provider as
 * configured so it appears in `/providers`, where the user can enable or
 * disable it like any other provider. Routing resolves the OAuth credential at
 * call time.
 */
export const withAntigravityProvider = (store: ProviderKeyStore): ProviderKeyStore =>
  withSubscriptionProvider(store, ANTIGRAVITY_PROVIDER_KEY, ANTIGRAVITY_API_KEY_SENTINEL);
