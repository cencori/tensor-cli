// ---------------------------------------------------------------------------
// Theme tokens — one per product-theme × display-mode combination.
// Colors are pulled from the desktop app's CSS variables and mapped to the
// tokens the TUI actually uses.  `transparent` backgrounds let the terminal
// paint the canvas so nothing fights the user's own palette.
// ---------------------------------------------------------------------------

export type DisplayMode = "dark" | "light";
export type ProductTheme = "default" | "tea";
//export type ThemeKey = `${ProductTheme}-${DisplayMode}`

export interface ThemeTokens {
  /** Canvas / base background — transparent so the terminal controls it. */
  canvas: string;
  /** Highest-contrast text (headings, wordmark). */
  inkStrong: string;
  /** Primary body text. */
  ink: string;
  /** Secondary / muted text (version badge, labels). */
  inkMuted: string;
  /** Faint / disabled text. */
  inkFaint: string;
  /** Surface for elevated elements (input bar, user bubble). */
  surface: string;
  /** Slightly raised surface. */
  surfaceRaised: string;
  /** Error accent. */
  accentRed: string;
  /** Success accent. */
  accentGreen: string;
  /** Notification / info accent. */
  accentBlue: string;
  /** Shimmer base color (dim). */
  shimmerBase: string;
  /** Shimmer sweep color (bright peak). */
  shimmerSweep: string;
  /** Dot / spinner color. */
  dotNeutral: string;
  /** Code spans and fenced blocks in rendered markdown. */
  codeInk: string;
  /** Border / divider color. */
  line: string;
}

export interface ThemeTokens {
  canvas: string;
  inkStrong: string;
  ink: string;
  inkMuted: string;
  inkFaint: string;
  surface: string;
  surfaceRaised: string;
  accentRed: string;
  accentGreen: string;
  accentBlue: string;
  shimmerBase: string;
  shimmerSweep: string;
  dotNeutral: string;
  codeInk: string;
  line: string;
}
export const THEMES: Record<ThemeKey, ThemeTokens> = {
  // ── 1. Deep Midnight (Blue 1: Deep Navy Atmosphere) ─────────────
  "default-dark": {
    canvas: "#0b0f19",
    inkStrong: "#e2e8f0", // Soft pale slate instead of pure white
    ink: "#c5ccd6",
    inkMuted: "#8b9bb4",
    inkFaint: "#5a6982",
    surface: "#121824",
    surfaceRaised: "#1a2234",
    accentRed: "#f45b69",
    accentGreen: "#34d399",
    accentBlue: "#3b82f6",
    shimmerBase: "#475569",
    shimmerSweep: "#93c5fd",
    dotNeutral: "#4b5563",
    codeInk: "#7dd3fc",
    line: "#1e293b",
  },

  // ── 2. Ocean Abyss (Blue 2: Vivid Deep Oceanic Teal/Blue) ──────
  "ocean-dark": {
    canvas: "#08131e",
    inkStrong: "#e0f2fe", // Pale icy blue
    ink: "#bae6fd",
    inkMuted: "#7dd3fc",
    inkFaint: "#0284c7",
    surface: "#0f1d2a",
    surfaceRaised: "#172838",
    accentRed: "#fb7185",
    accentGreen: "#2dd4bf",
    accentBlue: "#38bdf8",
    shimmerBase: "#1e3a5f",
    shimmerSweep: "#7dd3fc",
    dotNeutral: "#0369a1",
    codeInk: "#38bdf8",
    line: "#1e3a5f",
  },

  // ── 3. High Tea (Brown 1: Warm Roasted Espresso) ───────────────
  "tea-dark": {
    canvas: "#141110",
    inkStrong: "#f5eee6", // Warm cream ink
    ink: "#e6dad1",
    inkMuted: "#a3938b",
    inkFaint: "#6e615a",
    surface: "#1f1a18",
    surfaceRaised: "#2a2320",
    accentRed: "#f45b69",
    accentGreen: "#34d399",
    accentBlue: "#60a5fa",
    shimmerBase: "#4d3d36",
    shimmerSweep: "#fae8df",
    dotNeutral: "#695c55",
    codeInk: "#e3b98f",
    line: "#332b27",
  },

  // ── 4. Solar Bronze (Brown 2: Terracotta & Warm Copper) ─────────
  "solar-dark": {
    canvas: "#181310",
    inkStrong: "#f5ebd0", // Muted parchment
    ink: "#eee8d5",
    inkMuted: "#a09485",
    inkFaint: "#6e6255",
    surface: "#241c18",
    surfaceRaised: "#302620",
    accentRed: "#d97706",
    accentGreen: "#84cc16",
    accentBlue: "#0284c7",
    shimmerBase: "#584c3e",
    shimmerSweep: "#fdf6e3",
    dotNeutral: "#6e6255",
    codeInk: "#f59e0b",
    line: "#3b2e27",
  },

  // ── 5. Violet Velvet (Rich Deep Amethyst & Plum) ──────────────
  "velvet-dark": {
    canvas: "#120e16",
    inkStrong: "#ede9fe", // Soft lavender
    ink: "#ddd6fe",
    inkMuted: "#a78bfa",
    inkFaint: "#6d28d9",
    surface: "#1c1624",
    surfaceRaised: "#261e30",
    accentRed: "#f43f5e",
    accentGreen: "#10b981",
    accentBlue: "#818cf8",
    shimmerBase: "#4c1d95",
    shimmerSweep: "#c4b5fd",
    dotNeutral: "#5b21b6",
    codeInk: "#c084fc",
    line: "#322740",
  },

  // ── 6. Synth Neon (High-Contrast Cyberpunk Magenta/Cyan) ───────
  "cyber-dark": {
    canvas: "#0a0a0f",
    inkStrong: "#f1f5f9", // Crisp light gray instead of blinding white
    ink: "#e0e7ff",
    inkMuted: "#818cf8",
    inkFaint: "#4338ca",
    surface: "#12111f",
    surfaceRaised: "#1d1a33",
    accentRed: "#ff2a6d",
    accentGreen: "#05ffa1",
    accentBlue: "#00f0ff",
    shimmerBase: "#312e81",
    shimmerSweep: "#a5b4fc",
    dotNeutral: "#4338ca",
    codeInk: "#ff79c6",
    line: "#2e2a4a",
  },

  // ── 7. Sage Forest (Organic Olive, Sage & Earth Green) ─────────
  "forest-dark": {
    canvas: "#0f1412",
    inkStrong: "#ecfdf5", // Soft mint cream
    ink: "#dcfce7",
    inkMuted: "#86efac",
    inkFaint: "#3b7a57",
    surface: "#17201c",
    surfaceRaised: "#202c27",
    accentRed: "#f87171",
    accentGreen: "#34d399",
    accentBlue: "#38bdf8",
    shimmerBase: "#2d4a3e",
    shimmerSweep: "#bbf7d0",
    dotNeutral: "#22543d",
    codeInk: "#6ee7b7",
    line: "#24332c",
  },

  // ── 8. Slate Minimal (Neutral Dark Graphite / Monochrome) ──────
  "slate-dark": {
    canvas: "#121212",
    inkStrong: "#f4f4f5", // Soft silver zinc
    ink: "#e4e4e7",
    inkMuted: "#a1a1aa",
    inkFaint: "#52525b",
    surface: "#1e1e1e",
    surfaceRaised: "#2a2a2a",
    accentRed: "#ef4444",
    accentGreen: "#22c55e",
    accentBlue: "#3b82f6",
    shimmerBase: "#3f3f46",
    shimmerSweep: "#e4e4e7",
    dotNeutral: "#52525b",
    codeInk: "#38bdf8",
    line: "#2d2d2d",
  },

  // ── 9. Muted Terminal Light (Subdued Light Gray Terminal Background) ─
  "paper-light": {
    canvas: "#e2e8f0", // Muted light slate canvas (non-glare)
    inkStrong: "#0f172a",
    ink: "#334155",
    inkMuted: "#64748b",
    inkFaint: "#94a3b8",
    surface: "#f1f5f9", // Soft card surface
    surfaceRaised: "#ffffff",
    accentRed: "#dc2626",
    accentGreen: "#059669",
    accentBlue: "#2563eb",
    shimmerBase: "#cbd5e1",
    shimmerSweep: "#3b82f6",
    dotNeutral: "#94a3b8",
    codeInk: "#0284c7",
    line: "#cbd5e1",
  },

  // ── 10. Warm Latte (Cozy Sepia & Soft Cream Terminal Variant) ──
  "latte-light": {
    canvas: "#f5f0eb", // Soft warm stone background
    inkStrong: "#292524",
    ink: "#44403c",
    inkMuted: "#78716c",
    inkFaint: "#a8a29e",
    surface: "#eae4d9", // Warm beige surface
    surfaceRaised: "#fdfbf7",
    accentRed: "#e11d48",
    accentGreen: "#15803d",
    accentBlue: "#0284c7",
    shimmerBase: "#d6cebe",
    shimmerSweep: "#fde68a",
    dotNeutral: "#d6d3d1",
    codeInk: "#d97706",
    line: "#e7e0d3",
  },
};

