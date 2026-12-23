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
import { serveDesktopApp } from '../src/desktop-app.js';
import { DESKTOP_REASONS } from '../src/desktop-reasons.js';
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
import { UNDO_V40 } from './fixtures/undo-v40.js';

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
/** A database where the rows of `desktop_steps` that match `when` cannot be written. */
function failing(when: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'ezra-desktop-trace-')), 'mino.sqlite');
  openStore({ path, mascots }).close();
  const raw = new DatabaseSync(path);
  raw.exec(`CREATE TRIGGER disque_plein BEFORE INSERT ON desktop_steps ${when} BEGIN SELECT RAISE(ABORT, 'disque plein'); END;`);
  raw.close();
  return path;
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
  question.app.person = 'user';
  await question.bot.act(SEND);
  question.end();
  assert.deepEqual([listed(only(question.store))?.at(-1), only(question.store).measures.stop, only(question.store).measures.questions], [['click', 'send', 'stopped'], 'person', 1]);

  const mouse = turn(t);
  await mouse.bot.look();
  Object.assign(mouse.app, { outcome: 'refused', reason: 'human' });
  await mouse.bot.act(CLICK);
  mouse.end();
  assert.deepEqual([listed(only(mouse.store))?.at(-1), only(mouse.store).measures.stop], [['click', null, 'stopped'], 'person']);

  const typing = turn(t);
  await typing.bot.look();
  Object.assign(typing.app, { outcome: 'cut', reason: 'human' });
  await typing.bot.act({ action: 'type', text: 'Factures', target: 'champ Nom' });
  typing.end();
  assert.deepEqual([listed(only(typing.store))?.at(-1), only(typing.store).measures.stop], [['type', null, 'unknown'], 'person'], 'cut in the middle by the mouse');

  const gone = turn(t);
  await gone.bot.look();
  gone.app.open(null);
  gone.end();
  assert.equal(only(gone.store).measures.stop, 'closed', 'the session ended and this server does not know why');
});

test('a stop of the desktop app is the person’s only when it says so: without a known cause it stops the turn all the same, and stays neutral', async t => {
  for (const [kind, cause, stop, stopCause] of [
    ['quit', 'user', 'person', 'user'], ['interrupt', 'user', 'person', 'user'], ['takeover', 'user', 'person', 'user'], ['interrupt', 'voice', 'person', 'voice'],
    ['interrupt', 'caution', 'closed', 'caution'],
    ['quit', undefined, 'closed', 'quit'], ['interrupt', undefined, 'closed', 'interrupt'], ['takeover', undefined, 'closed', 'takeover'],
    ['quit', 'code_de_demain', 'closed', 'quit'], ['interrupt', 'Arrête tout', 'closed', 'interrupt'], ['quit', 42, 'closed', 'quit'], ['quit', { by: 'user' }, 'closed', 'quit'],
  ] as const) {
    const label = `${kind} ${JSON.stringify(cause)}`;
    const r = rig(t);
    // The test process has no IPC channel: the app's messages come as Node delivers them.
    const server = serveDesktopApp(r.store, () => {}, () => ({ activeWorkIds: [], sync: () => {} }));
    t.after(() => {
      server.mode.end('link');
      server.pilot.close();
    });
    const opened = server.mode.open('nova', 'nova');
    assert.ok(opened.ok);
    Object.assign(r.mode, server.mode);
    const { ref } = opened.session;
    const claim = r.claim(ref);
    const tools = r.actions.forClaim(claim);
    assert.ok(tools);
    await hand(tools).look();
    if (cause !== undefined) process.emit('message', { type: 'desktop:stop:cause', generation: 1, epoch: 1, cause }, undefined);
    process.emit('message', { type: 'desktop:stop', kind, generation: 1, epoch: 1, granted: true, ref }, undefined);
    assert.equal(r.store.view().works.find(({ id }) => id === claim.workId)?.state, 'cancelled', `${label} still stops the turn`);
    assert.equal(server.stops.lease.generation(), 1, `${label} still revokes the lease`);
    await hand(tools).act(CLICK);
    assert.equal(r.app.gestures.length, 0, label);
    tools.ended?.();
    assert.deepEqual([only(r.store).measures.stop, only(r.store).measures.stopCause], [stop, stopCause], label);
  }

  const unexplained = turn(t);
  await unexplained.bot.look();
  unexplained.tools.ended?.();
  unexplained.store.finishJob(unexplained.claim, { kind: 'cancelled' });
  assert.deepEqual([only(unexplained.store).measures.stop, only(unexplained.store).measures.stopCause], ['closed', null], 'cancelled, and nobody said why');
});

