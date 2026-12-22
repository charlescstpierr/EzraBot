import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_POLICY, withReadCapabilities } from '../src/admission.js';
import { builtinReads } from '../src/builtin-reads.js';
import { createBrowserSessionRegistry, type SessionDriver, type SessionPage } from '../src/browser-session.js';
import { createBrowserSessionHttpHandler } from '../src/browser-session-http.js';
import type { BrowserSessionReply } from '../src/browser-session-protocol.js';
import { createBrowserSessionTools, type BrowserSessionTools } from '../src/browser-session-tools.js';
import type { EngineOutcome } from '../src/domain.js';
import type { TurnTools } from '../src/engine.js';
import { openStore, type Claim, type DispatchContext, type Store } from '../src/store.js';
import { createActionDesk, type ActionDesk } from '../src/tool-desk.js';
import { mkdtempSync } from './fixtures/temp.js';
import { NOT_SENT, PUBLIC_LOOKUP, bindAny, gestureLabel, noReveal, noTargets } from './fixtures/fake-session-driver.js';
import { UNDO_V29 } from './fixtures/undo-v29.js';
import { mascots } from './fixtures/tools-app.js';
import { sessionFetch as fetch } from './fixtures/pc-session.js';

// The « Navigateur des Bots » belongs to one PC conversation of one Bot. Every refusal here is checked on the driver too:
// a refused call starts nothing, reads nothing and asks nothing.

const NAMES = ['browser_session_open', 'browser_session_navigate', 'browser_session_snapshot', 'browser_session_scroll', 'browser_session_click', 'browser_session_type'];
const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 5_000) {
  for (const end = Date.now() + ms; Date.now() < end; await tick(10)) if (check()) return;
  assert.fail('the condition never held');
}

function fakeDriver() {
  const calls: string[] = [];
  const driver: SessionDriver = {
    async start({ containerName }) {
      calls.push('start');
      const page: SessionPage = {
        navigate: async href => { calls.push(`navigate ${href}`); return { ok: true, value: undefined }; },
        inspect: async request => { calls.push('inspect'); return bindAny(request); },
        gesture: async (target, request, go) => {
          if (!go()) return NOT_SENT;
          calls.push(gestureLabel(target, request));
          return { ok: true, value: { sent: true } };
        },
        input: async () => ({ ok: true, value: undefined }),
        snapshot: async () => { calls.push('snapshot'); return { ok: true, value: { url: 'https://example.com/', text: 'Texte privé de la page', truncated: false } }; },
        targets: noTargets,
        reveal: noReveal,
        screenshot: async () => ({ ok: false, code: 'failed', message: 'non' }),
        close: async () => { calls.push(`close ${containerName}`); return true; },
      };
      return { ok: true, value: page };
    },
    pause: async () => true,
    unpause: async () => true,
    sweep: async () => 'dead',
  };
  return { driver, calls };
}

type Rig = {
  store: Store; actions: ActionDesk; bridge: BrowserSessionTools; registry: ReturnType<typeof createBrowserSessionRegistry>; fake: ReturnType<typeof fakeDriver>;
  /** Ends the turns claimed so far, sends a request the way a route does, with what the route knows of its caller, and claims its turn. */
  ask(text: string, via?: DispatchContext, threadId?: string): { claim: Claim; turn: TurnTools | undefined };
  /** Ends the turns claimed so far and claims the next one. */
  next(): Claim;
  call(turn: TurnTools | undefined, tool: string, args: unknown, signal?: AbortSignal): Promise<{ success: boolean; text: string }>;
  browserCalls(): number;
  close(): Promise<void>;
};

const PC: DispatchContext = { activeWorkIds: [], entry: 'pc' };
const ANSWERED: EngineOutcome = { kind: 'succeeded', reply: { reply: 'Fait.', deliverable: null }, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: 'thread', turnId: 'turn' };