export type ThemeKey =
  | "default-dark"
  | "ocean-dark"
  | "tea-dark"
  | "solar-dark"
  | "velvet-dark"
  | "cyber-dark"
  | "forest-dark"
  | "slate-dark"
  | "paper-light"
  | "latte-light";
export type ThemeMap = Record<ThemeKey, ThemeTokens>;

/**
 * Resolve the active product theme from the TUI_PRODUCT_THEME env var.
 * Falls back to 'default' if unset or invalid.
 */
export const resolveProductTheme = (): ProductTheme => {
  const raw = process.env?.TUI_PRODUCT_THEME;
  return raw === "tea" ? "tea" : "default";
};

/**
 * The display mode the host declared, if it declared one.
 *
 * Everything else about the palette is a guess: OpenTUI asks the emulator for its background
 * colour and infers light or dark from the answer, which works in a terminal that answers and
 * fails silently in one that does not — and a wrong answer inverts every token at once. A host
 * that spawned us already knows, so when it says, that settles it and no probe is needed.
 *
 * Returns null when unset, which is the normal case in a terminal we were not launched from.
 */
export const resolveDeclaredDisplayMode = (): DisplayMode | null => {
  const raw = process.env?.TUI_DISPLAY_MODE;
  return raw === "dark" || raw === "light" ? raw : null;
};

/**
 * Get the full token set for the current display mode and product theme.
 */
export const getTheme = (mode: DisplayMode, product: ProductTheme): ThemeTokens =>
  THEMES[PRODUCT_THEME_KEYS[product][mode]];

/** The rebrand renamed the light themes: default-light became paper-light, tea-light latte-light. */
const PRODUCT_THEME_KEYS: Record<ProductTheme, Record<DisplayMode, ThemeKey>> = {
  default: { dark: "default-dark", light: "paper-light" },
  tea: { dark: "tea-dark", light: "latte-light" },
};