test('a session with GNOME that stops between two gestures says why: the person’s act is theirs, a failure or an unknown code is not', async t => {
  for (const [cause, stop, stopCause] of [
    ['shortcut', 'person', 'shortcut'], ['user', 'person', 'user'], ['human', 'person', 'human'], ['voice', 'person', 'voice'],
    ['caution', 'closed', 'caution'], ['quit', 'closed', 'quit'], ['locked', 'closed', 'locked'], ['suspend', 'closed', 'suspend'], ['server_lost', 'closed', 'server_lost'],
    ['helper_exit', 'closed', 'helper_exit'], ['indicator_closed', 'closed', 'indicator_closed'], ['code_de_demain', 'closed', 'closed'], ['bonjour_maman', 'closed', 'closed'], ['constructor', 'closed', 'closed'],
    [undefined, 'closed', 'closed'], ['Arrête tout', 'closed', 'closed'], [42, 'closed', 'closed'], ['un_code_trop_long_pour_la_base', 'closed', 'closed'],
  ] as const) {
    const { app, bot, store, end } = turn(t);
    await bot.look();
    await bot.act(CLICK);
    app.stopped(cause);
    await bot.act(CLICK);
    end();
    const { measures } = only(store);
    assert.deepEqual([measures.stop, measures.stopCause, measures.totalMs !== null, app.gestures.length], [stop, stopCause, true, 1], String(cause));
  }
});

test('Ctrl+Alt+B that cuts a gesture is the person’s in its turn, even when the session ends too late to say so, or by a lock in between', async t => {
  const type = { action: 'type', text: 'Factures', target: 'champ Nom' };
  for (const [outcome, step] of [['cut', 'unknown'], ['refused', 'stopped']] as const) {
    for (const [label, then] of [
      ['heard after the end of the turn', (r: ReturnType<typeof turn>) => { r.end(); r.app.stopped('shortcut'); }],
      ['a lock in between', (r: ReturnType<typeof turn>) => { r.app.stopped('locked'); r.end(); }],
    ] as const) {
      const r = turn(t);
      await r.bot.look();
      Object.assign(r.app, { outcome, reason: 'shortcut' });
      const reply = await r.bot.act(type);
      assert.match(reply.text, outcome === 'cut' ? /une partie a pu agir/ : /la personne a arrêté le Bot/);
      then(r);
      const { measures } = only(r.store);
      assert.deepEqual([listed(only(r.store))?.at(-1), measures.stop, measures.stopCause], [['type', null, step], 'person', 'shortcut'], `${outcome}, ${label}`);
    }
  }
});

test('a stop that comes after the end of a turn is never this turn’s; a turn still open finds the cause of its own session, however many came since', async t => {
  const ended = turn(t);
  await ended.bot.look();
  await ended.bot.act(CLICK);
  ended.end();
  ended.app.stopped('shortcut');
  assert.deepEqual([only(ended.store).measures.stop, only(ended.store).measures.stopCause], [null, null]);

  const open = turn(t);
  await open.bot.look();
  open.app.stopped('shortcut');
  for (let n = 0; n < 1_000; n++) {
    open.app.open(`session-gnome-${n + 2}`);
    open.app.stopped('helper_exit');
  }
  open.end();
  assert.deepEqual([only(open.store).measures.stop, only(open.store).measures.stopCause], ['person', 'shortcut']);
});