async function rig(): Promise<Rig> {
  const fake = fakeDriver();
  let bridge: BrowserSessionTools | undefined;
  const registry = createBrowserSessionRegistry({ driver: fake.driver, lookup: PUBLIC_LOOKUP, confirmAgentPause: input => bridge?.confirmAgentPause(input) ?? Promise.resolve(true) });
  bridge = createBrowserSessionTools({ registry });
  const path = join(mkdtempSync(join(tmpdir(), 'mino-bss-scope-')), 'mino.sqlite');
  let actions: ActionDesk | undefined;
  const store = openStore({ path, mascots, serviceTools: false, chatCapacity: 8, readTools: () => actions?.readTools() ?? [], policy: withReadCapabilities(DEFAULT_POLICY, { webSearch: false, browser: true }) });
  const reads = builtinReads({ browser: { snapshot: async input => ({ kind: 'done', value: { url: input.url, text: 'page publique', truncated: false } }) } });
  actions = createActionDesk({ store, provider: null, reads, sessionTools: bridge.tools, port: 0, wake: () => {} });
  const desk = actions;
  const running: Claim[] = [];
  const next = () => {
    for (const claim of running.splice(0)) store.finishJob(claim, ANSWERED);
    const claim = store.claimNextJob();
    assert(claim, 'a turn to claim');
    running.push(claim);
    return claim;
  };
  return {
    store, actions: desk, bridge, registry, fake,
    ask(text, via = PC, threadId) {
      const sent = store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text, attachments: [], ...(threadId ? { threadId } : {}) }, via);
      assert.equal(sent.ok, true, JSON.stringify(sent));
      const claim = next();
      return { claim, turn: desk.forClaim(claim) };
    },
    next,
    async call(turn, tool, args, signal = new AbortController().signal) {
      assert(turn, 'the turn has tools');
      return turn.call({ callId: randomUUID(), tool, arguments: args }, signal);
    },
    browserCalls: () => store.admission.usage().find(entry => entry.budget === 'browser')?.calls ?? 0,
    async close() {
      await desk.close();
      store.close();
      await registry.closeAll();
    },
  };
}

function newThread(store: Store): string {
  const created = store.dispatch({ type: 'thread.create', requestId: randomUUID(), botId: 'nova' });
  assert.ok(created.ok && created.result.kind === 'thread');
  return created.ok && created.result.kind === 'thread' ? created.result.threadId : '';
}

test('two PC conversations of one Bot: only the one that opened a session reaches it; a guessed id gets the answer of a missing one, before any driver call, permit or approval', async () => {
  const r = await rig();
  try {
    const other = newThread(r.store);
    const first = r.ask('Ouvre la page');
    assert.equal((await r.call(first.turn, 'browser_session_open', { url: 'https://example.com/', sessionId: 'chat-a' })).success, true);
    const second = r.ask('Lis la page de l’autre fil', PC, other);
    assert.deepEqual(second.turn?.specs.map(spec => spec.name).filter(name => NAMES.includes(name)), NAMES, 'the other conversation is offered the tools for its own sessions');

    const before = { calls: [...r.fake.calls], permits: r.browserCalls() };
    for (const [tool, args] of [
      ['browser_session_snapshot', { sessionId: 'chat-a' }], ['browser_session_navigate', { sessionId: 'chat-a', url: 'https://example.com/b' }],
      ['browser_session_click', { sessionId: 'chat-a', intent: 'payer la commande de test', selector: '#payer' }], ['browser_session_type', { sessionId: 'chat-a', intent: 'payer la commande de test', text: 'x' }],
      ['browser_session_scroll', { sessionId: 'chat-a', direction: 'down' }],
      ['browser_session_open', { url: 'https://example.com/', sessionId: 'chat-a' }],
    ] as const) {
      const reply = await r.call(second.turn, tool, args);
      assert.equal(reply.success, false, `${tool} from the other conversation`);
      assert.equal(reply.text.includes('Texte privé'), false, `${tool} reads nothing`);
      assert.equal(r.registry.info('chat-a')?.approval, null, `${tool} asks the PC nothing`);
    }
    const guess = r.ask('Devine', PC, other);
    const missing = await r.call(guess.turn, 'browser_session_snapshot', { sessionId: 'nope' });
    const guessed = await r.call(guess.turn, 'browser_session_snapshot', { sessionId: 'chat-a' });
    assert.equal(guessed.text.replace('chat-a', 'nope'), missing.text, 'a session of another conversation looks missing');
    assert.deepEqual(r.fake.calls, before.calls, 'no driver call for the other conversation');
    assert.equal(r.browserCalls(), before.permits, 'no browser permit for the other conversation');

    const again = r.ask('Relis la page');
    const read = await r.call(again.turn, 'browser_session_snapshot', { sessionId: 'chat-a' });
    assert.equal(read.success, true, 'the conversation that opened it reads it at its next turn');
    assert.match(read.text, /Texte privé/);
  } finally {
    await r.close();
  }
});

