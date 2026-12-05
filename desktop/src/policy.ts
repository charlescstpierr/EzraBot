/** Navigation rules for the window. Kept free of Electron so the tests can call them directly. */

export const ACTION_SCHEME = 'ezrabot:';
export type PageAction = 'retry' | 'quit';

function parse(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function isAppUrl(raw: string, appOrigin: string | null): boolean {
  if (!appOrigin) return false;
  const url = parse(raw);
  return url !== null && url.origin === appOrigin;
}

/** Web pages that may open in the person's browser: http(s) only, no embedded credentials. */
export function isExternalWebUrl(raw: string): boolean {
  const url = parse(raw);
  return url !== null && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
}

export function pageAction(raw: string): PageAction | null {
  const url = parse(raw);
  if (url?.protocol !== ACTION_SCHEME) return null;
  return url.pathname === 'retry' || url.pathname === 'quit' ? url.pathname : null;
}

export type NavigationVerdict = { kind: 'allow' } | { kind: 'deny' } | { kind: 'action'; action: PageAction };

/** `will-navigate` and `will-redirect`: the window never leaves the server origin. */
export function navigationVerdict(raw: string, appOrigin: string | null): NavigationVerdict {
  const action = pageAction(raw);
  if (action) return { kind: 'action', action };
  return isAppUrl(raw, appOrigin) ? { kind: 'allow' } : { kind: 'deny' };
}

/** `setWindowOpenHandler`: no new Electron window, ever. A web link may go to the system browser. */
export function windowOpenVerdict(raw: string, appOrigin: string | null): 'external' | 'deny' {
  if (isAppUrl(raw, appOrigin)) return 'deny';
  return isExternalWebUrl(raw) ? 'external' : 'deny';
}
