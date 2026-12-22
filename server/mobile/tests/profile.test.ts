import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Controller, type PhotoLoader, type Storage, type Transport } from '../src/controller';
import { MobileSnapshotSchema, type MobileSnapshot } from '../src/generated/mobile-protocol';
import { fetchProfilePhoto } from '../src/network';
import { userMessageAuthor } from '../src/profile';

const deviceId = 'b52c7d8e-9641-4fc0-9b49-c90301c7c653';
const device = { url: 'https://example.com', spaceId: 'space', deviceId, token: 'a'.repeat(64) };
const browser = { kind: 'cookie' as const, url: 'https://example.com', spaceId: 'space', deviceId };
const shaA = 'a'.repeat(64);
const shaB = 'b'.repeat(64);
const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10]);
const base = {
  schemaVersion: 1, spaceId: 'space', erasure: 'complete', purged: { botIds: [], workIds: [] },
  bots: [], works: [], tasks: [], carnet: [], engine: { state: 'starting' },
};
const message = {
  id: 'm1', threadBotId: 'mino', botId: 'mino', role: 'user', text: 'Bonjour', workId: 'w1',
  createdAt: '2026-12-10T00:00:00.000Z', mentions: [], attachments: [],
};
const view = (rev: number, profile?: unknown): MobileSnapshot =>
  MobileSnapshotSchema.parse({ ...base, rev, messages: [], ...(profile === undefined ? {} : { profile }) });

test('snapshot parses with and without profile and trigger', () => {
  const old = MobileSnapshotSchema.parse({ ...base, rev: 1, messages: [message] });
  assert.equal(old.profile, undefined);
  assert.equal(old.messages[0]?.trigger, undefined);
  const current = MobileSnapshotSchema.parse({
    ...base, rev: 2,
    profile: { name: 'Charles', photo: { sha256: shaA, mediaType: 'image/png' } },
    messages: [{ ...message, trigger: { kind: 'routine', routineId: 'r1', date: '2026-12-10' } }, { ...message, id: 'm2', trigger: null }],
  });
  assert.deepEqual(current.profile, { name: 'Charles', photo: { sha256: shaA, mediaType: 'image/png' } });
  assert.equal(current.messages[0]?.trigger?.kind, 'routine');
  assert.equal(current.messages[1]?.trigger, null);
});

test('a typed or dictated message is the person; a routine, event or check-in shows its own label', () => {
  const named = { name: 'Charles', photo: { sha256: shaA, mediaType: 'image/png' as const } };
  assert.deepEqual(userMessageAuthor({}, undefined), { label: 'Vous', showPhoto: false, voice: false });
  assert.deepEqual(userMessageAuthor({ trigger: null }, { name: null, photo: null }), { label: 'Vous', showPhoto: false, voice: false });
  assert.deepEqual(userMessageAuthor({ trigger: null }, { name: 'Charles', photo: null }), { label: 'Charles', showPhoto: false, voice: false });
  assert.deepEqual(userMessageAuthor({ trigger: null }, { name: null, photo: named.photo }), { label: 'Vous', showPhoto: true, voice: false });
  assert.deepEqual(userMessageAuthor({}, named), { label: 'Charles', showPhoto: true, voice: false });
  assert.deepEqual(userMessageAuthor({ trigger: { kind: 'voice' } }, named), { label: 'Charles', showPhoto: true, voice: true });
  assert.deepEqual(userMessageAuthor({ trigger: { kind: 'routine', routineId: 'r', date: '2026-12-10' } }, named), { label: 'Routine', showPhoto: false, voice: false });
  assert.deepEqual(userMessageAuthor({ trigger: { kind: 'event', subscriptionId: 's' } }, named), { label: 'Événement', showPhoto: false, voice: false });
  assert.deepEqual(userMessageAuthor({ trigger: { kind: 'checkin' } }, named), { label: 'Bilan', showPhoto: false, voice: false });
});

function recordingFetch(status: number) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(status === 200 ? bytes : JSON.stringify({ code: 'not_found' }), { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}
const expected = `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;

test('native session loads the photo with its bearer token and space as a data URL', async () => {
  const { calls, fetcher } = recordingFetch(200);
  const url = await fetchProfilePhoto(device, { sha256: shaA, mediaType: 'image/png' }, { fetcher });
  assert.equal(url, expected);
  assert.equal(calls[0]?.url, `https://example.com/m/profile/photo?v=${shaA}`);
  assert.deepEqual(calls[0]?.init.headers, { Authorization: `Bearer ${'a'.repeat(64)}`, 'X-Mino-Space': 'space' });
  assert.equal(calls[0]?.init.credentials, undefined);
});

test('Safari session loads the photo with its cookie and the web header', async () => {
  const { calls, fetcher } = recordingFetch(200);
  const url = await fetchProfilePhoto(browser, { sha256: shaA, mediaType: 'image/webp' }, { fetcher });
  assert.equal(url, `data:image/webp;base64,${Buffer.from(bytes).toString('base64')}`);
  assert.equal(calls[0]?.url, `/m/profile/photo?v=${shaA}`);
  assert.equal(calls[0]?.init.credentials, 'include');
  assert.deepEqual(calls[0]?.init.headers, { 'X-Mino-Web': '1' });
});

test('a missing photo is null, in both modes', async () => {
  for (const session of [device, browser]) {
    const { fetcher } = recordingFetch(404);
    assert.equal(await fetchProfilePhoto(session, { sha256: shaA, mediaType: 'image/png' }, { fetcher }), null);
  }
});

