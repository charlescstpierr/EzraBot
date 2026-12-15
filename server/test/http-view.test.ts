import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer, storeViewSoon } from '../src/http.js';
import type { MemoryView } from '../src/memory-protocol.js';
import type { EngineStatus } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import type { ActionDesk } from '../src/tool-desk.js';
import type { PcView } from '../src/tools-protocol.js';
import { createWorker } from '../src/worker.js';
import { mkdtempSync } from './fixtures/temp.js';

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

/** A PC server whose engine status, tools status, memory status and clock the test moves without touching the store revision. */
async function start() {
  let clock = Date.parse('2026-12-11T15:00:00.000Z');
  const store = openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-view-')), 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')), now: () => new Date(clock).toISOString() });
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
  const engine: Engine = { status: () => status, catalog: async () => status, close: async () => {}, onUsage: () => () => {}, run: () => new Promise(() => {}) };
  let configurable = false;
  const actions = { view: () => store.tools.view({ state: 'missing_key', configurable }), route: async () => null } as unknown as ActionDesk;
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const port = await freePort();
  const server: Server = createHttpServer({ store: observed, worker, engine, actions, port, root, csrfToken: TOKEN, longPollMs: 10_000 });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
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
    base, store, view, command,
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
    advance(ms: number) { clock += ms; },
    async stop() {
      await worker.close();
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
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

test('the PC reads each record of a filled view as the store gives it, field by field', async () => {
  const app = await start();
  try {
    const botId = (await app.view()).bots[0]!.id;
    const done = (command: Record<string, unknown>) => {
      const requestId = `rempli-${String(command.type).replace('.', '-')}`;
      const outcome = app.store.dispatch({ requestId, ...command } as Parameters<Store['dispatch']>[0]);
      assert.equal(outcome.ok, true, JSON.stringify(outcome));
      return outcome;
    };
    done({ type: 'memory.create', botId, text: 'Préfère les réponses courtes.' });
    done({ type: 'profile.update', name: 'Camille' });
    done({ type: 'bot.configure', botId, model: 'fake', effort: 'low', speed: 'standard', engine: 'codex' });
    const schedule = { time: '08:30', weekdays: [1, 2, 3, 4, 5], zone: 'America/Toronto', endsOn: '2026-12-31', cap: 30 };
    done({ type: 'routine.create', botId, text: 'Fais le point du matin.', ...schedule });
    done({ type: 'thread.create', botId, title: 'Archivé' });
    const thread = app.store.view().bots[0]!.threads.find(item => item.title === 'Archivé');
    done({ type: 'thread.archive', threadId: thread?.id, archived: true });
    done({ type: 'checkin.activate', expectedRevision: app.store.view().checkin.revision });
    done({ type: 'message.send', botId, text: 'Bonjour', attachments: [] });
    const filled = await app.view();
    // The page reads these records without a schema (`src/api.ts`): the probes of the public routes see them empty.
    const record = filled.bots.find(bot => bot.id === botId);
    assert.deepEqual([record?.memories.length, record?.choice.model, record?.threads.some(item => item.archivedAt !== null), filled.profile.name],
      [1, 'fake', true, 'Camille']);
    assert.deepEqual([filled.routines.length, filled.messages.length > 0, filled.works.length > 0], [1, true, true]);
    assert.deepEqual([filled.checkin.state, filled.checkin.nextAt !== null], ['active', true]);
    assert.deepEqual(filled, app.expected(), 'every field of every record, as the store, the engine and the desks give it');
  } finally {
    await app.stop();
  }
});
