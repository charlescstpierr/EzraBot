import { expect, test } from "@playwright/test";
import { expectFirstVersion } from "./fixtures/first-version";

function slowView(createdAt?: number) {
  let now = 0;
  const reads: number[] = [];
  const clock = {
    now: () => now,
    wait: async (ms: number) => { now += ms; },
  };
  const read = async () => {
    reads.push(now);
    now += 240;
    if (createdAt === undefined || now < createdAt) return;
    return { versions: [{ createdAt: new Date(createdAt).toISOString() }] };
  };
  return { reads, check: () => expectFirstVersion(read, clock) };
}

test("la dernière lecture retrouve une version créée juste avant la limite", async () => {
  const view = slowView(4999);
  await view.check();
  expect(view.reads.at(-1)).toBe(5000);
});

test("la dernière lecture refuse une version créée une milliseconde trop tard", async () => {
  const view = slowView(5001);
  await expect(view.check()).rejects.toThrow(/créée/);
  expect(view.reads.at(-1)).toBe(5000);
});

test("une note absente échoue à la dernière lecture", async () => {
  const view = slowView();
  await expect(view.check()).rejects.toThrow(/première version/);
  expect(view.reads.at(-1)).toBe(5000);
  expect(view.reads.length).toBeLessThanOrEqual(11);
});