test('a phone, channel, routine or legacy request keeps its public reads but is never offered a session, and a forged call reaches nothing', async () => {
  const r = await rig();
  try {
    const pc = r.ask('Ouvre la page');
    assert.equal((await r.call(pc.turn, 'browser_session_open', { url: 'https://example.com/', sessionId: 'chat-a' })).success, true);
    const routine = r.store.admit({ botId: 'nova', text: 'Point du matin', origin: { kind: 'routine', routineId: 'matin', occurrence: '2026-12-16T08:00-05:00' } });
    assert.equal(routine.ok, true);
    const fromRoutine = r.next();
    const owner = { accountId: '987654321', senderId: '424242' };
    r.store.channels.replaceDesignations('telegram', owner.accountId, [owner.senderId]);
    const requests: [string, Claim][] = [
      ['phone', r.ask('Depuis le téléphone', { activeWorkIds: [], entry: 'device' }).claim],
      ['channel', r.ask('Depuis Telegram', { activeWorkIds: [], channelKind: 'telegram', channelConversation: { kind: 'direct', ...owner }, entry: 'channel' }).claim],
      ['legacy', r.ask('Sans provenance', { activeWorkIds: [] }).claim],
      ['routine', fromRoutine],
    ];
    const before = { calls: [...r.fake.calls], permits: r.browserCalls() };
    for (const [name, claim] of requests) {
      assert.deepEqual(claim.readTools, ['browser_read'], `${name}: the store announces the public read only`);
      const forged = r.actions.forClaim({ ...claim, readTools: [...claim.readTools, ...NAMES] });
      assert.deepEqual(forged?.specs.map(spec => spec.name), ['browser_read'], `${name}: the desk offers no session tool even to a forged claim`);
      for (const tool of NAMES) {
        const reply = await r.call(forged, tool, { sessionId: 'chat-a', url: 'https://example.com/' });
        assert.equal(reply.success, false, `${name} ${tool}`);
      }
    }
    assert.deepEqual(r.fake.calls, before.calls, 'no driver call');
    assert.equal(r.browserCalls(), before.permits, 'no browser permit');
    assert.equal(r.registry.info('chat-a')?.approval, null);
    const room = r.ask('Depuis un salon', { activeWorkIds: [], channelKind: 'telegram', entry: 'channel' }).claim;
    assert.deepEqual(room.readTools, [], 'a room, or a channel request of unknown kind, gets no read at all');
  } finally {
    await r.close();
  }
});

