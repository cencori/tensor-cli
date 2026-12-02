import { useEffect, useState } from "react";
import { getSession, isKnownUserId, markUserKnown, type StoredSession } from "../auth/session";

export type Greeting =
  | { kind: "signed-out"; headline: string; subline: string }
  | { kind: "first-time"; headline: string; subline: string }
  | { kind: "returning"; headline: string; subline: null };

/** First token of the display name — absent when it's an email-ish fallback. */
function firstNameOf(user: StoredSession["user"]): string | null {
  const first = user.name.trim().split(/\s+/)[0] ?? "";
  if (!first || first.includes("@")) return null;
  return first;
}

/**
 * Personalized greeting: signed-out, first-time, and returning each read
 * differently. Re-checked on an interval so /login, /signup and /logout
 * reflect without a restart.
 */
export function useGreeting(): Greeting {
  const [greeting, setGreeting] = useState<Greeting>({
    headline: "Welcome",
    kind: "signed-out",
    subline: "run /login to sign in · /signup to create an account",
  });

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const session = await getSession().catch(() => null);
      if (cancelled) return;
      if (!session) {
        setGreeting({
          headline: "Welcome",
          kind: "signed-out",
          subline: "run /login to sign in · /signup to create an account",
        });
        return;
      }
      const name = firstNameOf(session.user) ?? "";
      if (await isKnownUserId(session.user.id)) {
        setGreeting({
          headline: name ? `Welcome back, ${name}` : "Welcome",
          kind: "returning",
          subline: null,
        });
      } else {
        await markUserKnown(session.user.id);
        if (cancelled) return;
        setGreeting({
          headline: name ? `Welcome, ${name}` : "Welcome",
          kind: "first-time",
          subline: "good to have you here — ask me anything",
        });
      }
    };
    void load();
    const id = setInterval(load, 3000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  return greeting;
}
