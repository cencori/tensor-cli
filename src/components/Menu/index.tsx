import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import { useBindings } from "@opentui/keymap/react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { TUI_PROVIDER_KEYS } from "../../constants/providers";
import { useTheme } from "../../hooks/useThemeMode";
import { useDialog } from "../../providers/DialogProvider";
import { useLsp } from "../../providers/LspProvider";
import { useMinimalist } from "../../providers/MinimalistProvider";
import { type ModelContextValue, useModels } from "../../providers/ModelProvider";
import { useModelProvider } from "../../providers/ModelsProviders";
import { useSessions } from "../../providers/SessionProvider";
import { useAgentPicker } from "../../providers/SubAgentsProvider";
import { useThemePicker } from "../../providers/ThemePickerProvider";
import { useToast } from "../../providers/ToastProvider";
import { useUsage } from "../../providers/UsageProvider";
import { useHelp } from "../../providers/HelpProvider";
import { useLogin } from "../../providers/LoginProvider";
import type { Model } from "../../server/Models";
import { orchestrator } from "../../tools/harness-orchestrator";
import type { MessageType } from "../Message";
import Commands, { getFilteredCommands } from "./commands";

const MAX_VALUE_WIDTH = Math.max(...Commands.map((cmd) => cmd.value.length));
const MAX_DESCRIPTION_WIDTH = Math.max(...Commands.map((cmd) => cmd.description.length)) + 4;