test('a retried job keeps the route of its request and takes the route of its retry: only a PC request retried from the PC reaches a session', async () => {
  const r = await rig();
  try {
    const first = r.ask('Ouvre la page');
    assert.equal((await r.call(first.turn, 'browser_session_open', { url: 'https://example.com/', sessionId: 'chat-a' })).success, true);
    // Each retry follows a cancel of the running turn, as the person does it from a conversation.
    const retry = (workId: string, via: DispatchContext): Claim => {
      const cancelled = r.store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId }, PC);
      assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
      const retried = r.store.dispatch({ type: 'work.retry', requestId: randomUUID(), workId }, via);
      assert.equal(retried.ok, true, JSON.stringify(retried));
      const claim = r.next();
      assert.equal(claim.workId, workId);
      return claim;
    };
    const refusedEverywhere = async (name: string, claim: Claim) => {
      assert.deepEqual(claim.readTools, ['browser_read'], `${name}: the store announces the public read only`);
      const forged = r.actions.forClaim({ ...claim, readTools: [...claim.readTools, ...NAMES] });
      assert.deepEqual(forged?.specs.map(spec => spec.name), ['browser_read'], `${name}: the desk offers no session tool`);
      for (const tool of NAMES) assert.equal((await r.call(forged, tool, { sessionId: 'chat-a', url: 'https://example.com/' })).success, false, `${name} ${tool}`);
    };
    const before = { calls: [...r.fake.calls], permits: r.browserCalls() };
    await refusedEverywhere('phone retry', retry(first.claim.workId, { activeWorkIds: [], entry: 'device' }));
    await refusedEverywhere('channel retry', retry(first.claim.workId, { activeWorkIds: [], channelKind: 'telegram', entry: 'channel' }));
    await refusedEverywhere('legacy retry', retry(first.claim.workId, { activeWorkIds: [] }));
    assert.deepEqual(r.fake.calls, before.calls, 'no driver call');
    assert.equal(r.browserCalls(), before.permits, 'no browser permit');

    const fromPc = retry(first.claim.workId, PC);
    assert.deepEqual(fromPc.readTools.filter(name => NAMES.includes(name)), NAMES, 'a PC request retried from the PC keeps its tools');
    const read = await r.call(r.actions.forClaim(fromPc), 'browser_session_snapshot', { sessionId: 'chat-a' });
    assert.equal(read.success, true, read.text);

    const phone = r.ask('Depuis le téléphone', { activeWorkIds: [], entry: 'device' });
    const calls = [...r.fake.calls];
    await refusedEverywhere('PC retry of a phone request', retry(phone.claim.workId, PC));
    assert.deepEqual(r.fake.calls, calls, 'no driver call');
  } finally {
    await r.close();
  }
});

