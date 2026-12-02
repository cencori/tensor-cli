/**
 * Pure helpers for the session tab strip.
 *
 * Tabs are ordered by creation time (oldest first) so a new session always
 * appears at the right and the strip does not reshuffle when a transcript is
 * updated. Only a window around the active tab is rendered; the rest are
 * reachable through `/resume`.
 */

export type TabSession = {
  id: string;
  title: string;
  createdAt: number;
};

export type SessionTabWindow<T> = {
  visible: T[];
  /** Sessions exist to the left of the window. */
  hasLeft: boolean;
  /** Sessions exist to the right of the window. */
  hasRight: boolean;
};

/** How many tabs fit before the strip starts windowing. */
export const MAX_VISIBLE_TABS = 5;

/** Oldest first; the id breaks ties so the order is stable across reloads. */
export function orderSessionTabs<T extends { id: string; createdAt: number }>(
  sessions: readonly T[],
): T[] {
  return [...sessions].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/**
 * Pick the slice of tabs to render. The active tab is kept near the middle;
 * without an active tab (the Home screen) the newest tabs are shown.
 */
export function sessionTabWindow<T extends { id: string }>(
  ordered: readonly T[],
  activeId: string | null,
  max = MAX_VISIBLE_TABS,
): SessionTabWindow<T> {
  if (ordered.length === 0) return { visible: [], hasLeft: false, hasRight: false };

  const size = Math.max(1, Math.floor(max));
  const activeIndex = activeId === null ? -1 : ordered.findIndex((s) => s.id === activeId);

  const start =
    activeIndex === -1
      ? Math.max(0, ordered.length - size)
      : Math.max(0, Math.min(activeIndex - Math.floor(size / 2), ordered.length - size));

  return {
    visible: ordered.slice(start, start + size),
    hasLeft: start > 0,
    hasRight: start + size < ordered.length,
  };
}

/** The tab to open after closing `id`: right neighbour, then left, then null. */
export function neighborAfterClose<T extends { id: string }>(
  ordered: readonly T[],
  id: string,
): T | null {
  const index = ordered.findIndex((session) => session.id === id);
  if (index === -1) return null;
  return ordered[index + 1] ?? ordered[index - 1] ?? null;
}

/** Collapse whitespace and shorten a title so tabs stay one line. */
export function truncateTabTitle(title: string, max = 18): string {
  const clean = title.replace(/\s+/g, " ").trim() || "Untitled";
  return clean.length > max ? `${clean.slice(0, Math.max(1, max - 1))}…` : clean;
}
