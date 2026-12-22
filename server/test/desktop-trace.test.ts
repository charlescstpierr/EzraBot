import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_POLICY, withApiCapabilities, withDesktopCapability } from '../src/admission.js';
import { measure } from '../src/desktop-trace.js';
import { DESKTOP_TRACE_PATH, type DesktopStepView, type DesktopTraceReply, type DesktopTurnTrace } from '../src/desktop-trace-protocol.js';
import type { EngineOutcome } from '../src/domain.js';
import type { Engine, TurnTools } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { createLiveHub } from '../src/live.js';
import { createPcSessions } from '../src/pc-session.js';
import { openStore, type Store } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { hand, imageOf, rig } from './fixtures/desktop-rig.js';
import { mkdtempSync } from './fixtures/temp.js';
import { mascots } from './fixtures/tools-app.js';
import { UNDO_V39 } from './fixtures/undo-v39.js';

const CLICK = { action: 'click', x: 100, y: 50 };
const SEND = { ...CLICK, target: 'bouton Envoyer', effect: 'send', zone: { x: 400, y: 200, width: 500, height: 300 } };
const ANSWERED: EngineOutcome = { kind: 'succeeded', reply: { reply: 'Fait.', deliverable: null }, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: 'fil', turnId: 'tour' };

/** A turn of the open desktop mode. `end` closes it as the worker does. */
function turn(t: TestContext, options: Parameters<typeof rig>[1] = {}, prepare: (store: Store) => void = () => {}) {
  const r = rig(t, options);
  prepare(r.store);
  const claim = r.claim(r.openMode());
  const tools = r.actions.forClaim(claim);
  assert.ok(tools);
  const end = () => {
    tools.ended?.();
    r.store.finishJob(claim, ANSWERED);
  };
  return { ...r, claim, tools, bot: hand(tools), end };
}
const turnsOf = (store: Store, threadId = 'nova') => store.desktopTraces.turns('nova', threadId);
const listed = (trace: DesktopTurnTrace | undefined) => trace?.steps.map(step => [step.action, step.effect, step.outcome]);
function only(store: Store): DesktopTurnTrace {
  const turns = turnsOf(store);
  assert.equal(turns.length, 1);
  return turns[0]!;
}
/** The next start of the server, as main.ts does it. */
function reopened(t: TestContext, path: string): Store {
  const store = openStore({ path, mascots });
  t.after(() => store.close());
  store.recoverInterrupted();
  return store;
}
const wait = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const cancel = (store: Store, workId: string) => assert.equal(store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId }).ok, true);

test('one gesture done, one refused, one agreement refused and one changed screen: the list and its numbers, the same after a restart', async t => {
  const { app, bot, store, claim, end, close, path } = turn(t);
  await bot.look();
  await bot.act(CLICK);
  Object.assign(app, { outcome: 'refused', reason: 'outside' });
  await bot.act({ action: 'type', text: 'Factures', target: 'champ Nom' });
  Object.assign(app, { outcome: 'done', reason: 'sent', person: 'refused' });
  await bot.act(SEND);
  app.changed = true;
  await bot.act({ action: 'scroll', x: 10, y: 10, direction: 'down', amount: 3 });
  assert.deepEqual(turnsOf(store), [], 'nothing before the end of the turn');
  end();

  const trace = only(store);
  assert.deepEqual(listed(trace), [
    ['look', null, 'shown'], ['click', null, 'done'], ['type', null, 'refused'], ['click', 'send', 'not_confirmed'], ['scroll', null, 'changed'],
  ]);
  const { measures } = trace;
  assert.deepEqual([measures.gestures, measures.done, measures.images, measures.questions, measures.stop], [4, 1, 3, 1, null]);
  assert.ok(measures.totalMs !== null && measures.totalMs >= trace.steps.reduce((sum, step) => sum + (step.ms ?? 0) - 1, 0), JSON.stringify(trace));
  assert.deepEqual([measures.p50Ms, measures.p95Ms], [trace.steps[1]?.ms, trace.steps[1]?.ms], 'only the gesture done is measured');
  const reply = store.view().messages.find(message => message.workId === claim.workId && message.role === 'assistant');
  assert.equal(trace.messageId, reply?.id, 'the trace is under the reply of its turn');
  await close();
  assert.deepEqual(turnsOf(reopened(t, path)), [trace]);
});

