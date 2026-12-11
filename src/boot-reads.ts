/**
 * The first reads of the app page. `theme-init.js`, a classic script in the page head, starts them before the app
 * script and its chunks have loaded. The app takes each one once; every later read goes to the network as usual.
 */
export type BootReads = {
  view?: Promise<Response | null>;
  agents?: Promise<Response | null>;
  symbols?: Promise<Response | null>;
};
declare global {
  interface Window {
    __ezBoot?: BootReads;
  }
}

/** Starts the reads on the app page only. A failed read resolves to null, so nothing is left unhandled. */
export function startBootReads(): void {
  if (typeof window === "undefined" || typeof fetch !== "function") return;
  if (location.pathname !== "/") return;
  const read = (url: string) => fetch(url).catch(() => null);
  window.__ezBoot = {
    view: read("/api/view"),
    agents: read("/api/agents/view"),
    symbols: read("/assets/symbols.svg"),
  };
}

/** The early read of `name`, at most once. Undefined when none was started or it was already taken. */
export function takeBootRead(
  name: keyof BootReads,
): Promise<Response | null> | undefined {
  const reads = typeof window === "undefined" ? undefined : window.__ezBoot;
  const read = reads?.[name];
  if (reads) delete reads[name];
  return read;
}
