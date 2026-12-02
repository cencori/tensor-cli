import { useRenderer } from "@opentui/react";
import { useContext, useEffect, useState } from "react";
import {
  getTheme,
  resolveDeclaredDisplayMode,
  resolveProductTheme,
  THEMES,
  type ThemeTokens,
} from "../../theme";
import { useMinimalist } from "../providers/MinimalistProvider";
import { ThemePickerContext } from "../providers/ThemePickerProvider";

/**
 * Resolves the active theme by combining:
 * - The display mode (dark/light), declared by the host in TUI_DISPLAY_MODE when there is one,
 *   otherwise detected from the terminal by OpenTUI's palette probe
 * - The product theme (default/tea) from the TUI_PRODUCT_THEME env var
 *
 * The probe is a question put to the emulator, and a terminal that does not answer it leaves us
 * guessing dark for up to three seconds before repainting — or, worse, an answer that disagrees
 * with the real background flips the whole token set and paints light tokens on a dark canvas. A
 * host that launched us knows its own appearance, so when it declares one we take it and never
 * probe: no startup flash, and nothing to get wrong.
 *
 * A declared mode is fixed for the process. It arrives as environment, which is set once at spawn,
 * so a host that changes theme mid-session is reflected in terminals opened after the change.
 */
export const useTheme = (): ThemeTokens => {
  const picker = useContext(ThemePickerContext);
  const renderer = useRenderer();
  const product = resolveProductTheme();
  const declared = resolveDeclaredDisplayMode();
  const { isMinimalist } = useMinimalist();
  const [mode, setMode] = useState<"dark" | "light">(
    () => declared ?? renderer.themeMode ?? "dark",
  );

  useEffect(() => {
    if (picker) return;
    if (declared) return;
    if (renderer.themeMode) {
      setMode(renderer.themeMode);
      return;
    }

    let cancelled = false;
    renderer.waitForThemeMode(3000).then((detected) => {
      if (!cancelled && detected) setMode(detected);
    });
    return () => {
      cancelled = true;
    };
  }, [renderer, declared, picker]);

  if (picker) return picker.currentTheme;
  return isMinimalist ? THEMES["slate-dark"] : getTheme(mode, product);
};