test('the route of a retry is stored with its job: after a restart, a phone retry of a PC request still has no session tool, and a PC retry has them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-bss-retry-'));
  const path = join(dir, 'mino.sqlite');
  const reopen = () => openStore({ path, mascots, readTools: () => NAMES, policy: withReadCapabilities(DEFAULT_POLICY, { webSearch: false, browser: true }) });
  let store = reopen();
  try {
    const sent = store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Ouvre la page', attachments: [] }, PC);
    assert.ok(sent.ok && sent.result.kind === 'message');
    const workId = sent.ok && sent.result.kind === 'message' ? sent.result.workId : '';
    assert.deepEqual(store.claimNextJob()?.readTools, NAMES);
    for (const [via, expected] of [[{ activeWorkIds: [], entry: 'device' }, []], [{ activeWorkIds: [] }, []], [PC, NAMES]] as const) {
      assert.equal(store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId }, PC).ok, true);
      assert.equal(store.dispatch({ type: 'work.retry', requestId: randomUUID(), workId }, via).ok, true);
      store.close();
      store = reopen();
      const claim = store.claimNextJob();
      assert.equal(claim?.workId, workId);
      assert.deepEqual(claim?.readTools, expected, `a retry from ${via.entry ?? 'an unknown route'}`);
      assert.equal(claim && store.browserTurn(claim), expected.length > 0);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a claim forged from a running PC job reaches nothing: another conversation, Bot, work or attempt gets no session tool, driver call or permit', async () => {
  const r = await rig();
  try {
    const other = newThread(r.store);
    const theirs = r.ask('Ouvre la page', PC, other);
    assert.equal((await r.call(theirs.turn, 'browser_session_open', { url: 'https://example.com/', sessionId: 'chat-b' })).success, true);
    const mine = r.ask('Lis la page');
    assert.equal(r.store.browserTurn(mine.claim), true, 'the real claim is a PC turn');
    const before = { calls: [...r.fake.calls], permits: r.browserCalls() };
    for (const [name, forged] of [
      ['conversation', { ...mine.claim, chatThreadId: other }],
      ['Bot', { ...mine.claim, botId: 'mino' }],
      ['work', { ...mine.claim, workId: theirs.claim.workId }],
      ['attempt', { ...mine.claim, attemptId: theirs.claim.attemptId }],
    ] as const) {
      const turn = r.actions.forClaim(forged);
      assert.deepEqual(turn?.specs.map(spec => spec.name).filter(tool => NAMES.includes(tool)) ?? [], [], `${name}: no session tool is offered`);
      for (const tool of NAMES) {
        const reply = turn ? await r.call(turn, tool, { sessionId: 'chat-b', url: 'https://example.com/' }) : { success: false, text: '' };
        assert.equal(reply.success, false, `${name} ${tool}`);
        assert.equal(reply.text.includes('Texte privé'), false, `${name} ${tool} reads nothing`);
      }
      assert.equal(r.store.browserTurn(forged), false, name);
    }
    assert.deepEqual(r.fake.calls, before.calls, 'no driver call');
    assert.equal(r.browserCalls(), before.permits, 'no browser permit');
    assert.equal(r.registry.info('chat-b')?.approval, null);

    // The real turn, offered its tools, loses them once its attempt is cancelled, even while a step waits for the PC.
    const own = r.ask('Ouvre et clique');
    assert.equal((await r.call(own.turn, 'browser_session_open', { url: 'https://example.com/', sessionId: 'chat-c' })).success, true);
    const clicking = r.call(own.turn, 'browser_session_click', { sessionId: 'chat-c', intent: 'payer la commande de test', selector: '#payer' });
    await until(() => r.registry.info('chat-c')?.approval !== null);
    assert.equal(r.store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId: own.claim.workId }, PC).ok, true);
    assert.ok(r.registry.decideApproval('chat-c', r.registry.info('chat-c')!.approval!.id, true).ok);
    assert.equal((await clicking).success, false);
    assert.deepEqual(r.fake.calls.filter(call => call.startsWith('click')), [], 'no click reached the page');
  } finally {
    await r.close();
  }
});

