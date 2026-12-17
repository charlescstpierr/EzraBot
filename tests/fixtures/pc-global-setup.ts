import { writeFileSync } from "node:fs";
import { QA_PORTS, QA_STORAGE, qaSession, sessionCookieFor } from "./pc-login";

/** Signs the test browser in on each QA server, through the real login route: every spec starts with these cookies. */
export default async function globalSetup(): Promise<void> {
  const cookies = [];
  for (const port of QA_PORTS) cookies.push(sessionCookieFor(await qaSession(port)));
  writeFileSync(QA_STORAGE, JSON.stringify({ cookies, origins: [] }), { mode: 0o600 });
}
