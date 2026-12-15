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
    foreground: "#18261f",
    surface: "#ffffff",
    "surface-subtle": "#f7f8f4",
    "surface-hover": "#eff2ec",
    "surface-active": "#e2efd9",
    sidebar: "#f5f6f2",
    "sidebar-border": "#e6e9e2",
    border: "#dde2dc",
    "border-strong": "#808c84",
    "muted-foreground": "#535f57",
    "subtle-foreground": "#5b665e",
    primary: "#193d30",
    "primary-foreground": "#ffffff",
    accent: "#3f7f4f",
    "accent-surface": "#e2efd9",
    "accent-foreground": "#214c26",
    ring: "#3f7f4f",
    danger: "#b3261e",
    "danger-surface": "#fdf1ef",
    "danger-foreground": "#8a2525",
    warning: "#b5520f",
    "warning-surface": "#fff4e6",
    "warning-foreground": "#7a3f12",
    success: "#2f7a3a",
    "success-surface": "#eef7ef",
    "success-foreground": "#245c2d",
    "code-bg": "#f2f4ef",
    scrim: "#11231c66",
  },
  dark: {
    background: "#0c100e",
    foreground: "#eef2ec",
    surface: "#131815",
    "surface-subtle": "#0f1411",
    "surface-hover": "#1a211c",
    "surface-active": "#213323",
    sidebar: "#0f1411",
    "sidebar-border": "#1e2620",
    border: "#2a332c",
    "border-strong": "#6f7d73",
    "muted-foreground": "#a7b2a9",
    "subtle-foreground": "#98a39a",
    primary: "#d6ecca",
    "primary-foreground": "#10261a",
    accent: "#8fca9b",
    "accent-surface": "#213323",
    "accent-foreground": "#bfe6b6",
    ring: "#8fca9b",
    danger: "#f28b7d",
    "danger-surface": "#2e1b19",
    "danger-foreground": "#f7b9ae",
    warning: "#e8a45c",
    "warning-surface": "#2b2116",
    "warning-foreground": "#f1c891",
    success: "#7cc58a",
    "success-surface": "#16241a",
    "success-foreground": "#a9dcb3",
    "code-bg": "#161c18",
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
  // The count of decisions that wait: page-colored digits on the warning color.
  ...text("background", "warning"),
  ...nonText("primary", "surface-subtle"),
  ...nonText("ring", ...CANVASES, "surface-hover", "surface-active"),
  ...nonText("border-strong", "background", "surface"),
  ...nonText("accent", ...CANVASES, "surface-hover", "surface-active"),
  ...nonText("warning", "background", "surface"),
  ...nonText("success", "background", "surface"),
];
