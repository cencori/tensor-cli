import { TextAttributes } from "@opentui/core";
import { useBindings } from "@opentui/keymap/react";
import { useCallback, useMemo, useState } from "react";
import { type DialogContextValue, useDialog } from "../../providers/DialogProvider";
import { useMinimalist } from "../../providers/MinimalistProvider";
import { type ModelContextValue, useModels } from "../../providers/ModelProvider";
import { type SessionContextValue, useSessions } from "../../providers/SessionProvider";
import { useThemePicker } from "../../providers/ThemePickerProvider";
import { type ToastContextValue, useToast } from "../../providers/ToastProvider";
import { orderSessionTabs, truncateTabTitle } from "./session-tabs";
import { isTopLevelSession, sessionNeedsAttention } from "../../providers/session-attention";

const TITLE_MAX = 14;
/** Alt+1..9 jump straight to that tab. */
const QUICK_TAB_COUNT = 9;

/**
 * Session tab strip. Every saved/created session is listed (wrapping onto more
 * rows when needed) so switching, closing, and adding tabs always works, even
 * while a new empty session is active. Multiple sessions can run concurrently;
 * running sessions show a dot.
 */
const SessionTabs = () => {
  const { sessions, currentSessionId, selectSession, closeSession, newSession, jumpToNextWaiting } =
    useSessions() as SessionContextValue;
  const { runningSessionIds, handoffRunningSessionIds } = useModels() as ModelContextValue;
  const { currentTheme: t } = useThemePicker();
  const { isMinimalist } = useMinimalist();
  const { currentDialog } = useDialog() as DialogContextValue;
  const toast = useToast() as ToastContextValue | null;

  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [hoveredPlus, setHoveredPlus] = useState(false);
  const running = useMemo(() => new Set(runningSessionIds), [runningSessionIds]);
  const handoffRunning = useMemo(
    () => new Set(handoffRunningSessionIds ?? []),
    [handoffRunningSessionIds],
  );
  const topLevelSessions = useMemo(() => sessions.filter((s) => isTopLevelSession(s)), [sessions]);
  const ordered = useMemo(() => orderSessionTabs(topLevelSessions), [topLevelSessions]);

  const openTab = useCallback(
    (id: string) => {
      if (id === currentSessionId) return;
      void selectSession(id);
    },
    [currentSessionId, selectSession],
  );

  const removeTab = useCallback(
    (id: string) => {
      if (running.has(id)) {
        toast?.show("Stop the running turn before closing this session", "error");
        return;
      }
      void closeSession(id);
    },
    [closeSession, running, toast],
  );

  const addTab = useCallback(() => {
    void newSession();
  }, [newSession]);

  const cycleTab = useCallback(
    (delta: number) => {
      if (ordered.length < 2) return;
      const index = ordered.findIndex((session) => session.id === currentSessionId);
      const base = index === -1 ? (delta > 0 ? -1 : 0) : index;
      const next = (base + delta + ordered.length) % ordered.length;
      const target = ordered[next];
      if (target) openTab(target.id);
    },
    [currentSessionId, openTab, ordered],
  );

  useBindings(
    () => ({
      priority: 1,
      enabled: currentDialog === null,
      commands: [
        { name: "session_new", run: addTab },
        {
          name: "session_close",
          run: () => {
            if (currentSessionId) removeTab(currentSessionId);
          },
        },
        { name: "session_next", run: () => cycleTab(1) },
        { name: "session_prev", run: () => cycleTab(-1) },
        ...Array.from({ length: QUICK_TAB_COUNT }, (_, i) => ({
          name: `session_jump_${i + 1}`,
          run: () => {
            const target = ordered[i];
            if (target) openTab(target.id);
          },
        })),
      ],
      bindings: [
        { key: "ctrl+t", cmd: "session_new" },
        { key: "ctrl+w", cmd: "session_close" },
        { key: "ctrl+tab", cmd: "session_next" },
        { key: "ctrl+shift+tab", cmd: "session_prev" },
        { key: "alt+n", cmd: "session_next_waiting" },
        ...Array.from({ length: QUICK_TAB_COUNT }, (_, i) => ({
          key: `alt+${i + 1}`,
          cmd: `session_jump_${i + 1}`,
        })),
      ],
    }),
    [currentDialog, currentSessionId, addTab, removeTab, cycleTab, openTab, ordered],
  );

  return (
    <box
      flexDirection="row"
      flexWrap="wrap"
      alignItems="center"
      width="100%"
      paddingY={2}
      paddingX={1}
      paddingTop={1}
      gap={1}
      backgroundColor={isMinimalist ? "transparent" : t.canvas}
    >
      <text fg={t.inkFaint}>sessions</text>
      {ordered.map((session) => {
        const active = session.id === currentSessionId;
        const hovered = hoveredId === session.id;
        const isRunning = running.has(session.id);
        return (
          // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithMouseEvents: OpenTUI renderables expose terminal mouse/focus events, not DOM roles or focus callbacks.
          <box
            key={session.id}
            flexDirection="row"
            alignItems="center"
            flexShrink={0}
            paddingX={1}
            backgroundColor={active ? t.surfaceRaised : hovered ? t.surface : "transparent"}
            onMouseOver={() => setHoveredId(session.id)}
            onMouseOut={() => setHoveredId((prev) => (prev === session.id ? null : prev))}
            onMouseUp={() => openTab(session.id)}
          >
            {isRunning ? (
              handoffRunning.has(session.id) ? (
                <box flexDirection="row">
                  <spinner name="dots" color="#f59e0b" />
                  <text> </text>
                </box>
              ) : (
                <text fg={t.accentGreen}>● </text>
              )
            ) : null}
            {sessionNeedsAttention(sessions, session.id) ? <text fg="#f59e0b">? </text> : null}
            <text
              fg={active ? t.inkStrong : t.inkMuted}
              attributes={active ? TextAttributes.BOLD : undefined}
            >
              {truncateTabTitle(session.title, TITLE_MAX)}
            </text>
            {/* biome-ignore lint/a11y/noStaticElementInteractions: the × is a click target inside the tab. */}
            <text
              fg={hovered ? t.accentRed : t.inkFaint}
              onMouseUp={(event) => {
                event.stopPropagation();
                removeTab(session.id);
              }}
            >
              {" ×"}
            </text>
          </box>
        );
      })}
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithMouseEvents: OpenTUI renderables expose terminal mouse/focus events, not DOM roles or focus callbacks. */}
      <box
        flexShrink={0}
        paddingX={1}
        backgroundColor={hoveredPlus ? t.surface : "transparent"}
        onMouseOver={() => setHoveredPlus(true)}
        onMouseOut={() => setHoveredPlus(false)}
        onMouseUp={addTab}
      >
        <text fg={t.inkMuted} attributes={hoveredPlus ? TextAttributes.UNDERLINE : undefined}>
          +
        </text>
      </box>
    </box>
  );
};

export default SessionTabs;
