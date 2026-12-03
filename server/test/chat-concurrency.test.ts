import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { DEFAULT_POLICY } from '../src/admission.js';
import type { AdmissionPolicy } from '../src/admission-protocol.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import { createEnginePool, type EngineAdapter } from '../src/engine-pool.js';
import type { RunInput } from '../src/engine.js';
import type { DispatchOutcome } from '../src/protocol.js';
import { openStore, type Claim, type Store, type StoreOptions } from '../src/store.js';
import { createWorker } from '../src/worker.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const tempPath = () => join(mkdtempSync(join(tmpdir(), 'mino-chat-concurrency-')), 'mino.sqlite');
const open = (path: string, options: Partial<StoreOptions> = {}) => openStore({ path, mascots, ...options });
const CODEX_ONLY = (callsPerDay: number): AdmissionPolicy => ({ ...DEFAULT_POLICY, budgets: { ...DEFAULT_POLICY.budgets, codex: { callsPerDay } } });

function sent(outcome: DispatchOutcome): { messageId: string; workId: string } {
  assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.code}: ${outcome.message}`);
  if (!outcome.ok || outcome.result.kind !== 'message') throw new Error('not a message');
  return { messageId: outcome.result.messageId, workId: outcome.result.workId };
}
const say = (store: Store, botId: string, text = `Bonjour ${botId}`) =>
  sent(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text, attachments: [] }));
/** One message in the Atlas thread that addresses Pixel and Nova: two works, one thread. */
const askPixelAndNovaInAtlas = (store: Store) =>
  sent(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'atlas', text: '@Pixel @Nova', attachments: [], mentions: [{ botId: 'pixel', start: 0, end: 6 }, { botId: 'nova', start: 7, end: 12 }] }));
const claimChat = (store: Store) => store.claimNext('chat');
const answered = (reply: string): EngineOutcome =>
  ({ kind: 'succeeded', reply: { reply, deliverable: null }, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: `t-${reply}`, turnId: `u-${reply}` });
const raw = <T>(path: string, read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(path);
  try {
    return read(db);
  } finally {
    db.close();
  }
};

test('two characters answer at once; a second call for a busy character or in a busy thread waits for the first to end', () => {
  const store = open(tempPath(), { chatCapacity: 3 });
  try {
    say(store, 'nova', 'premier');
    say(store, 'nova', 'deuxième');
    say(store, 'pixel');
    const first = claimChat(store);
    const second = claimChat(store);
    assert.deepEqual([first?.botId, second?.botId], ['nova', 'pixel'], 'the second Nova request waits, Pixel goes ahead');
    assert.equal(claimChat(store), null, 'the second Nova request waits even with a free slot');
    assert.ok(first);
    store.finishJob(first, answered('a'));
    const third = claimChat(store);
    assert.equal(third?.botId, 'nova');
    assert.match(third?.turn.input ?? '', /deuxième/);
  } finally {
    store.close();
  }
});

test('two characters addressed in one thread answer one after the other, while one of them still answers in its own thread', () => {
  const store = open(tempPath(), { chatCapacity: 3 });
  try {
    askPixelAndNovaInAtlas(store);
    const inAtlas = claimChat(store);
    assert.equal(inAtlas?.threadBotId, 'atlas');
    assert.equal(claimChat(store), null, 'the other character waits: the Atlas thread is busy');
    const own = say(store, inAtlas?.botId === 'pixel' ? 'nova' : 'pixel');
    const elsewhere = claimChat(store);
    assert.equal(elsewhere?.workId, own.workId, 'the other character answers in its own thread meanwhile');
    assert.equal(claimChat(store), null, 'the Atlas request now waits for its thread and for its character');
    assert.ok(inAtlas && elsewhere);
    store.finishJob(inAtlas, answered('atlas'));
    assert.equal(claimChat(store), null, 'its character is still busy in its own thread');
    store.finishJob(elsewhere, answered('own'));
    assert.equal(claimChat(store)?.threadBotId, 'atlas');
  } finally {
    store.close();
  }
});

test('capacity 1, the default, keeps one chat call at a time; the document lane keeps its single call beside the chat ones', () => {
  const store = open(tempPath());
  try {
    say(store, 'nova');
    say(store, 'pixel');
    for (const botId of ['atlas', 'mino']) store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text: 'Rédige un plan', attachments: [], document: { reviewerBotId: null } });
    assert.ok(claimChat(store));
    assert.equal(claimChat(store), null);
    assert.ok(store.claimNext('doc'));
    assert.equal(store.claimNext('doc'), null);
  } finally {
    store.close();
  }
});

test('SQLite refuses a second running chat call for one character, in one thread, or for one work', () => {
  const path = tempPath();
  const store = open(path, { chatCapacity: 2 });
  let running: Claim | null;
  const waiting = { sameBot: '', sameThread: '', other: '' };
  try {
    say(store, 'nova');
    running = claimChat(store);
    assert.equal(running?.botId, 'nova');
    waiting.sameBot = say(store, 'nova').workId;
    waiting.sameThread = sent(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: '@Pixel', attachments: [], mentions: [{ botId: 'pixel', start: 0, end: 6 }] })).workId;
    waiting.other = say(store, 'atlas').workId;
  } finally {
    store.close();
  }
  raw(path, db => {
    const insert = db.prepare(`INSERT INTO attempts(id, work_id, n, state, requested_speed, context_sha256, memory_ids, started_at, lane)
      VALUES (?, ?, ?, 'running', 'standard', '', '[]', 'now', 'chat')`);
    assert.throws(() => insert.run('a-same-bot', waiting.sameBot, 1), /one running chat call per character and per thread/);
    assert.throws(() => insert.run('a-same-thread', waiting.sameThread, 1), /one running chat call per character and per thread/);
    assert.throws(() => insert.run('a-same-work', running?.workId ?? '', 2), /UNIQUE constraint failed: attempts\.work_id|one running chat call/);
    insert.run('a-other', waiting.other, 1);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM attempts WHERE state = 'running'`).get()?.n, 2);
  });
});

