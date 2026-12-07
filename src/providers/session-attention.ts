export type SessionLike = {
  id: string;
  parentId?: string;
  state?: "running" | "waiting_for_approval" | "completed" | "failed" | "stopped" | "idle";
  pendingApproval?: { summary: string } | null;
};

/** Default depth cap (children cannot spawn children). Configurable in one place. */
export const MAX_SESSION_FANOUT_DEPTH = 1;

export function isTopLevelSession(session: Pick<SessionLike, "parentId">): boolean {
  return !session.parentId;
}

export function getSessionChildren<T extends SessionLike>(sessions: readonly T[], parentId: string): T[] {
  return sessions.filter((s) => s.parentId === parentId);
}

export function getSessionDepth<T extends SessionLike>(sessions: readonly T[], sessionId: string): number {
  let depth = 0;
  let current = sessions.find((s) => s.id === sessionId);
  const seen = new Set<string>();
  while (current?.parentId) {
    if (seen.has(current.id)) break;
    seen.add(current.id);
    depth += 1;
    current = sessions.find((s) => s.id === current!.parentId);
  }
  return depth;
}

export function canCreateChildSession<T extends SessionLike>(
  sessions: readonly T[],
  parentId: string,
  maxDepth = MAX_SESSION_FANOUT_DEPTH,
): { ok: true } | { ok: false; reason: string } {
  const parent = sessions.find((s) => s.id === parentId);
  if (!parent) return { ok: false, reason: `Parent session not found: ${parentId}` };
  const parentDepth = getSessionDepth(sessions, parentId);
  // parent at depth 0 can create child at depth 1 when maxDepth=1.
  if (parentDepth >= maxDepth) {
    return {
      ok: false,
      reason: `Cannot create child session: max fan-out depth is ${maxDepth} (session "${parentId}" is already at depth ${parentDepth}).`,
    };
  }
  return { ok: true };
}

export function isWaitingForApproval(session: Pick<SessionLike, "state" | "pendingApproval">): boolean {
  return session.state === "waiting_for_approval" || Boolean(session.pendingApproval?.summary);
}

export function sessionNeedsAttention<T extends SessionLike>(sessions: readonly T[], sessionId: string): boolean {
  const byParent = new Map<string, T[]>();
  for (const s of sessions) {
    if (!s.parentId) continue;
    const arr = byParent.get(s.parentId) ?? [];
    arr.push(s);
    byParent.set(s.parentId, arr);
  }
  const stack = [sessionId];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const s = sessions.find((x) => x.id === id);
    if (s && isWaitingForApproval(s)) return true;
    const children = byParent.get(id) ?? [];
    for (const child of children) stack.push(child.id);
  }
  return false;
}

export function nextWaitingSessionId<T extends SessionLike>(
  sessions: readonly T[],
  orderedIds: readonly string[],
  afterSessionId?: string | null,
): string | null {
  if (orderedIds.length === 0) return null;
  const start = afterSessionId ? Math.max(0, orderedIds.indexOf(afterSessionId)) : -1;
  for (let offset = 1; offset <= orderedIds.length; offset++) {
    const idx = (start + offset + orderedIds.length) % orderedIds.length;
    const id = orderedIds[idx];
    if (id && sessionNeedsAttention(sessions, id)) return id;
  }
  return null;
}

export function canCloseParentSession<T extends SessionLike>(
  sessions: readonly T[],
  parentId: string,
  runningSessionIds: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  const children = getSessionChildren(sessions, parentId);
  const running = children.filter((c) => runningSessionIds.includes(c.id));
  if (running.length > 0) {
    return { ok: false, reason: "Stop running child sessions before closing this parent session" };
  }
  return { ok: true };
}
