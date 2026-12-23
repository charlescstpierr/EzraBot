import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as base } from "@playwright/test";

/** A request that says « réponse lente » and ends with `mark` keeps its reply unfinished until `release`. */
type HeldReply = { mark: string; release(): void };

/** The hold file is the one `server/test/fixtures/fake-app-server.ts` looks for. */
export const heldReplyTest = base.extend<{ held: HeldReply }>({
  held: async ({}, use) => {
    const id = randomUUID();
    const holdFile = join(tmpdir(), `mino-qa-hold-${id}`);
    const release = () => rmSync(holdFile, { force: true });
    writeFileSync(holdFile, "", { flag: "wx" });
    try {
      await use({ mark: `tenue ${id}`, release });
    } finally {
      release();
    }
  },
});
