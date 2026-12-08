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
    foreground: "#20211f",
    surface: "#ffffff",
    "surface-subtle": "#fafcf7",
    "surface-hover": "#f0f2ec",
    "surface-active": "#edf1e7",
    sidebar: "#fafbf8",
    "sidebar-border": "#eaece6",
    border: "#dfe4d7",
    "border-strong": "#8a967d",
    "muted-foreground": "#5f6857",
    "subtle-foreground": "#666f5e",
    primary: "#232520",
    "primary-foreground": "#ffffff",
    accent: "#5a932a",
    "accent-surface": "#edf7e5",
    "accent-foreground": "#3f5f28",
    ring: "#5a932a",
    danger: "#b3261e",
    "danger-surface": "#fbf1ed",
    "danger-foreground": "#8a2525",
    warning: "#b26a1f",
    "warning-surface": "#fff3e5",
    "warning-foreground": "#7a4a1c",
    success: "#4f8a2a",
    "success-surface": "#edf7e5",
    "success-foreground": "#335444",
    "code-bg": "#f6f6f6",
    scrim: "#00000055",
  },
  dark: {
    background: "#121412",
    foreground: "#eef1ec",
    surface: "#1c201c",
    "surface-subtle": "#171a17",
    "surface-hover": "#252a24",
    "surface-active": "#2a3324",
    sidebar: "#171a17",
    "sidebar-border": "#262b25",
    border: "#30362e",
    "border-strong": "#6b7765",
    "muted-foreground": "#a3ad9e",
    "subtle-foreground": "#939f8d",
    primary: "#e6ebe1",
    "primary-foreground": "#161915",
    accent: "#8ad14b",
    "accent-surface": "#1f2b17",
    "accent-foreground": "#b5e28e",
    ring: "#8ad14b",
    danger: "#f28b7d",
    "danger-surface": "#33201c",
    "danger-foreground": "#f7b9ae",
    warning: "#e3a45a",
    "warning-surface": "#2f2416",
    "warning-foreground": "#f1c891",
    success: "#86c95a",
    "success-surface": "#1c2a18",
    "success-foreground": "#b2dd93",
    "code-bg": "#1e221e",
    scrim: "#000000a0",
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
