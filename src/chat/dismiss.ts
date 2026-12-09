import { type RefObject, useEffect } from "react";

/** Closes an open menu on Escape or on a press outside it. Escape gives the focus back to the trigger. */
export function useDismiss(
  box: RefObject<HTMLElement | null>,
  open: boolean,
  close: () => void,
) {
  useEffect(() => {
    if (!open) return;
    const press = (event: Event) => {
      if (!box.current?.contains(event.target as Node)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const inside = box.current?.contains(document.activeElement);
      close();
      if (inside) box.current?.querySelector<HTMLElement>("[aria-expanded]")?.focus();
    };
    document.addEventListener("pointerdown", press);
    // Tab out of the menu closes it too, so two menus are never open together.
    document.addEventListener("focusin", press);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", press);
      document.removeEventListener("focusin", press);
      document.removeEventListener("keydown", key);
    };
  }, [box, open, close]);
}
