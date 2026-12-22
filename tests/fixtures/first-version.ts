import { setTimeout as sleep } from "node:timers/promises";
import { expect } from "@playwright/test";

const CREATION_MS = 5000;
const VIEW_TIMEOUT_MS = 5000;
const PAUSE_MS = 500;

type Note = { createdAt: string; versions: readonly { createdAt: string }[] };

export async function expectFirstVersion<T extends Note>(
  read: (timeout: number) => Promise<T | undefined>,
  clock = { now: () => performance.now(), wait: (ms: number) => sleep(ms) },
) {
  const deadline = clock.now() + CREATION_MS;
  for (;;) {
    const remaining = deadline - clock.now();
    const timeout = Math.min(VIEW_TIMEOUT_MS, remaining + VIEW_TIMEOUT_MS);
    if (timeout <= 0) throw new Error("Le PC n’a pas renvoyé sa vue à temps.");
    const work = await read(timeout);
    if (work?.versions.length) {
      expect(work.versions, "première version du Bot").toHaveLength(1);
      const age = Date.parse(work.versions[0].createdAt) - Date.parse(work.createdAt);
      expect(age, "version créée après la commande").toBeGreaterThanOrEqual(0);
      expect(age, "première version créée dans les cinq secondes").toBeLessThanOrEqual(CREATION_MS);
      return work;
    }
    if (remaining <= 0) throw new Error("Le Bot n’a créé aucune première version en cinq secondes.");
    const pause = Math.min(PAUSE_MS, deadline - clock.now());
    if (pause > 0) await clock.wait(pause);
  }
}
