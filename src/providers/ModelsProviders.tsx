import fs from "node:fs";
import path from "node:path";
import { useBindings } from "@opentui/keymap/react";
import type React from "react";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { tuiProviderLabel } from "../constants/providers";
import { useTheme } from "../hooks/useThemeMode";
import {
  getProviderStoragePath,
  type ProviderKeyStore,
  readProviderStore,
} from "../tools/harness-utils";
import { type ModelContextValue, useModels } from "./ModelProvider";

// Updated provider.json shape: { [PROVIDER]: { api_key: string, status_active: boolean } }
// Helper to write changes directly to disk
const writeProviderStore = (store: ProviderKeyStore) => {
  const storagePath = getProviderStoragePath();
  try {
    // Ensure directory exists just in case
    const dir = path.dirname(storagePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    fs.writeFileSync(storagePath, JSON.stringify(store, null, 2));
  } catch (error) {
    console.error("Failed to write provider store to disk", error);
  }
};

export type ModelProviderContextValue = {
  currentActiveProviders: string[];
  toggleProviderActive: (provider: string) => void;
  providerKeys: ProviderKeyStore;
  refreshProviderKeys: () => void;
  isOpen: boolean;
  togglePicker: () => void;
};

const ModelProviderContext = createContext<ModelProviderContextValue | null>(null);

export const useModelProvider = () => {
  const context = useContext(ModelProviderContext);
  if (!context) {
    throw new Error("useModelProvider must be used within a ModelsProvider");
  }
  return context;
};

export const ModelProviderPicker = () => {
  const t = useTheme();
  const {
    isOpen,
    togglePicker,
    toggleProviderActive,
    currentActiveProviders,
    providerKeys,
    refreshProviderKeys,
  } = useModelProvider();

  // Re-read from disk whenever the picker opens, so keys saved by the
  // "enter API key" dialog show up here without restarting the app.
  useEffect(() => {
    if (isOpen) refreshProviderKeys();
  }, [isOpen, refreshProviderKeys]);

  const providerNames = useMemo(() => Object.keys(providerKeys), [providerKeys]);

  const [selectedProviderIndex, setSelectedProviderIndex] = useState<number>(() => {
    const idx = providerNames.findIndex((name) => currentActiveProviders.includes(name));
    return idx === -1 ? 0 : idx;
  });

  // Prevent out-of-bounds selection if provider list shrinks
  const safeSelectedIndex = Math.min(
    Math.max(0, selectedProviderIndex),
    Math.max(0, providerNames.length - 1),
  );

  useBindings(
    () => ({
      priority: 3,
      enabled: isOpen,
      commands: [
        {
          name: "move_up",
          run() {
            setSelectedProviderIndex((prev) => Math.max(0, prev - 1));
          },
        },
        {
          name: "move_down",
          run() {
            setSelectedProviderIndex((prev) => Math.min(providerNames.length - 1, prev + 1));
          },
        },
        {
          name: "select",
          run() {
            const provider = providerNames[safeSelectedIndex];
            if (!provider) return;
            toggleProviderActive(provider);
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
        { key: "space", cmd: "select" },
        { key: "ctrl+x", cmd: "close" },
      ],
    }),
    [safeSelectedIndex, providerNames, currentActiveProviders, isOpen, toggleProviderActive],
  );

  if (!isOpen) return null;

  const activeCount = currentActiveProviders.length;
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
          <text fg={t.inkMuted}>Providers</text>
          <text fg={t.inkFaint}>
            {activeCount} active · ↑↓ navigate · Space toggle · Ctrl+X close
          </text>
        </box>
        <box flexDirection="column" paddingX={0}>
          {providerNames.length === 0 && (
            <box paddingX={1}>
              <text fg={t.inkFaint}>No providers configured yet. Use /connect to add a provider key.</text>
            </box>
          )}
          {providerNames.map((provider, index) => {
            const isActive = currentActiveProviders.includes(provider);
            const isSelected = index === safeSelectedIndex;
            return (
              <box
                key={provider}
                flexDirection="row"
                alignItems="center"
                paddingX={1}
                backgroundColor={isSelected ? t.surfaceRaised : "transparent"}
              >
                <text fg={isSelected ? t.codeInk : t.ink} width={28}>
                  {isSelected ? "› " : "  "}
                  {tuiProviderLabel(provider)}
                </text>
                <text fg={isActive ? t.accentGreen : t.inkFaint}>
                  {isActive ? "● active" : "○ inactive"}
                </text>
              </box>
            );
          })}
        </box>
        <box paddingX={1} border={["top"]} borderColor={t.line}>
          <text fg={t.inkFaint}>
            <span fg={t.inkMuted}>/providers</span> — toggle providers used for models and routing
          </text>
        </box>
      </box>
    </box>
  );
};

export const ModelsProvider = ({ children }: { children: React.ReactNode }) => {
  const [providerKeys, setProviderKeys] = useState<ProviderKeyStore>(() => readProviderStore());

  // Initialize active providers based on the new `status_active` boolean
  const [currentActiveProviders, setCurrentActiveProviders] = useState<string[]>(() => {
    const store = readProviderStore();
    return Object.entries(store)
      .filter(([_, data]) => data.status_active)
      .map(([name]) => name);
  });

  const [isOpen, setIsOpen] = useState<boolean>(false);
  const { refresh } = useModels() as ModelContextValue;

  const togglePicker = useCallback(() => {
    setIsOpen((prev) => !prev);
  }, []);

  const refreshProviderKeys = useCallback(() => {
    const fresh = readProviderStore();
    setProviderKeys(fresh);

    // Completely sync local state with what's on disk (respecting status_active)
    setCurrentActiveProviders(
      Object.entries(fresh)
        .filter(([_, data]) => data.status_active)
        .map(([name]) => name),
    );
  }, []);

  // Toggles the UI state AND writes the update directly to the JSON file
  const toggleProviderActive = useCallback(
    (provider: string) => {
      setProviderKeys((prev) => {
        const nextStore = { ...prev };
        if (nextStore[provider]) {
          nextStore[provider] = {
            ...nextStore[provider],
            status_active: !nextStore[provider].status_active,
          };
          writeProviderStore(nextStore);
        }
        return nextStore;
      });

      setCurrentActiveProviders((prev) => {
        const isActive = prev.includes(provider);
        const next = isActive ? prev.filter((p) => p !== provider) : [...prev, provider];
        return next;
      });

      // Rebuild the merged model list so activating/deactivating a provider takes effect
      // in /model without restarting the app.
      void refresh();
    },
    [refresh],
  );

  return (
    <ModelProviderContext.Provider
      value={{
        currentActiveProviders,
        toggleProviderActive, // Exposing the new sync toggle method
        providerKeys,
        refreshProviderKeys,
        isOpen,
        togglePicker,
      }}
    >
      {children}
    </ModelProviderContext.Provider>
  );
};
export default ModelsProvider;
