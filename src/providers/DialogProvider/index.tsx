import { RGBA, TextAttributes } from "@opentui/core";
import { useBindings } from "@opentui/keymap/react";
import { useTerminalDimensions } from "@opentui/react";
import { createContext, useCallback, useContext, useState } from "react";
import { useThemePicker } from "../../providers/ThemePickerProvider";
import type { DialogPayload } from "./types";

export type DialogContextValue = {
  currentDialog: DialogPayload | null;
  setDialog: (dialog: DialogPayload | null) => void;
};

const DialogProvider = createContext<DialogContextValue | null>(null);

export const useDialog = () => {
  const value = useContext(DialogProvider);

  if (value) {
    return value;
  }

  return null;
};

const Dialog = ({ currentDialog }: { currentDialog: DialogPayload | null }) => {
  // Above the early return: a hook that runs only when a dialog is open changes hook order
  // between renders, which is the one thing React's ordering cannot survive.
  const { height, width } = useTerminalDimensions();
  const { currentTheme: t } = useThemePicker();

  if (!currentDialog) {
    return null;
  }

  return (
    <box
      width={width}
      height={height}
      zIndex={4}
      justifyContent="center"
      alignItems="center"
      position="absolute"
      backgroundColor={RGBA.fromInts(0, 0, 0, 100)}
    >
      <box
        width={Math.min(60, width - 4)}
        height="auto"
        backgroundColor={t.surface}
        paddingX={4}
        paddingY={1}
        flexDirection="column"
        gap={1}
      >
        <box
          paddingBottom={1}
          flexDirection="row"
          alignItems="center"
          justifyContent="space-between"
        >
          <text fg={t.inkStrong} attributes={TextAttributes.BOLD}>
            {currentDialog?.title}
          </text>
          <text fg={t.inkMuted} attributes={TextAttributes.BOLD}>
            ESC
          </text>
        </box>
        {currentDialog?.type === "text" ? (
          <box flexGrow={1}>
            <text fg={t.ink}>{currentDialog?.children}</text>
          </box>
        ) : (
          <box flexGrow={1}>{currentDialog?.children}</box>
        )}
        <text fg={t.inkMuted} marginX={"auto"}>
          Press "q" to close
        </text>
      </box>
    </box>
  );
};

const index = ({ children }: { children: React.ReactNode }) => {
  const [currentDialog, setCurrentDialog] = useState<DialogPayload | null>(null);

  const setDialog = useCallback((dialog: DialogPayload | null) => {
    setCurrentDialog(dialog);
  }, []);

  useBindings(
    () => ({
      priority: 2,
      enabled: currentDialog !== null,
      commands: [
        {
          name: "quit",
          run() {
            setDialog(null);
          },
        },
      ],
      bindings: [{ key: "q", cmd: "quit" }],
    }),
    [currentDialog],
  );

  return (
    <DialogProvider.Provider value={{ setDialog, currentDialog }}>
      <Dialog currentDialog={currentDialog} />
      {children}
    </DialogProvider.Provider>
  );
};

export default index;
