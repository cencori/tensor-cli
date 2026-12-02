import os from "node:os";
import path from "node:path";

import { useBindings } from "@opentui/keymap/react";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useTheme } from "../hooks/useThemeMode";
import { THEMES, type ThemeKey, type ThemeTokens } from "../../theme";
import { readFromFile, writeToFile } from "../tools/fileHandler";
import { useMinimalist } from "./MinimalistProvider";

/** Minimalist mode always paints on the slate palette, whatever theme is saved. */
const MINIMALIST_THEME: ThemeKey = "slate-dark";
export type ThemePickerContextValue = {
  currentTheme: ThemeTokens;
  setCurrentTheme: (themeToke: ThemeTokens) => void;
  isOpen: boolean;
  togglePicker: () => void;
};

export const ThemePickerContext = createContext<ThemePickerContextValue | null>(null);

export const useThemePicker = () => {
  const context = useContext(ThemePickerContext);
  if (!context) {
    throw new Error("useThemePicker must be used within a ThemePickerProvider");
  }
  return context;
};

export const ThemePicker = () => {
  const t = useTheme();
  const { isOpen, togglePicker, setCurrentTheme, currentTheme } =
    useThemePicker() as ThemePickerContextValue;
  const themeEntries = Object.entries(THEMES) as [ThemeKey, ThemeTokens][];

  const [selectedThemeIndex, setSelectedThemeIndex] = useState<number>(() => {
    const idx = themeEntries.findIndex(([, tokens]) => tokens === currentTheme);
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
            setSelectedThemeIndex((prev) => Math.max(0, prev - 1));
          },
        },
        {
          name: "move_down",
          run() {
            setSelectedThemeIndex((prev) => Math.min(themeEntries.length - 1, prev + 1));
          },
        },
        {
          name: "select",
          run() {
            const selected = themeEntries[selectedThemeIndex];
            if (selected) {
              const [, tokens] = selected;
              setCurrentTheme(tokens);
            }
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
    [selectedThemeIndex],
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
          <text fg={t.inkMuted}>Themes</text>
          <text fg={t.inkFaint}>↑↓ navigate · Space select · Ctrl+X close</text>
        </box>
        <box flexDirection="column">
          {themeEntries.map(([key, tokens], index) => {
            const isSelected = index === selectedThemeIndex;
            const isActive = tokens === currentTheme;
            return (
              <box
                key={key}
                flexDirection="row"
                alignItems="center"
                paddingX={1}
                backgroundColor={isSelected ? t.surfaceRaised : "transparent"}
              >
                <text fg={isSelected ? t.codeInk : t.ink} width={22}>
                  {isSelected ? "› " : "  "}
                  {key}
                </text>
                <text fg={isActive ? t.accentGreen : t.inkFaint}>
                  {isActive ? "● active" : ""}
                </text>
              </box>
            );
          })}
        </box>
        <box paddingX={1} border={["top"]} borderColor={t.line}>
          <text fg={t.inkFaint}>
            <span fg={t.inkMuted}>/themes</span> — pick the style that fits your terminal
          </text>
        </box>
      </box>
    </box>
  );
};

const ThemePickerProvider = ({ children }: { children: React.ReactNode }) => {
  const [currentThemeKey, setCurrentThemeKey] = useState<ThemeKey>("tea-dark");
  const { isMinimalist } = useMinimalist();
  const currentTheme = THEMES[isMinimalist ? MINIMALIST_THEME : currentThemeKey];
  const [isOpen, setIsOpen] = useState<boolean>(false);

  const togglePicker = useCallback(() => {
    setIsOpen((prev) => !prev);
  }, []);

  const setCurrentTheme = useCallback((tokens: ThemeTokens) => {
    const key = (Object.keys(THEMES) as ThemeKey[]).find((k) => THEMES[k] === tokens);
    if (key) setCurrentThemeKey(key);
  }, []);

  useEffect(() => {
    const fileName = process.env.ACTIVE_THEME || "THEME.json";
    const storagePath = path.join(os.homedir(), ".tensor", fileName);

    writeToFile(storagePath, JSON.stringify(currentThemeKey));
  }, [currentThemeKey]);

  useEffect(() => {
    (async () => {
      try {
        const fileName = process.env.ACTIVE_THEME || "THEME.json";
        const storagePath = path.join(os.homedir(), ".tensor", fileName);

        const key = JSON.parse(await readFromFile(storagePath)) as ThemeKey;
        if (key in THEMES) setCurrentThemeKey(key);
      } catch {
        // no saved theme yet — keep default
      }
    })();
  }, []);

  return (
    <ThemePickerContext.Provider value={{ currentTheme, setCurrentTheme, isOpen, togglePicker }}>
      {children}
    </ThemePickerContext.Provider>
  );
};

export default ThemePickerProvider;
