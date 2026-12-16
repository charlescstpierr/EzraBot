/** « Agrandir le texte »: one local yes or no, apart from the theme. The stylesheet reads `data-text-size` on the root. */

export const LARGE_TEXT_STORAGE_KEY = "ezrabot.largeText";

/** Kept in memory when `localStorage` throws (blocked storage, quota), so the choice still lasts the session. */
let fallbackLargeText = false;

export function readLargeText(): boolean {
  try {
    return localStorage.getItem(LARGE_TEXT_STORAGE_KEY) === "1";
  } catch {
    return fallbackLargeText;
  }
}

export function writeLargeText(on: boolean): void {
  fallbackLargeText = on;
  try {
    if (on) localStorage.setItem(LARGE_TEXT_STORAGE_KEY, "1");
    else localStorage.removeItem(LARGE_TEXT_STORAGE_KEY);
  } catch {
    // Blocked storage: the in-memory choice stands.
  }
}

export function applyLargeText(on: boolean): void {
  const root = document.documentElement;
  if (on) root.dataset.textSize = "large";
  else delete root.dataset.textSize;
}

/** Applies the stored choice before the first paint, so reading text never jumps in size. */
export function initLargeText(): void {
  applyLargeText(readLargeText());
}
