import { unlink } from "node:fs/promises";
import path from "node:path";
import { useBindings } from "@opentui/keymap/react";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useTheme } from "../hooks/useThemeMode";
import { getDirectoryContents, readFromFile } from "../tools/fileHandler";
import { useToast } from "./ToastProvider";
import { orchestrator, orchestrators } from "../tools/harness-orchestrator";

export type Agent = {
  title: string;
  persona_md_path: string;
};

export type SubAgentProviderContextValue = {
  subAgents: Agent[];
  selectedAgent: Agent | null;
  setSelectedAgent: (agent: Agent | null) => void;
  isOpen: boolean;
  togglePicker: () => void;
  deleteAgent: (agent: Agent) => Promise<void>;
};

const SubAgentProviderContext = createContext<SubAgentProviderContextValue | null>(null);

export const useAgentPicker = () => {
  const context = useContext(SubAgentProviderContext);
  if (!context) {
    throw new Error("useAgentPicker must be used within a SubAgentProvider");
  }
  return context;
};

export const AgentPicker = () => {
  const t = useTheme();
  const { subAgents, selectedAgent, setSelectedAgent, isOpen, togglePicker, deleteAgent } = useAgentPicker();
  const [selectedIndex, setSelectedIndex] = useState<number>(() => {
    const idx = subAgents.findIndex((a) => a.persona_md_path === selectedAgent?.persona_md_path);
    return idx === -1 ? 0 : idx;
  });

  if (!isOpen) return null;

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
            setSelectedIndex((prev) => Math.min(subAgents.length - 1, prev + 1));
          },
        },
        {
          name: "select",
          run() {
            const selected = subAgents[selectedIndex];
            if (selected) {
              setSelectedAgent(selected);
            }
          },
        },
        {
          name: "delete",
          run() {
            const selected = subAgents[selectedIndex];
            if (!selected) return;
            void deleteAgent(selected);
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
        { key: "ctrl+space", cmd: "select" },
        { key: "ctrl+x", cmd: "close" },
        { key: "ctrl+d", cmd: "delete" },
      ],
    }),
    [selectedIndex, subAgents],
  );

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
          <text fg={t.inkMuted}>Agent Skills</text>
          <text fg={t.inkFaint}>↑↓ navigate · Ctrl+Space select · Ctrl+D delete · Ctrl+X close</text>
        </box>

        <box flexDirection="column">
          {subAgents.length < 1 ? (
            <box paddingX={1}>
              <text fg={t.inkFaint}>No agent skills found.</text>
            </box>
          ) : (
            subAgents.map((agent, index) => {
              const isSelected = index === selectedIndex;
              const isActive = agent.persona_md_path === selectedAgent?.persona_md_path;
              return (
                <box
                  key={agent.persona_md_path}
                  flexDirection="row"
                  alignItems="center"
                  paddingX={1}
                  backgroundColor={isSelected ? t.surfaceRaised : "transparent"}
                >
                  <text fg={isSelected ? t.codeInk : t.ink} width={24}>
                    {isSelected ? "› " : "  "}
                    {agent.title}
                  </text>
                  <text fg={isActive ? t.accentGreen : t.inkFaint} width={10}>
                    {isActive ? "● active" : ""}
                  </text>
                  <text fg={t.inkFaint}>{agent.persona_md_path}</text>
                </box>
              );
            })
          )}
        </box>

        <box paddingX={1} border={["top"]} borderColor={t.line}>
          <text fg={t.inkFaint}>
            <span fg={t.inkMuted}>/agents-skills</span> — add by typing "[name] [description]" in input and Enter
          </text>
        </box>
      </box>
    </box>
  );
};

export const SubAgentsProvider = ({ children }: { children: React.ReactNode }) => {
  const [subAgents, setSubAgents] = useState<Agent[]>([]);
  const [selectedAgent, setSelectedAgent] = useState<Agent | null>(subAgents[0] || null);
  const [isOpen, setIsOpen] = useState<boolean>(false);
  const toast = useToast();

  const togglePicker = useCallback(() => {
    setIsOpen((prev) => !prev);
  }, []);

  const deleteAgent = useCallback(async (agent: Agent) => {
    // End any running spawned sub-agent processes for this saved agent.
    try { await orchestrator.subagents.killByAgentName(agent.title); } catch {}
    try {
      for (const o of orchestrators.values()) {
        try { await o?.subagents?.killByAgentName?.(agent.title); } catch {}
      }
    } catch {}
    try { await unlink(`${agent.persona_md_path}.md`); } catch {}
    setSubAgents((prev) => prev.filter((a) => a.persona_md_path !== agent.persona_md_path));
    setSelectedAgent((current) => current?.persona_md_path === agent.persona_md_path ? null : current);
    toast?.show(`${agent.title} sub-agent deleted`, "success");
  }, [toast]);

  // Watch ./agents every 5 seconds; stop when the component unmounts
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let lastError: string | null = null;

    const loadAgents = async () => {
      if (inFlight) return; // skip this tick if the previous scan is still running
      inFlight = true;

      try {
        const fileNames = await getDirectoryContents("./agents");
        if (cancelled) return;
        lastError = null;

        const next: Agent[] = fileNames.map((fileName) => ({
          title: fileName,
          persona_md_path: path.join("./agents", fileName),
        }));

        // Only update state if the list actually changed, so the UI doesn't re-render every 5s
        setSubAgents((prev) =>
          prev.length === next.length &&
          prev.every((a, i) => a.persona_md_path === next[i]?.persona_md_path)
            ? prev
            : next,
        );

        // Keep the current selection if it still exists, otherwise fall back to the first agent
        setSelectedAgent((current) => {
          if (current && next.some((a) => a.persona_md_path === current.persona_md_path)) {
            return current;
          }
          return next[0] ?? null;
        });
      } catch (err) {
        // Log each distinct error once, not every 5s (matters if stdout is your TUI)
        const message = err instanceof Error ? err.message : String(err);
        if (message !== lastError) {
          lastError = message;
          console.error("agents dir not loaded:", err);
        }
      } finally {
        inFlight = false;
      }
    };

    loadAgents(); // run immediately, then poll
    const interval = setInterval(loadAgents, 5000);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  return (
    <SubAgentProviderContext.Provider
      value={{
        subAgents,
        selectedAgent,
        setSelectedAgent,
        isOpen,
        togglePicker,
        deleteAgent,
      }}
    >
      {children}
    </SubAgentProviderContext.Provider>
  );
};

export default SubAgentsProvider;
