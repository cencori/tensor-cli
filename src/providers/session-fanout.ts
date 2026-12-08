import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const FILE = path.join(os.homedir(), ".tensor", "session-fanout.json");

type Listener = () => void;
const listeners = new Set<Listener>();

export function subscribeSessionFanout(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function emit() { for (const l of [...listeners]) l(); }

export function isSessionFanoutEnabled(): boolean {
  try {
    if (!existsSync(FILE)) return true; // default enabled
    const raw = JSON.parse(readFileSync(FILE, "utf8"));
    return raw?.enabled !== false;
  } catch {
    return true;
  }
}

export function setSessionFanoutEnabled(enabled: boolean): void {
  mkdirSync(path.dirname(FILE), { recursive: true });
  writeFileSync(FILE, JSON.stringify({ enabled }, null, 2) + "\n", "utf8");
  emit();
}

export function toggleSessionFanout(): boolean {
  const next = !isSessionFanoutEnabled();
  setSessionFanoutEnabled(next);
  return next;
}

export type FanoutSessionApi = {
  createChildSession: (input: { parentId: string; title: string; worktree: { path: string; branch: string }; modelId?: string }) => Promise<{ id: string }>;
  updateSessionState: (id: string, patch: { state?: "running" | "waiting_for_approval" | "completed" | "failed" | "stopped" | "idle"; pendingApproval?: { summary: string } }) => Promise<void>;
};

let fanoutApi: FanoutSessionApi | null = null;
export function registerSessionFanoutApi(api: FanoutSessionApi | null) { fanoutApi = api; }
export function getSessionFanoutApi() { return fanoutApi; }

let activeSessionId: string | null = null;
let activeSessionIsChild = false;
export function setActiveFanoutSession(id: string | null, isChild = false) { activeSessionId = id; activeSessionIsChild = isChild; }
export function getActiveFanoutSessionId() { return activeSessionId; }
export function getActiveSessionIsChild() { return activeSessionIsChild; }

const killChildHandlers = new Set<(sessionId: string) => Promise<void>>();
export function registerKillChildSession(fn: ((sessionId: string) => Promise<void>) | null) {
  if (!fn) return () => {};
  killChildHandlers.add(fn);
  return () => { killChildHandlers.delete(fn); };
}
export async function killChildSessionProcess(sessionId: string) {
  for (const fn of [...killChildHandlers]) { try { await fn(sessionId); } catch {} }
}

let sessionAppendApi: ((sessionId: string, msg: any) => Promise<void>) | null = null;
export function registerSessionAppendApi(api: ((sessionId: string, msg: any) => Promise<void>) | null): void {
  sessionAppendApi = api;
}
export function getSessionAppendApi() {
  return sessionAppendApi;
}
