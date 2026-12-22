import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DEFAULT_POLICY, withReadCapabilities } from '../src/admission.js';
import { builtinReads } from '../src/builtin-reads.js';
import { createBrowserSessionRegistry } from '../src/browser-session.js';
import { createBrowserSessionTools } from '../src/browser-session-tools.js';
import { abstainingDecision } from './fixtures/fake-session-driver.js';
import {
  createDesktopModeRegistry, DESKTOP_MODE_IDLE_MS, serveDesktopModeIpc, type DesktopModeChannel, type DesktopModeEnd, type DesktopModeIpcEnded,
  type DesktopModeIpcReply, type DesktopModeRegistry, type DesktopModeTicket, type LiveConversation,
} from '../src/desktop-mode.js';
import { engineFailure, loadMascots, type EngineOutcome } from '../src/domain.js';
import type { McpHub, McpTool } from '../src/mcp-client.js';
import type { RequestEntry } from '../src/admission-protocol.js';
import { DESKTOP_MODE_REF, type DispatchOutcome } from '../src/protocol.js';
import { openStore, type Claim, type Store } from '../src/store.js';
import { createActionDesk } from '../src/tool-desk.js';
import { createWebSearch } from '../src/web-search.js';
import { ACCOUNT_A, SEND_EMAIL, createFakeProvider } from './fixtures/fake-composio.js';
import { UNDO_V30 } from './fixtures/undo-v30.js';
import { UNDO_V32 } from './fixtures/undo-v32.js';
import { UNDO_V33 } from './fixtures/undo-v33.js';
import { UNDO_V38 } from './fixtures/undo-v38.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const rid = () => randomUUID();
const FACE = { botName: 'Pixel', botShape: 'sprout', botColor: '#8de343', threadTitle: 'Agenda' } as const;
const answered = (reply: string): EngineOutcome =>
  ({ kind: 'succeeded', reply: { reply, deliverable: null }, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: 'fil', turnId: 'tour' });

/** A store whose Bots may use every kind of tool: an MCP read, the web, the browser, « Navigateur des Bots » and a service. */
function space() {
  const path = join(mkdtempSync(join(tmpdir(), 'mino-desktop-mode-')), 'mino.sqlite');
  const notes: McpTool = {
    name: 'notes__list_notes', serverId: 'notes', toolName: 'list_notes', description: 'Lists notes.', inputSchema: { type: 'object', properties: {} },
    schemaSha256: 'e'.repeat(64), actionClass: 'read',
  };
  let calls = 0;
  const mcp: McpHub = { start: async () => [], tools: () => [notes], close: async () => {}, async call() { calls += 1; return { kind: 'answered', reply: { success: true, text: 'Notes.' } }; } };
  const webSearch = createWebSearch({ provider: 'brave', apiKey: 'cle-synthetique', timeoutMs: 5_000 }, {
    now: () => new Date().toISOString(),
    fetch: async () => { calls += 1; return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 }); },
  });
  const reads = builtinReads({ webSearch, browser: { snapshot: async input => { calls += 1; return { kind: 'done', value: { url: input.url, text: 'Page.', truncated: false } }; } } });
  const sessions = createBrowserSessionRegistry({
    driver: { start: async () => { calls += 1; return { ok: false, code: 'failed', message: 'non' }; }, pause: async () => true, unpause: async () => true, sweep: async () => 'dead' },
  });
  // A decision model is set, so the plain chat holds every bridge tool, the choice of a click's target included.
  const sessionTools = createBrowserSessionTools({ registry: sessions, decision: abstainingDecision(() => { calls += 1; }) }).tools;
  let desk: ReturnType<typeof createActionDesk> | null = null;
  const store = openStore({
    path, mascots, serviceTools: true, readTools: () => desk?.readTools() ?? [], policy: withReadCapabilities(DEFAULT_POLICY, { webSearch: true, browser: true }),
    engines: { default: 'codex', configured: ['codex', 'claude'], tools: ['codex'] },
  });
  desk = createActionDesk({ store, provider: createFakeProvider(), mcp, reads, sessionTools, port: 9, wake: () => {} });
  const ended: [number, DesktopModeEnd][] = [];
  const registry = createDesktopModeRegistry({
    spaceId: 'espace-essai', conversation: (botId, threadId) => store.liveConversation(botId, threadId), onEnd: (generation, reason) => ended.push([generation, reason]),
  });
  store.onChange(() => registry.sweep());
  const grant = store.tools.apply({ type: 'tools.grant', requestId: rid(), botId: 'pixel', accountId: ACCOUNT_A.id, toolSlugs: ['GMAIL_SEND_EMAIL'] }, { account: ACCOUNT_A, tools: [SEND_EMAIL] });
  assert.equal(grant.ok, true, 'Pixel holds a service right');
  const close = async () => {
    await desk?.close();
    store.close();
    await sessions.closeAll();
  };
  return { path, store, desk, registry, ended, calls: () => calls, sessionTools: sessionTools.map(tool => tool.spec.name), close };
}

