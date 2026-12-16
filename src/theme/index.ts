import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  THEME_STORAGE_KEY,
  applyTheme,
  initTheme,
  matchDark,
  parseThemePreference,
  readThemePreference,
  resolveTheme,
  systemDark,
  writeThemePreference,
} from "./runtime";
import {
  LARGE_TEXT_STORAGE_KEY,
  applyLargeText,
  initLargeText,
  readLargeText,
  writeLargeText,
} from "./large-text";
import type { ThemeMode, ThemePreference } from "./scheme";

export type { ThemeMode, ThemePreference } from "./scheme";
export {
  applyTheme,
  initLargeText,
  initTheme,
  readThemePreference,
  resolveTheme,
  writeThemePreference,
};

function isLocalChange(event: StorageEvent): boolean {
  try {
    return event.storageArea === window.localStorage;
  } catch {
    return false;
  }
}

const preferenceListeners = new Set<(next: ThemePreference) => void>();

export function useTheme(): {
  preference: ThemePreference;
  resolved: ThemeMode;
  setPreference: (preference: ThemePreference) => void;
} {
  const [preference, setPreferenceState] = useState(readThemePreference);
  const [dark, setDark] = useState(systemDark);
  const resolved = resolveTheme(preference, dark);

  useEffect(() => applyTheme(resolved), [resolved]);

  useEffect(() => {
    const onLocalChange = (next: ThemePreference) => {
      if (next === "system") setDark(systemDark());
      setPreferenceState(next);
    };
    preferenceListeners.add(onLocalChange);
    return () => {
      preferenceListeners.delete(onLocalChange);
    };
  }, []);

  useEffect(() => {
    const query = matchDark();
    if (!query) return;
    const onChange = () => setDark(query.matches);
    onChange();
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    }
    if (typeof query.addListener === "function") {
      query.addListener(onChange);
      return () => query.removeListener?.(onChange);
    }
  }, []);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (!isLocalChange(event)) return;
      if (event.key === THEME_STORAGE_KEY || event.key === null) {
        const next =
          event.key === null
            ? readThemePreference()
            : parseThemePreference(event.newValue);
        if (next === "system") setDark(systemDark());
        setPreferenceState(next);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    writeThemePreference(next);
    for (const listener of preferenceListeners) listener(next);
  }, []);

  return { preference, resolved, setPreference };
}

export function useLargeText(): {
  on: boolean;
  setOn: (on: boolean) => void;
} {
  const [on, setOnState] = useState(readLargeText);

  useLayoutEffect(() => applyLargeText(on), [on]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (!isLocalChange(event)) return;
      if (event.key === LARGE_TEXT_STORAGE_KEY || event.key === null)
        setOnState(readLargeText());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const setOn = useCallback((next: boolean) => {
    writeLargeText(next);
    setOnState(next);
  }, []);

  return { on, setOn };
}
