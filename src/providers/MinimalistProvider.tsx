import { createContext, useCallback, useContext, useMemo, useState } from "react";

export type MinimalistContextValue = {
  /** When true, the TUI drops its chrome and lets the terminal paint the background. */
  isMinimalist: boolean;
  toggleMinimalist: () => void;
  setMinimalist: (state: boolean) => void;
};

const MinimalistContext = createContext<MinimalistContextValue | null>(null);

export const useMinimalist = (): MinimalistContextValue => {
  const context = useContext(MinimalistContext);
  if (!context) {
    throw new Error("useMinimalist must be used within a MinimalistProvider");
  }
  return context;
};

/**
 * Session-scoped minimalist mode. It is intentionally in-memory: the mode changes how the
 * current terminal looks, not how the agent behaves, so it should not survive a restart.
 */
export const MinimalistProvider = ({ children }: { children: React.ReactNode }) => {
  const [isMinimalist, setMinimalist] = useState(false);
  const toggleMinimalist = useCallback(() => setMinimalist((prev) => !prev), []);

  const value = useMemo(
    () => ({ isMinimalist, toggleMinimalist, setMinimalist }),
    [isMinimalist, toggleMinimalist],
  );

  return <MinimalistContext.Provider value={value}>{children}</MinimalistContext.Provider>;
};

export default MinimalistProvider;
