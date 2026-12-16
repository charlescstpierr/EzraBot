export const LARGE_TEXT_STORAGE_KEY = "ezrabot.largeText";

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
    // The switch still controls this page when storage is full.
  }
}

export function applyLargeText(on: boolean): void {
  const root = document.documentElement;
  if (on) root.dataset.textSize = "large";
  else delete root.dataset.textSize;
}

export function initLargeText(): void {
  applyLargeText(readLargeText());
}
