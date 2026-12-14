import { THEME_PALETTES, type ThemeMode, type ThemePreference } from "./scheme";

export const THEME_STORAGE_KEY = "ezrabot.theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

export const parseThemePreference = (value: string | null): ThemePreference =>
  value === "light" || value === "dark" ? value : "system";

/** Kept in memory when `localStorage` throws (blocked storage, quota), so the choice still lasts the session. */
let fallbackPreference: ThemePreference = "system";

export function readThemePreference(): ThemePreference {
  try {
    return parseThemePreference(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return fallbackPreference;
  }
}

export function writeThemePreference(preference: ThemePreference): void {
  fallbackPreference = preference;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Blocked storage: the in-memory choice stands.
  }
}

export const resolveTheme = (
  preference: ThemePreference,
  isSystemDark: boolean,
): ThemeMode =>
  preference === "system" ? (isSystemDark ? "dark" : "light") : preference;

export const matchDark = (): MediaQueryList | null =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(DARK_QUERY)
    : null;

export const systemDark = (): boolean => matchDark()?.matches ?? false;

/** Also writes the other mode as `--ez-inverse-<name>`, for surfaces drawn in the opposite colors, like a sent message. */
export function applyTheme(mode: ThemeMode): void {
  const root = document.documentElement;
  const inverse: ThemeMode = mode === "dark" ? "light" : "dark";
  root.dataset.theme = mode;
  root.style.colorScheme = mode;
  root.style.setProperty("--ez-inverse-scheme", inverse);
  for (const [name, value] of Object.entries(THEME_PALETTES[mode]))
    root.style.setProperty(`--ez-${name}`, value);
  for (const [name, value] of Object.entries(THEME_PALETTES[inverse]))
    root.style.setProperty(`--ez-inverse-${name}`, value);
}

/** Applies the stored theme before the first paint, so the page never flashes the wrong colors. */
export function initTheme(): void {
  applyTheme(resolveTheme(readThemePreference(), systemDark()));
}