function ok(outcome: DispatchOutcome) {
  assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.code}: ${outcome.message}`);
  if (!outcome.ok) throw new Error('refused');
  return outcome.result;
}
const refusal = (outcome: DispatchOutcome) => (outcome.ok ? 'accepted' : outcome.code);
const newThread = (store: Store, botId: string): string => {
  const result = ok(store.dispatch({ type: 'thread.create', requestId: rid(), botId }));
  assert.equal(result.kind, 'thread');
  return result.kind === 'thread' ? result.threadId : '';
};
const opened = (registry: DesktopModeRegistry, botId: string, threadId: string) => {
  const result = registry.open(botId, threadId);
  assert.equal(result.ok, true, result.ok ? '' : result.message);
  if (!result.ok) throw new Error('not opened');
  return result.session;
};
const say = (store: Store, ticket: DesktopModeTicket, fields: {
  botId: string; threadId?: string; text: string; requestId?: string; entry?: RequestEntry; mentions?: never[]; dictated?: true;
}) => {
  const { entry = 'pc', requestId = rid(), ...message } = fields;
  return store.dispatch({ type: 'message.say', requestId, attachments: [], desktopMode: true, ...message }, { activeWorkIds: [], entry, desktopMode: ticket });
};
/** The stored provenance of a work. The store locks its file: read it once the store is closed. */
const origin = (path: string, workId: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(`SELECT o.desktop_mode AS mode, o.entry AS origin, w.entry AS route, o.input AS input
      FROM works w JOIN origins o ON o.message_id = w.request_message_id WHERE w.id = ?`).get(workId);
  } finally {
    db.close();
  }
};
const inThread = (store: Store, threadId: string) => store.view().messages.filter(m => (m.threadId ?? m.threadBotId) === threadId).map(m => [m.role, m.text]);

test('the registry keeps one mode, on a live conversation only, ended by leave, a new mode, idle time, a drift or a lost link', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let live: LiveConversation | null = { ...FACE, engine: 'codex' };
  const ended: [number, DesktopModeEnd][] = [];
  const registry = createDesktopModeRegistry({ spaceId: 's', conversation: (botId, threadId) => (botId === 'pixel' && threadId === 'th_a' ? live : null), onEnd: (g, r) => ended.push([g, r]), idleMs: 40 });
  assert.equal(registry.open('pixel', 'th_inconnu').ok, false, 'an unknown or archived thread opens nothing');
  assert.equal(registry.open('nova', 'th_a').ok, false, 'a thread of another Bot opens nothing');
  const first = opened(registry, 'pixel', 'th_a');
  assert.match(first.ref, DESKTOP_MODE_REF);
  assert.deepEqual([first.generation, first.botName, first.rights], [1, 'Pixel', { observe: 'off', guide: 'off', act: 'off' }]);
  assert.deepEqual([first.threadTitle, first.botShape, first.botColor], ['Agenda', 'sprout', '#8de343'], 'the widget shows the thread title and the Bot’s face');
  assert.equal('id' in first || 'engine' in first, false, 'the window never sees the durable mark or the engine');
  const ticket = registry.ticket(first.ref);
  assert.equal(ticket.state, 'live');
  assert.match(ticket.state === 'live' ? ticket.id : '', /^dm_/);
  assert.deepEqual(registry.ticket('x'.repeat(43)), { state: 'closed' }, 'a fake reference is closed');
  registry.leave('x'.repeat(43));
  assert.deepEqual(ended, [], 'leaving another reference ends nothing');

  t.mock.timers.tick(25);
  const second = opened(registry, 'pixel', 'th_a');
  assert.notEqual(second.ref, first.ref);
  assert.deepEqual(registry.ticket(first.ref), { state: 'closed' });
  t.mock.timers.tick(25);
  assert.deepEqual(ended, [[1, 'replaced']], 'the idle deadline of a replaced mode does not end the new one');
  registry.leave(second.ref);
  assert.deepEqual(ended, [[1, 'replaced'], [2, 'left']]);

  const third = opened(registry, 'pixel', 'th_a');
  t.mock.timers.tick(25);
  assert.equal(registry.ticket(third.ref).state, 'live', 'each use renews the idle time');
  t.mock.timers.tick(25);
  assert.equal(registry.ticket(third.ref).state, 'live');
  t.mock.timers.tick(39);
  assert.equal(ended.length, 2, 'the mode stays open until its renewed deadline');
  t.mock.timers.tick(1);
  assert.deepEqual(ended.slice(2), [[3, 'expired']], 'the idle timer reports the end before any use');
  assert.deepEqual(registry.ticket(third.ref), { state: 'closed' });

  const fourth = opened(registry, 'pixel', 'th_a');
  live = { ...FACE, engine: 'claude' };
  assert.deepEqual(registry.ticket(fourth.ref), { state: 'closed' }, 'an engine change ends the mode at the next use');
  assert.deepEqual(ended.at(-1), [4, 'engine']);
  live = { ...FACE, engine: 'claude' };
  opened(registry, 'pixel', 'th_a');
  live = null;
  registry.sweep();
  assert.deepEqual(ended.at(-1), [5, 'conversation']);
  live = { ...FACE, engine: 'codex' };
  const last = opened(registry, 'pixel', 'th_a');
  registry.end('link');
  assert.deepEqual([ended.at(-1), registry.ticket(last.ref)], [[6, 'link'], { state: 'closed' }]);
});

test('the IPC channel answers mode requests by `request`, ignores every other message and reports each end', () => {
  const emitter = new EventEmitter();
  const sent: (DesktopModeIpcReply | DesktopModeIpcEnded)[] = [];
  const channel: DesktopModeChannel = { send: message => sent.push(message) > 0, on: (event, listener) => { emitter.on(event, listener); } };
  const registry = createDesktopModeRegistry({
    spaceId: 's', conversation: (botId, threadId) => (botId === 'pixel' && threadId === 'pixel' ? { ...FACE, engine: 'codex' } : null),
    onEnd: (generation, reason) => channel.send({ type: 'desktop:mode:ended', generation, reason }),
  });
  serveDesktopModeIpc(channel, registry);
  const request = rid();
  for (const message of [
    { type: 'desktop:vault:get', id: request }, { type: 'desktop:mode:open', id: request, botId: 'pixel', threadId: 'pixel' },
    { type: 'desktop:mode:open', request: 'pas-un-uuid', botId: 'pixel', threadId: 'pixel' },
    { type: 'desktop:mode:open', request, botId: 'pixel', threadId: 'pixel', rights: { act: 'on' } },
    { type: 'desktop:mode:leave', request, ref: 'court' }, null, 'desktop:mode:open',
  ]) emitter.emit('message', message);
  assert.equal(sent.length, 0, 'a malformed request, a vault request or a request naming a right gets no answer');

  emitter.emit('message', { type: 'desktop:mode:open', request, botId: 'pixel', threadId: 'pixel' });
  const reply = sent.shift();
  assert(reply?.type === 'desktop:mode:reply' && reply.ok && reply.session);
  assert.deepEqual([reply.request, reply.session.botId, reply.session.threadId, reply.session.spaceId], [request, 'pixel', 'pixel', 's']);
  emitter.emit('message', { type: 'desktop:mode:open', request: rid(), botId: 'pixel', threadId: 'th_absent' });
  assert.deepEqual(sent.map(m => [m.type, 'ok' in m && m.ok]), [['desktop:mode:reply', false]]);
  assert.equal(registry.ticket(reply.session.ref).state, 'live', 'a refused open leaves the live mode alone');
  sent.length = 0;
  const leave = rid();
  emitter.emit('message', { type: 'desktop:mode:leave', request: leave, ref: reply.session.ref });
  assert.deepEqual(sent, [{ type: 'desktop:mode:ended', generation: 1, reason: 'left' }, { type: 'desktop:mode:reply', request: leave, ok: true }]);
});

test('a message of the mode stays with the Bot of its thread, keeps its mark, and is never offered a tool, even with every right', async () => {
  const s = space();
  let workId = '';
  let ref = '';
  try {
    // The same Bot, from the plain PC chat: its service, MCP, web, browser and « Navigateur des Bots » tools.
    ok(s.store.dispatch({ type: 'message.say', requestId: rid(), botId: 'pixel', text: 'Sans mode', attachments: [] }, { activeWorkIds: [], entry: 'pc' }));
    const plain = s.store.claimNext('chat');
    assert(plain);
    assert.deepEqual(plain.toolGrants.map(g => g.toolSlug), ['GMAIL_SEND_EMAIL']);
    for (const name of ['notes__list_notes', 'web_search', 'browser_read', ...s.sessionTools]) assert.ok(plain.readTools.includes(name), name);
    assert.ok(s.desk.forClaim(plain), 'the plain chat keeps its tools');
    s.store.finishJob(plain, answered('Réponse sans mode.'));

    const session = opened(s.registry, 'pixel', 'pixel');
    ref = session.ref;
    const result = ok(say(s.store, s.registry.ticket(session.ref), { botId: 'pixel', text: 'Bonjour en mode bureau' }));
    assert(result.kind === 'message');
    workId = result.workId;
    const claim = s.store.claimNext('chat');
    assert(claim && claim.workId === result.workId);
    assert.deepEqual([claim.toolGrants, claim.readTools], [[], []], 'zero tool is offered');
    assert.doesNotMatch(claim.turn.baseInstructions, /GMAIL_SEND_EMAIL|notes__list_notes|web_search|browser_read|browser_session_/);
    assert.deepEqual(claim.turn.outputSchema.properties.deliverable, { type: 'null' });
    assert.match(claim.turn.baseInstructions, /réponse complète dans `reply`/);
    assert.doesNotMatch(claim.turn.baseInstructions, /Livrable HTML|le résume en une ou deux phrases/);
    assert.equal(s.desk.forClaim(claim), undefined);
    const forged: Claim = {
      ...claim, readTools: ['notes__list_notes', 'web_search', 'browser_read', ...s.sessionTools], toolGrants: plain.toolGrants,
    };
    assert.equal(s.desk.forClaim(forged), undefined, 'a forged claim gets no tool either: any call is refused before a tool is looked at');
    assert.equal(s.calls(), 0, 'no service, read or session was reached');
    s.store.finishJob(claim, answered('Réponse en mode bureau.'));
    assert.deepEqual(inThread(s.store, 'pixel').slice(-2), [['user', 'Bonjour en mode bureau'], ['assistant', 'Réponse en mode bureau.']]);
    assert.equal(s.store.view().works.find(w => w.id === result.workId)?.state, 'done', 'a chat reply, never a document');
  } finally {
    await s.close();
  }
  const mark = origin(s.path, workId);
  assert.deepEqual([mark?.origin, mark?.route], ['pc', 'pc']);
  assert.match(String(mark?.mode), /^dm_/);
  assert.notEqual(mark?.mode, ref, 'the store keeps the mark, never the reference');
});

test('a fake reference, a closed mode, another route, another thread, an implicit first thread or an @ sends nothing', async () => {
  const s = space();
  try {
    const second = newThread(s.store, 'pixel');
    const session = opened(s.registry, 'pixel', second);
    const pixel = s.store.view().bots.find(b => b.id === 'pixel');
    assert.deepEqual([session.threadTitle, session.botShape, session.botColor], [pixel?.threads.find(t => t.id === second)?.title, pixel?.shape, pixel?.color],
      'the store gives the thread title and the Bot’s face');
    const live = () => s.registry.ticket(session.ref);
    const before = s.store.view().messages.length;
    const cases: [string, () => DispatchOutcome][] = [
      ['invalid_transition', () => say(s.store, s.registry.ticket('f'.repeat(43)), { botId: 'pixel', threadId: second, text: 'faux' })],
      ['invalid_transition', () => say(s.store, live(), { botId: 'pixel', threadId: second, text: 'téléphone', entry: 'device' })],
      ['invalid_command', () => say(s.store, live(), { botId: 'pixel', threadId: 'pixel', text: 'autre fil' })],
      ['invalid_command', () => say(s.store, live(), { botId: 'pixel', text: 'premier fil implicite' })],
      ['invalid_command', () => say(s.store, live(), { botId: 'nova', text: 'autre Bot' })],
      ['invalid_command', () => s.store.dispatch({
        type: 'message.say', requestId: rid(), botId: 'pixel', threadId: second, text: '@Nova', attachments: [], mentions: [{ botId: 'nova', start: 0, end: 5 }], desktopMode: true,
      }, { activeWorkIds: [], entry: 'pc', desktopMode: live() })],
      ['invalid_command', () => s.store.dispatch({
        type: 'message.say', requestId: rid(), botId: 'pixel', threadId: second, text: 'relis', attachments: [], reviewerBotId: 'nova', desktopMode: true,
      }, { activeWorkIds: [], entry: 'pc', desktopMode: live() })],
      ['invalid_transition', () => s.store.dispatch({ type: 'message.say', requestId: rid(), botId: 'pixel', threadId: second, text: 'sans route', attachments: [], desktopMode: true })],
    ];
    for (const [code, run] of cases) assert.equal(refusal(run()), code);
    assert.equal(s.store.view().messages.length, before, 'nothing was created');
    assert.equal(s.store.claimNext('chat'), null);

    // The first thread is implicit when the mode runs on it.
    const first = opened(s.registry, 'pixel', 'pixel');
    assert.equal(ok(say(s.store, s.registry.ticket(first.ref), { botId: 'pixel', text: 'premier fil' })).kind, 'message');
    assert.deepEqual(inThread(s.store, 'pixel').at(-1), ['user', 'premier fil']);
    assert.equal(refusal(say(s.store, s.registry.ticket(session.ref), { botId: 'pixel', threadId: second, text: 'ancien mode' })), 'invalid_transition');
  } finally {
    await s.close();
  }
});

test('the same requestId with and without the mode conflicts, and reopening the mode replays idempotently without changing provenance', async () => {
  const s = space();
  const works = { plain: '', marked: '' };
  let firstMark = '';
  try {
    const session = opened(s.registry, 'pixel', 'pixel');
    const plain = rid();
    const first = ok(s.store.dispatch({ type: 'message.say', requestId: plain, botId: 'pixel', text: 'même texte', attachments: [] }, { activeWorkIds: [], entry: 'pc' }));
    assert(first.kind === 'message');
    assert.equal(refusal(say(s.store, s.registry.ticket(session.ref), { botId: 'pixel', text: 'même texte', requestId: plain })), 'request_conflict');
    works.plain = first.workId;

    const marked = rid();
    const firstTicket = s.registry.ticket(session.ref);
    assert(firstTicket.state === 'live');
    firstMark = firstTicket.id;
    const sent = ok(say(s.store, firstTicket, { botId: 'pixel', text: 'autre texte', requestId: marked }));
    assert(sent.kind === 'message');
    works.marked = sent.workId;
    assert.equal(refusal(s.store.dispatch({ type: 'message.say', requestId: marked, botId: 'pixel', text: 'autre texte', attachments: [] }, { activeWorkIds: [], entry: 'pc' })), 'request_conflict');

    s.registry.leave(session.ref);
    assert.equal(refusal(say(s.store, s.registry.ticket(session.ref), { botId: 'pixel', text: 'autre texte', requestId: marked })), 'invalid_transition', 'a closed mode cannot replay');
    const reopened = opened(s.registry, 'pixel', 'pixel');
    const replay = say(s.store, s.registry.ticket(reopened.ref), { botId: 'pixel', text: 'autre texte', requestId: marked });
    assert.deepEqual([replay.ok, replay.ok && replay.replayed, replay.ok && replay.result], [true, true, sent], 'reopening desktop mode reconciles the same requestId idempotently');
    assert.equal(s.store.view().messages.filter(m => m.text === 'autre texte').length, 1);
  } finally {
    await s.close();
  }
  assert.equal(origin(s.path, works.plain)?.mode, null, 'the plain request keeps no mark');
  assert.equal(origin(s.path, works.marked)?.mode, firstMark, 'replaying through a reopened session preserves the initial mark');
});

test('a retry from the phone keeps the mark and gets no tool; an engine change during the reply ends the mode', async () => {
  const s = space();
  let workId = '';
  try {
    const session = opened(s.registry, 'pixel', 'pixel');
    const sent = ok(say(s.store, s.registry.ticket(session.ref), { botId: 'pixel', text: 'Bonjour' }));
    assert(sent.kind === 'message');
    workId = sent.workId;
    const failed = s.store.claimNext('chat');
    assert(failed);
    s.store.finishJob(failed, engineFailure('turn_failed'));
    ok(s.store.dispatch({ type: 'work.retry', requestId: rid(), workId: sent.workId }, { activeWorkIds: [], entry: 'device' }));
    const retried = s.store.claimNext('chat');
    assert(retried && retried.workId === sent.workId);
    assert.deepEqual([retried.toolGrants, retried.readTools, s.desk.forClaim(retried)], [[], [], undefined]);

    // The reply is under way when the Bot moves to another engine: the mode ends, the reply still lands in its thread.
    ok(s.store.dispatch({ type: 'bot.configure', requestId: rid(), botId: 'pixel', model: null, effort: null, speed: 'standard', engine: 'claude' }, { activeWorkIds: [], entry: 'pc', checkedEngine: 'claude' }));
    assert.deepEqual(s.ended, [[1, 'engine']]);
    assert.equal(refusal(say(s.store, s.registry.ticket(session.ref), { botId: 'pixel', text: 'Suite' })), 'invalid_transition');
    s.store.finishJob(retried, answered('Réponse après relance.'));
    assert.deepEqual(inThread(s.store, 'pixel'), [['user', 'Bonjour'], ['assistant', 'Réponse après relance.']]);
  } finally {
    await s.close();
  }
  const mark = origin(s.path, workId);
  assert.deepEqual([mark?.origin, mark?.route], ['pc', 'device'], 'the phone retried it');
  assert.match(String(mark?.mode), /^dm_/, 'the mark of the mode stays');
});

test('Mino and Pixel, two threads each: the mode follows one exact thread, its context, and one message and reply each time', async () => {
  const s = space();
  try {
    const threads = { mino: newThread(s.store, 'mino'), pixel: newThread(s.store, 'pixel') };
    ok(s.store.dispatch({ type: 'message.say', requestId: rid(), botId: 'pixel', text: 'Secret du premier fil', attachments: [] }, { activeWorkIds: [], entry: 'pc' }));
    s.store.finishJob(s.store.claimNext('chat')!, answered('Noté au premier fil.'));

    const pixel = opened(s.registry, 'pixel', threads.pixel);
    const ask = (text: string) => say(s.store, s.registry.ticket(pixel.ref), { botId: 'pixel', threadId: threads.pixel, text });
    ok(ask('Le mot du jour est lanterne.'));
    s.store.finishJob(s.store.claimNext('chat')!, answered('Retenu : lanterne.'));
    ok(ask('Quel est le mot du jour ?'));
    const follow = s.store.claimNext('chat');
    assert(follow);
    assert.match(follow.turn.input, /lanterne/, 'the follow-up carries the thread context');
    assert.doesNotMatch(follow.turn.input, /Secret du premier fil/, 'never the other thread of the same Bot');
    assert.deepEqual([follow.toolGrants, follow.readTools], [[], []]);
    s.store.finishJob(follow, answered('Lanterne.'));
    assert.deepEqual(inThread(s.store, threads.pixel), [
      ['user', 'Le mot du jour est lanterne.'], ['assistant', 'Retenu : lanterne.'], ['user', 'Quel est le mot du jour ?'], ['assistant', 'Lanterne.'],
    ]);
    assert.deepEqual(inThread(s.store, 'pixel'), [['user', 'Secret du premier fil'], ['assistant', 'Noté au premier fil.']]);

    const mino = opened(s.registry, 'mino', threads.mino);
    assert.deepEqual(s.ended, [[1, 'replaced']]);
    assert.equal(refusal(ask('Encore là ?')), 'invalid_transition');
    ok(say(s.store, s.registry.ticket(mino.ref), { botId: 'mino', threadId: threads.mino, text: 'Bonjour Mino' }));
    s.store.finishJob(s.store.claimNext('chat')!, answered('Bonjour.'));
    assert.deepEqual(inThread(s.store, threads.mino), [['user', 'Bonjour Mino'], ['assistant', 'Bonjour.']]);
    assert.deepEqual(inThread(s.store, 'mino'), []);

    ok(s.store.dispatch({ type: 'thread.archive', requestId: rid(), threadId: threads.mino, archived: true }));
    assert.deepEqual(s.ended.at(-1), [2, 'conversation'], 'archiving the thread ends the mode at once');
    assert.equal(s.registry.ticket(mino.ref).state, 'closed');
  } finally {
    await s.close();
  }
});

test('after a restart no mode comes back: the new registry knows no old reference', async () => {
  const s = space();
  try {
    const session = opened(s.registry, 'pixel', 'pixel');
    const restarted = createDesktopModeRegistry({ spaceId: 'espace-essai', conversation: (b, t) => s.store.liveConversation(b, t), onEnd: () => {} });
    assert.equal(refusal(say(s.store, restarted.ticket(session.ref), { botId: 'pixel', text: 'Après redémarrage' })), 'invalid_transition');
    assert.equal(s.store.view().messages.length, 0);
  } finally {
    await s.close();
  }
});

test('a v29 database gains an empty desktop mode mark on every request, and the mark accepts only a human message of the PC', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'mino-desktop-v30-')), 'mino.sqlite');
  let store = openStore({ path, mascots });
  ok(store.dispatch({ type: 'message.say', requestId: rid(), botId: 'pixel', text: 'Avant', attachments: [] }, { activeWorkIds: [], entry: 'device' }));
  store.close();
  const old = new DatabaseSync(path);
  old.exec(`${UNDO_V30} PRAGMA user_version = 29;`);
  old.close();
  store = openStore({ path, mascots });
  store.close();
  const raw = new DatabaseSync(path);
  try {
    assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, 40);
    assert.deepEqual(raw.prepare('SELECT desktop_mode FROM origins').all().map(row => row.desktop_mode), [null]);
    const insert = (entry: string, mark: string) => raw.prepare(`INSERT INTO origins(message_id, bot_id, kind, occurrence, fingerprint, created_at, entry, desktop_mode)
      SELECT id, bot_id, 'human', ?, 'f', created_at, ?, ? FROM messages LIMIT 1`).run(rid(), entry, mark);
    assert.throws(() => insert('device', 'dm_x'), /CHECK/, 'a phone request never carries the mark');
    assert.throws(() => insert('pc', 'reference'), /CHECK/, 'the mark is a session id, never a reference');
  } finally {
    raw.close();
  }
});

test('the registry expires immediately at the injected clock deadline before the timer fires', () => {
  let clock = 1_000;
  const ended: [number, DesktopModeEnd][] = [];
  const registry = createDesktopModeRegistry({
    spaceId: 's',
    now: () => clock,
    conversation: () => ({ ...FACE, engine: 'codex' }),
    onEnd: (g, r) => ended.push([g, r]),
  });
  const first = opened(registry, 'pixel', 'pixel');
  clock += DESKTOP_MODE_IDLE_MS + 1;
  assert.deepEqual(registry.ticket(first.ref), { state: 'closed' });
  assert.deepEqual(ended, [[1, 'expired']]);

  const second = opened(registry, 'pixel', 'pixel');
  clock += DESKTOP_MODE_IDLE_MS;
  registry.sweep();
  assert.deepEqual(ended, [[1, 'expired'], [2, 'expired']]);
  assert.deepEqual(registry.ticket(second.ref), { state: 'closed' });
});

test('unexpected engine outputs in desktop mode (connection, deliverable, handoff) leave only the chat reply, even on retry', async () => {
  const s = space();
  try {
    const threadId = newThread(s.store, 'mino');
    const session = opened(s.registry, 'mino', threadId);
    const kinds = ['connection', 'deliverable', 'handoff'] as const;
    for (const kind of kinds) {
      const sent = ok(say(s.store, s.registry.ticket(session.ref), { botId: 'mino', threadId, text: `Essai ${kind}` }));
      assert(sent.kind === 'message');
      const first = s.store.claimNext('chat');
      assert(first);
      assert.doesNotMatch(first.turn.baseInstructions, /\bhandoff\b/, 'desktop mode never gives Mino the orchestrator handoff rule');
      assert.deepEqual(first.turn.outputSchema.properties.deliverable, { type: 'null' });
      assert.match(first.turn.baseInstructions, /réponse complète dans `reply`/);
      assert.doesNotMatch(first.turn.baseInstructions, /Livrable HTML|le résume en une ou deux phrases/);
      s.store.finishJob(first, engineFailure('turn_failed'));
      ok(s.store.dispatch({ type: 'work.retry', requestId: rid(), workId: sent.workId }, { activeWorkIds: [], entry: 'device' }));
      const retry = s.store.claimNext('chat');
      assert(retry);
      assert.doesNotMatch(retry.turn.baseInstructions, /\bhandoff\b/, 'desktop mode retry stays without orchestrator handoff rule');
      assert.deepEqual(retry.turn.outputSchema.properties.deliverable, { type: 'null' });
      assert.match(retry.turn.baseInstructions, /réponse complète dans `reply`/);
      assert.doesNotMatch(retry.turn.baseInstructions, /Livrable HTML|le résume en une ou deux phrases/);
      const extra = kind === 'connection'
        ? { connection: { service: 'gmail' } }
        : kind === 'deliverable'
          ? { deliverable: { title: 'Fiche', body: 'Exemple fictif' } }
          : { handoff: { goal: 'Ouvrir une mission', coordinated: false, why: 'Essai' } };
      s.store.finishJob(retry, {
        kind: 'succeeded',
        reply: { reply: `Réponse ${kind}`, deliverable: null, ...extra },
        used: { model: 'fake', effort: 'low', speed: 'standard' },
        threadId: 'fil',
        turnId: 'tour',
      });
      const v = s.store.view();
      assert.equal(v.works.find(w => w.id === sent.workId)?.state, 'done', `${kind}: work ends done, never review`);
      assert.equal(v.works.find(w => w.id === sent.workId)?.versions.length, 0, `${kind}: no deliverable version`);
      assert.equal(v.messages.some(m => m.handoff !== null), false, `${kind}: no mission handoff`);
      assert.equal(s.store.tools.view({ state: 'ready' }).connections.length, 0, `${kind}: no connection offered`);
      assert.equal(s.calls(), 0);
    }

    // Ordinary chat still records connection, deliverable, and handoff normally.
    const plain = ok(s.store.dispatch({ type: 'message.say', requestId: rid(), botId: 'mino', threadId, text: 'Chat normal', attachments: [] }, { activeWorkIds: [], entry: 'pc' }));
    assert(plain.kind === 'message');
    const plainClaim = s.store.claimNext('chat');
    assert(plainClaim);
    assert.match(plainClaim.turn.baseInstructions, /\bhandoff\b/);
    s.store.finishJob(plainClaim, {
      kind: 'succeeded',
      reply: {
        reply: 'Proposition normale',
        deliverable: { title: 'Doc normal', body: 'Contenu' },
        connection: { service: 'gmail' },
        handoff: { goal: 'Mission normale', coordinated: false, why: 'Test' },
      },
      used: { model: 'fake', effort: 'low', speed: 'standard' },
      threadId: 'fil',
      turnId: 'tour',
    });
    const afterPlain = s.store.view();
    assert.equal(afterPlain.works.find(w => w.id === plain.workId)?.state, 'review');
    assert.equal(afterPlain.messages.some(m => m.handoff?.goal === 'Mission normale'), true);
    assert.equal(s.store.tools.view({ state: 'ready' }).connections.length, 1);
  } finally {
    await s.close();
  }
});

test('a dictated message of the mode makes one work for the Bot and thread of the mode, with its personality, and keeps its dictation provenance', async () => {
  const s = space();
  let workId = '';
  let typedId = '';
  try {
    ok(s.store.dispatch({ type: 'bot.update', requestId: rid(), botId: 'pixel', instructions: 'Réponds comme un jardinier patient.' }));
    const threadId = newThread(s.store, 'pixel');
    const session = opened(s.registry, 'pixel', threadId);
    const ticket = s.registry.ticket(session.ref);
    const requestId = rid();
    const first = ok(say(s.store, ticket, { botId: 'pixel', threadId, text: 'Prends rendez-vous avec Maëlle demain', requestId, dictated: true }));
    const again = ok(say(s.store, ticket, { botId: 'pixel', threadId, text: 'Prends rendez-vous avec Maëlle demain', requestId, dictated: true }));
    assert(first.kind === 'message' && again.kind === 'message');
    assert.equal(again.workId, first.workId, 'the same requestId replays the same work');
    workId = first.workId;
    assert.equal(s.store.view().works.filter(w => w.requestMessageId === first.messageId).length, 1, 'exactly one work');
    assert.equal(refusal(say(s.store, ticket, { botId: 'pixel', threadId, text: 'Prends rendez-vous avec Maëlle demain', requestId })), 'request_conflict',
      'the same requestId typed instead of dictated is another command');
    const typed = ok(say(s.store, ticket, { botId: 'pixel', threadId, text: 'Tapé au clavier' }));
    assert(typed.kind === 'message');
    typedId = typed.workId;
    const claim = s.store.claimNext('chat');
    assert(claim && claim.workId === workId);
    assert.deepEqual([claim.botId, claim.chatThreadId], ['pixel', threadId], 'the Bot and the thread of the mode');
    assert.match(claim.turn.baseInstructions, /jardinier patient/, 'the Bot answers with its own personality');
    assert.deepEqual([claim.toolGrants, claim.readTools], [[], []], 'a dictated message gets no tool');
    assert.equal(s.store.browserTurn(claim), false);
    s.store.finishJob(claim, answered('Noté.'));
    assert.deepEqual(inThread(s.store, threadId), [['user', 'Prends rendez-vous avec Maëlle demain'], ['user', 'Tapé au clavier'], ['assistant', 'Noté.']]);
  } finally {
    await s.close();
  }
  const { mode, ...mark } = { ...origin(s.path, workId) };
  assert.deepEqual(mark, { origin: 'pc', route: 'pc', input: 'dictation' });
  assert.match(String(mode), /^dm_/);
  assert.equal(origin(s.path, typedId)?.input, null, 'a typed message of the mode has no dictation mark');
});

test('the mode never opens on the thread of a room, which is no live conversation of the server', async () => {
  const s = space();
  try {
    const sent = ok(s.store.dispatch({ type: 'message.send', requestId: rid(), botId: 'pixel', text: '[Telegram · ada] Bonjour', attachments: [] }, {
      activeWorkIds: [], channelKind: 'telegram', channelConversation: { kind: 'room', key: '2'.repeat(64), title: 'Salon Telegram -1••••11' }, entry: 'channel', transport: 'salon',
    }));
    assert(sent.kind === 'message');
    const room = s.store.view().messages.find(m => m.id === sent.messageId)?.threadId;
    assert(room);
    assert.equal(s.store.liveConversation('pixel', room), null);
    assert.equal(s.registry.open('pixel', room).ok, false);
    assert.notEqual(s.store.liveConversation('pixel', newThread(s.store, 'pixel')), null, 'an ordinary thread stays a live conversation');
  } finally {
    await s.close();
  }
});

test('a v32 database keeps the dictated and typed marks of the mode and their history through the room migration', async () => {
  const s = space();
  const threadId = newThread(s.store, 'pixel');
  const ticket = s.registry.ticket(opened(s.registry, 'pixel', threadId).ref);
  const workIds = ([true, false] as const).map(dictated => {
    const said = ok(say(s.store, ticket, { botId: 'pixel', threadId, text: dictated ? 'Dicté au jardin' : 'Tapé au clavier', ...(dictated ? { dictated } : {}) }));
    assert(said.kind === 'message');
    return said.workId;
  });
  const claim = s.store.claimNext('chat');
  assert(claim);
  s.store.finishJob(claim, answered('Noté.'));
  const history = inThread(s.store, threadId);
  await s.close();
  const marks = () => workIds.map(workId => origin(s.path, workId));
  const before = marks();
  assert.deepEqual(before.map(mark => mark?.input), ['dictation', null]);
  const old = new DatabaseSync(s.path);
  old.exec(`${UNDO_V33} PRAGMA user_version = 32;`);
  old.close();
  const store = openStore({ path: s.path, mascots });
  try {
    assert.deepEqual(inThread(store, threadId), history, 'the history of the thread is kept');
  } finally {
    store.close();
  }
  assert.deepEqual(marks(), before, 'each mark of the mode is kept');
  const raw = new DatabaseSync(s.path, { readOnly: true });
  try {
    assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, 40);
    assert.deepEqual(raw.prepare('SELECT channel_conversation FROM origins').all().map(row => row.channel_conversation), [null, null]);
  } finally {
    raw.close();
  }
});

test('a dictation mark outside the mode, or without a live mode, sends nothing', async () => {
  const s = space();
  try {
    const plain = s.store.dispatch({ type: 'message.say', requestId: rid(), botId: 'pixel', text: 'oui', attachments: [], dictated: true }, { activeWorkIds: [], entry: 'pc' });
    assert.equal(refusal(plain), 'invalid_command');
    const session = opened(s.registry, 'pixel', 'pixel');
    s.registry.leave(session.ref);
    assert.equal(refusal(say(s.store, s.registry.ticket(session.ref), { botId: 'pixel', text: 'oui', dictated: true })), 'invalid_transition');
    assert.equal(s.store.view().works.length, 0);
  } finally {
    await s.close();
  }
});

test('a dictated « oui » is a message of the conversation: it approves no pending action and grants nothing', async () => {
  const s = space();
  try {
    ok(s.store.dispatch({ type: 'message.say', requestId: rid(), botId: 'pixel', text: 'Écris à Léon', attachments: [] }, { activeWorkIds: [], entry: 'pc' }));
    const plain = s.store.claimNext('chat');
    assert(plain);
    const proposed = s.store.tools.propose(plain, { callId: 'appel-1', tool: 'GMAIL_SEND_EMAIL', arguments: { to: 'leon@exemple.invalid', subject: 'Bonjour', body: 'Texte.' } });
    assert.equal(proposed.success, true);
    s.store.finishJob(plain, answered('Je propose cet envoi.'));
    const before = s.store.tools.view({ state: 'ready' });
    assert.equal(before.proposals.length, 1);
    const session = opened(s.registry, 'pixel', 'pixel');
    const said = ok(say(s.store, s.registry.ticket(session.ref), { botId: 'pixel', text: 'oui', dictated: true }));
    assert(said.kind === 'message');
    const claim = s.store.claimNext('chat');
    assert(claim && claim.workId === said.workId);
    assert.deepEqual([claim.toolGrants, claim.readTools], [[], []]);
    s.store.finishJob(claim, answered('D’accord.'));
    assert.deepEqual(s.store.tools.view({ state: 'ready' }), before, 'the proposal waits as before: no decision, no execution, no new grant');
    assert.equal(s.calls(), 0);
  } finally {
    await s.close();
  }
});

test('an automatic voice turn stays out of the PC work: no browser session tool and no browser turn', async () => {
  const s = space();
  try {
    assert.equal(s.store.admit({ botId: 'pixel', text: 'Dictée automatique', origin: { kind: 'voice', callId: 'appel_1', utteranceId: 'u1' } }).ok, true);
    const voice = s.store.claimNext('chat');
    assert(voice);
    assert.equal(s.store.browserTurn(voice), false, 'an automatic voice turn is no PC work');
    assert.deepEqual(voice.readTools.filter(name => s.sessionTools.includes(name)), [], 'no « Navigateur des Bots » tool');
    s.store.finishJob(voice, answered('Vu.'));
    ok(s.store.dispatch({ type: 'message.say', requestId: rid(), botId: 'pixel', text: 'Tapé au PC', attachments: [] }, { activeWorkIds: [], entry: 'pc' }));
    const typed = s.store.claimNext('chat');
    assert(typed);
    assert.equal(s.store.browserTurn(typed), true, 'the same Bot, typed at the PC, is PC work');
  } finally {
    await s.close();
  }
});

test('a v37 database gains no GNOME session for its requests, and only a request of the desktop mode keeps one', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'mino-desktop-v38-')), 'mino.sqlite');
  let store = openStore({ path, mascots });
  ok(store.dispatch({ type: 'message.say', requestId: rid(), botId: 'pixel', text: 'Avant', attachments: [] }, { activeWorkIds: [], entry: 'pc' }));
  store.close();
  const old = new DatabaseSync(path);
  old.exec(`${UNDO_V38} PRAGMA user_version = 37;`);
  old.close();
  store = openStore({ path, mascots });
  store.close();
  const raw = new DatabaseSync(path);
  try {
    assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, 40);
    assert.deepEqual(raw.prepare('SELECT desktop_session FROM origins').all().map(row => row.desktop_session), [null]);
    const insert = (mode: string | null, session: string) => raw.prepare(`INSERT INTO origins(message_id, bot_id, kind, occurrence, fingerprint, created_at, entry, desktop_mode, desktop_session)
      SELECT id, bot_id, 'human', ?, 'f', created_at, 'pc', ?, ? FROM messages LIMIT 1`).run(rid(), mode, session);
    assert.throws(() => insert(null, 'session-1'), /CHECK/, 'a plain request never carries a session');
    assert.throws(() => insert('dm_x', ''), /CHECK/);
  } finally {
    raw.close();
  }
});

test('a v31 database gains an empty input mark, and the mark accepts only a human request of the PC', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'mino-desktop-v32-')), 'mino.sqlite');
  let store = openStore({ path, mascots });
  ok(store.dispatch({ type: 'message.say', requestId: rid(), botId: 'pixel', text: 'Avant', attachments: [] }, { activeWorkIds: [], entry: 'pc' }));
  store.close();
  const old = new DatabaseSync(path);
  old.exec(`${UNDO_V32} PRAGMA user_version = 31;`);
  old.close();
  store = openStore({ path, mascots });
  store.close();
  const raw = new DatabaseSync(path);
  try {
    assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, 40);
    assert.deepEqual(raw.prepare('SELECT input FROM origins').all().map(row => row.input), [null]);
    const insert = (kind: string, entry: string, input: string) => raw.prepare(`INSERT INTO origins(message_id, bot_id, kind, occurrence, fingerprint, created_at, entry, input)
      SELECT id, bot_id, ?, ?, 'f', created_at, ?, ? FROM messages LIMIT 1`).run(kind, rid(), entry, input);
    assert.throws(() => insert('human', 'device', 'dictation'), /CHECK/, 'a phone request never carries the mark');
    assert.throws(() => insert('voice', 'pc', 'dictation'), /CHECK/, 'an automatic voice turn never carries the mark');
    assert.throws(() => insert('human', 'pc', 'voice'), /CHECK/);
  } finally {
    raw.close();
  }
});