test('a turn that did not use the desktop has no trace, and another conversation never reads this one', async t => {
  const r = turn(t);
  r.end();
  assert.deepEqual(turnsOf(r.store), [], 'the tools were offered and never called');
  r.say(r.openMode());
  const again = r.next();
  const tools = r.actions.forClaim(again);
  assert.ok(tools);
  await hand(tools).look();
  tools.ended?.();
  r.store.finishJob(again, ANSWERED);
  assert.deepEqual(turnsOf(r.store).map(({ attemptId, steps }) => [attemptId, steps.length]), [[again.attemptId, 1]]);
  assert.deepEqual([turnsOf(r.store, 'thr_autre'), r.store.desktopTraces.turns('pixel', 'pixel')], [[], []]);
});

test('a stop by the person is in the summary: work cancelled, question stopped, mouse taken back', async t => {
  const cancelled = turn(t);
  await cancelled.bot.look();
  cancel(cancelled.store, cancelled.claim.workId);
  assert.deepEqual(turnsOf(cancelled.store), [], 'its engine has not returned yet');
  const { rev } = cancelled.store;
  cancelled.tools.ended?.();
  assert.ok(cancelled.store.rev > rev, 'the pages read the trace again');
  assert.equal(only(cancelled.store).measures.stop, 'person');
  assert.equal(only(cancelled.store).messageId, cancelled.store.view().messages.find(message => message.workId === cancelled.claim.workId)?.id, 'no reply: under the request');

  const question = turn(t);
  await question.bot.look();
  question.app.person = 'user' as typeof question.app.person;
  await question.bot.act(SEND);
  question.end();
  assert.deepEqual([listed(only(question.store))?.at(-1), only(question.store).measures.stop, only(question.store).measures.questions], [['click', 'send', 'stopped'], 'person', 1]);

  const mouse = turn(t);
  await mouse.bot.look();
  Object.assign(mouse.app, { outcome: 'refused', reason: 'human' });
  await mouse.bot.act(CLICK);
  mouse.end();
  assert.deepEqual([listed(only(mouse.store))?.at(-1), only(mouse.store).measures.stop], [['click', null, 'stopped'], 'person']);

  const gone = turn(t);
  await gone.bot.look();
  gone.app.open(null);
  gone.end();
  assert.equal(only(gone.store).measures.stop, 'closed', 'the session ended and this server does not know why');
});

test('the time the person takes to answer is apart from the time of the gesture', async t => {
  const { app, bot, store, end } = turn(t);
  await bot.look();
  app.before = message => (message.type === 'desktop:pilot:confirm' ? wait(300) : undefined);
  await bot.act(SEND);
  end();
  const { steps, measures } = only(store);
  const sent = steps[1]!;
  assert.ok(sent.waitedMs !== null && sent.waitedMs >= 290 && sent.ms !== null && sent.ms < sent.waitedMs, JSON.stringify(sent));
  assert.deepEqual([measures.waitedMs, measures.questions], [sent.waitedMs, 1]);
  assert.ok(measures.totalMs !== null && measures.totalMs >= sent.waitedMs + sent.ms - 2);
});

test('a question the person never saw is no question', async t => {
  const { app, bot, store, end } = turn(t);
  await bot.look();
  app.person = 'no_shortcut';
  await bot.act(SEND);
  end();
  assert.deepEqual([listed(only(store))?.at(-1), only(store).measures.questions], [['click', 'send', 'not_asked'], 0]);
});

test('a server stopped during a gesture leaves an incomplete duration, never a guess', async t => {
  const { app, bot, close, path } = turn(t);
  await bot.look();
  await bot.act(CLICK);
  const reached = new Promise<void>(done => {
    app.before = message => (message.type === 'desktop:pilot:gesture' ? new Promise<void>(() => { done(); }) : undefined);
  });
  void bot.act({ action: 'scroll', x: 10, y: 10, direction: 'down', amount: 3 }).catch(() => {});
  await reached;
  await close();
  const { steps, measures } = only(reopened(t, path));
  assert.deepEqual(steps.map(step => [step.action, step.outcome, step.ms === null]), [['look', 'shown', false], ['click', 'done', false], ['scroll', 'unknown', true]]);
  assert.equal(measures.totalMs, null);
  assert.equal(measures.p50Ms, steps[1]?.ms);
});