const Menu = ({
  targetCommand,
  scrollBoxIndex,
  setScrollBoxIndex,
  textareaInputRef,
}: {
  targetCommand: string;
  scrollBoxIndex: number;
  setScrollBoxIndex: React.Dispatch<React.SetStateAction<number>>;
  textareaInputRef: React.RefObject<TextareaRenderable | null>;
}) => {
  const filteredCommands = getFilteredCommands(targetCommand);
  const scrollBoxRef = useRef<ScrollBoxRenderable>(null);
  const MAX_VISIBLE_ITEMS = Math.min(filteredCommands.length, 10);
  const toast = useToast();
  const dialog = useDialog();
  const navig = useNavigate();
  const t = useTheme();

  const [fetchedModels, setFetchedModels] = useState<Model[]>([]);

  const {
    models,
    setRespLoading,
    setSessionMessages,
    sessionMessages,
    activeModel,
    setWorkTimer,
    refresh,
    undoLastTurn,
    redoLastTurn,
    clearUndoHistory,
    requestCompaction,
    effort,
    setEffort,
  } = useModels() as ModelContextValue;
  const { currentActiveProviders } = useModelProvider();

  const { togglePicker } = useThemePicker();
  const { isMinimalist, toggleMinimalist } = useMinimalist();
  const { togglePicker: toggleProviderPicker } = useModelProvider();
  const { togglePicker: toggleAgentPicker } = useAgentPicker();
  const { togglePicker: toggleSessionPicker, newSession } = useSessions();
  const { togglePicker: toggleLspPicker } = useLsp();

  const { toggleUsage } = useUsage();
  const { open: openLogin } = useLogin();
  const { open: openHelp } = useHelp();

  useEffect(() => {
    setScrollBoxIndex(
      (prev: number) =>
        Math.max(0, Math.min(prev, filteredCommands.length - 1)) as unknown as number,
    );
  }, [filteredCommands.length, setScrollBoxIndex]);

  useEffect(() => {
    setFetchedModels(models);
  }, [models, currentActiveProviders.length]);

  useEffect(() => {
    refresh();
  }, [currentActiveProviders.length]);
  useBindings(
    () => ({
      priority: 1,
      enabled: dialog?.currentDialog === null,
      commands: [
        {
          name: "move_up",
          run: () => {
            const sb = scrollBoxRef.current;
            const newIndex = Math.max(scrollBoxIndex - 1, 0);
            setScrollBoxIndex(newIndex);
            if (sb && newIndex < sb.scrollTop) {
              sb.scrollTo(newIndex);
            }
          },
        },
        {
          name: "execute_command",
          run: () => {
            const selectedCommand = filteredCommands.filter(
              (cmd) => cmd.title === filteredCommands[scrollBoxIndex]?.title,
            );
            if (selectedCommand?.[0]) {
              const inputText = (textareaInputRef.current?.plainText ?? "").trim();
              const selectedValue = selectedCommand[0].value;
              const args = inputText.toLowerCase().startsWith(selectedValue.toLowerCase())
                ? inputText.slice(selectedValue.length).trim()
                : inputText.slice((inputText.split(/\s+/)[0] ?? "").length).trim();
              selectedCommand[0]?.action({
                args,
                toast: toast,
                dialog: dialog,
                activeModel: activeModel,
                providers: [...TUI_PROVIDER_KEYS],
                activeProviders: currentActiveProviders.filter((p) => p.toLowerCase() !== "cencori")
                  .length,
                clearInputBar: () => {
                  textareaInputRef.current?.setText("");
                },
                toggleLspPicker: toggleLspPicker,
                toggleAgentPicker: toggleAgentPicker,
                toggleSessionPicker: toggleSessionPicker,
                newSession: newSession,
                toggleProviderPicker: toggleProviderPicker,
                toggleUsagePicker: toggleUsage,
                openLogin,
                openHelp,
                togglePicker: togglePicker,
                isMinimalist: isMinimalist,
                toggleMinimalist: toggleMinimalist,
                effort,
                setEffort,
                models: fetchedModels,
                navig: navig,
                clearContext: () => {
                  clearUndoHistory();
                  setSessionMessages([]);
                },
                setThinking: (state: boolean) => {
                  setRespLoading(state);
                },
                sessionMessages: sessionMessages,
                refreshModels: refresh,
                undoLastTurn,
                redoLastTurn,
                requestCompaction,
                mutateSessionMessages: async (msg: MessageType, type?: string) => {
                  setSessionMessages((prev) => [...prev, msg]);

                  const botMessageId = sessionMessages.length;
                  setSessionMessages((prev) => [
                    ...prev,
                    {
                      model: activeModel?.name,
                      type: "bot",
                      msg: "",
                      id: botMessageId,
                    },
                  ]);

                  if (type === selectedCommand[0]?.value) {
                    setRespLoading(true);
                    const start = performance.now();
                    try {
                      for await (const chunk of orchestrator.createBasecodeMdFile(
                        activeModel?.id as string,
                      )) {
                        setSessionMessages((prev) =>
                          prev.map((m) =>
                            m.id === botMessageId ? { ...m, msg: m.msg + chunk.delta } : m,
                          ),
                        );
                      }
                    } finally {
                      const elapsed = performance.now() - start;
                      setWorkTimer(elapsed);
                      setRespLoading(false);
                    }
                  }
                },
              });
            }
          },
        },
        {
          name: "move_down",
          run: () => {
            const sb = scrollBoxRef.current;
            const newIndex = Math.min(scrollBoxIndex + 1, filteredCommands.length - 1);
            setScrollBoxIndex(newIndex);
            if (sb) {
              const viewportHeight = sb.viewport.height;
              const visbleEnd = sb.scrollTop + viewportHeight - 1;

              if (newIndex > visbleEnd) {
                sb.scrollTo(newIndex - viewportHeight + 1);
              }
            }
          },
        },
      ],
      bindings: [
        { key: "up", cmd: "move_up" },
        { key: "down", cmd: "move_down" },
        { key: "return", cmd: "execute_command" },
      ],
    }),
    [
      scrollBoxIndex,
      filteredCommands,
      dialog?.currentDialog,
      fetchedModels,
      isMinimalist,
      toggleMinimalist,
    ],
  );

  const selected = filteredCommands[scrollBoxIndex];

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
          <text fg={t.inkMuted}>Commands</text>
          <text fg={t.inkFaint}>↑↓ navigate · Enter run · Esc clear</text>
        </box>
        <scrollbox width="100%" height={Math.max(MAX_VISIBLE_ITEMS, 1)} ref={scrollBoxRef}>
          {filteredCommands.length === 0 ? (
            <box paddingX={1}>
              <text fg={t.inkFaint}>No matching commands</text>
            </box>
          ) : (
            filteredCommands.map((cmd, indx) => {
              const isSelected = indx === scrollBoxIndex;
              return (
                <box
                  key={cmd.value}
                  flexDirection="row"
                  alignItems="center"
                  paddingX={1}
                  backgroundColor={isSelected ? t.surfaceRaised : "transparent"}
                >
                  <text fg={isSelected ? t.codeInk : t.ink} width={MAX_VALUE_WIDTH + 2}>
                    {isSelected ? "› " : "  "}
                    {cmd.value}
                  </text>
                  <text fg={isSelected ? t.ink : t.inkFaint}>{cmd.description}</text>
                </box>
              );
            })
          )}
        </scrollbox>
        {selected?.description ? (
          <box paddingX={1} border={["top"]} borderColor={t.line}>
            <text fg={t.inkFaint}>
              <span fg={t.inkMuted}>{selected.value}</span> — {selected.description}
            </text>
          </box>
        ) : null}
      </box>
    </box>
  );
};

export default Menu;
