import { setTimeout as sleep } from "node:timers/promises";
import { expect } from "@playwright/test";

const LIMIT_MS = 5000;
const PAUSE_MS = 500;

/** `expect.poll` stops early when its next pause would pass the limit. The last read here starts at the limit. */
export async function expectFirstVersion(
  read: () => Promise<{ versions: readonly unknown[] } | undefined>,
) {
  const limit = performance.now() + LIMIT_MS;
  let work = await read();
  let left = limit - performance.now();
  while (!work && left > 0) {
    await sleep(Math.min(PAUSE_MS, left));
    left = limit - performance.now();
    work = await read();
  }
  expect(
    work?.versions.length,
    `première version du Bot, attendue ${LIMIT_MS} ms`,
  ).toBe(1);
}
