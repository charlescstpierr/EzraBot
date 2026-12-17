import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDeviceHandler } from '../src/device-http.js';
import { openDevices } from '../src/devices.js';
import { loadMascots, type EngineOutcome, type UsageObservation } from '../src/domain.js';
import type { Engine, RunInput } from '../src/engine.js';
import { verifyDelivery } from '../src/event-ingress.js';
import { createHttpServer, storeViewSoon } from '../src/http.js';
import type { MemoryView } from '../src/memory-protocol.js';
import { MobileSnapshotSchema } from '../src/mobile-protocol.js';
import type { EngineStatus } from '../src/protocol.js';
import type { MissionOrigin } from '../src/routines.js';
import { openStore, type Store } from '../src/store.js';
import type { ActionDesk } from '../src/tool-desk.js';
import type { PcView } from '../src/tools-protocol.js';
import { createWorker } from '../src/worker.js';
import { pdf, png } from './fixtures/documents.js';
import { distinct, eventBody, signHeaders } from './fixtures/signed-event.js';
import { mkdtempSync } from './fixtures/temp.js';
import { pcSession, sessionFetch as fetch } from './fixtures/pc-session.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TOKEN = 'v'.repeat(64);
const READY: EngineStatus = { state: 'ready', account: 'chatgpt', models: [{ id: 'fake', displayName: 'Fake', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }] };

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  await new Promise<void>(r => probe.close(() => r()));
  return typeof address === 'object' && address ? address.port : 0;
}

type Lane = 'chat' | 'doc';
type Script = (input: RunInput, lane: Lane) => Promise<EngineOutcome>;

type StartOptions = {
  events?: { transport: string }; memory?: { workspacePrefix: string }; missions?: () => readonly MissionOrigin[];
  /** The clock at start. */
  at?: string;
  /** Starts the phone server that `phoneView` reads. */
  phone?: boolean;
};

/** A phone server on `store`, with one approved device: `view` reads `/m/view` as that device. */
async function servePhone(store: Store, worker: ReturnType<typeof createWorker>, engine: Engine, dir: string) {
  const server: Server = createServer();
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const publicUrl = base.replace('http:', 'https:');
  const devices = openDevices({ path: join(dir, 'devices.sqlite'), spaceId: store.spaceId, publicUrl });
  server.on('request', createDeviceHandler({ store, worker, engine, devices, publicUrl, longPollMs: 10_000 }));
  const grant = devices.createGrant();
  const device = { deviceId: randomUUID(), deviceName: 'Téléphone', deviceToken: randomBytes(32).toString('hex') };
  const { confirmCode } = devices.claim({ pairingId: grant.pairingId, secret: grant.secret, ...device });
  devices.approve(grant.pairingId, device.deviceId, confirmCode);
  return {
    async view(): Promise<unknown> {
      const response = await fetch(`${base}/m/view`, { headers: { authorization: `Bearer ${device.deviceToken}`, 'x-mino-space': store.spaceId } });
      assert.equal(response.status, 200);
      return await response.json();
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
      devices.close();
    },
  };
}

/**
 * A PC server whose engine status, tools status, memory status and clock the test moves without touching the store revision.
 * The engines run what `answer` gives them; without it, a call never ends. Nothing runs before `worker.kick()`.
 * With `phone`, a phone server on the same store, with one approved device, answers `phoneView`.
 */