test('a trace that cannot be written changes no gesture and no answer, and hides no gesture', async t => {
  const path = join(mkdtempSync(join(tmpdir(), 'ezra-desktop-trace-')), 'mino.sqlite');
  openStore({ path, mascots }).close();
  const raw = new DatabaseSync(path);
  raw.exec(`CREATE TRIGGER disque_plein BEFORE INSERT ON desktop_steps BEGIN SELECT RAISE(ABORT, 'disque plein'); END;`);
  raw.close();
  const { app, bot, store, logs, end } = turn(t, { path });
  await bot.look();
  const reply = await bot.act(CLICK);
  assert.match(reply.text, /^Geste envoyé \(click\)/);
  assert.equal(app.gestures.length, 1, 'sent once');
  assert.deepEqual(logs.filter(entry => entry.event === 'desktop-trace-lost').length, 2);
  end();
  assert.deepEqual(only(store).steps, [{ action: 'click', effect: null, outcome: 'done', ms: null, waitedMs: null }]);
});

test('p50 and p95 are the nearest rank of the gestures done whose duration is known', () => {
  const step = (ms: number | null, outcome: DesktopStepView['outcome'] = 'done', action = 'click'): DesktopStepView => ({ action, effect: null, outcome, ms, waitedMs: null });
  const known = { totalMs: 9_000, images: 0, tokens: null, costUsdMicros: null, cancelled: false, closed: false };
  const ranks = (steps: DesktopStepView[]) => {
    const { p50Ms, p95Ms } = measure(steps, known);
    return [p50Ms, p95Ms];
  };
  const hundred = Array.from({ length: 100 }, (_, i) => step((100 - i) * 10));
  assert.deepEqual(ranks(hundred), [500, 950]);
  assert.deepEqual(ranks([step(100), step(200), step(300), step(400)]), [200, 400]);
  assert.deepEqual(ranks([step(70)]), [70, 70]);
  assert.deepEqual(ranks([step(70), step(null), step(9_000, 'refused'), step(9_000, 'shown', 'look')]), [70, 70]);
  assert.deepEqual(ranks([step(null), step(5, 'changed')]), [null, null]);
});

test('tokens and cost are those the engine gave, and none when one request lacks them', async t => {
  const billed = (store: Store) => {
    const chosen = store.dispatch({ type: 'bot.configure', requestId: randomUUID(), botId: 'nova', engine: 'openai', model: 'gpt-5.1', effort: null, speed: 'standard' });
    assert.equal(chosen.ok, true, JSON.stringify(chosen));
  };
  const policy = withApiCapabilities(withDesktopCapability(DEFAULT_POLICY), ['openai']);
  const { bot, store, claim, end } = turn(t, { policy }, billed);
  await bot.look();
  store.recordBilled(claim, { provider: 'openai', model: 'gpt-5.1', inputTokens: 1_000, outputTokens: 10 });
  store.recordBilled(claim, { provider: 'openai', model: 'gpt-5.1', inputTokens: 2_000, outputTokens: 20 });
  end();
  assert.deepEqual([only(store).measures.tokens, only(store).measures.costUsdMicros], [3_030, 4_050], '3000 × 1.25 $ and 30 × 10 $ a million');

  const silent = turn(t, { policy }, billed);
  await silent.bot.look();
  silent.store.recordBilled(silent.claim, { provider: 'openai', model: 'gpt-5.1', inputTokens: 1_000, outputTokens: 10 });
  silent.store.recordBilled(silent.claim, { provider: 'openai', model: 'gpt-5.1', inputTokens: null, outputTokens: null });
  silent.end();
  assert.deepEqual([only(silent.store).measures.tokens, only(silent.store).measures.costUsdMicros], [null, null]);

  const none = turn(t);
  await none.bot.look();
  none.end();
  assert.deepEqual([only(none.store).measures.tokens, only(none.store).measures.costUsdMicros], [null, null]);
});

test('deleting the Bot erases the trace of its turns', async t => {
  const { bot, store, end, mode, path, close } = turn(t);
  await bot.look();
  await bot.act(CLICK);
  end();
  mode.end('link');
  const nova = store.view().bots.find(({ id }) => id === 'nova');
  assert.ok(nova);
  const erased = store.dispatch({ type: 'bot.delete', requestId: randomUUID(), botId: 'nova', confirmName: nova.name, expected: nova.deletion }, { activeWorkIds: [] });
  assert.equal(erased.ok, true, JSON.stringify(erased));
  await close();
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  assert.deepEqual(['desktop_steps', 'gesture_receipts'].map(table => raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n), [0, 0]);
});

