import { useBindings } from "@opentui/keymap/react";
import type React from "react";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  type AvailableLspServer,
  detectAvailableLspServers,
  isLspDisabled,
  listRunningLspServers,
} from "../agent/tools/lsp"; // adjust if your providers/ dir sits elsewhere
import { useTheme } from "../hooks/useThemeMode";

const POLL_MS = 1000;
const MAX_EXTENSIONS = 4;

const serverKey = (command: string[]): string => command.join("\u0000");

const formatExtensions = (extensions: string[]): string => {
  if (extensions.length === 0) return "custom command";
  const shown = extensions.slice(0, MAX_EXTENSIONS).join(" ");
  const extra = extensions.length - MAX_EXTENSIONS;
  return extra > 0 ? `${shown} +${extra}` : shown;
};

export type LspServerRow = AvailableLspServer & { running: boolean };

export type LspContextValue = {
  servers: LspServerRow[];
  disabled: boolean;
  isOpen: boolean;
  togglePicker: () => void;
  refreshLspServers: () => void;
};

const LspContext = createContext<LspContextValue | null>(null);

export const useLsp = () => {
  const context = useContext(LspContext);
  if (!context) {
    throw new Error("useLsp must be used within an LspProvider");
  }
  return context;
};

export const LspServerPicker = () => {
  const t = useTheme();
  const { isOpen, togglePicker, servers, disabled } = useLsp();

  useBindings(
    () => ({
      priority: 3,
      enabled: isOpen,
      commands: [
        {
          name: "close",
          run() {
            togglePicker();
          },
        },
      ],
      bindings: [{ key: "ctrl+x", cmd: "close" }],
    }),
    [isOpen, togglePicker],
  );

  if (!isOpen) return null;

  const runningCount = servers.filter((server) => server.running).length;
  const idWidth = Math.max(0, ...servers.map((server) => server.id.length));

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
          <text fg={t.inkMuted}>Language Servers</text>
          <text fg={t.inkFaint}>
            {disabled
              ? "LSP disabled"
              : `${servers.length} detected · ${runningCount} running`}{" "}
            · Ctrl+X close
          </text>
        </box>

        <box flexDirection="column" paddingX={1}>
          <text fg={t.inkFaint}>
            Install in build mode: "Install a rust lsp server". Curated servers install to
            ~/.tensor/lsp.
          </text>

          {!disabled && servers.length === 0 && (
            <text fg={t.inkFaint}>
              No language servers found in ~/.tensor/lsp, node_modules/.bin or on PATH.
            </text>
          )}

          {servers.map((server) => (
            <box
              key={`${server.id}:${serverKey(server.command)}`}
              flexDirection="row"
              alignItems="center"
            >
              <text fg={server.running ? t.accentGreen : t.inkFaint}>●</text>
              <text fg={server.running ? t.ink : t.inkMuted}> {server.id.padEnd(idWidth)}</text>
              <text fg={t.inkFaint}> {formatExtensions(server.extensions)}</text>
              {server.running ? <text fg={t.accentGreen}> running</text> : null}
            </box>
          ))}
        </box>

        <box paddingX={1} border={["top"]} borderColor={t.line}>
          <text fg={t.inkFaint}>
            <span fg={t.accentGreen}>●</span> running <span fg={t.inkFaint}>●</span> detected, not
            started · servers start on first use
          </text>
        </box>
      </box>
    </box>
  );
};

export const LspProvider = ({
  children,
  root = process.cwd(),
}: {
  children: React.ReactNode;
  root?: string;
}) => {
  const [detected, setDetected] = useState<AvailableLspServer[]>([]);
  const [runningKeys, setRunningKeys] = useState<string[]>([]);
  const [isOpen, setIsOpen] = useState<boolean>(false);

  const togglePicker = useCallback(() => {
    setIsOpen((prev) => !prev);
  }, []);

  // Cheap: reads the in-memory client registry. Returns the previous array when
  // nothing changed so the 1s poll doesn't re-render the TUI for no reason.
  const syncRunning = useCallback(() => {
    const next = listRunningLspServers(root)
      .map((server) => serverKey(server.command))
      .sort();
    setRunningKeys((prev) => (prev.join("\n") === next.join("\n") ? prev : next));
  }, [root]);

  // Heavier: stats PATH entries, so only run it when the panel opens.
  const refreshLspServers = useCallback(() => {
    setDetected(detectAvailableLspServers(root));
    syncRunning();
  }, [root, syncRunning]);

  const servers = useMemo<LspServerRow[]>(() => {
    const running = new Set(runningKeys);
    return detected.map((server) => ({
      ...server,
      running: running.has(serverKey(server.command)),
    }));
  }, [detected, runningKeys]);

  // Detect on mount and keep fresh: servers can be installed while the TUI is open.
  useEffect(() => {
    const kickoff = setTimeout(refreshLspServers, 0);
    const interval = setInterval(refreshLspServers, 5000);
    return () => {
      clearTimeout(kickoff);
      clearInterval(interval);
    };
  }, [refreshLspServers]);

  // Poll running state faster, only while the panel is visible.
  useEffect(() => {
    if (!isOpen) return;
    syncRunning();
    const timer = setInterval(syncRunning, POLL_MS);
    return () => clearInterval(timer);
  }, [isOpen, syncRunning]);
  return (
    <LspContext.Provider
      value={{
        servers,
        disabled: isLspDisabled(),
        isOpen,
        togglePicker,
        refreshLspServers,
      }}
    >
      {children}
    </LspContext.Provider>
  );
};

export default LspProvider;