test('a session opened on the PC reaches a Bot only once the person attaches it to that conversation, and its origin stays empty', async () => {
  const r = await rig();
  const http = await serve(r);
  try {
    const other = newThread(r.store);
    const posted = await http.call('POST', '', { url: 'https://example.com/', sessionId: 'pc-1' });
    assert.equal(posted.status, 201);
    const instance = posted.reply.ok ? posted.reply.session?.instance : undefined;
    const before = r.ask('Lis la page du PC');
    const refused = await r.call(before.turn, 'browser_session_snapshot', { sessionId: 'pc-1' });
    assert.equal(refused.success, false, 'a session no conversation owns is no Bot\'s');
    assert.equal(r.fake.calls.includes('snapshot'), false);

    assert.equal((await http.call('POST', '/pc-1/attach', { botId: 'nova', threadId: 'fil-absent', instance })).status, 404, 'an unknown conversation is refused');
    assert.equal((await http.call('POST', '/pc-1/attach', { botId: 'nova', threadId: 'nova', instance, workId: 'w_forge' })).status, 400, 'no work id is accepted');
    const attached = await http.call('POST', '/pc-1/attach', { botId: 'nova', threadId: 'nova', instance });
    assert.equal(attached.status, 200);
    assert.deepEqual(attached.reply.ok && [attached.reply.session?.origin, attached.reply.session?.thread], [null, { botId: 'nova', threadId: 'nova' }]);
    assert.equal((await http.call('POST', '/pc-1/attach', { botId: 'nova', threadId: other, instance })).status, 409, 'an attached session keeps its conversation');

    const mine = r.ask('Relis la page du PC');
    assert.equal((await r.call(mine.turn, 'browser_session_snapshot', { sessionId: 'pc-1' })).success, true, 'the attached conversation reads it');
    const theirs = r.ask('Et moi ?', PC, other);
    assert.equal((await r.call(theirs.turn, 'browser_session_snapshot', { sessionId: 'pc-1' })).success, false, 'another conversation still cannot');

    const opened = r.ask('Ouvre une page');
    assert.equal((await r.call(opened.turn, 'browser_session_open', { url: 'https://example.com/', sessionId: 'chat-b' })).success, true);
    assert.equal((await http.call('POST', '/chat-b/attach', { botId: 'nova', threadId: other, instance: r.registry.info('chat-b')?.instance })).status, 409, 'a session a Bot opened keeps its conversation');
    const listed = await http.call('GET', '');
    assert.deepEqual(listed.reply.ok && Object.fromEntries((listed.reply.sessions ?? []).map(session => [session.id, session.thread])), {
      'pc-1': { botId: 'nova', threadId: 'nova' }, 'chat-b': { botId: 'nova', threadId: 'nova' },
    });
  } finally {
    await http.close();
    await r.close();
  }
});

test('a session id closed and opened again belongs to its new conversation: an approved step bound to the old instance sends nothing', async () => {
  const r = await rig();
  try {
    const other = newThread(r.store);
    const first = r.ask('Ouvre la page');
    assert.equal((await r.call(first.turn, 'browser_session_open', { url: 'https://example.com/', sessionId: 'shared' })).success, true);
    const click = r.bridge.tools.find(tool => tool.spec.name === 'browser_session_click')!;
    const scope = { spaceId: r.store.spaceId, botId: first.claim.botId, threadId: first.claim.chatThreadId, workId: first.claim.workId, attemptId: first.claim.attemptId };
    const preparing = click.prepare({ sessionId: 'shared', intent: 'tester le geste', selector: '#payer' }, scope, undefined, read => read(), new Set());
    await until(() => r.registry.info('shared')?.approval !== null);
    assert.ok(r.registry.decideApproval('shared', r.registry.info('shared')!.approval!.id, true).ok);
    const prepared = await preparing;
    assert.ok(prepared.ok, 'the person approved');

    assert.ok((await r.registry.close('shared')).ok);
    const second = r.ask('Ouvre la même', PC, other);
    assert.equal((await r.call(second.turn, 'browser_session_open', { url: 'https://example.com/', sessionId: 'shared' })).success, true, 'the id is free again');
    const late = await prepared.run(undefined, () => true);
    assert.equal(late.reply.success, false, 'the approved step never reaches the new instance');
    assert.deepEqual(r.fake.calls.filter(call => call.startsWith('click')), []);

    const again = r.ask('Relis la page');
    assert.equal((await r.call(again.turn, 'browser_session_snapshot', { sessionId: 'shared' })).success, false, 'the first conversation lost the id with its session');

    // The same conversation opens the id again: the approval was given for the page the person saw, not for this one.
    const own = { ...scope, workId: again.claim.workId, attemptId: again.claim.attemptId };
    assert.ok((await r.registry.open('mine', 'https://example.com/', own)).ok);
    const asking = click.prepare({ sessionId: 'mine', intent: 'tester le geste', x: 1, y: 2 }, own, undefined, read => read(), new Set());
    await until(() => r.registry.info('mine')?.approval !== null);
    assert.ok(r.registry.decideApproval('mine', r.registry.info('mine')!.approval!.id, true).ok);
    const approved = await asking;
    assert.ok(approved.ok);
    assert.ok((await r.registry.close('mine')).ok);
    assert.ok((await r.registry.open('mine', 'https://example.com/', own)).ok);
    assert.equal((await approved.run(undefined, () => true)).reply.success, false, 'an approved step stays bound to the instance it was shown on');
    assert.deepEqual(r.fake.calls.filter(call => call.startsWith('click')), []);
  } finally {
    await r.close();
  }
});