test('the person’s stop stays theirs when the mode then closes, or when another session opens and fails before the turn ends', async t => {
  const left = turn(t);
  await left.bot.look();
  left.app.stopped('shortcut');
  assert.equal(left.store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId: left.claim.workId }, { activeWorkIds: [], stop: 'quit' }).ok, true);
  left.tools.ended?.();
  assert.deepEqual([only(left.store).measures.stop, only(left.store).measures.stopCause], ['person', 'shortcut']);

  const again = turn(t);
  await again.bot.look();
  again.app.stopped('shortcut');
  again.app.open('session-gnome-2');
  again.app.stopped('helper_exit');
  again.end();
  assert.deepEqual([only(again.store).measures.stop, only(again.store).measures.stopCause], ['person', 'shortcut']);
});

test('the time the person takes to answer is apart from the time of the gesture', async t => {
  const { app, bot, store, end } = turn(t);
  await bot.look();
  app.before = message => (message.type === 'desktop:pilot:confirm' ? wait(300) : undefined);
  const asked = performance.now();
  await bot.act(SEND);
  const took = performance.now() - asked;
  end();
  const { steps, measures } = only(store);
  const sent = steps[1]!;
  assert.ok(sent.waitedMs !== null && sent.waitedMs >= 290 && sent.ms !== null && sent.ms + sent.waitedMs <= took + 2, JSON.stringify({ sent, took }));
  assert.deepEqual([measures.waitedMs, measures.questions], [sent.waitedMs, 1]);
  assert.ok(measures.totalMs !== null && measures.totalMs >= sent.waitedMs + sent.ms - 2);
});

test('a question the person never had, and an unknown reason, are no question, no wait and no act of the person', async t => {
  for (const [reason, outcome] of [
    ['no_shortcut', 'not_asked'], ['not_shown', 'not_asked'], ['reserved', 'not_asked'], ['outside', 'not_asked'], ['busy', 'not_asked'],
    ['quit', 'refused'], ['locked', 'refused'], ['indicator_closed', 'refused'], ['helper_exit', 'refused'], ['code_de_demain', 'refused'],
  ] as const) {
    const { app, bot, store, end } = turn(t);
    await bot.look();
    app.person = reason;
    app.before = message => (message.type === 'desktop:pilot:confirm' ? wait(5) : undefined);
    await bot.act(SEND);
    end();
    const { steps, measures } = only(store);
    assert.deepEqual([steps.at(-1)?.outcome, steps.at(-1)?.waitedMs, measures.questions, measures.waitedMs, measures.stop], [outcome, null, 0, 0, null], reason);
    assert.equal(app.gestures.length, 0);
  }
  for (const reason of ['silence', 'refused']) {
    const { app, bot, store, end } = turn(t);
    await bot.look();
    app.person = reason;
    await bot.act(SEND);
    end();
    assert.deepEqual([only(store).steps.at(-1)?.outcome, only(store).measures.questions], ['not_confirmed', 1], reason);
  }
});

test('a yes that comes as the session ends is still a question the person answered', async t => {
  const { app, bot, store, end } = turn(t);
  await bot.look();
  app.before = async message => {
    if (message.type !== 'desktop:pilot:confirm') return;
    await wait(20);
    app.open('session-gnome-2');
  };
  await bot.act(SEND);
  end();
  const { steps, measures } = only(store);
  assert.deepEqual([steps.at(-1)?.outcome, measures.questions, measures.waitedMs >= 19, app.gestures.length], ['refused', 1, true, 0]);
});

