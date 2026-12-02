import { useEffect, useState } from "react";
import { getSession } from "../auth/session";
import { usesDevelopmentKey } from "../server/inference";

/**
 * Whether the user can reach the models on their Tensor plan right now.
 *
 * - "checking": not known yet (first read of the stored session is in flight)
 * - "signed-in": a session with a usable token
 * - "signed-out": no session, or it expired and could not be refreshed
 * - "dev": the opt-in development key (TENSOR_DEV=1) is in use, so sign-in is skipped
 *
 * Re-checked on an interval so /login, /signup, /logout and an expiring session show up without a
 * restart.
 */
export type AuthStatus = "checking" | "signed-in" | "signed-out" | "dev";

const CHECK_INTERVAL_MS = 3_000;

export function useAuthStatus(): AuthStatus {
  const [status, setStatus] = useState<AuthStatus>(() =>
    usesDevelopmentKey() ? "dev" : "checking",
  );

  useEffect(() => {
    if (usesDevelopmentKey()) return;
    let cancelled = false;
    const load = async () => {
      const session = await getSession().catch(() => null);
      if (!cancelled) setStatus(session?.accessToken ? "signed-in" : "signed-out");
    };
    void load();
    const id = setInterval(load, CHECK_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  return status;
}