/** This PC’s server, and a worker whose engine does `play` with the tools of its turn. */
async function served(t: TestContext, play: (tools: TurnTools, signal: AbortSignal) => Promise<EngineOutcome>) {
  const r = rig(t);
  const status = { state: 'unavailable', message: 'Moteur factice.' } as const;
  const engine = {
    status: () => status, catalog: async () => status, close: async () => {}, onUsage: () => () => {},
    run: async ({ tools, depart, signal }: Parameters<Engine['run']>[0]) => {
      depart();
      return tools ? play(tools, signal) : ANSWERED;
    },
  } as unknown as Engine;
  const worker = createWorker({ store: r.store, engines: { chat: engine, doc: engine }, tools: r.actions });
  const probe = createServer();
  await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
  const { port } = probe.address() as AddressInfo;
  await new Promise(done => probe.close(done));
  const live = createLiveHub({ rev: r.store.rev });
  const sessions = createPcSessions({ port });
  const csrfToken = 'c'.repeat(64);
  const server = createHttpServer({ store: r.store, worker, engine, port, root: resolve(fileURLToPath(new URL('../..', import.meta.url))), csrfToken, live, sessions, longPollMs: 10 });
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
  t.after(async () => {
    live.close();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await worker.close();
  });
  const origin = `http://127.0.0.1:${port}`;
  const headers = { cookie: `${sessions.cookieName}=${sessions.open('desktop')}`, origin, 'x-mino-csrf': csrfToken };
  const get = (query: string, change: Record<string, string> = {}, method = 'GET') => fetch(`${origin}${DESKTOP_TRACE_PATH}${query}`, { method, headers: { ...headers, ...change } });
  const idle = async () => {
    for (let tries = 0; r.store.view().works.length === 0 || worker.activeWorkIds.length > 0; tries += 1) {
      assert.ok(tries < 500, 'the turn ends');
      await wait(10);
    }
  };
  return { ...r, worker, get, idle };
}

test('no typed text, target, key, place or image is in the database, the log or the answer of the server', async t => {
  const s = await served(t, async tools => {
    const bot = hand(tools);
    await bot.look();
    await bot.act({ action: 'type', text: 'Montréal-secret-42', target: 'champ Zibeline' });
    await bot.act({ action: 'keys', keys: ['ctrl', 'F7'], target: 'champ Zibeline' });
    await bot.act({ ...SEND, x: 713, y: 419, target: 'bouton Envoyer à Zibeline' });
    return ANSWERED;
  });
  s.say(s.openMode());
  s.worker.kick();
  await s.idle();
  const reply = await s.get('?botId=nova&threadId=nova');
  assert.equal(reply.status, 200);
  const text = await reply.text();
  const { turns } = JSON.parse(text) as DesktopTraceReply;
  assert.deepEqual(turns.map(listed), [[['look', null, 'shown'], ['type', null, 'done'], ['keys', null, 'done'], ['click', 'send', 'done']]]);
  assert.ok(turns[0]?.measures.totalMs !== null, 'the worker ends the trace');
  assert.deepEqual(Object.keys(turns[0]!.steps[0]!).sort(), ['action', 'effect', 'ms', 'outcome', 'waitedMs']);

  // The place as the Bot gave it, and as the pilot received it.
  const sent = s.app.gestures.at(-1)?.gesture as { x: number; y: number };
  const needles = ['Montréal-secret-42', 'Zibeline', 'F7', '"x":713', '"y":419', `"x":${sent.x}`, `"y":${sent.y}`, imageOf(1), imageOf(3)];
  const found = (bytes: Buffer | string) => needles.filter(needle => bytes.includes(needle));
  assert.deepEqual(found(JSON.stringify([s.logs, s.steps])), []);
  assert.deepEqual(found(text), []);
  const folder = dirname(s.path);
  const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  assert.ok(files.length > 0);
  assert.deepEqual(files.flatMap(path => found(readFileSync(path))), []);
});