test('every reason of the desktop app has its meaning', () => {
  const source = (name: string) => readFileSync(new URL(`../../../desktop/src/${name}`, import.meta.url), 'utf8');
  const quoted = (text: string | undefined) => [...(text ?? '').matchAll(/'([a-z][a-z_-]*)'/g)].map(([, code]) => code!.replaceAll('-', '_'));
  const [helper, stop, lease] = [source('pilot-helper.ts'), source('pilot-stop.ts'), source('driver-lease.ts')];
  const lists = [
    /PILOT_END_REASONS = \[(.*?)\]/s.exec(helper), /GESTURE_REASONS = \[(.*?)\]/s.exec(helper), /type IndicatorStop = (.*?);/s.exec(stop),
    /type PilotStop =(.*?);/s.exec(stop), /STOP_CAUSES = \[(.*?)\]/s.exec(lease), /STOP_KINDS = \[(.*?)\]/s.exec(lease), /type LeaseRefusal = (.*?);/s.exec(lease),
  ].map(found => quoted(found?.[1]));
  // A reason written in place: `reason: 'x'`, `refused('x')`, `decide('x')`, `resolve('x')`, `return 'x'` and `? 'x'`.
  const placed = ['desktop-pilot.ts', 'pilot-confirm.ts'].map(name =>
    [...source(name).matchAll(/(?:reason: |refused\(|decide\(|resolve\(|say\(|return |\? |\?\? )'([a-z_]+)'/g)].map(([, code]) => code!));
  for (const found of [...lists, ...placed]) assert.ok(found.length >= 3, `read from the source: ${found.join()}`);
  // Not reasons: `sent` and `approved` are the two good ends, the others are phases of the pilot.
  const others = new Set(['sent', 'approved', 'open', 'settling', 'acting']);
  const unknown = [...new Set([...lists, ...placed].flat())].filter(code => !others.has(code) && !Object.hasOwn(DESKTOP_REASONS, code));
  assert.deepEqual(unknown, []);
});

test('a text the Bot must never type is in the list, in codes, and an Enter in the middle of a sensitive text too', async t => {
  const { app, bot, store, steps, end } = turn(t);
  await bot.look();
  await bot.act({ action: 'type', text: 'Ouistiti-9', target: 'champ Mot de passe', effect: 'password', zone: SEND.zone });
  await bot.act({ action: 'type', text: 'Bonjour\nÀ demain\n', target: 'champ Message', effect: 'send', zone: SEND.zone });
  await bot.act(CLICK);
  end();
  assert.deepEqual(listed(only(store)), [['look', null, 'shown'], ['type', 'password', 'forbidden'], ['type', 'send', 'not_asked'], ['click', null, 'done']]);
  assert.deepEqual(steps.map(step => step.outcome), ['shown', 'forbidden', 'not_asked', 'done']);
  assert.deepEqual([app.gestures.length, app.questions.length, only(store).measures.questions], [1, 0, 0]);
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
  const { app, bot, store, logs, end } = turn(t, { path: failing('') });
  await bot.look();
  const reply = await bot.act(CLICK);
  assert.match(reply.text, /^Geste envoyé \(click\)/);
  assert.equal(app.gestures.length, 1, 'sent once');
  assert.deepEqual(logs.filter(entry => entry.event === 'desktop-trace-lost').length, 2);
  end();
  assert.deepEqual(only(store).steps, [{ action: 'click', effect: null, outcome: 'done', ms: null, waitedMs: null }]);
  assert.equal(only(store).measures.missing, 1, 'the look left no receipt');
});

test('a gesture whose trace was lost keeps its place, before the refusal that came after it', async t => {
  const { app, bot, store, end, close, path } = turn(t, { path: failing('WHEN NEW.receipt_id IS NOT NULL') });
  await bot.look();
  await bot.act(CLICK);
  await bot.look();
  app.person = 'refused';
  await bot.act(SEND);
  await bot.act({ action: 'scroll', x: 10, y: 10, direction: 'down', amount: 3 });
  end();
  const trace = only(store);
  assert.deepEqual(listed(trace), [['look', null, 'shown'], ['click', null, 'done'], ['look', null, 'shown'], ['click', 'send', 'not_confirmed'], ['scroll', null, 'done']]);
  assert.deepEqual(trace.steps.map(step => step.ms === null), [false, true, false, false, true]);
  assert.equal(trace.measures.missing, 0, 'each lost row has its receipt');
  await close();
  assert.deepEqual(turnsOf(reopened(t, path)), [trace]);
});

test('calls lost without a receipt are counted: in the middle, at the end, and when nothing else is left of the turn', async t => {
  const middle = turn(t, { path: failing(`WHEN NEW.outcome = 'not_confirmed'`) });
  await middle.bot.look();
  await middle.bot.act(CLICK);
  middle.app.person = 'refused';
  await middle.bot.act(SEND);
  await middle.bot.look();
  middle.end();
  assert.deepEqual([listed(only(middle.store)), only(middle.store).measures.missing], [[['look', null, 'shown'], ['click', null, 'done'], ['look', null, 'shown']], 1]);

  const last = turn(t, { path: failing(`WHEN NEW.outcome = 'not_confirmed'`) });
  await last.bot.look();
  last.app.person = 'refused';
  await last.bot.act(SEND);
  last.end();
  assert.deepEqual([only(last.store).steps.length, only(last.store).measures.missing], [1, 1]);

  const all = turn(t, { path: failing('') });
  await all.bot.look();
  all.app.person = 'refused';
  await all.bot.act(SEND);
  all.end();
  assert.deepEqual([only(all.store).steps, only(all.store).measures.missing], [[], 2]);
});

test('a log that throws while it says the trace is lost stops no gesture either', async t => {
  const r = rig(t, { path: failing(''), onTraceLost: () => { throw new Error('journal plein'); } });
  const tools = r.actions.forClaim(r.claim(r.openMode()));
  assert.ok(tools);
  const bot = hand(tools);
  assert.equal((await bot.look()).success, true);
  assert.match((await bot.act(CLICK)).text, /^Geste envoyé \(click\)/);
  tools.ended?.();
  assert.equal(r.app.gestures.length, 1);
});

test('p50 and p95 are the nearest rank of the gestures done whose duration is known', () => {
  const step = (ms: number | null, outcome: DesktopStepView['outcome'] = 'done', action = 'click'): DesktopStepView => ({ action, effect: null, outcome, ms, waitedMs: null });
  const known = { totalMs: 9_000, images: 0, missing: 0, tokens: null, costUsdMicros: null };
  const ranks = (steps: DesktopStepView[]) => {
    const { p50Ms, p95Ms } = measure(steps, known, { cancelled: false, reasons: [], cause: null });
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

/** Without the random ids and the hashes, where a short code can appear by chance. */
const withoutIds = (text: string) => text.replace(/[\w-]{20,}/g, '');
/** Every value of every table. */
function storedValues(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'`).all().map(({ name }) => String(name));
    const values = tables.flatMap(table => db.prepare(`SELECT * FROM "${table}"`).all().flatMap(row => Object.values(row)))
      .map(value => (value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : String(value)));
    return values.join('\n');
  } finally {
    db.close();
  }
}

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
    const busy = () => r.store.view().works.some(({ state }) => state === 'pending' || state === 'running') || worker.activeWorkIds.length > 0;
    for (let tries = 0; busy(); tries += 1) {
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
  const unique = ['Montréal-secret-42', 'Zibeline', imageOf(1), imageOf(3)];
  const short = ['F7', 'f7', '"x":713', '"y":419', `"x":${sent.x}`, `"y":${sent.y}`];
  const found = (bytes: Buffer | string, needles = unique) => needles.filter(needle => bytes.includes(needle));
  // The raw bytes also hold checksums, where a short code can appear by chance: only the unique words count there.
  const folder = dirname(s.path);
  const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  assert.ok(files.length > 0);
  assert.deepEqual(files.flatMap(path => found(readFileSync(path))), []);
  await s.worker.close();
  await s.close();
  const stored = storedValues(s.path);
  for (const said of [JSON.stringify([s.logs, s.steps]), text, stored]) assert.deepEqual([found(said), found(withoutIds(said), short)], [[], []]);
  assert.deepEqual(found(withoutIds(stored), ['Range mes fichiers', 'type', 'keys']), ['Range mes fichiers', 'type', 'keys'], 'the search reads what is stored');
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

test('the page reads the trace again only when something of the desktop moved', async t => {
  let gestures = 1;
  const s = await served(t, async tools => {
    const bot = hand(tools);
    await bot.look();
    for (let n = 0; n < gestures; n += 1) await bot.act(CLICK);
    return ANSWERED;
  });
  const query = '?botId=nova&threadId=nova';
  const ask = async () => {
    s.say(s.openMode());
    s.worker.kick();
    await s.idle();
  };
  await ask();
  const first = await s.get(query);
  const etag = first.headers.get('etag');
  assert.ok(etag);
  assert.equal((await first.json() as DesktopTraceReply).turns.length, 1);
  s.store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'pixel', text: 'Bonjour', attachments: [] });
  s.store.touch();
  const again = await s.get(query, { 'if-none-match': etag });
  assert.deepEqual([again.status, await again.text()], [304, ''], 'another conversation moved, not the desktop');
  assert.equal((await s.get(query, { 'if-none-match': '"autre"' })).status, 200);
  gestures = 2;
  await ask();
  const next = await s.get(query, { 'if-none-match': etag });
  assert.equal(next.status, 200);
  assert.deepEqual((await next.json() as DesktopTraceReply).turns.map(({ steps }) => steps.length), [2, 3]);
  assert.notEqual(next.headers.get('etag'), etag);
});

test('each thing that changes a finished turn changes the version: its end, its reply, a late count of tokens, a deletion', async t => {
  const { bot, store, claim, tools, mode } = turn(t);
  let version = store.desktopTraces.version();
  const moved = () => {
    const before = version;
    version = store.desktopTraces.version();
    return before !== version;
  };
  await bot.look();
  store.bindThread(claim, 'fil');
  store.bindTurn(claim, 'tour');
  tools.ended?.();
  assert.equal(moved(), true, 'end');
  store.finishJob(claim, ANSWERED);
  assert.equal(moved(), true, 'reply');
  assert.equal(only(store).measures.tokens, null);
  const count = { total: 900, input: 800, cachedInput: 0, cacheWriteInput: 0, output: 100, reasoningOutput: 0 };
  store.observeUsage({ threadId: 'fil', turnId: 'tour', usage: { total: count, last: count, modelContextWindow: null } });
  assert.equal(moved(), true, 'tokens');
  assert.equal(only(store).measures.tokens, 900);
  mode.end('link');
  const nova = store.view().bots.find(({ id }) => id === 'nova');
  assert.ok(nova);
  store.dispatch({ type: 'bot.delete', requestId: randomUUID(), botId: 'nova', confirmName: nova.name, expected: nova.deletion }, { activeWorkIds: [] });
  assert.equal(moved(), true, 'deletion');
});

test('a gesture that ends after its engine returned changes the version and tells the page, also when its trace is lost', async t => {
  for (const path of [undefined, failing('WHEN NEW.receipt_id IS NOT NULL')]) {
    const stop = new AbortController();
    const { app, store, claim, tools } = turn(t, path ? { path } : {});
    const bot = hand(tools, stop.signal);
    await bot.look();
    let release = () => {};
    const reached = new Promise<void>(done => {
      app.before = message => (message.type === 'desktop:pilot:gesture' ? new Promise<void>(go => { release = go; done(); }) : undefined);
    });
    const late = bot.act(CLICK);
    await reached;
    cancel(store, claim.workId);
    stop.abort();
    tools.ended?.();
    assert.equal(only(store).steps[1]?.outcome, 'unknown');
    const [version, rev] = [store.desktopTraces.version(), store.view().rev];
    release();
    await late;
    assert.equal(only(store).steps[1]?.outcome, 'refused');
    assert.notEqual(store.desktopTraces.version(), version);
    assert.ok(store.view().rev > rev);
    assert.equal(only(store).measures.missing, 0);
  }
});

test('a turn out of time during a call keeps the step, its effect and the question of the person', async t => {
  for (const late of [false, true]) {
    const limit = new AbortController();
    const { app, store, claim, tools } = turn(t);
    const bot = hand(tools, limit.signal);
    await bot.look();
    app.left = () => limit.abort();
    const sent = bot.act(SEND);
    if (!late) await sent;
    else await new Promise<void>(done => limit.signal.addEventListener('abort', () => done(), { once: true }));
    tools.ended?.();
    store.finishJob(claim, { kind: 'failed', code: 'timeout', message: 'Trop long.' });
    await sent;
    const { steps, measures } = only(store);
    assert.deepEqual(listed(only(store)), [['look', null, 'shown'], ['click', 'send', 'done']]);
    assert.ok(steps[1]?.ms !== null && steps[1]?.waitedMs !== null);
    assert.deepEqual([measures.missing, measures.questions, measures.stop], [0, 1, null]);
  }
});

test('the page hears of the end of a cancelled turn, also when that end cannot be written', async t => {
  const path = failing('');
  const raw = new DatabaseSync(path);
  raw.exec(`CREATE TRIGGER fin BEFORE UPDATE OF desktop_ms ON attempts BEGIN SELECT RAISE(ABORT, 'disque plein'); END;`);
  raw.close();
  const { bot, store, claim, tools } = turn(t, { path });
  await bot.look();
  await bot.act(CLICK);
  cancel(store, claim.workId);
  const { rev } = store.view();
  tools.ended?.();
  assert.ok(store.view().rev > rev);
  assert.equal(only(store).measures.totalMs, null);
});

test('a long history finds the receipts of a turn by its attempt', async t => {
  const { path, close } = turn(t);
  await close();
  const raw = new DatabaseSync(path, { readOnly: true });
  t.after(() => raw.close());
  const plan = raw.prepare(`EXPLAIN QUERY PLAN SELECT action FROM gesture_receipts WHERE surface = 'desktop' AND attempt_id = ? ORDER BY rowid`).all('a');
  assert.deepEqual(plan.map(row => row.detail), ['SEARCH gesture_receipts USING INDEX gesture_receipts_by_attempt (attempt_id=?)']);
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
  for (const line of [`Tour : ${claim.attemptId}`, 'Gestes : 2, dont 1 faits', 'Images préparées pour le modèle : 2', 'Étapes non gardées : 0', 'Cause de l’arrêt : aucun arrêt', 'Questions : 1', 'Arrêts par la personne : 0', 'Jetons : non fourni', 'Coût (USD) : non fourni']) {
    assert.ok(text.stdout.includes(`${line}\n`) || text.stdout.trimEnd().endsWith(line), `${line}\n${text.stdout}`);
  }
  const json = JSON.parse((await run(claim.attemptId, '--json')).stdout) as DesktopTurnTrace;
  assert.deepEqual([json.attemptId, json.measures.gestures, json.steps.length], [claim.attemptId, 2, 3]);
  const unknown = await run('inconnu');
  assert.deepEqual([unknown.code, /inconnu/.test(unknown.stderr)], [1, true]);
});

test('a v39 database keeps its gestures and lists them without a duration, and goes back to v39', async t => {
  const { bot, end, close, path } = turn(t);
  await bot.look();
  await bot.act(CLICK);
  end();
  await close();
  const undo = () => {
    const raw = new DatabaseSync(path);
    raw.exec(`${UNDO_V40} PRAGMA user_version = 39;`);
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
  assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, 40);
  const add = (receipt: string | null, action: string | null, outcome: string | null, ms = 1) => raw.prepare(`INSERT INTO desktop_steps(attempt_id, n, receipts, receipt_id, action, outcome, image, ms)
    VALUES (?, 9, 1, ?, ?, ?, 0, ?)`).run(before.attemptId, receipt, action, outcome, ms);
  assert.throws(() => add(null, null, null), /CHECK/, 'a call without a receipt says what it was');
  assert.throws(() => add(null, 'clic à 713', 'done'), /CHECK/, 'codes only');
  assert.throws(() => add(null, 'click', 'inventé'), /CHECK/);
  assert.throws(() => add(null, 'click', 'done', -1), /CHECK/);
});
