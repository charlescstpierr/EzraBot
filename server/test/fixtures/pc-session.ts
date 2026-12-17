import { PC_SESSION_MESSAGE, createPcSessions, type PcSessions } from '../../src/pc-session.js';

/** The session cookie of each test server, by port. */
const cookies = new Map<number, string>();

/**
 * The session authority of a test PC server, and the `Cookie` header of one session it opened, as the desktop app gets
 * one on its private channel. A test of the browser login goes through `POST /api/session` instead.
 */
export function pcSession(port: number): { sessions: PcSessions; cookie: string } {
  const sessions = createPcSessions({ port });
  const cookie = `${sessions.cookieName}=${sessions.open()}`;
  cookies.set(port, cookie);
  return { sessions, cookie };
}

/** The session cookie of the server on `port`, opened by `pcSession`. */
export function sessionCookie(port: number): string {
  const cookie = cookies.get(port);
  if (!cookie) throw new Error(`Aucune session de test pour le port ${port}.`);
  return cookie;
}

/**
 * `fetch` as the signed-in page sends it: the session cookie of the server named by the URL goes with each request,
 * unless the request sets its own `Cookie`. A URL of a port without a test session goes out as is.
 */
export function sessionFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const cookie = cookies.get(Number(new URL(input).port));
  const headers = new Headers(init.headers);
  if (cookie && !headers.has('cookie')) headers.set('cookie', cookie);
  return fetch(input, { ...init, headers });
}

/**
 * The session a compiled server started with an IPC channel gives its parent, as the desktop app gets it. Spawn it with
 * `stdio: [..., 'ipc']`: without the channel the server writes its login link to the terminal instead.
 */
export function childSession(child: { on(event: 'message', listener: (message: unknown) => void): unknown }, port: number): Promise<string> {
  return new Promise(resolve => child.on('message', message => {
    const { type, cookie } = (message ?? {}) as { type?: unknown; cookie?: { name?: unknown; value?: unknown } };
    if (type !== PC_SESSION_MESSAGE || typeof cookie?.name !== 'string' || typeof cookie.value !== 'string') return;
    cookies.set(port, `${cookie.name}=${cookie.value}`);
    resolve(`${cookie.name}=${cookie.value}`);
  }));
}
