import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export type SubagentChatMessage = {
  id: number;
  type?: "user" | "bot" | "error" | "notice" | null;
  msg: string;
  model?: string;
};

const dir = () => path.join(process.cwd(), ".tensor", "subagent-chats");
const file = (sessionId: string) => path.join(dir(), `${sessionId}.json`);

export async function appendSubagentChat(sessionId: string, msg: SubagentChatMessage): Promise<void> {
  if (!sessionId) return;
  await mkdir(dir(), { recursive: true });
  const existing = await readSubagentChat(sessionId);
  existing.push(msg);
  await writeFile(file(sessionId), JSON.stringify(existing, null, 2), "utf8");
}

export async function readSubagentChat(sessionId: string): Promise<SubagentChatMessage[]> {
  if (!sessionId) return [];
  try {
    const raw = JSON.parse(await readFile(file(sessionId), "utf8"));
    return Array.isArray(raw) ? raw as SubagentChatMessage[] : [];
  } catch {
    return [];
  }
}

export async function deleteSubagentChat(sessionId: string): Promise<void> {
  if (!sessionId) return;
  try { await rm(file(sessionId), { force: true }); } catch {}
}

export async function writeSubagentChat(sessionId: string, messages: SubagentChatMessage[]): Promise<void> {
  if (!sessionId) return;
  await mkdir(dir(), { recursive: true });
  await writeFile(file(sessionId), JSON.stringify(messages, null, 2), "utf8");
}
