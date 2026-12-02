/**
 * Provider-store entries for CLI subscription providers.
 *
 * A subscription has no API key. The sentinel only marks the provider as
 * configured so it appears in `/providers`, where the user can enable or
 * disable it like any other provider. Routing resolves the real credential
 * through the vendor CLI at call time.
 */

import type { ProviderKeyStore } from "../../harness-utils";

export const withSubscriptionProvider = (
  store: ProviderKeyStore,
  providerKey: string,
  sentinel: string,
): ProviderKeyStore => {
  // Reuse an existing entry whatever its casing so the picker never shows two.
  const slot =
    Object.keys(store).find((name) => name.toUpperCase() === providerKey.toUpperCase()) ??
    providerKey;

  return {
    ...store,
    [slot]: {
      ...store[slot],
      api_key: sentinel,
      status_active: true,
    },
  };
};
