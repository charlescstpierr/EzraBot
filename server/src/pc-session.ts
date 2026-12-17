// docs/adr/0002-session-pc.md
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
  readonly loginUrl: string;
  /** Grant a session to a trusted caller in this process. `desktop`: the window of the desktop app that started this server. */
  open(holder?: 'desktop'): string;
  /** A new session when `secret` is the login secret of this run, else null. */
  exchange(secret: unknown): string | null;
  /** The `Set-Cookie` header of a session: the page script cannot read it, and no other site sends it. */
  setCookie(value: string): string;
  /** True when the request carries a session of this run. */
  holds(req: IncomingMessage): boolean;
  /** True when the request carries the session this run gave the desktop app over its private channel. */
  fromDesktop(req: IncomingMessage): boolean;
};

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function createPcSessions(options: { port: number }): PcSessions {
  const cookieName = `mino_session_${options.port}`;
  const loginSecret = randomBytes(32).toString('base64url');
  /** Each live session's digest, and whether the desktop app holds it. */
  const liveDigests = new Map<string, boolean>();
  const open = (holder?: 'desktop') => {
    const value = randomBytes(32).toString('base64url');
    liveDigests.set(digest(value), holder === 'desktop');
    if (liveDigests.size > MAX_PC_SESSIONS) liveDigests.delete(liveDigests.keys().next().value!);
    return value;
  };
  /** The live sessions the request's cookie names. */
  const carried = (req: IncomingMessage): boolean[] => (req.headers.cookie ?? '').split(';').flatMap(part => {
    const at = part.indexOf('=');
    const held = at > 0 && part.slice(0, at).trim() === cookieName ? liveDigests.get(digest(part.slice(at + 1).trim())) : undefined;
    return held === undefined ? [] : [held];
  });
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
    holds: req => carried(req).length > 0,
    fromDesktop: req => {
      const held = carried(req);
      return held.length > 0 && held.every(Boolean);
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
    io.send({ type: PC_SESSION_MESSAGE, cookie: { name: sessions.cookieName, value: sessions.open('desktop') } });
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
