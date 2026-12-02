import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { capStoredMessages, normalizeStoredSessions } from "../providers/session-store";
import { normalizeTokenSnapshot } from "../tools/token-snapshot";
import type { SessionMode, SessionRecord, SessionSummary } from "./types";

const MAX_SESSIONS = 15;

export const sessionsDir = (cwd = process.cwd()): string =>
  path.join(os.homedir(), ".tensor", path.basename(cwd), "sessions");

export const legacySessionsFile = (cwd = process.cwd()): string =>
  path.join(os.homedir(), ".tensor", path.basename(cwd), "SESSIONS.json");

const indexFile = (cwd = process.cwd()): string => path.join(sessionsDir(cwd), "index.json");
const recordFile = (id: string, cwd = process.cwd()): string =>
  path.join(sessionsDir(cwd), `${encodeURIComponent(id)}.json`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const toMode = (value: unknown): SessionMode => (value === "build" ? "build" : "plan");

const toSummary = (value: unknown): SessionSummary | null => {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) return null;
  const createdAt = typeof value.createdAt === "number" ? value.createdAt : 0;
  const updatedAt = typeof value.updatedAt === "number" ? value.updatedAt : createdAt;
  return {
    id: value.id,
    title: typeof value.title === "string" && value.title.trim() ? value.title : "Untitled session",
    createdAt,
    updatedAt,
    status:
      value.status === "running" ||
      value.status === "waiting_input" ||
      value.status === "error" ||
      value.status === "closed"
        ? value.status
        : "idle",
    mode: toMode(value.mode),
    cwd: typeof value.cwd === "string" && value.cwd ? value.cwd : process.cwd(),
    worktree:
      isRecord(value.worktree) &&
      typeof value.worktree.path === "string" &&
      typeof value.worktree.branch === "string"
        ? { path: value.worktree.path, branch: value.worktree.branch }
        : null,
    activeTurnId: typeof value.activeTurnId === "string" ? value.activeTurnId : null,
    unread: typeof value.unread === "number" && value.unread > 0 ? Math.floor(value.unread) : 0,
    lastError: typeof value.lastError === "string" ? value.lastError : null,
  };
};

const toRecord = (value: unknown): SessionRecord | null => {
  const summary = toSummary(value);
  if (!summary || !isRecord(value)) return null;
  const messages = Array.isArray(value.messages)
    ? capStoredMessages(value.messages as never[])
    : [];
  const tokenSnapshot = normalizeTokenSnapshot(value.tokenSnapshot) ?? undefined;
  return { ...summary, messages, ...(tokenSnapshot ? { tokenSnapshot } : {}) };
};

const atomicWriteJson = async (file: string, value: unknown): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await rename(tmp, file);
};

export async function readSessionIndex(cwd = process.cwd()): Promise<SessionSummary[]> {
  try {
    const raw = JSON.parse(await readFile(indexFile(cwd), "utf8")) as unknown;
    const entries = Array.isArray(raw)
      ? raw
      : isRecord(raw) && Array.isArray(raw.sessions)
        ? raw.sessions
        : [];
    return entries
      .map(toSummary)
      .filter((s): s is SessionSummary => s !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

export async function readSessionRecord(
  id: string,
  cwd = process.cwd(),
): Promise<SessionRecord | null> {
  try {
    const raw = JSON.parse(await readFile(recordFile(id, cwd), "utf8")) as unknown;
    return toRecord(raw);
  } catch {
    return null;
  }
}

export async function writeSessionRecord(
  record: SessionRecord,
  cwd = process.cwd(),
): Promise<void> {
  const capped: SessionRecord = {
    ...record,
    messages: capStoredMessages(record.messages),
  };
  await atomicWriteJson(recordFile(capped.id, cwd), capped);
  const summaries = await readSessionIndex(cwd);
  const summary = toSummary(capped);
  if (!summary) return;
  const next = [summary, ...summaries.filter((s) => s.id !== capped.id)].slice(0, MAX_SESSIONS);
  await atomicWriteJson(indexFile(cwd), next);
}

export async function deleteSessionRecord(id: string, cwd = process.cwd()): Promise<void> {
  const summaries = await readSessionIndex(cwd);
  await atomicWriteJson(
    indexFile(cwd),
    summaries.filter((s) => s.id !== id),
  );
  try {
    await (await import("node:fs/promises")).rm(recordFile(id, cwd), { force: true });
  } catch {
    // index is the source of truth for listings; a missing record file is harmless
  }
}

export async function migrateLegacySessions(cwd = process.cwd()): Promise<SessionRecord[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(legacySessionsFile(cwd), "utf8"));
  } catch {
    return [];
  }
  const legacy = normalizeStoredSessions(raw).slice(0, MAX_SESSIONS);
  const records: SessionRecord[] = legacy.map((session) => ({
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    status: "idle",
    mode: session.mode === "build" ? "build" : "plan",
    cwd,
    worktree: null,
    activeTurnId: null,
    unread: 0,
    lastError: null,
    messages: capStoredMessages(session.messages),
    ...(session.tokenSnapshot ? { tokenSnapshot: session.tokenSnapshot } : {}),
  }));
  for (const record of records) await writeSessionRecord(record, cwd);
  return records;
}
