import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as base, type BrowserContext } from "@playwright/test";
import type { PcSessions } from "../../server/src/pc-session";

/** The ports of the QA servers of `playwright.config.ts`. `pc-global-setup.ts` signs the test browser in on each. */
export const QA_PORTS = [4399, 4398, 4397, 4396] as const;
/** Where `pc-global-setup.ts` keeps the session cookies of those servers for `use.storageState`. */
export const QA_STORAGE = process.env.EZRA_QA_STATE_ID ??= join(tmpdir(), `mino-qa-${randomUUID()}.json`);

/** The link a QA server wrote at start (`tests/fixtures/qa-login.mjs`), or null before it listens. */
export function loginLink(port: number): string | null {
  try {
    return readFileSync(join(tmpdir(), `mino-qa-login-${port}`), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** True once the QA server on `port` listens and has written its login link. */
export async function qaReady(port: number): Promise<boolean> {
  if (!loginLink(port)) return false;
  return fetch(`http://127.0.0.1:${port}/login`).then((r) => r.ok, () => false);
}

/** A session on the QA server on `port`, opened as the login page opens one. Returns the `Cookie` header. */
export async function qaSession(port: number): Promise<string> {
  const link = loginLink(port);
  if (!link) throw new Error(`Aucun lien de connexion pour le port ${port}.`);
  const origin = `http://127.0.0.1:${port}`;
  const response = await fetch(`${origin}/api/session`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ secret: new URL(link).hash.slice(1) }),
  });
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0];
  if (response.status !== 204 || !cookie) throw new Error(`Connexion refusée sur le port ${port} (${response.status}).`);
  return cookie;
}

/** The cookie `cookie` (`name=value`) as the browser keeps it after the login page. */
export function sessionCookieFor(cookie: string) {
  const at = cookie.indexOf("=");
  return {
    name: cookie.slice(0, at), value: cookie.slice(at + 1), domain: "127.0.0.1", path: "/",
    expires: -1, httpOnly: true, secure: false, sameSite: "Strict" as const,
  };
}

/** Signs `context` in on the QA server on `port`. Returns the `Cookie` header for requests from the spec itself. */
export async function signIn(context: BrowserContext, port: number): Promise<string> {
  const cookie = await qaSession(port);
  await context.addCookies([sessionCookieFor(cookie)]);
  return cookie;
}

/** For a server the spec runs itself: a session of its authority, put in `context`. Returns the `Cookie` header. */
export async function openSession(context: BrowserContext, sessions: PcSessions): Promise<string> {
  const cookie = `${sessions.cookieName}=${sessions.open()}`;
  await context.addCookies([sessionCookieFor(cookie)]);
  return cookie;
}

/** By login link: two specs may start servers on one port, one after the other, each with its own link. */
const opened = new Map<string, Promise<string>>();
/** The session cookie on the QA server `port`, opened once per server and test worker through the login route. */
export function qaCookie(port: number): Promise<string> {
  const key = `${port} ${loginLink(port)}`;
  let cookie = opened.get(key);
  if (!cookie) {
    cookie = qaSession(port);
    opened.set(key, cookie);
  }
  return cookie;
}

/**
 * The storage state of the test browser, with a session on the QA server `port` that a spec starts itself. Given to
 * `test.use({ storageState })`, it signs in the `page` and the `request` of each test of that spec.
 */
export async function qaStorageWith(port: number) {
  const base = JSON.parse(readFileSync(QA_STORAGE, "utf8")) as { cookies: ReturnType<typeof sessionCookieFor>[] };
  return { cookies: [...base.cookies, sessionCookieFor(await qaCookie(port))], origins: [] };
}

/**
 * The `test` of a spec that starts its own QA server. The server starts in a worker fixture: Playwright resolves
 * `storageState` before `beforeAll`, so a server started there would not have written its login link yet.
 */
export function qaServerTest(start: () => Promise<void>, stop: () => Promise<void>) {
  return base.extend<object, { qaServer: void }>({
    qaServer: [
      async ({}, use) => {
        await start();
        try {
          await use();
        } finally {
          await stop();
        }
      },
      { scope: "worker", auto: true, timeout: 60_000 },
    ],
  });
}
