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
  /** Round action buttons and pill bars that float over the page. */
  float: string;
  /** A CSS `box-shadow`: soft in light mode, none in dark mode. */
  "float-shadow": string;
  scrim: string;
};

export type ThemeToken = keyof ThemeTokens;

export const THEME_PALETTES: Record<ThemeMode, ThemeTokens> = {
  light: {
    background: "#fbfbfc",
    foreground: "#111113",
    surface: "#ffffff",
    "surface-subtle": "#f6f6f8",
    "surface-hover": "#f1f1f3",
    "surface-active": "#ececef",
    sidebar: "#fbfbfc",
    "sidebar-border": "#e8e8ec",
    border: "#e8e8ec",
    "border-strong": "#88888e",
    "muted-foreground": "#57575e",
    "subtle-foreground": "#636369",
    primary: "#111113",
    "primary-foreground": "#ffffff",
    accent: "#111113",
    "accent-surface": "#ececef",
    "accent-foreground": "#111113",
    ring: "#111113",
    danger: "#ad241c",
    "danger-surface": "#fdf1ef",
    "danger-foreground": "#8a2525",
    warning: "#ab661e",
    "warning-surface": "#fff4e8",
    "warning-foreground": "#7a4a1c",
    success: "#2d7638",
    "success-surface": "#eef7ef",
    "success-foreground": "#245c2d",
    "code-bg": "#f1f1f3",
    float: "#ffffff",
    "float-shadow": "0 4px 22px #00000014",
    scrim: "#00000055",
  },
  dark: {
    background: "#000000",
    foreground: "#f4f4f5",
    surface: "#141415",
    "surface-subtle": "#0b0b0c",
    "surface-hover": "#1c1c1e",
    "surface-active": "#26262a",
    sidebar: "#000000",
    "sidebar-border": "#1f1f22",
    border: "#232327",
    "border-strong": "#727279",
    "muted-foreground": "#a1a1aa",
    "subtle-foreground": "#93939b",
    primary: "#f4f4f5",
    "primary-foreground": "#111113",
    accent: "#f4f4f5",
    "accent-surface": "#26262a",
    "accent-foreground": "#f4f4f5",
    ring: "#f4f4f5",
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
    float: "#1c1c1f",
    "float-shadow": "none",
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
    "float",
  ),
  ...text("muted-foreground", ...CANVASES, "surface-hover", "surface-active", "float"),
  ...text("subtle-foreground", ...CANVASES, "surface-hover", "surface-active", "float"),
  ...text("primary-foreground", "primary", "accent"),
  ...text("accent-foreground", "accent-surface", "background", "surface"),
  ...text("danger", "background", "surface", "danger-surface"),
  ...text("danger-foreground", "danger-surface"),
  ...text("warning-foreground", "warning-surface", "surface"),
  ...text("success-foreground", "success-surface", "surface"),
  ...nonText("primary", "surface-subtle"),
  ...nonText("ring", ...CANVASES, "surface-hover", "surface-active"),
  ...nonText("border-strong", "background", "surface", "float"),
  ...nonText("accent", ...CANVASES, "surface-hover", "surface-active"),
  ...nonText("warning", "background", "surface"),
  ...nonText("success", "background", "surface"),
];

/** How much of the Bot's color tints the person's bubble, as in Muse. */
const BOT_TINT_SHARE = 0.34;
/** What the Bot's color is mixed into: the soft gray of a bubble, so a pale Bot color still stands out from the page. */
const BOT_TINT_BASE: Record<ThemeMode, ThemeToken> = {
  light: "surface-active",
  dark: "surface-hover",
};

const rgb = (hex: string) =>
  /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i
    .exec(hex)
    ?.slice(1)
    .map((h) => parseInt(h, 16));

/**
 * The person's bubble color: the active Bot's 6-digit hex color, 34 % over the mode's base, in sRGB like CSS
 * `color-mix(in srgb, …)`. Its text stays `foreground` for any color. `undefined` means a color that is not 6-digit hex.
 */
export function botTint(color: string, mode: ThemeMode): string | undefined {
  const bot = rgb(color);
  const base = rgb(THEME_PALETTES[mode][BOT_TINT_BASE[mode]]);
  if (!bot || !base) return undefined;
  return (
    "#" +
    bot
      .map((c, i) =>
        Math.round(c * BOT_TINT_SHARE + base[i] * (1 - BOT_TINT_SHARE))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
