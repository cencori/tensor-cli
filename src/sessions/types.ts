import type { MessageType } from "../components/Message";
import type { TokenSnapshot } from "../tools/token-snapshot";

export type SessionStatus = "idle" | "running" | "waiting_input" | "error" | "closed";

export type SessionMode = "plan" | "build";

export type SessionWorktree = {
  path: string;
  branch: string;
};

/** Cheap summary used by tabs/pickers; safe to keep in an index. */
export type SessionSummary = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  status: SessionStatus;
  mode: SessionMode;
  cwd: string;
  worktree?: SessionWorktree | null;
  activeTurnId?: string | null;
  unread: number;
  lastError?: string | null;
};

/** Full persisted session record. */
export type SessionRecord = SessionSummary & {
  messages: MessageType[];
  tokenSnapshot?: TokenSnapshot;
};

export type SessionCreateOptions = {
  id?: string;
  title?: string;
  cwd?: string;
  mode?: SessionMode;
  worktree?: SessionWorktree | null;
};

export type SessionListener = () => void;
