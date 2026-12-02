import { useBindings } from "@opentui/keymap/react";
import { createContext, useCallback, useContext, useState } from "react";
import { useTheme } from "../hooks/useThemeMode";

type HelpContextValue = {
  isOpen: boolean;
  open: () => void;
  close: () => void;
};

const HelpContext = createContext<HelpContextValue | null>(null);

export const useHelp = () => {
  const ctx = useContext(HelpContext);
  if (!ctx) throw new Error("useHelp must be used within HelpProvider");
  return ctx;
};

const SECTIONS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: "Input",
    items: [
      ["Enter", "Send message"],
      ["Tab", "Toggle plan/build mode"],
      ["/", "Open command menu"],
      ["Ctrl+C", "Cancel running turn / clear input"],
    ],
  },
  {
    title: "Navigation",
    items: [
      ["↑↓", "Move selection"],
      ["Enter / Space", "Select / confirm"],
      ["Ctrl+X / Esc", "Close panel"],
      ["Ctrl+R", "Refresh (usage)"],
    ],
  },
  {
    title: "Quick commands",
    items: [
      ["/model", "Pick model/provider"],
      ["/providers", "Manage providers"],
      ["/agents", "Manage sub-agents"],
      ["/resume", "Resume session"],
      ["/usage", "Usage and tokens"],
      ["/login", "Sign in to Tensor"],
    ],
  },
];

export const HelpDialog = () => {
  const { isOpen, close } = useHelp();
  const t = useTheme();

  useBindings(
    () => ({
      priority: 3,
      enabled: isOpen,
      commands: [{ name: "close", run: close }],
      bindings: [
        { key: "ctrl+x", cmd: "close" },
        { key: "escape", cmd: "close" },
        { key: "return", cmd: "close" },
      ],
    }),
    [isOpen, close],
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
          <text fg={t.inkMuted}>Shortcuts & Help</text>
          <text fg={t.inkFaint}>Enter / Ctrl+X close</text>
        </box>

        <box flexDirection="column" paddingX={1} paddingY={1} gap={1}>
          {SECTIONS.map((section) => (
            <box key={section.title} flexDirection="column">
              <text fg={t.inkStrong}>{section.title}</text>
              {section.items.map(([key, desc]) => (
                <box key={`${section.title}-${key}`} flexDirection="row">
                  <text fg={t.codeInk} width={16}>
                    {key}
                  </text>
                  <text fg={t.inkMuted}>{desc}</text>
                </box>
              ))}
            </box>
          ))}
        </box>

        <box paddingX={1} border={["top"]} borderColor={t.line}>
          <text fg={t.inkFaint}>
            <span fg={t.inkMuted}>/help</span> — shortcuts and quick actions
          </text>
        </box>
      </box>
    </box>
  );
};

export const HelpProvider = ({ children }: { children: React.ReactNode }) => {
  const [isOpen, setIsOpen] = useState(false);
  const open = useCallback(() => setIsOpen(true), []);
  const close = useCallback(() => setIsOpen(false), []);
  return <HelpContext.Provider value={{ isOpen, open, close }}>{children}</HelpContext.Provider>;
};

export default HelpProvider;
