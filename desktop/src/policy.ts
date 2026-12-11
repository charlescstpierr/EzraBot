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

/** The isolated iframe routes of the server: an embedded visual and a document preview. */
const SUB_FRAME_ROUTES = [
  /^\/api\/messages\/[A-Za-z0-9_-]{1,80}\/visuals\/[0-9]{1,3}$/,
  /^\/api\/(versions|publications|messages)\/[A-Za-z0-9_-]{1,80}\/preview$/,
];

/** `will-frame-navigate` for a subframe: only those routes, on the server origin, without credentials. */
export function subFrameNavigationVerdict(raw: string, appOrigin: string | null): 'allow' | 'deny' {
  const url = parse(raw);
  if (!url || !isAppUrl(raw, appOrigin) || url.username || url.password) return 'deny';
  return SUB_FRAME_ROUTES.some(route => route.test(url.pathname)) ? 'allow' : 'deny';
}

/** `setWindowOpenHandler`: no new Electron window, ever. A web link may go to the system browser. */
export function windowOpenVerdict(raw: string, appOrigin: string | null): 'external' | 'deny' {
  if (isAppUrl(raw, appOrigin)) return 'deny';
  return isExternalWebUrl(raw) ? 'external' : 'deny';
}

/**
 * `will-redirect` and a sub-frame's `will-frame-navigate`: the main frame follows `navigationVerdict`, a sub-frame only
 * reaches the isolated routes, so a redirect cannot move a visual or a preview frame elsewhere on the server.
 */
export function frameNavigationVerdict(raw: string, isMainFrame: boolean, appOrigin: string | null): NavigationVerdict {
  if (isMainFrame) return navigationVerdict(raw, appOrigin);
  return { kind: subFrameNavigationVerdict(raw, appOrigin) };
}
