import { createOrchestrator, type HarnessOrchestrator } from "../tools/harness-orchestrator";
import type { SessionRecord, SessionStatus, SessionSummary } from "./types";

export type SessionRuntimeListener = (summary: SessionSummary) => void;

/**
 * One live session. Today this is a lightweight wrapper around an orchestrator
 * instance plus summary state; it is the seam where per-session turn execution,
 * steering, undo, and ACP ownership move out of singleton providers.
 */
export class SessionRuntime {
  readonly orchestrator: HarnessOrchestrator;
  private summary: SessionSummary;
  private readonly listeners = new Set<SessionRuntimeListener>();

  constructor(record: SessionRecord, orchestrator = createOrchestrator()) {
    this.orchestrator = orchestrator;
    this.summary = {
      id: record.id,
      title: record.title,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      status: record.status,
      mode: record.mode,
      cwd: record.cwd,
      worktree: record.worktree ?? null,
      activeTurnId: record.activeTurnId ?? null,
      unread: record.unread,
      lastError: record.lastError ?? null,
    };
  }

  get id(): string {
    return this.summary.id;
  }

  getSummary(): SessionSummary {
    return { ...this.summary };
  }

  setStatus(status: SessionStatus, patch: Partial<SessionSummary> = {}): void {
    this.summary = { ...this.summary, ...patch, status, updatedAt: Date.now() };
    for (const listener of this.listeners) listener(this.getSummary());
  }

  patch(patch: Partial<SessionSummary>): void {
    this.summary = { ...this.summary, ...patch, updatedAt: patch.updatedAt ?? Date.now() };
    for (const listener of this.listeners) listener(this.getSummary());
  }

  subscribe(listener: SessionRuntimeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.listeners.clear();
  }
}
