/** One source of truth for EzraBot colors. `applyTheme` writes each token as `--ez-<name>`. */

export type ThemeMode = "light" | "dark";
export type ThemePreference = ThemeMode | "system";

export type ThemeTokens = {
  background: string;
  foreground: string;
  surface: string;
  "surface-subtle": string;
  "surface-hover": string;
  "surface-active": string;
  sidebar: string;
  "sidebar-border": string;
  border: string;
  "border-strong": string;
  "muted-foreground": string;
  "subtle-foreground": string;
  primary: string;
  "primary-foreground": string;
  accent: string;
  "accent-surface": string;
  "accent-foreground": string;
  ring: string;
  danger: string;
  "danger-surface": string;
  "danger-foreground": string;
  warning: string;
  "warning-surface": string;
  "warning-foreground": string;
  success: string;
  "success-surface": string;
  "success-foreground": string;
  "code-bg": string;
  scrim: string;
};

export type ThemeToken = keyof ThemeTokens;

export const THEME_PALETTES: Record<ThemeMode, ThemeTokens> = {
  light: {
    background: "#ffffff",
    foreground: "#18181b",
    surface: "#ffffff",
    "surface-subtle": "#fafafa",
    "surface-hover": "#f4f4f5",
    "surface-active": "#ececee",
    sidebar: "#fafafa",
    "sidebar-border": "#ececee",
    border: "#e4e4e7",
    "border-strong": "#8e8e93",
    "muted-foreground": "#5c5c63",
    "subtle-foreground": "#68686f",
    primary: "#18181b",
    "primary-foreground": "#ffffff",
    accent: "#5e6ad2",
    "accent-surface": "#ececee",
    "accent-foreground": "#3d46a8",
    ring: "#5e6ad2",
    danger: "#b3261e",
    "danger-surface": "#fdf1ef",
    "danger-foreground": "#8a2525",
    warning: "#b26a1f",
    "warning-surface": "#fff4e8",
    "warning-foreground": "#7a4a1c",
    success: "#2f7a3a",
    "success-surface": "#eef7ef",
    "success-foreground": "#245c2d",
    "code-bg": "#f4f4f5",
    scrim: "#00000055",
  },
  dark: {
    background: "#0b0b0c",
    foreground: "#f4f4f5",
    surface: "#141415",
    "surface-subtle": "#101011",
    "surface-hover": "#1c1c1e",
    "surface-active": "#26262a",
    sidebar: "#101011",
    "sidebar-border": "#1f1f22",
    border: "#2a2a2e",
    "border-strong": "#727279",
    "muted-foreground": "#a1a1aa",
    "subtle-foreground": "#93939b",
    primary: "#f4f4f5",
    "primary-foreground": "#18181b",
    accent: "#8b93f0",
    "accent-surface": "#26262a",
    "accent-foreground": "#b8bdf8",
    ring: "#8b93f0",
    danger: "#f28b7d",
    "danger-surface": "#2e1b19",
    "danger-foreground": "#f7b9ae",
    warning: "#e3a45a",
    "warning-surface": "#2b2116",
    "warning-foreground": "#f1c891",
    success: "#7cc58a",
    "success-surface": "#16241a",
    "success-foreground": "#a9dcb3",
    "code-bg": "#18181a",
    scrim: "#000000b0",
  },
};

export type ContrastPair = readonly [
  foreground: ThemeToken,
  background: ThemeToken,
  minRatio: 4.5 | 3,
];

const TEXT = 4.5;
const NON_TEXT = 3;
const text = (fg: ThemeToken, ...bgs: ThemeToken[]) =>
  bgs.map((bg): ContrastPair => [fg, bg, TEXT]);
const nonText = (fg: ThemeToken, ...bgs: ThemeToken[]) =>
  bgs.map((bg): ContrastPair => [fg, bg, NON_TEXT]);

const CANVASES: ThemeToken[] = [
  "background",
  "surface",
  "surface-subtle",
  "sidebar",
];

/** Every pair the UI draws, with its WCAG 2.1 AA minimum: 4.5 for text, 3 for focus rings, strong borders and status marks. */
export const CONTRAST_PAIRS: readonly ContrastPair[] = [
  ...text(
    "foreground",
    ...CANVASES,
    "surface-hover",
    "surface-active",
    "code-bg",
  ),
  ...text("muted-foreground", ...CANVASES, "surface-hover", "surface-active"),
  ...text("subtle-foreground", ...CANVASES, "surface-hover", "surface-active"),
  ...text("primary-foreground", "primary"),
  ...text("accent-foreground", "accent-surface", "background", "surface"),
  ...text("danger", "background", "surface", "danger-surface"),
  ...text("danger-foreground", "danger-surface"),
  ...text("warning-foreground", "warning-surface", "surface"),
  ...text("success-foreground", "success-surface", "surface"),
  ...nonText("primary", "surface-subtle"),
  ...nonText("ring", ...CANVASES, "surface-hover", "surface-active"),
  ...nonText("border-strong", "background", "surface"),
  ...nonText("accent", ...CANVASES, "surface-hover", "surface-active"),
  ...nonText("warning", "background", "surface"),
  ...nonText("success", "background", "surface"),
];
