/**
 * A small registry of live agent sessions.
 *
 * The orchestrator used to be a module-level singleton. Sessions are now
 * ordinary objects that can be created, looked up and disposed independently;
 * this registry is the lookup table a multi-session UI will use. It is generic
 * so it does not import the orchestrator and create a cycle.
 */

export type SessionFactory<T> = () => T;

export interface SessionRegistryEntry<T> {
  id: string;
  session: T;
  createdAt: number;
}

export class SessionRegistry<T> {
  private readonly entries = new Map<string, SessionRegistryEntry<T>>();
  private sequence = 0;

  constructor(private readonly factory: SessionFactory<T>) {}

  /**
   * Create a session. Without an id a stable one is generated; pass the
   * persisted session id when resuming so the registry key matches the store.
   */
  create(id?: string): T {
    const sessionId = id ?? `session-${++this.sequence}`;
    const existing = this.entries.get(sessionId);
    if (existing) return existing.session;

    const session = this.factory();
    this.entries.set(sessionId, { id: sessionId, session, createdAt: Date.now() });
    return session;
  }

  get(id: string): T | undefined {
    return this.entries.get(id)?.session;
  }

  getOrCreate(id: string): T {
    return this.get(id) ?? this.create(id);
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  delete(id: string): boolean {
    return this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
  }

  ids(): string[] {
    return [...this.entries.keys()];
  }

  values(): T[] {
    return [...this.entries.values()].map((e) => e.session);
  }

  entriesInOrder(): SessionRegistryEntry<T>[] {
    return [...this.entries.values()].sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
  }

  get size(): number {
    return this.entries.size;
  }
}