test('only the PC page reads the trace, of one conversation at a time', async t => {
  const s = await served(t, async () => ANSWERED);
  const status = async (...asked: Parameters<typeof s.get>) => (await s.get(...asked)).status;
  const query = '?botId=nova&threadId=nova';
  assert.deepEqual(await (await s.get(query)).json(), { ok: true, turns: [] });
  assert.equal(await status(query, { 'x-mino-csrf': 'x' }), 403);
  assert.equal(await status(query, { origin: 'https://exemple.invalid' }), 403);
  assert.equal(await status(query, {}, 'POST'), 405);
  assert.deepEqual([await status(''), await status('?botId=nova'), await status(`${query}&tout=1`)], [422, 422, 422]);
});

test('a server that closes writes no end for the turn it cuts', async t => {
  let looked = () => {};
  const seen = new Promise<void>(done => { looked = done; });
  const s = await served(t, async (tools, signal) => {
    await hand(tools, signal).look();
    looked();
    await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
    return ANSWERED;
  });
  s.say(s.openMode());
  s.worker.kick();
  await seen;
  await s.worker.close();
  await s.close();
  const { measures, steps } = only(reopened(t, s.path));
  assert.deepEqual([measures.totalMs, measures.stop, steps.length], [null, null, 1]);
});

test('the local command gives the measures of the last turn, or of the one asked, and says why it cannot', async t => {
  const { app, bot, claim, end, close, path } = turn(t);
  await bot.look();
  await bot.act(CLICK);
  app.person = 'refused';
  await bot.act(SEND);
  end();
  const tool = fileURLToPath(new URL('../../tools/measure-desktop.mjs', import.meta.url));
  const run = async (...args: string[]) => {
    try {
      return { ...await promisify(execFile)(process.execPath, [tool, '--data', dirname(path), ...args]), code: 0 };
    } catch (error) {
      return error as { stdout: string; stderr: string; code: number };
    }
  };
  const held = await run();
  assert.deepEqual([held.code, /Quittez EzraBot/.test(held.stderr)], [1, true], held.stderr);
  await close();
  const text = await run();
  assert.equal(text.code, 0, text.stderr);
  for (const line of [`Tour : ${claim.attemptId}`, 'Gestes : 2, dont 1 faits', 'Images : 2', 'Questions : 1', 'Arrêts par la personne : 0', 'Jetons : non fourni', 'Coût (USD) : non fourni']) {
    assert.ok(text.stdout.includes(`${line}\n`) || text.stdout.trimEnd().endsWith(line), `${line}\n${text.stdout}`);
  }
  const json = JSON.parse((await run(claim.attemptId, '--json')).stdout) as DesktopTurnTrace;
  assert.deepEqual([json.attemptId, json.measures.gestures, json.steps.length], [claim.attemptId, 2, 3]);
  const unknown = await run('inconnu');
  assert.deepEqual([unknown.code, /inconnu/.test(unknown.stderr)], [1, true]);
});

test('a v38 database keeps its gestures and lists them without a duration, and goes back to v38', async t => {
  const { bot, end, close, path } = turn(t);
  await bot.look();
  await bot.act(CLICK);
  end();
  await close();
  const undo = () => {
    const raw = new DatabaseSync(path);
    raw.exec(`${UNDO_V39} PRAGMA user_version = 38;`);
    const kept = raw.prepare('SELECT COUNT(*) AS n FROM gesture_receipts').get()?.n;
    raw.close();
    return kept;
  };
  assert.equal(undo(), 1);
  let store = openStore({ path, mascots });
  const before = only(store);
  store.close();
  assert.deepEqual(before.steps, [{ action: 'click', effect: null, outcome: 'done', ms: null, waitedMs: null }]);
  assert.deepEqual([before.measures.totalMs, before.measures.p50Ms, before.measures.stop], [null, null, null]);
  assert.equal(undo(), 1);
  store = openStore({ path, mascots });
  assert.deepEqual(only(store), before);
  store.close();
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, 39);
  const add = (receipt: string | null, action: string | null, outcome: string | null, ms = 1) => raw.prepare(`INSERT INTO desktop_steps(attempt_id, n, receipt_id, action, outcome, image, ms)
    VALUES (?, 9, ?, ?, ?, 0, ?)`).run(before.attemptId, receipt, action, outcome, ms);
  assert.throws(() => add(null, null, null), /CHECK/, 'a call without a receipt says what it was');
  assert.throws(() => add(null, 'clic à 713', 'done'), /CHECK/, 'codes only');
  assert.throws(() => add(null, 'click', 'inventé'), /CHECK/);
  assert.throws(() => add(null, 'click', 'done', -1), /CHECK/);
});
