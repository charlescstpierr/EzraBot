import { expect, test } from "@playwright/test";
import { expectFirstVersion } from "./fixtures/first-version";

const origin = new Date(0).toISOString();

function slowView(createdAt?: number, startedAt = 0) {
  let now = startedAt;
  const reads: number[] = [];
  const clock = {
    now: () => now,
    wait: async (ms: number) => { now += ms; },
  };
  const read = async () => {
    reads.push(now);
    now += 240;
    if (createdAt === undefined || now < createdAt) return;
    return { createdAt: origin, versions: [{ createdAt: new Date(createdAt).toISOString() }] };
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

test("une note déjà prête est lue une seule fois", async () => {
  const view = slowView(0);
  await view.check();
  expect(view.reads).toEqual([0]);
});

test("une vue prise avant la création ne suffit pas, même si elle arrive après la limite", async () => {
  let now = 0;
  const starts: number[] = [];
  const read = async (timeout: number) => {
    const start = now;
    starts.push(start);
    if (timeout < 640) throw new Error("Lecture interrompue");
    now += 640;
    const versions = start >= 4999 ? [{ createdAt: new Date(4999).toISOString() }] : [];
    return { createdAt: origin, versions };
  };
  await expectFirstVersion(read, {
    now: () => now,
    wait: async (ms) => { now += ms; },
  });
  expect(starts.at(-2)).toBeLessThan(4999);
  expect(starts.at(-1)).toBeGreaterThanOrEqual(5000);
  expect(starts.filter((start) => start >= 5000)).toHaveLength(1);
});

test("une lecture lente de la note absente reste bornée", async () => {
  let now = 0;
  const starts: number[] = [];
  const read = async (timeout: number) => {
    starts.push(now);
    expect(timeout).toBeGreaterThan(0);
    expect(now + timeout).toBeLessThanOrEqual(10_000);
    now += Math.min(640, timeout);
    if (timeout < 640) throw new Error("Lecture interrompue");
    return undefined;
  };
  await expect(expectFirstVersion(read, {
    now: () => now,
    wait: async (ms) => { now += ms; },
  })).rejects.toThrow(/aucune première version/);
  expect(starts.filter((start) => start >= 5000)).toHaveLength(1);
});

test("le contrôle refuse deux versions même si la première est à temps", async () => {
  const version = { createdAt: new Date(0).toISOString() };
  await expect(expectFirstVersion(async () => ({ createdAt: origin, versions: [version, version] })))
    .rejects.toThrow(/première version du Bot/);
});

test("une réponse tardive à la commande ne repousse pas la date de création admise", async () => {
  await expect(slowView(5200, 800).check()).rejects.toThrow(/créée/);
});

test("la version ne peut pas précéder la commande qui la demande", async () => {
  await expect(slowView(-1).check()).rejects.toThrow(/créée/);
});

test("la création à cinq secondes exactement est admise", async () => {
  await slowView(5000).check();
});