test('removing the browser while a step waits for the PC cancels it: a late approval sends nothing, and a closed registry refuses at once', async () => {
  const r = await rig();
  try {
    const turn = r.ask('Clique').turn;
    assert.equal((await r.call(turn, 'browser_session_open', { url: 'https://example.com/', sessionId: 'chat-a' })).success, true);
    const clicking = r.call(turn, 'browser_session_click', { sessionId: 'chat-a', intent: 'payer la commande de test', selector: '#payer' });
    await until(() => r.registry.info('chat-a')?.approval !== null);
    r.actions.setSessionTools(null);
    assert.ok(r.registry.decideApproval('chat-a', r.registry.info('chat-a')!.approval!.id, true).ok);
    const replaced = await clicking;
    assert.equal(replaced.success, false, replaced.text);
    assert.match(replaced.text, /désactivé ou modifié/);

    r.actions.setSessionTools(r.bridge.tools);
    const next = r.ask('Clique encore').turn;
    const waiting = r.call(next, 'browser_session_click', { sessionId: 'chat-a', intent: 'payer la commande de test', selector: '#payer' });
    await until(() => r.registry.info('chat-a')?.approval !== null);
    // What `integrations-runtime.ts` does when the Podman image is removed or replaced.
    r.actions.setSessionTools(null);
    await r.registry.closeAll();
    assert.equal((await waiting).success, false);
    assert.deepEqual(r.fake.calls.filter(call => call.startsWith('click')), [], 'no click reached the page');
  } finally {
    await r.close();
  }
});

test('a v28 database gains an unknown route on every request and work: those requests are never offered a session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-bss-v29-'));
  const path = join(dir, 'mino.sqlite');
  let store = openStore({ path, mascots });
  assert.equal(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Avant', attachments: [] }, PC).ok, true);
  store.close();
  const old = new DatabaseSync(path);
  old.exec(`${UNDO_V29} PRAGMA user_version = 28;`);
  old.close();

  store = openStore({ path, mascots, readTools: () => NAMES });
  try {
    const claim = store.claimNextJob();
    assert.deepEqual(claim?.readTools, [], 'a request from before the migration has no known route');
    assert.equal(claim && store.browserTurn(claim), false);
  } finally {
    store.close();
  }
  const raw = new DatabaseSync(path);
  try {
    assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, 36);
    assert.deepEqual(raw.prepare('SELECT entry FROM origins').all().map(row => row.entry), [null]);
    assert.deepEqual(raw.prepare('SELECT entry FROM works').all().map(row => row.entry), [null]);
    assert.throws(() => raw.exec(`UPDATE origins SET entry = 'pc'`), /origins are immutable/);
  } finally {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function serve(r: Rig) {
  let origin = '';
  const handle = createBrowserSessionHttpHandler({
    registry: r.registry, checkLocalGet: () => {}, checkLocalPost: req => { if (req.headers.origin !== origin) throw new Error('Origine refusée.'); },
    conversation: (botId, threadId) => r.store.view().bots.find(bot => bot.id === botId)?.threads.some(thread => thread.id === threadId) ? { spaceId: r.store.spaceId, botId, threadId } : null,
  });
  const server: Server = createServer((req, res) => {
    handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1')).then(handled => { if (!handled) res.writeHead(404).end(); }, () => res.writeHead(500).end());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, payload?: unknown) => {
    const res = await fetch(`${origin}/api/browser-sessions${path}`, {
      method, headers: { origin, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    return { status: res.status, reply: await res.json() as BrowserSessionReply };
  };
  return { call, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
