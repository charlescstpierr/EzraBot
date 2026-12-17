// The login link of a QA server, written where only this account can read it: the stand-in for the terminal of a real
// server, which a spec cannot read. `tests/fixtures/pc-login.ts` trades it for a session through `POST /api/session`.
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPcSessions } from "../../server/dist/src/pc-session.js";

export const qaLoginFile = (port) => join(tmpdir(), `mino-qa-login-${port}`);

/** The sessions of a QA server on `port`. `publish` writes its link once the server listens; `remove` at stop. */
export function qaSessions(port) {
  const file = qaLoginFile(port);
  // A link left by an earlier run must not pass for this one.
  rmSync(file, { force: true });
  const sessions = createPcSessions({ port });
  return {
    sessions,
    publish: () => writeFileSync(file, `${sessions.loginUrl}\n`, { mode: 0o600, flag: "wx" }),
    remove: () => rmSync(file, { force: true }),
  };
}
