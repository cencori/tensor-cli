import { useBindings } from "@opentui/keymap/react";
import { useRenderer, useSelectionHandler } from "@opentui/react";
import clipboardy from "clipboardy";
import { useCallback } from "react";
import { copyOnSelectDisabled, copyText, selectionCopyText } from "../tools/clipboard";
import { useToast } from "./ToastProvider";

const COPIED = "Copied to clipboard";
const COPY_FAILED = "Could not copy selection";
const NOTHING_SELECTED = "Select text first";

/**
 * Copy-on-select, matching the OpenCode TUI: dragging across text copies it on
 * release and shows a short confirmation. `ctrl+shift+c` re-copies the current
 * selection, which is useful when the terminal swallowed the drag or when
 * auto-copy is disabled with `TENSOR_DISABLE_COPY_ON_SELECT=1`.
 */
export const ClipboardProvider = ({ children }: { children: React.ReactNode }) => {
  const renderer = useRenderer();
  const toast = useToast();

  const copy = useCallback(
    async (text: string) => {
      try {
        await copyText(text, {
          renderer,
          fallback: (value) => clipboardy.write(value),
        });
        toast?.show(COPIED, "notification");
      } catch {
        toast?.show(COPY_FAILED, "error");
      }
    },
    [renderer, toast],
  );

  useSelectionHandler((selection) => {
    if (copyOnSelectDisabled()) return;
    const text = selectionCopyText(selection);
    if (text) void copy(text);
  });

  useBindings(
    () => ({
      priority: 5,
      commands: [
        {
          name: "copy_selection",
          run() {
            const text = renderer.getSelection()?.getSelectedText() ?? "";
            if (!text.trim()) {
              toast?.show(NOTHING_SELECTED, "notification");
              return;
            }
            void copy(text);
          },
        },
      ],
      bindings: [{ key: "ctrl+shift+c", cmd: "copy_selection" }],
    }),
    [renderer, toast, copy],
  );

  return <>{children}</>;
};

export default ClipboardProvider;