test('controller keeps the photo in memory, reloads on a new sha256 and forgets it on removal', async () => {
  const data = new Map<string, string>();
  const storage: Storage = {
    readSecret: async () => JSON.stringify({ session: device, claim: null }),
    writeSecret: async () => {},
    read: async (k) => data.get(k) ?? null,
    write: async (k, v) => { data.set(k, v); },
    remove: async (k) => { data.delete(k); },
  };
  const views = [
    view(1, { name: 'Charles', photo: { sha256: shaA, mediaType: 'image/png' } }),
    view(2, { name: 'Charles', photo: { sha256: shaB, mediaType: 'image/jpeg' } }),
    view(3, { name: 'Charles', photo: null }),
  ];
  let next = 0;
  const transport: Transport = async () => views[next++];
  const loads: { sha256: string; signal: AbortSignal; resolve(url: string | null): void }[] = [];
  const loader: PhotoLoader = (session, photo, signal) => {
    assert.deepEqual(session, device);
    return new Promise((resolve) => loads.push({ sha256: photo.sha256, signal, resolve }));
  };
  const controller = new Controller(storage, transport, false, loader);
  await controller.boot();
  assert.equal(loads.length, 0);

  await controller.refresh();
  assert.deepEqual(loads.map((l) => l.sha256), [shaA]);
  assert.equal(controller.profilePhoto, null, 'chat renders while the photo loads');
  loads[0]?.resolve('data:image/png;base64,QQ==');
  await Promise.resolve();
  assert.equal(controller.profilePhoto, 'data:image/png;base64,QQ==');

  await controller.refresh();
  assert.deepEqual(loads.map((l) => l.sha256), [shaA, shaB]);
  assert.equal(controller.profilePhoto, null, 'the old photo is forgotten at once');
  loads[1]?.resolve('data:image/jpeg;base64,Qg==');
  await Promise.resolve();
  assert.equal(controller.profilePhoto, 'data:image/jpeg;base64,Qg==');

  await controller.refresh();
  assert.equal(controller.profilePhoto, null);
  assert.ok(loads[1]?.signal.aborted);
  assert.ok(![...data.values()].some((v) => v.includes('base64')), 'photo bytes never reach the local cache');
});

test('a failed photo load leaves the chat usable and retries on the next view', async () => {
  const storage: Storage = {
    readSecret: async () => JSON.stringify({ session: device, claim: null }),
    writeSecret: async () => {}, read: async () => null, write: async () => {}, remove: async () => {},
  };
  const photo = { name: null, photo: { sha256: shaA, mediaType: 'image/png' } };
  const views = [view(1, photo), view(1, photo)];
  let next = 0;
  const transport: Transport = async () => views[next++];
  let attempts = 0;
  const loader: PhotoLoader = async () => {
    attempts += 1;
    if (attempts === 1) throw Error('offline');
    return 'data:image/png;base64,QQ==';
  };
  const controller = new Controller(storage, transport, false, loader);
  await controller.boot();
  await controller.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.connection.kind, 'online');
  assert.equal(controller.profilePhoto, null);
  await controller.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(controller.profilePhoto, 'data:image/png;base64,QQ==');
});

test('fetchProfilePhoto rejects mismatched content-type and pause() cancels an in-flight photo load', async () => {
  const mismatch = await fetchProfilePhoto(device, { sha256: shaA, mediaType: 'image/png' }, {
    fetcher: (async () => ({
      ok: true,
      headers: new Headers({ 'content-type': 'image/jpeg' }),
      arrayBuffer: async () => new Uint8Array([0xff, 0xd8]).buffer,
    })) as unknown as typeof fetch,
  });
  assert.equal(mismatch, null);

  const storage: Storage = {
    readSecret: async () => JSON.stringify({ session: device, claim: null }),
    writeSecret: async () => {}, read: async () => null, write: async () => {}, remove: async () => {},
  };
  const photo = { name: null, photo: { sha256: shaA, mediaType: 'image/png' } };
  const views = [view(1, photo), view(1, photo)];
  let next = 0;
  let attempts = 0;
  const aborted: boolean[] = [];
  const loader: PhotoLoader = (_s, _p, signal) => new Promise((resolve) => {
    attempts += 1;
    if (attempts === 1) {
      signal.addEventListener('abort', () => { aborted.push(true); resolve(null); }, { once: true });
      return;
    }
    resolve('data:image/png;base64,QQ==');
  });
  const controller = new Controller(storage, async () => views[next++], false, loader);
  await controller.boot();
  await controller.refresh();
  assert.equal(attempts, 1);
  controller.pause();
  assert.deepEqual(aborted, [true]);
  await controller.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(controller.profilePhoto, 'data:image/png;base64,QQ==');
});

test('a message of a room is never labelled as the person', () => {
  const profile: MobileSnapshot['profile'] = { name: 'Charlotte', photo: { mediaType: 'image/png', sha256: shaA } };
  assert.deepEqual(userMessageAuthor({}, profile, 'room'), { label: 'Salon', showPhoto: false, voice: false });
  assert.deepEqual(userMessageAuthor({ trigger: { kind: 'voice' } }, profile, 'room'), { label: 'Salon', showPhoto: false, voice: false });
  assert.equal(userMessageAuthor({}, profile).label, 'Charlotte');
});
