import type { HarnessOrchestrator } from "../tools/harness-orchestrator";
import { SessionRuntime } from "./session-runtime";
import {
  deleteSessionRecord,
  readSessionIndex,
  readSessionRecord,
  writeSessionRecord,
} from "./session-store";
import type { SessionCreateOptions, SessionRecord, SessionSummary } from "./types";

export type SessionManagerListener = () => void;

const now = () => Date.now();

export class SessionManager {
  private readonly runtimes = new Map<string, SessionRuntime>();
  private summaries: SessionSummary[] = [];
  private activeId: string | null = null;
  private readonly listeners = new Set<SessionManagerListener>();

  constructor(private readonly cwd = process.cwd()) {}

  async init(): Promise<void> {
    this.summaries = await readSessionIndex(this.cwd);
    this.activeId = this.summaries[0]?.id ?? null;
    this.emit();
  }

  subscribe(listener: SessionManagerListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getSummaries(): SessionSummary[] {
    return this.summaries.map((s) => ({ ...s }));
  }

  getActiveId(): string | null {
    return this.activeId;
  }

  getActiveRuntime(): SessionRuntime | null {
    return this.activeId ? (this.runtimes.get(this.activeId) ?? null) : null;
  }

  getRuntime(id: string): SessionRuntime | null {
    return this.runtimes.get(id) ?? null;
  }

  getOrchestrator(id: string): HarnessOrchestrator | null {
    return this.runtimes.get(id)?.orchestrator ?? null;
  }

  async create(options: SessionCreateOptions = {}): Promise<SessionRuntime> {
    const id = options.id ?? crypto.randomUUID();
    const record: SessionRecord = {
      id,
      title: options.title ?? "New session",
      createdAt: now(),
      updatedAt: now(),
      status: "idle",
      mode: options.mode ?? "plan",
      cwd: options.cwd ?? this.cwd,
      worktree: options.worktree ?? null,
      activeTurnId: null,
      unread: 0,
      lastError: null,
      messages: [],
    };
    await writeSessionRecord(record, this.cwd);
    const runtime = new SessionRuntime(record);
    this.runtimes.set(id, runtime);
    this.summaries = [runtime.getSummary(), ...this.summaries.filter((s) => s.id !== id)];
    this.activeId = id;
    this.emit();
    return runtime;
  }

  async open(id: string): Promise<SessionRuntime | null> {
    const existing = this.runtimes.get(id);
    if (existing) return existing;
    const record = await readSessionRecord(id, this.cwd);
    if (!record) return null;
    const runtime = new SessionRuntime(record);
    this.runtimes.set(id, runtime);
    this.upsertSummary(runtime.getSummary());
    return runtime;
  }

  async select(id: string): Promise<SessionRuntime | null> {
    const runtime = await this.open(id);
    if (!runtime) return null;
    this.activeId = id;
    this.emit();
    return runtime;
  }

  async close(id: string): Promise<void> {
    const runtime = this.runtimes.get(id);
    runtime?.dispose();
    this.runtimes.delete(id);
    await deleteSessionRecord(id, this.cwd);
    this.summaries = this.summaries.filter((s) => s.id !== id);
    if (this.activeId === id) this.activeId = this.summaries[0]?.id ?? null;
    this.emit();
  }

  upsertSummary(summary: SessionSummary): void {
    this.summaries = [summary, ...this.summaries.filter((s) => s.id !== summary.id)].sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