test('the migration replaces the one-call-per-lane index on a database that has a call running, and a reopen changes nothing', () => {
  const path = tempPath();
  const store = open(path);
  say(store, 'nova');
  say(store, 'pixel');
  assert.ok(claimChat(store));
  store.close();
  raw(path, db => {
    db.exec(`DROP INDEX one_running_doc_attempt; DROP INDEX one_running_attempt_per_work; DROP TRIGGER one_running_chat_per_bot_and_thread;
      CREATE UNIQUE INDEX one_running_attempt_per_lane ON attempts(lane) WHERE state = 'running'; PRAGMA user_version = 13;`);
  });
  const shape = () => raw(path, db => ({
    version: db.prepare('PRAGMA user_version').get()?.user_version,
    objects: db.prepare(`SELECT type, name FROM sqlite_master WHERE name LIKE 'one_running%' ORDER BY type, name`).all().map(row => `${String(row.type)}:${String(row.name)}`),
  }));
  for (let reopen = 0; reopen < 2; reopen += 1) {
    const migrated = open(path, { chatCapacity: 2 });
    try {
      if (reopen === 0) {
        assert.equal(claimChat(migrated)?.botId, 'pixel', 'the running Nova call stays; Pixel now runs beside it');
        assert.equal(migrated.recoverInterrupted(), 2);
      }
    } finally {
      migrated.close();
    }
    assert.deepEqual(shape(), {
      version: 14,
      objects: ['index:one_running_attempt_per_work', 'index:one_running_doc_attempt', 'trigger:one_running_chat_per_bot_and_thread'],
    });
  }
});

test('two calls claimed back to back share the daily ceiling exactly: the call past it is refused before it leaves', () => {
  for (const ceiling of [1, 2]) {
    const store = open(tempPath(), { chatCapacity: 3, policy: CODEX_ONLY(ceiling) });
    try {
      const works = ['nova', 'pixel', 'atlas'].map(botId => say(store, botId).workId);
      const claims = [claimChat(store), claimChat(store), claimChat(store)].filter(claim => claim !== null);
      assert.equal(claims.length, ceiling);
      for (const claim of claims) assert.equal(store.depart(claim).ok, true);
      const refused = store.view().works.filter(work => works.includes(work.id) && work.state === 'failed');
      assert.equal(refused.length, works.length - ceiling);
      for (const work of refused) assert.match(work.attempt?.error ?? '', new RegExp(`Plafond d’appels du jour atteint pour « codex » : ${ceiling} sur ${ceiling}`));
      assert.equal(store.admission.usage().find(entry => entry.budget === 'codex')?.calls, ceiling);
    } finally {
      store.close();
    }
  }
});

