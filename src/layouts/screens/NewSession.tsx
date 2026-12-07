import type { ScrollBoxRenderable } from "@opentui/core";
import { useEffect, useRef } from "react";
import { useLocation } from "react-router";

import Header from "../../components/Header";
import InputBar, { type Attachment } from "../../components/InputBar";
import JumpToLatest from "../../components/JumpToLatest";
import Message, { type MessageType } from "../../components/Message";
import { useMinimalist } from "../../providers/MinimalistProvider";
import { type ModelContextValue, useModels } from "../../providers/ModelProvider";
import { useSessions } from "../../providers/SessionProvider";
import { useThemePicker } from "../../providers/ThemePickerProvider";
import { useDialog } from "../../providers/DialogProvider";
import { useBindings } from "@opentui/keymap/react";

/** How many of the newest messages the transcript renders. */
const VISIBLE_MESSAGE_WINDOW = 10;

const NewSession = () => {
  const location = useLocation();
  const { setSessionMessages, sessionMessages, respLoading, steer } =
    useModels() as ModelContextValue;
  const { sessions, currentSessionId, focusedSessionId, backToParentSession } = useSessions() as any;

  const { currentTheme: t } = useThemePicker();
  const { isMinimalist } = useMinimalist();
  const scrollBoxRef = useRef<ScrollBoxRenderable | null>(null);
  const focusedSession = sessions.find((s: any) => s.id === focusedSessionId);
  const parentSession = sessions.find((s: any) => s.id === currentSessionId);
  const viewingChild = Boolean(focusedSession?.parentId && focusedSessionId !== currentSessionId);
  const { currentDialog } = useDialog() as any;
  useBindings(() => ({
    priority: 10,
    enabled: viewingChild && currentDialog === null,
    commands: [{ name: "back_to_parent", run: () => { void backToParentSession(); } }],
    bindings: [
      { key: "escape", cmd: "back_to_parent" },
      { key: "alt+b", cmd: "back_to_parent" },
      { key: "meta+b", cmd: "back_to_parent" },
      { key: "alt+left", cmd: "back_to_parent" },
    ],
  }), [viewingChild, currentDialog, backToParentSession]);

  // Only the newest messages are rendered. Older messages stay in the session
  // (and in the store); this is a viewport, not a retention limit.
  const renderedMessages = (sessionMessages ?? []).filter((m) => !m.hidden);
  const hiddenCount = Math.max(0, renderedMessages.length - VISIBLE_MESSAGE_WINDOW);
  const visibleMessages =
    hiddenCount > 0 ? renderedMessages.slice(-VISIBLE_MESSAGE_WINDOW) : renderedMessages;

  useEffect(() => {
    const initialData = location.state;
    if (!initialData) return;

    setSessionMessages((prev) => {
      const base = prev.filter((m) => !m.hidden);
      return [
        ...base,
        {
          msg: initialData?.query,
          type: "user",
          id: base.length + 1,
          attachments: initialData?.attachments,
        },
      ];
    });
  }, [location.state?.query, setSessionMessages, location.state]);

  const action = (data: { query: string; attachments?: Attachment[] }) => {
    if (!data.query && !data?.attachments) return;

    // While the agent is working, a plain-text submission is a correction, not
    // a new turn. It goes into the steering queue and the loop applies it at its
    // next step. Attachments still use the queued-turn path below because the
    // steering channel is text-only.
    if (respLoading && !data.attachments?.length) {
      steer(data.query);
      return;
    }

    setSessionMessages((prev) => {
      const base = prev.filter((m) => !m.hidden);
      return [
        ...base,
        {
          msg: data.query,
          attachments: data.attachments,
          type: "user",
          id: base.length + 1,
        },
      ];
    });
  };
  return (
    <box
      flexDirection="column"
      height="100%"
      width="100%"
      backgroundColor={isMinimalist ? "transparent" : t.canvas}
    >
      <box flexDirection="row" flexGrow={1} width="100%">
        <box flexDirection="column" flexGrow={1} width="100%">
          <box flexGrow={1} width="100%" position="relative">
            <scrollbox
              ref={scrollBoxRef}
              flexGrow={1}
              stickyScroll
              width="100%"
              height={"100%"}
              stickyStart="bottom"
            >
              <box flexDirection="column" width="100%">
                <box paddingY={1}>
                  <Header />
                </box>
                {viewingChild ? (
                  <box flexDirection="row" paddingX={1} paddingBottom={1}>
                    <text fg={t.inkMuted} onMouseUp={() => { void backToParentSession(); }}>
                      {`← ${parentSession?.title ?? "parent"}`}
                    </text>
                    <text fg={t.inkFaint}>{` / ${focusedSession?.title ?? "child"}`}</text>
                  </box>
                ) : null}
                {hiddenCount > 0 ? (
                  <text fg={t.inkMuted}>
                    {`… ${hiddenCount} earlier message${hiddenCount === 1 ? "" : "s"} hidden`}
                  </text>
                ) : null}
                {visibleMessages?.map((msg: MessageType) => (
                  <Message
                    key={msg?.id}
                    msg={msg?.msg}
                    type={msg?.type}
                    model={msg?.model}
                    id={msg?.id}
                    attachments={msg?.attachments}
                  />
                ))}
              </box>
            </scrollbox>
            <JumpToLatest scrollBoxRef={scrollBoxRef} />
          </box>
          <box flexShrink={0} width="100%">
            <box paddingY={1}>
              <InputBar action={action} />
            </box>
          </box>
        </box>
      </box>
    </box>
  );
};

export default NewSession;
