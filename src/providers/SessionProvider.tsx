import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { useBindings } from "@opentui/keymap/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router";
import type { MessageType } from "../components/Message";
import { orchestrator } from "../tools/harness-orchestrator";
import { useTheme } from "../hooks/useThemeMode";
import { type ModelContextValue, useModels } from "./ModelProvider";
import {
  capStoredMessages,
  capStoredSessions,
  normalizeStoredSessions,
  type StoredSessionRecord,
} from "./session-store";
import { useToast } from "./ToastProvider";

export type Session = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  modelId?: string;
};

type StoredSession = StoredSessionRecord;

export type SessionContextValue = {
  sessions: Session[];
  currentSessionId: string | null;
  isOpen: boolean;
  togglePicker: () => void;
  selectSession: (id: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  /** Start a fresh empty session and return to the home screen. */
  newSession: () => Promise<void>;
  /** Delete a session and, if it was active, open the nearest remaining tab. */
  closeSession: (id: string) => Promise<void>;
  refreshSessions: () => Promise<void>;
};

/** Streaming writes a bot message many times a second; coalesce them. */
const SAVE_DEBOUNCE_MS = 300;
const TITLE_MAX_LENGTH = 60;

/**
 * Per-repo session store, alongside REPO_MAP.json and MEMORY.MD:
 *   ~/.tensor/<repo-folder>/SESSIONS.json
 * The file is an array of session objects; each object keeps its own `messages`.
 */
const SESSIONS_FILE = path.join(
  os.homedir(),
  ".tensor",
  path.basename(process.cwd()),
  "SESSIONS.json",
);

const readStore = async (): Promise<StoredSession[]> => {
  try {
    const raw: unknown = JSON.parse(await readFile(SESSIONS_FILE, "utf8"));
    // `normalizeStoredSessions` accepts the current array plus the older
    // wrappers/maps/message shapes, so an upgrade never hides saved sessions.
    return normalizeStoredSessions(raw);
  } catch {
    return []; // no store yet, or the file is corrupt
  }
};

const writeStore = async (sessions: StoredSession[]): Promise<void> => {
  await mkdir(path.dirname(SESSIONS_FILE), { recursive: true });
  await writeFile(SESSIONS_FILE, JSON.stringify(sessions, null, 2), "utf8");
};

const fallbackTitle = (_messages: MessageType[]): string => "New session";

const cleanTitle = (raw: string): string => {
  const firstLine = raw.trim().split("\n")[0]?.trim() ?? "";
  const title = firstLine.replace(/^["'`]+|["'`]+$/g, "").replace(/[.:;]+$/, "");
  return title.length > TITLE_MAX_LENGTH ? `${title.slice(0, TITLE_MAX_LENGTH - 1)}…` : title;
};

const generateTitle = async (messages: MessageType[], modelId: string): Promise<string | null> => {
  const firstUser = messages.find((message) => message.type === "user" && message.msg.trim());
  if (!firstUser) return null;

  const request = firstUser.msg.replace(/\s+/g, " ").trim().slice(0, 2000);
  const response = await orchestrator.getAgentShallowResponse(
    `Write a short title (3-6 words) for a coding chat that starts with this user request. ` +
    `Return only the title, with no quotes or trailing punctuation.\n\n${request}`,
    [],
    modelId,
  );

  return cleanTitle(response) || null;
};

const loadSessions = async (): Promise<Session[]> => {
  const stored = await readStore();
  return stored
    .map((session) => ({
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(session.modelId ? { modelId: session.modelId } : {}),
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
};

const readSession = async (id: string): Promise<StoredSession | null> =>
  (await readStore()).find((session) => session.id === id) ?? null;

const timeAgo = (ts: number) => {
  if (!ts) return "";
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};

const SessionContext = createContext<SessionContextValue | null>(null);

export const useSessions = () => {
  const context = useContext(SessionContext);
  if (!context) {
    throw new Error("useSessions must be used within a SessionProvider");
  }
  return context;
};

export const SessionPicker = () => {
  const t = useTheme();
  const { isOpen, togglePicker, sessions, currentSessionId, selectSession, closeSession } =
    useSessions();
  const { respLoading } = useModels() as ModelContextValue;
  const toast = useToast();

  const [selectedIndex, setSelectedIndex] = useState(0);

  const busy = useCallback(() => {
    if (!respLoading) return false;
    toast?.show("Stop the running turn before switching sessions", "error");
    return true;
  }, [respLoading, toast]);

  // reset the cursor every time the picker opens
  useEffect(() => {
    if (isOpen) {
      setSelectedIndex(0);
    }
  }, [isOpen]);

  // keep the cursor in range after a delete / refresh
  useEffect(() => {
    setSelectedIndex((prev) => Math.min(prev, Math.max(0, sessions.length - 1)));
  }, [sessions.length]);

  // hooks must run on every render, so this sits above the early return
  useBindings(
    () => ({
      priority: 3,
      enabled: isOpen,
      commands: [
        {
          name: "move_up",
          run() {
            setSelectedIndex((prev) => Math.max(0, prev - 1));
          },
        },
        {
          name: "move_down",
          run() {
            setSelectedIndex((prev) => Math.min(sessions.length - 1, prev + 1));
          },
        },
        {
          name: "select",
          run() {
            const session = sessions[selectedIndex];
            if (!session || busy()) return;
            void selectSession(session.id);
          },
        },
        {
          name: "delete",
          run() {
            const session = sessions[selectedIndex];
            if (!session || busy()) return;
            void closeSession(session.id);
          },
        },
        {
          name: "close",
          run() {
            togglePicker();
          },
        },
      ],
      bindings: [
        { key: "up", cmd: "move_up" },
        { key: "down", cmd: "move_down" },
        { key: "return", cmd: "select" },
        { key: "ctrl+d", cmd: "delete" },
        { key: "ctrl+x", cmd: "close" },
      ],
    }),
    [isOpen, sessions, selectedIndex, selectSession, closeSession, togglePicker, busy],
  );

  if (!isOpen) return null;

  return (
    <box width="100%" paddingX={2} paddingBottom={1}>
      <box
        border
        borderColor={t.line}
        backgroundColor={t.surface}
        flexDirection="column"
        width="100%"
      >
        <box flexDirection="row" justifyContent="space-between" paddingX={1}>
          <text fg={t.inkMuted}>Resume Session</text>
          <text fg={t.inkFaint}>↑↓ navigate · Enter open · Ctrl+D delete · Ctrl+X close</text>
        </box>

        <box flexDirection="column">
          {sessions.length === 0 ? (
            <box paddingX={1}>
              <text fg={t.inkFaint}>No sessions yet.</text>
            </box>
          ) : (
            sessions.map((session, index) => {
              const isSelected = index === selectedIndex;
              const isActive = session.id === currentSessionId;
              return (
                <box
                  key={session.id}
                  flexDirection="row"
                  alignItems="center"
                  paddingX={1}
                  backgroundColor={isSelected ? t.surfaceRaised : "transparent"}
                >
                  <text fg={isSelected ? t.codeInk : t.ink} flexGrow={1}>
                    {isSelected ? "› " : "  "}
                    {session.title}
                  </text>
                  <text fg={isActive ? t.accentGreen : t.inkFaint}>
                    {isActive ? "active · " : ""}
                    {timeAgo(session.updatedAt)}
                  </text>
                </box>
              );
            })
          )}
        </box>

        <box paddingX={1} border={["top"]} borderColor={t.line}>
          <text fg={t.inkFaint}>
            <span fg={t.inkMuted}>/resume</span> — jump back into a previous session
          </text>
        </box>
      </box>
    </box>
  );
};

const SessionProvider = ({ children }: { children: React.ReactNode }) => {
  const navigate = useNavigate();
  const {
    sessionMessages,
    setSessionMessages,
    activeModel,
    models,
    setActiveModel,
    clearUndoHistory,
    captureTokenSnapshot,
    restoreTokenSnapshot,
    isPlanMode,
    setIsPlanMode,
    ensureSessionRuntime,
    activateSessionRuntime,
    adoptActiveRuntime,
    deleteSessionRuntime,
    setSessionDesiredModelId,
    getSessionRuntime,
    setSessionMeta,
    registerBackgroundPersist,
  } = useModels() as ModelContextValue;

  const [sessions, setSessions] = useState<Session[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [isOpen, setIsOpen] = useState<boolean>(false);

  const currentSessionIdRef = useRef<string | null>(null);
  const messagesRef = useRef<MessageType[]>([]);
  const titleRef = useRef<string>("");
  const createdAtRef = useRef<number>(0);
  const activeModelRef = useRef(activeModel);
  activeModelRef.current = activeModel;
  // Read through a ref inside persist(): the debounced write must capture the
  // mode at save time, not the render that scheduled it.
  const planModeRef = useRef(isPlanMode);
  planModeRef.current = isPlanMode;

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  /** Invalidates pending writes/title requests when the active session changes. */
  const epochRef = useRef(0);
  /** Set while a selected session's messages are being dropped into ModelProvider. */
  const hydratingRef = useRef(false);
  /** An eagerly-created empty tab should stay selected until first message. */
  const emptySessionRef = useRef<string | null>(null);
  /** Prevent duplicate auto-title requests for the same session. */
  const titleRequestedSessionRef = useRef<string | null>(null);

  const togglePicker = useCallback(() => {
    setIsOpen((prev) => !prev);
  }, []);

  const cancelPendingSave = useCallback(() => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  /**
   * Write the current session into SESSIONS.json, after any earlier write
   * settles. Each session keeps at most MAX_STORED_MESSAGES messages: an older
   * message is dropped when a new one would push the transcript past the cap.
   */
  const persist = useCallback(
    (id: string, epoch: number) => {
      writeChainRef.current = writeChainRef.current
        .catch(() => { })
        .then(async () => {
          if (epoch !== epochRef.current || currentSessionIdRef.current !== id) return;

          const payload: StoredSession = {
            id,
            title: titleRef.current || "New session",
            createdAt: createdAtRef.current || Date.now(),
            updatedAt: Date.now(),
            messages: capStoredMessages(messagesRef.current),
            // Captured while this session is still active, so resuming restores
            // its context meter and plan/build mode instead of the previous
            // session's values.
            tokenSnapshot: captureTokenSnapshot(),
            mode: planModeRef.current ? "plan" : "build",
            modelId: activeModelRef.current?.id,
          };

          const store = await readStore();
          const index = store.findIndex((session) => session.id === id);
          if (index === -1) {
            // New session: enforce the per-repo cap by dropping the oldest one.
            store.unshift(payload);
            await writeStore(capStoredSessions(store));
          } else {
            store[index] = payload;
            await writeStore(store);
          }
        });

      return writeChainRef.current;
    },
    [captureTokenSnapshot],
  );

  const removeStoredSession = useCallback((id: string) => {
    writeChainRef.current = writeChainRef.current
      .catch(() => { })
      .then(async () => {
        const store = await readStore();
        await writeStore(store.filter((session) => session.id !== id));
      });

    return writeChainRef.current;
  }, []);

  const scheduleSave = useCallback(() => {
    const id = currentSessionIdRef.current;
    if (!id) return;

    cancelPendingSave();
    const epoch = epochRef.current;
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      void persist(id, epoch);
    }, SAVE_DEBOUNCE_MS);
  }, [cancelPendingSave, persist]);

  const startSession = useCallback(
    (messages: MessageType[]) => {
      const id = crypto.randomUUID();
      const createdAt = Date.now();
      const title = fallbackTitle(messages);
      const epoch = ++epochRef.current;

      // Adopt the active runtime in-place so an already-running turn and its
      // messages stay attached to the newly-created session record. Seed it
      // with the transcript that created the session so the auto-turn effect
      // can answer the prompt that started it.
      adoptActiveRuntime(id, messages);

      currentSessionIdRef.current = id;
      titleRef.current = title;
      createdAtRef.current = createdAt;
      messagesRef.current = messages;
      setCurrentSessionId(id);
      setSessions((prev) =>
        capStoredSessions([{ id, title, createdAt, updatedAt: createdAt }, ...prev]),
      );

      // Save the transcript immediately with the fallback title, then let the
      // model replace it. A failed title call leaves the fallback in place.
      void persist(id, epoch);

      const modelId = activeModelRef.current?.id;
      if (!modelId) return;

      titleRequestedSessionRef.current = id;
      void generateTitle(messages, modelId)
        .then((generated) => {
          if (!generated) return;
          if (epoch !== epochRef.current || currentSessionIdRef.current !== id) return;

          titleRef.current = generated;
          setSessions((prev) =>
            prev.map((session) =>
              session.id === id ? { ...session, title: generated, updatedAt: Date.now() } : session,
            ),
          );
          void persist(id, epoch);
        })
        .catch(() => {
          // Keep the fallback title; title generation must never break a turn.
        });
    },
    [adoptActiveRuntime, persist],
  );

  const refreshSessions = useCallback(async () => {
    setSessions(await loadSessions());
  }, []);
  const selectSession = useCallback(
    async (id: string) => {
      setIsOpen(false);
      if (id === currentSessionIdRef.current) return;

      // Leaving a session keeps it: flush its latest transcript, don't delete it.
      const previousId = currentSessionIdRef.current;
      cancelPendingSave();
      if (previousId) {
        // must run before the epoch bump, since persist() bails on a stale epoch
        await persist(previousId, epochRef.current).catch(() => { });
      }
      // The ACP chat belonged to the session being left. Delete it now so the
      // next session starts a fresh vendor chat instead of continuing this one.
      void orchestrator.endAcpChats();
      epochRef.current += 1;
      await writeChainRef.current.catch(() => { });

      const stored = await readSession(id);
      if (!stored) {
        // The target vanished from disk. Drop it from the list and stay in the
        // current session; the flush above already saved it and the epoch bump
        // is harmless because scheduleSave reads the epoch fresh.
        setSessions((prev) => prev.filter((session) => session.id !== id));
        return;
      }

      // Switch the active runtime before hydrating so per-session state is
      // isolated. activateSessionRuntime snapshots the old runtime and loads the
      // target runtime's in-memory state. hydratingRef prevents the sessionMessages
      // effect from treating the hydration as a new session.
      hydratingRef.current = true;
      ensureSessionRuntime(id);
      activateSessionRuntime(id);

      const runtime = getSessionRuntime(id);
      const hasLiveState = Boolean(runtime && (runtime.messages.length > 0 || runtime.respLoading));

      // Restore per-session model. Live runtimes already carry their model; when
      // hydrating from disk, prefer the stored modelId so tabs don't inherit the
      // previously active tab's model.
      if (!hasLiveState) {
        if (stored.modelId) {
          const storedModel = models.find((m) => m.id === stored.modelId);
          if (storedModel) {
            setActiveModel(storedModel);
          } else {
            // Models may not be loaded yet; keep desired id for reconciliation.
            setSessionDesiredModelId(id, stored.modelId);
          }
        }
      }

      if (!hasLiveState) {
        // Restore the counters and mode captured with this transcript before the
        // next turn can overwrite them. Legacy sessions without a snapshot reset
        // to zero; without a saved mode the current mode is kept.
        restoreTokenSnapshot(stored.tokenSnapshot ?? null);
        if (stored.mode) setIsPlanMode(stored.mode === "plan");
        clearUndoHistory();
        // activateSessionRuntime already triggered one hydration effect; consume
        // this second setSessionMessages as well.
        hydratingRef.current = true;
        setSessionMessages(stored.messages);
      }

      currentSessionIdRef.current = id;
      titleRef.current = stored.title;
      createdAtRef.current = stored.createdAt;
      messagesRef.current = hasLiveState ? (runtime?.messages ?? stored.messages) : stored.messages;
      setCurrentSessionId(id);
      setSessions((prev) =>
        prev.map((session) =>
          session.id === id
            ? { ...session, title: stored.title, updatedAt: stored.updatedAt }
            : session,
        ),
      );

      navigate("/new-session", { replace: true, state: null });
    },
    [
      activateSessionRuntime,
      cancelPendingSave,
      clearUndoHistory,
      ensureSessionRuntime,
      getSessionRuntime,
      models,
      navigate,
      persist,
      restoreTokenSnapshot,
      setActiveModel,
      setIsPlanMode,
      setSessionDesiredModelId,
      setSessionMessages,
    ],
  );
  const deleteSession = useCallback(
    async (id: string) => {
      if (id === currentSessionIdRef.current) {
        cancelPendingSave();
        epochRef.current += 1;
        await writeChainRef.current.catch(() => { });
        currentSessionIdRef.current = null;
        titleRef.current = "";
        createdAtRef.current = 0;
        setCurrentSessionId(null);
        clearUndoHistory();
        // Deleting the active session also deletes the vendor chat it created.
        void orchestrator.endAcpChats();
        // Its counters belong to the deleted transcript; do not leak them into
        // the next session started from this window.
        restoreTokenSnapshot(null);
      }

      if (emptySessionRef.current === id) emptySessionRef.current = null;
      deleteSessionRuntime(id);
      await removeStoredSession(id).catch(() => { });
      setSessions((prev) => prev.filter((session) => session.id !== id));
    },
    [
      cancelPendingSave,
      clearUndoHistory,
      deleteSessionRuntime,
      removeStoredSession,
      restoreTokenSnapshot,
    ],
  );

  /** Start a fresh empty session and return to the home screen. */
  const newSession = useCallback(async () => {
    setIsOpen(false);
    const previousId = currentSessionIdRef.current;
    // Avoid creating duplicate empty tabs, but always allow a new tab when no
    // session is active (e.g. the Home screen before the first message).
    if (
      previousId !== null &&
      messagesRef.current.length === 0 &&
      emptySessionRef.current === previousId
    ) {
      navigate("/new-session", { replace: true, state: null });
      return;
    }
    cancelPendingSave();
    if (previousId) {
      // Flush the transcript before detaching from it.
      await persist(previousId, epochRef.current).catch(() => { });
    }
    // The vendor ACP chat belonged to the session being left.
    void orchestrator.endAcpChats();
    epochRef.current += 1;
    await writeChainRef.current.catch(() => { });

    const id = crypto.randomUUID();
    const createdAt = Date.now();
    hydratingRef.current = true;
    ensureSessionRuntime(id);
    activateSessionRuntime(id);
    // activateSessionRuntime hydrated the fresh runtime's empty messages; consume
    // this explicit reset too so the sessionMessages effect ignores it.
    hydratingRef.current = true;
    setSessionMessages([]);
    restoreTokenSnapshot(null);
    clearUndoHistory();

    currentSessionIdRef.current = id;
    titleRef.current = "New session";
    createdAtRef.current = createdAt;
    messagesRef.current = [];
    emptySessionRef.current = id;
    setCurrentSessionId(id);
    setSessions((prev) =>
      capStoredSessions([{ id, title: "New session", createdAt, updatedAt: createdAt }, ...prev]),
    );
    void persist(id, epochRef.current);
    navigate("/new-session", { replace: true, state: null });
  }, [
    activateSessionRuntime,
    cancelPendingSave,
    clearUndoHistory,
    ensureSessionRuntime,
    navigate,
    persist,
    restoreTokenSnapshot,
    setSessionMessages,
  ]);

  /**
   * Delete a session. When it was the active one, open the nearest remaining
   * session so the tab strip never lands on a transcript that no longer exists.
   */
  const closeSession = useCallback(
    async (id: string) => {
      const wasActive = id === currentSessionIdRef.current;
      const remaining = sessions.filter((session) => session.id !== id);
      await deleteSession(id);
      if (!wasActive) return;

      const next = remaining[0];
      if (next) {
        await selectSession(next.id);
        return;
      }
      restoreTokenSnapshot(null);
      setSessionMessages([]);
      navigate("/new-session", { replace: true, state: null });
    },
    [deleteSession, navigate, restoreTokenSnapshot, selectSession, sessions, setSessionMessages],
  );

  // Persist the live transcript. Empty messages mean the user left the session
  // (/new, /clear, Home mount): keep the saved session but detach from it so the
  // next message starts a fresh one instead of overwriting the old transcript.
  useEffect(() => {
    messagesRef.current = sessionMessages;

    if (hydratingRef.current) {
      hydratingRef.current = false;
      return;
    }

    if (sessionMessages.length === 0) {
      cancelPendingSave();
      const id = currentSessionIdRef.current;
      if (id !== null) {
        // Keep an eagerly-created empty tab alive; detach only when the user
        // explicitly cleared/navigated away from a session that had messages.
        if (emptySessionRef.current === id) {
          void persist(id, epochRef.current);
          return;
        }
        epochRef.current += 1;
        currentSessionIdRef.current = null;
        titleRef.current = "";
        createdAtRef.current = 0;
        setCurrentSessionId(null);
        // Leaving the transcript ends the session: remove its vendor ACP chat.
        void orchestrator.endAcpChats();
      }
      return;
    }

    if (!currentSessionIdRef.current) {
      startSession(sessionMessages);
      return;
    }

    const id = currentSessionIdRef.current;
    const wasEmpty = emptySessionRef.current === id;
    if (wasEmpty) {
      emptySessionRef.current = null;
    }
    scheduleSave();

    if (id && titleRef.current === "New session" && titleRequestedSessionRef.current !== id) {
      const modelId = activeModelRef.current?.id;
      const firstUser = sessionMessages.find((m) => m.type === "user" && m.msg.trim());
      if (modelId && firstUser) {
        titleRequestedSessionRef.current = id;
        const epoch = epochRef.current;
        void generateTitle(sessionMessages, modelId)
          .then((generated) => {
            if (!generated) return;
            if (epoch !== epochRef.current || currentSessionIdRef.current !== id) return;
            titleRef.current = generated;
            setSessions((prev) =>
              prev.map((session) =>
                session.id === id ? { ...session, title: generated, updatedAt: Date.now() } : session,
              ),
            );
            void persist(id, epoch);
          })
          .catch(() => {
            // Keep fallback title; title generation must never break a turn.
          });
      }
    }
  }, [sessionMessages, cancelPendingSave, startSession, scheduleSave, persist]);

  // Persist model changes per session.
  useEffect(() => {
    if (hydratingRef.current || !currentSessionIdRef.current) return;
    scheduleSave();
  }, [activeModel, scheduleSave]);

  // Keep ModelProvider's cross-session roster in sync with session titles/models.
  // Also ensure runtimes exist for saved sessions so cross-session handoff can target them.
  // Only seed desiredModelId for newly-created runtimes; never clobber a user-selected model.
  useEffect(() => {
    for (const s of sessions) {
      setSessionMeta(s.id, { title: s.title });
      const existed = !!getSessionRuntime(s.id);
      ensureSessionRuntime(s.id);
      if (!existed && s.modelId) setSessionDesiredModelId(s.id, s.modelId);
    }
  }, [ensureSessionRuntime, getSessionRuntime, sessions, setSessionDesiredModelId, setSessionMeta]);

  // Persist background runtime messages (handed-off tasks running in inactive tabs).
  useEffect(() => {
    registerBackgroundPersist((id, messages) => {
      writeChainRef.current = writeChainRef.current
        .catch(() => {})
        .then(async () => {
          if (id === currentSessionIdRef.current) return;
          const store = await readStore();
          const index = store.findIndex((s) => s.id === id);
          if (index === -1) return;
          const prev = store[index];
          if (!prev) return;
          store[index] = {
            ...prev,
            messages: capStoredMessages(messages),
            updatedAt: Date.now(),
          };
          await writeStore(store);
        });
    });
    return () => registerBackgroundPersist(null);
  }, [registerBackgroundPersist]);

  // Load saved sessions on launch so the tab strip shows previous work without
  // having to open the picker first.
  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  // always show fresh data when the picker opens
  useEffect(() => {
    if (isOpen) void refreshSessions();
  }, [isOpen, refreshSessions]);

  // Do not let a debounced write lose the last messages on process teardown.
  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
      const id = currentSessionIdRef.current;
      if (id) {
        void persist(id, epochRef.current);
      }
      // Best-effort: the component tree is going away, so the ACP chat for this
      // session should not outlive it in the vendor's history.
      void orchestrator.endAcpChats();
    };
  }, [persist]);

  const value = useMemo(
    () => ({
      sessions,
      currentSessionId,
      isOpen,
      togglePicker,
      selectSession,
      deleteSession,
      newSession,
      closeSession,
      refreshSessions,
    }),
    [
      sessions,
      currentSessionId,
      isOpen,
      togglePicker,
      selectSession,
      deleteSession,
      newSession,
      closeSession,
      refreshSessions,
    ],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
};

export default SessionProvider;