/** A slot whose call writes a first piece of its reply, then waits for the test. */
function gatedSlot(name: string) {
  let release = () => {};
  let started = 0;
  const slot: EngineAdapter = {
    id: 'codex',
    status: () => ({ state: 'ready', account: 'chatgpt', models: [] }),
    catalog: async () => ({ state: 'ready', account: 'chatgpt', models: [] }),
    onUsage: () => () => {},
    close: async () => {},
    run: async ({ signal, onThread, onTurn, onText, depart }: RunInput): Promise<EngineOutcome> => {
      const ids = { threadId: `thread-${name}-${started}`, turnId: `turn-${name}-${started}`, itemId: 'm' };
      onThread(ids.threadId);
      onTurn(ids.turnId);
      const departure = depart();
      if (!departure.ok) return { kind: 'failed', code: 'admission_refused', message: departure.reason };
      started += 1;
      onText?.({ ...ids, text: '{"reply":"Je ré', final: false });
      onText?.({ ...ids, text: '{"reply":"Je réponds', final: false });
      await new Promise<void>(resolve => {
        release = resolve;
        signal.addEventListener('abort', () => resolve());
      });
      if (signal.aborted) return { kind: 'cancelled' };
      const text = JSON.stringify({ reply: `Je réponds, ${name}.`, deliverable: null });
      onText?.({ ...ids, text, final: true });
      return { kind: 'succeeded', reply: { reply: `Je réponds, ${name}.`, deliverable: null }, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: ids.threadId, turnId: ids.turnId };
    },
  };
  return { slot, release: () => release(), started: () => started };
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('the worker runs two characters at once on two slots, streams their text live only, and stopping one leaves the other', async () => {
  const path = tempPath();
  const store = open(path, { chatCapacity: 2 });
  const a = gatedSlot('a');
  const b = gatedSlot('b');
  const live: { kind: 'text' | 'end'; attemptId: string; botId?: string; text?: string }[] = [];
  const worker = createWorker({
    store,
    engines: { chat: createEnginePool([a.slot, b.slot]), doc: createEnginePool([gatedSlot('doc').slot]) },
    live: {
      publishReply: (source, text) => live.push({ kind: 'text', attemptId: source.attemptId, botId: source.botId, text }),
      endReply: attemptId => live.push({ kind: 'end', attemptId }),
    },
  });
  try {
    const nova = say(store, 'nova');
    const pixel = say(store, 'pixel');
    const later = say(store, 'atlas');
    worker.kick();
    await until(() => a.started() + b.started() === 2, 'both calls to start');
    assert.deepEqual([...worker.activeWorkIds].sort(), [nova.workId, pixel.workId].sort(), 'both run at once, the third waits for a slot');
    assert.deepEqual(new Set(live.filter(event => event.kind === 'text').map(event => event.botId)), new Set(['nova', 'pixel']));
    worker.cancel(nova.workId);
    await until(() => worker.activeWorkIds.includes(later.workId), 'the freed slot to take the waiting call');
    assert.ok(worker.activeWorkIds.includes(pixel.workId), 'the other call kept running');
    a.release();
    b.release();
    await until(() => worker.activeWorkIds.length === 0, 'every call to end');
    await worker.idle();
    const view = store.view();
    assert.equal(view.works.find(work => work.id === pixel.workId)?.state, 'done');
    assert.equal(view.works.find(work => work.id === later.workId)?.state, 'done');
    assert.notEqual(view.works.find(work => work.id === nova.workId)?.state, 'done');
    const ended = live.filter(event => event.kind === 'end').map(event => event.attemptId);
    assert.equal(new Set(ended).size, 3, 'each call ends its live reply once');
  } finally {
    await worker.close();
    store.close();
  }
  assert.equal(raw(path, db => db.prepare(`SELECT COUNT(*) AS n FROM attempt_progress p JOIN attempts a ON a.id = p.attempt_id WHERE a.lane = 'chat'`).get()?.n), 0, 'chat text is never stored while it streams');
});
