/**
 * The sessions of the PC page. Every account of this computer can reach `127.0.0.1`, so the PC server answers only a
 * request that carries a session cookie it gave. A session opens two ways, and no HTTP answer ever gives the secret:
 * - the desktop app gets a session cookie over its private IPC channel with the server it started;
 * - a server started in a terminal writes a login link to that terminal only. The secret travels in the link's
 *   fragment, which the browser never sends; the login page clears it, then trades it for a cookie.
 * Everything lives in this process: a restart closes every session and draws a new login secret. See docs/adr/0002.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, writeSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';

/** Older sessions close first past this number: each login opens one, and a run keeps few. */
export const MAX_PC_SESSIONS = 32;

/** The message the server sends its parent on the IPC channel. `backend.ts` of the desktop app reads it. */
export const PC_SESSION_MESSAGE = 'pc-session:open';
export type PcSessionMessage = { type: typeof PC_SESSION_MESSAGE; cookie: { name: string; value: string } };

export type PcSessions = {
  /** One name per port: two servers on this computer keep their own session in one browser. */
  readonly cookieName: string;
  /** The link that opens a session in a browser. Only the terminal sees it. */
  readonly loginUrl: string;
  /** A new session, for the private channel of the desktop app. Returns the cookie value. */
  open(): string;
  /** A new session when `secret` is the login secret of this run, else null. */
  exchange(secret: unknown): string | null;
  /** The `Set-Cookie` header of a session: the page script cannot read it, and no other site sends it. */
  setCookie(value: string): string;
  /** True when the request carries a session of this run. */
  holds(req: IncomingMessage): boolean;
};

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function createPcSessions(options: { port: number }): PcSessions {
  const cookieName = `mino_session_${options.port}`;
  const loginSecret = randomBytes(32).toString('base64url');
  // Digests only: the lookup time depends on the digest, never on how much of a session id a caller guessed.
  const live = new Map<string, true>();
  const open = () => {
    const value = randomBytes(32).toString('base64url');
    live.set(digest(value), true);
    while (live.size > MAX_PC_SESSIONS) live.delete(live.keys().next().value!);
    return value;
  };
  return {
    cookieName,
    loginUrl: `http://127.0.0.1:${options.port}/login#${loginSecret}`,
    open,
    exchange(secret) {
      if (typeof secret !== 'string') return null;
      const given = Buffer.from(secret);
      const expected = Buffer.from(loginSecret);
      return given.length === expected.length && timingSafeEqual(given, expected) ? open() : null;
    },
    setCookie: value => `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict`,
    holds(req) {
      const header = req.headers.cookie;
      if (!header) return false;
      return header.split(';').some(part => {
        const at = part.indexOf('=');
        return at > 0 && part.slice(0, at).trim() === cookieName && live.has(digest(part.slice(at + 1).trim()));
      });
    },
  };
}

export type LoginDelivery = 'desktop' | 'terminal' | 'none';

/**
 * Gives the first session once the server listens. With an IPC channel, the parent that started the server gets a
 * session cookie and the terminal gets nothing. Without one, the link goes to the controlling terminal only: never to
 * stdout or stderr, which a service manager or a redirect can keep in a log file.
 */
export function deliverPcLogin(sessions: PcSessions, io: {
  send?: (message: PcSessionMessage) => void;
  openTerminal?: () => { write(text: string): void; close(): void };
}): LoginDelivery {
  if (io.send) {
    io.send({ type: PC_SESSION_MESSAGE, cookie: { name: sessions.cookieName, value: sessions.open() } });
    return 'desktop';
  }
  let terminal: { write(text: string): void; close(): void };
  try {
    terminal = (io.openTerminal ?? controllingTerminal)();
  } catch {
    return 'none';
  }
  try {
    terminal.write(`\nOuvrez EzraBot dans votre navigateur avec ce lien (valable jusqu’à l’arrêt du serveur) :\n  ${sessions.loginUrl}\n\n`);
    return 'terminal';
  } catch {
    return 'none';
  } finally {
    terminal.close();
  }
}

function controllingTerminal(): { write(text: string): void; close(): void } {
  const fd = openSync('/dev/tty', 'w');
  return { write: text => { writeSync(fd, text); }, close: () => closeSync(fd) };
}