async function start({ at = '2026-12-11T15:00:00.000Z', phone: withPhone = false, ...options }: StartOptions = {}) {
  let clock = Date.parse(at);
  const dir = mkdtempSync(join(tmpdir(), 'mino-view-'));
  const mascots = loadMascots(join(root, 'assets/mascots.json'));
  const store = openStore({ path: join(dir, 'mino.sqlite'), mascots, now: () => new Date(clock).toISOString(), ...options });
  let builds = 0;
  let waiting = 0;
  let failNext = false;
  let memory: MemoryView | null = null;
  const observed = new Proxy(store, {
    get(target, key) {
      if (key === 'view') return () => {
        builds += 1;
        if (failNext) { failNext = false; throw new Error('view failed'); }
        return target.view();
      };
      if (key === 'memory') return new Proxy(target.memory, { get: (ledger, name) => name === 'view' ? () => memory ?? ledger.view() : Reflect.get(ledger, name) });
      if (key === 'onChange') return (listener: () => void) => {
        waiting += 1;
        const off = target.onChange(listener);
        return () => { waiting -= 1; off(); };
      };
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) satisfies Store;
  let status: EngineStatus = READY;
  let script: Script | null = null;
  const usage = { chat: new Set<(observation: UsageObservation) => void>(), doc: new Set<(observation: UsageObservation) => void>() };
  const engineOf = (lane: Lane): Engine => ({
    status: () => status, catalog: async () => status, close: async () => {},
    onUsage: listener => { usage[lane].add(listener); return () => usage[lane].delete(listener); },
    run: input => script?.(input, lane) ?? new Promise(() => {}),
  });
  const engine = engineOf('chat');
  let configurable = false;
  const actions = { view: () => store.tools.view({ state: 'missing_key', configurable }), route: async () => null } as unknown as ActionDesk;
  const worker = createWorker({ store, engines: { chat: engine, doc: engineOf('doc') } });
  const port = await freePort();
  const server: Server = createHttpServer({ sessions: pcSession(port).sessions, store: observed, worker, engine, actions, port, root, csrfToken: TOKEN, longPollMs: 10_000 });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  const phone = withPhone ? await servePhone(store, worker, engine, dir) : null;
  const view = async (query = ''): Promise<PcView> => {
    const response = await fetch(`${base}/api/view${query}`);
    assert.equal(response.status, 200);
    return await response.json() as PcView;
  };
  const command = async (body: unknown): Promise<{ status: number; body: { ok: boolean; view: PcView } }> => {
    const response = await fetch(`${base}/api/commands`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'x-mino-csrf': TOKEN }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as { ok: boolean; view: PcView } };
  };
  return {
    base, store, worker, view, command,
    async phoneView(): Promise<unknown> {
      assert.ok(phone, 'start({ phone: true }) starts the phone server');
      return await phone.view();
    },
    answer(next: Script) { script = next; },
    reportUsage(lane: Lane, observation: UsageObservation) { for (const listener of usage[lane]) listener(observation); },
    get builds() { return builds; },
    get waiting() { return waiting; },
    failView() { failNext = true; },
    setEngine(next: EngineStatus) { status = next; },
    setConfigurable(next: boolean) { configurable = next; },
    setMemory(next: MemoryView) { memory = next; },
    /** The PC view as the store, the engine and the desks give it now, built without the server. */
    expected(): PcView {
      return { ...store.view(), engine: status, tools: actions.view(), memory: memory ?? store.memory.view() };
    },
    /** The phone view as the store and the engine give it now, built without the server. */
    expectedPhone(): unknown {
      return JSON.parse(JSON.stringify(MobileSnapshotSchema.parse({ ...store.view(), engine: status, schemaVersion: 1 })));
    },
    advance(ms: number) { clock += ms; },
    now: () => new Date(clock).toISOString(),
    async stop() {
      await worker.close();
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
      await phone?.close();
      store.close();
    },
  };
}

test('pages waiting on the next revision and the command that makes it share one built view', async () => {
  const app = await start();
  try {
    const first = await app.view();
    const pages = Array.from({ length: 10 }, () => app.view(`?after=${first.rev}`));
    while (app.waiting < 10) await new Promise(r => setTimeout(r, 5));
    const before = app.builds;
    const echo = await app.command({ type: 'bot.select', requestId: 'select-shared-view', botId: first.bots[0]!.id });
    const seen = await Promise.all(pages);
    assert.equal(echo.status, 200);
    assert.equal(echo.body.ok, true);
    assert.equal(echo.body.view.rev, first.rev + 1);
    for (const page of seen) assert.deepEqual(page, echo.body.view);
    assert.equal(app.builds - before, 1);
  } finally {
    await app.stop();
  }
});

test('reads in a row without a change send the same bytes and build the store view once', async () => {
  const app = await start();
  try {
    const first = await fetch(`${app.base}/api/view`);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    const body = await first.text();
    const builds = app.builds;
    for (let i = 0; i < 5; i += 1) assert.equal(await (await fetch(`${app.base}/api/view`)).text(), body);
    assert.equal(app.builds, builds);
    assert.deepEqual(JSON.parse(body), app.expected());
  } finally {
    await app.stop();
  }
});

test('a view asked after the engine, the tools, the memory, the store or the clock moved shows the change', async () => {
  const app = await start();
  try {
    const first = await app.view();
    assert.equal(first.engine.state, 'ready');
    assert.equal(first.checkin.quietUntil, null);
    const builds = app.builds;

    app.setEngine({ state: 'unavailable', message: 'Moteur arrêté.' });
    const stopped = await app.view();
    assert.equal(stopped.rev, first.rev);
    assert.deepEqual(stopped.engine, { state: 'unavailable', message: 'Moteur arrêté.' });
    assert.deepEqual(stopped, app.expected());

    app.setConfigurable(true);
    const tools = await app.view();
    assert.equal(tools.rev, first.rev);
    assert.notDeepEqual(tools.tools, first.tools);
    assert.deepEqual(tools, app.expected());

    app.setMemory({ ...first.memory, status: { state: 'ready', budget: { calls: 1, callsPerDay: 10 } } });
    const memory = await app.view();
    assert.equal(memory.rev, first.rev);
    assert.deepEqual(memory.memory.status, { state: 'ready', budget: { calls: 1, callsPerDay: 10 } });
    assert.deepEqual(memory, app.expected());
    // The engine, the tools and the memory move without a new revision: the store view is not built again for them.
    assert.equal(app.builds, builds);

    const botId = first.bots[0]!.id;
    assert.equal(app.store.dispatch({ type: 'memory.create', requestId: 'memory-fresh-view', botId, text: 'Préfère les réponses courtes.' }).ok, true);
    const remembered = await app.view();
    assert.equal(remembered.rev, first.rev + 1);
    assert.deepEqual(remembered.bots[0]!.memories.map(memory => memory.text), ['Préfère les réponses courtes.']);
    assert.equal(app.builds, builds + 1);

    assert.equal(app.store.dispatch({ type: 'message.send', requestId: 'message-fresh-view', botId, text: 'Bonjour', attachments: [] }).ok, true);
    const quiet = await app.view();
    assert.equal(quiet.checkin.quietUntil, '2026-12-11T15:15:00.000Z');
    const quietBuilds = app.builds;
    app.advance(15 * 60_000 - 1);
    const almost = await app.view();
    assert.equal(almost.checkin.quietUntil, '2026-12-11T15:15:00.000Z');
    app.advance(1);
    const later = await app.view();
    assert.equal(later.rev, quiet.rev);
    assert.equal(later.checkin.quietUntil, null);
    assert.deepEqual(later, app.expected());
    assert.equal(app.builds, quietBuilds);
  } finally {
    await app.stop();
  }
});

test('a view that fails to build answers 500 once and the next request builds it again', async () => {
  const app = await start();
  try {
    app.failView();
    assert.equal((await fetch(`${app.base}/api/view`)).status, 500);
    assert.equal((await app.view()).engine.state, 'ready');
  } finally {
    await app.stop();
  }
});

test('callers on the PC and the phone that ask before a build share one store view, and a later caller gets a new one', async () => {
  const store = openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-shared-view-')), 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  let builds = 0;
  const observed = new Proxy(store, {
    get(target, key) {
      if (key === 'view') return () => { builds += 1; return target.view(); };
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) satisfies Store;
  try {
    const [pc, phone] = await Promise.all([storeViewSoon(observed), storeViewSoon(observed)]);
    assert.equal(builds, 1);
    assert.equal(pc, phone);
    const botId = pc.bots[0]!.id;
    assert.equal(store.dispatch({ type: 'thread.create', requestId: 'thread-after-shared-view', botId, title: 'Fil' }).ok, true);
    const later = await storeViewSoon(observed);
    assert.equal(builds, 2);
    assert.equal(later.rev, pc.rev + 1);
  } finally {
    store.close();
  }
});

test('a read that names the current tag gets 304 with no body, and keeps the security headers', async () => {
  const app = await start();
  try {
    const first = await fetch(`${app.base}/api/view`);
    const etag = first.headers.get('etag');
    assert.match(etag ?? '', /^W\/".+"$/);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    await first.arrayBuffer();
    for (const header of [etag!, `"other", ${etag!}`, ` ${etag!.slice(2)} `]) {
      const again = await fetch(`${app.base}/api/view`, { headers: { 'if-none-match': header } });
      assert.equal(again.status, 304, header);
      assert.equal(again.headers.get('etag'), etag);
      assert.equal(again.headers.get('cache-control'), 'no-store');
      assert.equal(again.headers.get('x-content-type-options'), 'nosniff');
      assert.equal((await again.arrayBuffer()).byteLength, 0);
    }
    const other = await fetch(`${app.base}/api/view`, { headers: { 'if-none-match': 'W/"other"' } });
    assert.equal(other.status, 200);
    assert.equal(other.headers.get('etag'), etag);
  } finally {
    await app.stop();
  }
});

test('after the engine, the tools, the memory, the store or the clock moved, an old tag gets the fresh view and a new tag', async () => {
  const app = await start();
  try {
    const read = async (tag: string) => {
      const response = await fetch(`${app.base}/api/view`, { headers: { 'if-none-match': tag } });
      assert.equal(response.status, 200);
      const etag = response.headers.get('etag')!;
      assert.notEqual(etag, tag);
      assert.deepEqual(await response.json(), app.expected());
      return etag;
    };
    const first = await fetch(`${app.base}/api/view`);
    const view = await first.json() as PcView;
    let tag = first.headers.get('etag')!;
    const seen = new Set([tag]);
    const moves = [
      () => app.setEngine({ state: 'unavailable', message: 'Moteur arrêté.' }),
      () => app.setConfigurable(true),
      () => app.setMemory({ ...view.memory, status: { state: 'ready', budget: { calls: 1, callsPerDay: 10 } } }),
      () => assert.equal(app.store.dispatch({ type: 'message.send', requestId: 'message-new-tag', botId: view.bots[0]!.id, text: 'Bonjour', attachments: [] }).ok, true),
      () => app.advance(15 * 60_000),
    ];
    for (const move of moves) {
      move();
      tag = await read(tag);
      assert.equal(seen.has(tag), false);
      seen.add(tag);
    }
  } finally {
    await app.stop();
  }
});

test('a tag from a server that started before never gets 304 from a new one', async () => {
  const before = await start();
  let tag: string;
  try {
    tag = (await fetch(`${before.base}/api/view`)).headers.get('etag')!;
  } finally {
    await before.stop();
  }
  const after = await start();
  try {
    const response = await fetch(`${after.base}/api/view`, { headers: { 'if-none-match': tag } });
    assert.equal(response.status, 200);
    assert.notEqual(response.headers.get('etag'), tag);
    assert.deepEqual(await response.json(), after.expected());
  } finally {
    await after.stop();
  }
});

test('a command answers with the same view body as before, with no tag of its own', async () => {
  const app = await start();
  try {
    const first = await app.view();
    const response = await fetch(`${app.base}/api/commands`, { method: 'POST', headers: { 'content-type': 'application/json', origin: app.base, 'x-mino-csrf': TOKEN }, body: JSON.stringify({ type: 'bot.select', requestId: 'select-no-tag', botId: first.bots[0]!.id }) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('etag'), null);
    const body = await response.json() as { ok: boolean; view: PcView };
    assert.deepEqual(body.view, await app.view());
  } finally {
    await app.stop();
  }
});

type App = Awaited<ReturnType<typeof start>>;
type Done = (command: Record<string, unknown>) => ReturnType<Store['dispatch']>;

/** Dispatches each command to the store with a new request id, and fails the test on a refusal. */
function dispatcher(app: App): Done {
  let n = 0;
  return command => {
    const requestId = `rempli-${String(command.type).replace('.', '-')}-${++n}`;
    const outcome = app.store.dispatch({ requestId, ...command } as Parameters<Store['dispatch']>[0]);
    assert.equal(outcome.ok, true, `${requestId} ${JSON.stringify(outcome)}`);
    return outcome;
  };
}

/**
 * A daily routine whose call departed with no recorded end, as after a crash: the next day it is held on that call
 * (`heldOn`). It runs first, the day before the rest, while no other request waits: `claimNext` takes the routine's
 * request, and `recoverInterrupted` marks only its call as unknown. It ends at the time the rest starts.
 */
function holdRoutine(app: App, done: Done): string {
  const daily = { time: '09:30', weekdays: [1, 2, 3, 4, 5, 6, 7], zone: 'America/Toronto', endsOn: '2026-12-31', cap: 30 };
  done({ type: 'routine.create', botId: 'pixel', text: 'Relève le courrier.', ...daily });
  const routine = app.store.view().routines.find(item => item.text === 'Relève le courrier.')!;
  done({ type: 'routine.activate', routineId: routine.id, expectedRevision: routine.revision });
  app.advance(30 * 60_000);
  assert.equal(app.store.tickRoutines('2026-12-10T14:00:00.000Z'), 1);
  const claim = app.store.claimNext('chat');
  assert(claim);
  assert.equal(app.store.depart(claim).ok, true);
  app.store.recoverInterrupted();
  app.advance(24 * 60 * 60_000);
  assert.equal(app.store.tickRoutines('2026-12-11T14:00:00.000Z'), 0);
  app.advance(30 * 60_000);
  return routine.id;
}

/** A subscription and three synthetic events signed by the test: one for it, one from another account, one for a trigger nobody follows. */
function subscribe(app: App, done: Done): void {
  app.store.tools.observeAccount({ id: 'ca_1', toolkit: 'github', alias: 'Compte travail', status: 'ACTIVE' });
  const watch = { accountId: 'ca_1', triggerId: 'ti_1', triggerSlug: 'GITHUB_ISSUE_ADDED_EVENT', text: 'Résume.', fields: ['title'], perDay: 20 };
  done({ type: 'subscription.create', botId: 'nova', ...watch });
  const subscription = app.store.view().events.subscriptions[0]!;
  done({ type: 'subscription.activate', subscriptionId: subscription.id, expectedRevision: subscription.revision });
  const secret = 'whsec_synthetique_vue_0001';
  const receive = (triggerId: string, accountId = 'ca_1') => {
    const { id, body } = eventBody(app.store.tools.ownerId, { triggerId, accountId });
    const config = { transport: 'projet-essai', secrets: [Buffer.from(secret)] };
    const verified = verifyDelivery(body, distinct(signHeaders(secret, id, body)), config, Date.now(), app.store.tools.ownerId);
    assert(verified.kind === 'verified');
    return app.store.receiveEvent(verified.delivery).status;
  };
  assert.deepEqual([receive('ti_1'), receive('ti_1', 'ca_autre'), receive('ti_inconnu')], ['new', 'new', 'ignored']);
}

/** The calls of the document engine, in order. The person changes the goal during the summary; the call for the new goal fails. */
const DOC_CALL = { draft: 1, review: 2, summary: 3, newGoal: 4 } as const;

/**
 * Messages with a file, mentions and a document, then the engines' calls: each chat call answers with Mino's proposal
 * and its usage, and the document engine follows `DOC_CALL`. The person adopts the goal proposal, edits the draft,
 * restores its first version and publishes it to the carnet.
 */
async function writeDocument(app: App, done: Done, botId: string): Promise<void> {
  // A synthetic PDF written by the test: its text is extracted, so the message carries a file with pages and characters.
  const uploaded = app.store.upload({ name: 'plan.pdf', mediaType: 'application/pdf', bytes: pdf(['Plan du trimestre']) });
  assert(uploaded.ok, JSON.stringify(uploaded));
  done({ type: 'message.send', botId, text: 'Bonjour', attachments: [{ name: 'notes.txt', text: 'Liste' }], files: [uploaded.file.id] });
  const mentions = [{ botId: 'nova', start: 0, end: 5 }, { botId: 'atlas', start: 6, end: 12 }];
  done({ type: 'message.send', botId, text: '@Nova @Atlas bonjour', attachments: [], mentions });
  done({ type: 'message.send', botId: 'nova', text: 'Rédige la note de rentrée.', attachments: [], document: { reviewerBotId: 'pixel' } });
  done({ type: 'message.send', botId: 'atlas', text: 'Une question pour Atlas.', attachments: [] });

  // Thirty-one minutes later the works still wait: the check-in gives way to them and calls no model.
  app.advance(31 * 60_000);
  assert.equal(app.store.tickCheckins(), false);
  assert.deepEqual([app.store.view().checkin.last?.outcome, app.store.view().checkin.last?.reason], ['quiet', 'conversation_active']);

  let calls = 0;
  let docCalls = 0;
  app.answer(async (input, lane) => {
    const ids = { threadId: `fil-${++calls}`, turnId: `tour-${calls}` };
    input.onThread(ids.threadId);
    input.onTurn(ids.turnId);
    input.onStage('writing');
    const departure = input.depart();
    if (!departure.ok) return { kind: 'failed', code: 'admission_refused', message: departure.reason };
    const counts = { input: 10 * calls, cachedInput: 0, cacheWriteInput: 0, output: calls, reasoningOutput: 0, total: 11 * calls };
    app.reportUsage(lane, { ...ids, usage: { last: counts, total: counts, modelContextWindow: 128_000 } });
    const used = { model: 'fake', effort: 'low', speed: 'standard' };
    if (lane === 'chat') {
      const handoff = { goal: 'Créer la page du projet.', coordinated: false, why: 'Il faut un dossier de projet.' };
      return { kind: 'succeeded', reply: { reply: 'Je propose une mission.', deliverable: null, handoff }, used, ...ids };
    }
    const step = ++docCalls;
    const deliverable = step === DOC_CALL.review ? null : { title: 'Note de rentrée', body: `Rentrée le ${5 + step} janvier.` };
    const reply = { reply: 'Voici la note.', deliverable };
    input.onText?.({ ...ids, itemId: 'texte', text: JSON.stringify(reply), final: true });
    const taskId = app.store.view().tasks[0]?.id;
    if (step === DOC_CALL.summary) done({ type: 'task.intent', taskId, intent: { kind: 'change_goal', text: 'Une note courte.' } });
    if (step === DOC_CALL.newGoal) return { kind: 'failed', code: 'turn_failed', message: 'La reprise a échoué.' };
    return { kind: 'succeeded', reply, used, ...ids };
  });
  app.worker.kick();
  await app.worker.idle();
  // The person asks for the new goal: that call writes its text, then fails.
  done({ type: 'task.continue', taskId: app.store.view().tasks[0]?.id });
  app.worker.kick();
  await app.worker.idle();
  const asked = app.store.view().tasks[0]!;
  const adopted = asked.proposals[0]!;
  const seenVersionId = app.store.view().works.find(work => work.id === adopted.workId)?.versions.at(-1)?.id ?? null;
  done({ type: 'doc.adopt', proposalId: adopted.id, seenVersionId, seenRevision: asked.revision });
  done({ type: 'task.intent', taskId: asked.id, intent: { kind: 'add_info', text: 'Ajoute la date des examens.' } });

  // The person works on the draft: a proposal goes stale when they edit, a restored version is published to the carnet.
  const draft = app.store.view().works.find(work => work.versions.length > 0)!;
  const [first, current] = [draft.versions[0]!, draft.versions.at(-1)!];
  const publish = { workId: draft.id, destination: 'carnet' };
  done({ type: 'publication.propose', ...publish, versionId: current.id });
  done({ type: 'version.edit', workId: draft.id, baseVersionId: current.id, title: 'Note de rentrée', body: 'Rentrée le 12 janvier.' });
  done({ type: 'version.restore', workId: draft.id, versionId: first.id });
  const latest = app.store.view().works.find(work => work.id === draft.id)!.versions.at(-1)!;
  done({ type: 'publication.propose', ...publish, versionId: latest.id });
  const proposal = app.store.view().works.find(work => work.id === draft.id)!.proposals.find(item => item.state === 'open')!;
  const { id: proposalId, action, destination, versionId, payloadSha256 } = proposal;
  done({ type: 'publication.approve', proposalId, action, destination, versionId, payloadSha256 });
  assert.equal(docCalls, DOC_CALL.newGoal, 'the document engine ran each call of `DOC_CALL`, from `draft` to `newGoal`');
}

/**
 * Four hours later, Mino has facts to report, a mission opened from its reply among them. Its call departs and fails:
 * the check-in waits for the PC. Then a routine allowed once runs at its slot and ends at its cap. Its call stays
 * in progress while the PC reads.
 */
async function reportAndRunOnce(app: App, done: Done, botId: string, missions: MissionOrigin[]): Promise<string> {
  app.advance(4 * 60 * 60_000);
  const { messages } = app.store.view();
  const asked = messages.find(message => message.text === 'Bonjour');
  const reply = messages.find(message => message.role === 'assistant' && message.botId === botId && message.workId === asked?.workId);
  assert(reply, 'Mino answered the first message');
  const mission = { missionId: 'msn_vue', originMessageId: reply.id, status: 'interrupted', interruptions: ['a1'], goalRev: 1 } as const;
  // Stopped when the reply came: older facts come first in a check-in, which reports three at most.
  missions.push({ ...mission, latestAttemptId: 'a1', updatedAt: reply.createdAt });
  assert.equal(app.store.tickCheckins(), true);
  app.answer(async input => {
    const departure = input.depart();
    return { kind: 'failed', code: 'turn_failed', message: departure.ok ? 'Le bilan a échoué.' : departure.reason };
  });
  app.worker.kick();
  await app.worker.idle();
  app.store.tickCheckins();

  const once = { time: '14:40', weekdays: [1, 2, 3, 4, 5, 6, 7], zone: 'America/Toronto', endsOn: '2026-12-31', cap: 1 };
  done({ type: 'routine.create', botId: 'pixel', text: 'Fais le point une fois.', ...once });
  const routine = app.store.view().routines.find(item => item.text === 'Fais le point une fois.')!;
  done({ type: 'routine.activate', routineId: routine.id, expectedRevision: routine.revision });
  app.advance(10 * 60_000);
  assert.equal(app.store.tickRoutines('2026-12-11T15:00:00.000Z'), 1);
  app.answer(async input => {
    input.onThread('fil-routine');
    input.onTurn('tour-routine');
    input.onStage('writing');
    input.depart();
    return await new Promise(resolve => input.signal.addEventListener('abort', () => resolve({ kind: 'cancelled' })));
  });
  app.worker.kick();
  const deadline = Date.now() + 5_000;
  while (!app.store.view().works.some(work => work.attempt?.stage === 'writing')) {
    assert(Date.now() < deadline, 'the call of the routine allowed once reaches the writing stage within 5 s');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return routine.id;
}

test('the PC reads each record of a filled view as the store gives it, field by field', async () => {
  const missions: MissionOrigin[] = [];
  const app = await start({
    events: { transport: 'projet-essai' }, memory: { workspacePrefix: 'ezra-vue' }, missions: () => missions, at: '2026-12-10T14:00:00.000Z',
    phone: true,
  });
  try {
    const botId = (await app.view()).bots[0]!.id;
    const done = dispatcher(app);
    const heldId = holdRoutine(app, done);
    done({ type: 'memory.create', botId, text: 'Préfère les réponses courtes.' });
    done({ type: 'profile.update', name: 'Camille' });
    done({ type: 'bot.configure', botId, model: 'fake', effort: 'low', speed: 'standard', engine: 'codex' });
    const schedule = { time: '08:30', weekdays: [1, 2, 3, 4, 5], zone: 'America/Toronto', endsOn: '2026-12-31', cap: 30 };
    done({ type: 'routine.create', botId, text: 'Fais le point du matin.', ...schedule });
    done({ type: 'thread.create', botId, title: 'Archivé' });
    const thread = app.store.view().bots[0]!.threads.find(item => item.title === 'Archivé');
    done({ type: 'thread.archive', threadId: thread?.id, archived: true });
    done({ type: 'checkin.activate', expectedRevision: app.store.view().checkin.revision });
    subscribe(app, done);
    await writeDocument(app, done, botId);
    assert(app.store.setProfilePhoto({ mediaType: 'image/png', bytes: png() }).ok);
    const atlas = app.store.view().bots.find(bot => bot.id === 'atlas');
    done({ type: 'bot.delete', botId: 'atlas', confirmName: atlas?.name, expected: atlas?.deletion });
    const onceId = await reportAndRunOnce(app, done, botId, missions);
    // A Honcho project waits to be prepared: the ledger records it, and nothing calls Honcho.
    const project = { type: 'memory.enable', requestId: 'rempli-memoire', botId: 'nova', label: 'Projet synthétique', acknowledged: true } as const;
    assert.equal(app.store.memory.apply(project).ok, true);
    // The person speaks again: the next check-in waits for the quiet window.
    done({ type: 'message.send', botId: 'nova', text: 'Merci.', attachments: [] });
    const filled = await app.view();
    // The page reads these records without a schema (`src/api.ts`): the probes of the public routes see them empty.
    const record = filled.bots.find(bot => bot.id === botId);
    assert.deepEqual([record?.memories.length, record?.choice.model, record?.threads.some(item => item.archivedAt !== null), filled.profile.name],
      [1, 'fake', true, 'Camille']);
    assert.deepEqual([filled.routines.length, filled.messages.length > 0, filled.works.length > 0], [3, true, true]);
    assert.deepEqual([filled.checkin.state, filled.checkin.nextAt !== null], ['active', true]);
    const message = (text: string) => filled.messages.find(item => item.text === text);
    const [hello, mentioned] = [message('Bonjour'), message('@Nova @Atlas bonjour')];
    assert.deepEqual([hello?.attachments.length, hello?.files?.length, mentioned?.mentions.length], [1, 1, 2]);
    assert.ok(filled.messages.some(item => item.handoff !== null), 'a reply of Mino carries its proposal');
    const attempts = filled.works.flatMap(work => work.attempt ? [work.attempt] : []);
    assert.ok(attempts.some(attempt => attempt.error !== null && attempt.step !== null && attempt.usage !== null), 'a failed document call');
    assert.ok(attempts.some(attempt => attempt.stage === 'writing'), 'a call in progress');
    const versions = filled.works.flatMap(work => work.versions);
    assert.deepEqual([versions.some(version => version.restoredFromN !== null), filled.works.some(work => work.proposals.length > 1)], [true, true]);
    const [task] = filled.tasks;
    assert.deepEqual([filled.tasks.length, task?.calls.length, task?.events.length, task?.handoffs.length], [1, 4, 2, 2]);
    assert.notEqual(task?.progress, null);
    assert.deepEqual(task?.proposals.map(item => [item.reason, item.state, item.versionN !== null]), [['goal_changed', 'adopted', true]]);
    assert.deepEqual([filled.carnet.length, filled.profile.photo !== null], [1, true]);
    const [watched] = filled.events.subscriptions;
    assert.deepEqual([filled.events.subscriptions.length, watched?.fields, watched?.recent.length], [1, ['title'], 2]);
    assert.equal(watched?.last?.reason, 'account_mismatch');
    assert.notEqual(filled.events.ignored.lastAt, null);
    assert.deepEqual(filled.bots.find(bot => bot.id === 'nova')?.memoryScope, { label: 'Projet synthétique', state: 'preparing' });
    assert.deepEqual([filled.retiredBotIds, filled.purged.botIds, filled.purged.workIds.length > 0], [['atlas'], ['atlas'], true]);
    const { checkin } = filled;
    assert.deepEqual([checkin.recent.length, checkin.last?.outcome, checkin.held?.reason], [2, 'admitted', 'departed_unpublished']);
    assert.notEqual(checkin.quietUntil, null);
    assert.deepEqual(checkin.last?.facts.filter(fact => fact.kind === 'mission').map(fact => fact.missionId), ['msn_vue']);
    const ended = filled.routines.find(item => item.id === onceId);
    assert.deepEqual([ended?.state, ended?.endedBecause, ended?.last?.outcome], ['ended', 'cap', 'admitted']);
    const held = filled.routines.find(item => item.id === heldId);
    const heldOn = held?.heldOn;
    assert.deepEqual([held?.state, heldOn?.kind, heldOn?.key.startsWith('call:'), heldOn?.workId !== null], ['held', 'call', true, true]);
    assert.notEqual(heldOn?.label ?? '', '', 'the PC shows why the routine waits');
    assert.deepEqual(filled, app.expected(), 'every field of every record, as the store, the engine and the desks give it');
    assert.deepEqual(await app.phoneView(), app.expectedPhone(), 'the phone reads the same records through its own projection');
  } finally {
    await app.stop();
  }
});
