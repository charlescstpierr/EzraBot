import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AgentEngine } from '../src/agent-engine.js';
import { createAgentRoutes } from '../src/agent-http.js';
import { AgentCommandSchema } from '../src/agent-protocol.js';
import type { AgentWorker } from '../src/agent-worker.js';
import { BROWSER_ACT, BROWSER_READ, DEFAULT_POLICY, withDesktopCapability, withReadCapabilities } from '../src/admission.js';
import type { BrowserSessionRegistry, SessionInfo } from '../src/browser-session.js';
import { createDesktopPilotGateway, PILOT_MESSAGES } from '../src/desktop-pilot.js';
import { createDeviceHandler } from '../src/device-http.js';
import { EventCommandSchema } from '../src/events.js';
import { MemoryCommandSchema } from '../src/memory-protocol.js';
import { DECISION_COMMANDS, DECISION_ROUTES, OPEN_COMMANDS, OPEN_ROUTES, decisionRoute } from '../src/pc-decisions.js';
import { CommandSchema } from '../src/protocol.js';
import { ToolCommandSchema } from '../src/tools-protocol.js';
import { openDevices } from '../src/devices.js';
import type { Missions } from '../src/missions.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import type { IntegrationsDesk } from '../src/integrations-config-protocol.js';
import { createLiveHub } from '../src/live.js';
import { openStore, type Store } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { pcSession } from './fixtures/pc-session.js';
import { mkdtempSync } from './fixtures/temp.js';
import { PC_ROUTES } from './public-routes.js';

// #443: a click of the desktop pilot must never count as the person's decision on the PC.
const BUSY = 'Le Bot agit sur le bureau. Arrêtez-le, puis décidez.';
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CSRF = 'd'.repeat(64);
const STATUS = { state: 'unavailable', message: 'Moteur absent.' } as const;
const ENGINE = {
  status: () => STATUS, catalog: async () => STATUS, close: async () => {}, onUsage: () => () => {},
  run: async () => ({ kind: 'failed', code: 'engine_unavailable', message: 'Moteur absent.' }),
} as unknown as Engine;
const SESSION = 's1';

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  await new Promise<void>(r => probe.close(() => r()));
  return typeof address === 'object' && address ? address.port : 0;
}

async function listen(server: Server, port = 0): Promise<string> {
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** An open publication proposal of a fictional document. */
function openProposal(store: Store) {
  const sent = store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Rédige la note fictive.', attachments: [] }, { activeWorkIds: [], entry: 'pc' });
  assert(sent.ok && sent.result.kind === 'message');
  const { workId } = sent.result;
  const claim = store.claimNextJob();
  assert(claim);
  const done: EngineOutcome = {
    kind: 'succeeded', reply: { reply: 'Voici la note.', deliverable: { title: 'Note fictive', body: 'Texte fictif.' } },
    used: { model: 'gpt-test', effort: 'low', speed: 'standard' }, threadId: 't', turnId: 'u',
  };
  store.finishJob(claim, done);
  const versionId = store.view().works.find(work => work.id === workId)?.versions.at(-1)?.id ?? '';
  const proposal = store.dispatch({ type: 'publication.propose', requestId: randomUUID(), workId, versionId, destination: 'carnet' });
  assert(proposal.ok && proposal.result.kind === 'proposal');
  return { proposalId: proposal.result.proposalId, versionId, payloadSha256: proposal.result.payloadSha256 };
}

/** A « Navigateur des Bots » gesture of a fictional work whose end is unknown: it locks the work until the PC unblocks it. */
function unknownReceipt(store: Store): string {
  const sent = store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Clique sur le bouton fictif.', attachments: [] }, { activeWorkIds: [], entry: 'pc' });
  assert(sent.ok);
  const claim = store.claimNextJob();
  assert(claim);
  const reserve = (capability: string) => store.admission.reserve({
    capability, source: { kind: 'human', id: claim.workId }, target: { kind: 'service', id: `browser_${randomUUID()}`, revision: 'test-1' },
  });
  const read = reserve(BROWSER_READ);
  const reserved = reserve(BROWSER_ACT);
  assert(read.ok && reserved.ok);
  const departure = store.gestures.depart({
    surface: 'browser', readId: read.reservationId, reservationId: reserved.reservationId, approvalId: 'approval-1', botId: claim.botId, threadId: claim.chatThreadId,
    workId: claim.workId, attemptId: claim.attemptId, sessionId: SESSION, instance: 'instance-1', action: 'click',
  });
  assert(departure.ok);
  store.gestures.end(departure.receiptId, 'unknown', 'cut');
  return departure.receiptId;
}

/** One session that the unblock route finds, and whose control nobody holds. Nothing else of the registry is used. */
function oneSession(): BrowserSessionRegistry {
  const info: SessionInfo = {
    sessionId: SESSION, instance: 'instance-1', generation: 0, containerName: 'test', mode: 'observing', url: 'https://example.test/', viewers: [],
    inFlightActions: 0, lastActivityAt: 0, frameSeq: 0, approval: null, origin: null, owner: null,
  };
  return {
    info: (id: string) => (id === SESSION ? info : null), touch: () => {},
    releaseTakeover: async () => ({ ok: false, code: 'stale_lease', message: 'Ce bail de contrôle n’est plus valide.' }),
  } as unknown as BrowserSessionRegistry;
}

/** Missions whose registry records each command it applies. */
function missionRoutes(applied: string[]) {
  const missions = {
    rev: 1, onChange: () => () => {}, view: () => ({ rev: 1, projects: [], missions: [], queue: [] }),
    dispatch: (command: { type: string }) => { applied.push(command.type); return { ok: true, id: 'p1', replayed: false }; },
  } as unknown as Missions;
  return createAgentRoutes({
    missions, worker: { sync: () => {} } as unknown as AgentWorker,
    engine: { status: () => ({ state: 'ready' }), catalog: async () => ({ ok: true, models: [] }) } as unknown as AgentEngine,
  });
}

/** A budget page that records each change it applies. */
function budgetDesk(saved: unknown[]): IntegrationsDesk {
  return { save: async (body: unknown) => { saved.push(body); return { status: 200, body: { ok: false, message: 'enregistré (test)' } }; } } as unknown as IntegrationsDesk;
}

/**
 * The PC server beside the desktop app, with the real pilot gateway on a double of the private channel, and the phone's server
 * on the same data with one approved device. The fake desktop app says nothing until the test makes it speak.
 */
async function start(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mino-pc-decisions-'));
  const store = openStore({
    path: join(dir, 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')),
    policy: withReadCapabilities(withDesktopCapability(DEFAULT_POLICY), { webSearch: false, browser: true }),
  });
  const worker = createWorker({ store, engines: { chat: ENGINE, doc: ENGINE } });
  const live = createLiveHub({ rev: store.rev });
  let listener: ((raw: unknown) => void) | null = null;
  const desktopPilot = createDesktopPilotGateway({ turnOpen: () => true, store, channel: { send: () => {}, on: l => { listener = l; }, off: () => { listener = null; } } });
  const saved: unknown[] = [];
  const applied: string[] = [];
  const port = await freePort();
  const { sessions, cookie } = pcSession(port);
  const pc = createHttpServer({
    store, worker, engine: ENGINE, port, root, csrfToken: CSRF, live, sessions, longPollMs: 10,
    browserSessions: oneSession(), integrationsConfig: budgetDesk(saved), agents: missionRoutes(applied), desktopPilot,
  });
  const base = await listen(pc, port);
  const phoneServer = createServer();
  const phoneBase = await listen(phoneServer);
  const devices = openDevices({ path: join(dir, 'devices.sqlite'), spaceId: store.spaceId, publicUrl: phoneBase.replace('http:', 'https:') });
  phoneServer.on('request', createDeviceHandler({ store, worker, engine: ENGINE, devices, publicUrl: phoneBase.replace('http:', 'https:'), longPollMs: 10 }));
  const grant = devices.createGrant();
  const device = { deviceId: randomUUID(), deviceName: 'Téléphone fictif', deviceToken: randomBytes(32).toString('hex') };
  devices.approve(grant.pairingId, device.deviceId, devices.claim({ pairingId: grant.pairingId, secret: grant.secret, ...device }).confirmCode);
  t.after(async () => {
    live.close();
    for (const server of [pc, phoneServer]) {
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
    }
    await worker.close();
    devices.close();
    store.close();
  });
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { cookie, origin: base, 'x-mino-csrf': CSRF, 'content-type': 'application/json', host: new URL(base).host },
    });
    return { status: response.status, body: await response.json() as { ok: boolean; message?: string; error?: string; code?: string } };
  };
  const phone = async (body: unknown) => {
    const response = await fetch(`${phoneBase}/m/commands`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { authorization: `Bearer ${device.deviceToken}`, 'x-mino-space': store.spaceId, 'content-type': 'application/json', host: new URL(phoneBase).host },
    });
    return { status: response.status, body: await response.json() as { ok: boolean } };
  };
  const say = (kind: string, instance: string | null = null) => listener?.({ type: PILOT_MESSAGES.state, kind, instance });
  const dispatch = (command: Record<string, unknown>) => store.dispatch({ requestId: randomUUID(), ...command } as Parameters<Store['dispatch']>[0], { activeWorkIds: [], entry: 'pc' });
  return { store, post, phone, say, saved, applied, desktopPilot, dispatch };
}

const approve = (p: ReturnType<typeof openProposal>) => ({
  type: 'publication.approve', requestId: randomUUID(), proposalId: p.proposalId, action: 'publish', destination: 'carnet', versionId: p.versionId,
  payloadSha256: p.payloadSha256,
});
const BUDGET = { section: 'budget', budget: 'desktop', callsPerDay: 5 };
const proposalState = (store: Store, id: string) => store.view().works.flatMap(work => work.proposals).find(p => p.id === id)?.state;

/**
 * Refused with the reason, in the shape the PC page reads on that route: `error` and the code `pilot_busy` for « Navigateur des
 * Bots », `message` elsewhere.
 */
function assertHeld(reply: { status: number; body: { ok: boolean; message?: string; error?: string; code?: string } }, what: string): void {
  assert.equal(reply.status, 409, what);
  assert.equal(reply.body.ok, false, what);
  assert.equal(reply.body.error ?? reply.body.message, BUSY, what);
  if (reply.body.error !== undefined) assert.equal(reply.body.code, 'pilot_busy', `${what}: the panel reads what happened in the code`);
}

test('while the pilot acts, an approval, an unblock and a budget change from the PC are refused; once it is idle they work, and nothing replays', async t => {
  const s = await start(t);
  const proposal = openProposal(s.store);
  const receiptId = unknownReceipt(s.store);
  s.say('acting', 'consentement-1');

  assertHeld(await s.post('/api/commands', approve(proposal)), 'approval');
  const unblock = await s.post(`/api/browser-sessions/${SESSION}/unlock`, { receiptId });
  assertHeld(unblock, 'unblock');
  assert.equal(unblock.body.error, BUSY, 'the « Navigateur des Bots » panel reads `error`');
  assertHeld(await s.post('/api/integrations/config', BUDGET), 'budget');
  assert.equal(proposalState(s.store, proposal.proposalId), 'open');
  assert.equal(s.store.gestures.latest('browser', SESSION, 'instance-1')?.locked, true);
  assert.deepEqual(s.saved, []);

  s.say('stopping');
  assertHeld(await s.post('/api/commands', approve(proposal)), 'a stop not finished: the helper may still send input');
  s.say('idle');
  assert.equal(proposalState(s.store, proposal.proposalId), 'open', 'nothing replays by itself');
  assert.deepEqual(s.saved, []);

  assert.equal((await s.post('/api/commands', approve(proposal))).status, 200);
  assert.equal(proposalState(s.store, proposal.proposalId), 'approved');
  assert.equal((await s.post(`/api/browser-sessions/${SESSION}/unlock`, { receiptId })).status, 200);
  assert.equal(s.store.gestures.latest('browser', SESSION, 'instance-1')?.locked, false);
  await s.post('/api/integrations/config', BUDGET);
  assert.deepEqual(s.saved, [BUDGET], 'the budget changed once, at the second request');
});

test('while GNOME waits for the person’s consent, the PC’s decisions are refused too', async t => {
  const s = await start(t);
  const proposal = openProposal(s.store);
  s.say('consenting');
  assertHeld(await s.post('/api/commands', approve(proposal)), 'approval');
  assertHeld(await s.post('/api/integrations/config', BUDGET), 'budget');
  s.say('idle');
  assert.equal((await s.post('/api/commands', approve(proposal))).status, 200);
});

test('a message typed on the PC, a retry and a new thread still go during a session: only decisions wait', async t => {
  const s = await start(t);
  s.say('acting', 'consentement-1');
  assertHeld(await s.post('/api/integrations/config', BUDGET), 'in the same session, a decision waits');
  const sent = await s.post('/api/commands', { type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Bonjour fictif.', attachments: [] });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const workId = s.store.view().works.at(-1)?.id ?? '';
  const retried = await s.post('/api/commands', { type: 'work.retry', requestId: randomUUID(), workId });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  const thread = await s.post('/api/commands', { type: 'thread.create', requestId: randomUUID(), botId: 'nova', title: 'Fil fictif' });
  assert.equal(thread.status, 200, JSON.stringify(thread.body));
});

test('the phone is not touched: it approves during a session, since the pilot cannot reach its screen', async t => {
  const s = await start(t);
  const proposal = openProposal(s.store);
  s.say('acting', 'consentement-1');
  assertHeld(await s.post('/api/commands', approve(proposal)), 'the PC waits');
  const reply = await s.phone(approve(proposal));
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(proposalState(s.store, proposal.proposalId), 'approved');
});

test('fail closed: before the desktop app says, and after its link is lost with a session open, the PC’s decisions wait', async t => {
  const s = await start(t);
  const proposal = openProposal(s.store);
  assertHeld(await s.post('/api/commands', approve(proposal)), 'the desktop app has not said yet');
  s.say('acting', 'consentement-1');
  s.desktopPilot.close();
  s.say('idle');
  assertHeld(await s.post('/api/commands', approve(proposal)), 'a lost link: nothing tells this server the session ended');
  assert.equal(proposalState(s.store, proposal.proposalId), 'open');
});

test('a link lost while the pilot was idle leaves the PC’s decisions open: no session can start that this server drives', async t => {
  const s = await start(t);
  const proposal = openProposal(s.store);
  s.say('acting', 'consentement-1');
  assertHeld(await s.post('/api/commands', approve(proposal)), 'a session is open');
  s.say('idle');
  s.desktopPilot.close();
  assert.equal((await s.post('/api/commands', approve(proposal))).status, 200);
});

/** A routine fictive whose end date stays within the year the server accepts. */
const IN_A_MONTH = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const ROUTINE = { text: 'Routine fictive.', time: '08:00', weekdays: [1], zone: 'America/Toronto', endsOn: IN_A_MONTH, cap: 2 };

/** One request per seam of the PC server: each is a decision, so each waits during a session. */
const SEAMS: [string, Record<string, unknown>][] = [
  ['/api/tools/commands', { type: 'tools.approve', requestId: 'requete-1', proposalId: 'p1', fingerprint: 'a'.repeat(64) }],
  ['/api/tools/commands', { type: 'tools.grant', requestId: 'requete-1', botId: 'nova', accountId: 'compte-1', toolkit: 'gmail', toolSlugs: ['GMAIL_LIRE'] }],
  ['/api/tools/rules', { toolkit: 'gmail' }],
  ['/api/commands', { type: 'routine.update', requestId: 'requete-1', routineId: 'r1', expectedRevision: 1, ...ROUTINE }],
  ['/api/commands', { type: 'bot.configure', requestId: 'requete-1', botId: 'nova', model: null, effort: null, speed: 'standard', engine: 'claude' }],
  ['/api/commands', { type: 'bot.update', requestId: 'requete-1', botId: 'nova', instructions: 'Consignes fictives.' }],
  ['/api/commands', { type: 'task.continue', requestId: 'requete-1', taskId: 't1' }],
  ['/api/profile/photo', {}],
  ['/api/agents/commands', { type: 'mission.create', requestId: 'requete-1', projectId: 'p1', goal: 'But fictif.', model: null, effort: null }],
  ['/api/agents/commands', { type: 'mission.inspect', requestId: 'requete-3', missionId: 'm1', unknownId: 'a1' }],
  ['/api/agents/commands', { type: 'mission.authorize', requestId: 'requete-2', missionId: 'm1', inspectionId: 'a1' }],
  ['/api/agents/commands', { type: 'project.add', requestId: 'requete-1', path: '/srv/fictif' }],
  ['/api/memory/commands', { type: 'memory.enable', requestId: 'requete-1', botId: 'nova', label: 'Nova', acknowledged: true }],
  ['/api/skills/approve', { slug: 'fictif' }],
  ['/api/devices/approve', {}],
  ['/api/channels/telegram/start', {}],
  ['/api/channels/telegram/personal', { accountRef: 'test', senderIds: ['424242'] }],
  ['/api/channels/slack/personal', { accountRef: 'test', senderIds: ['U100'] }],
  ['/api/providers/config', {}],
  ['/api/integrations/config/remove', { section: 'budget', budget: 'desktop' }],
  ['/api/desktop/settings', { autostart: true }],
  ['/api/desktop/gestures/unlock', { receiptId: 'r1' }],
  ['/api/browser-sessions/s1/approval', { approvalId: 'a1', approve: true }],
  ['/api/browser-sessions/s1/takeover', {}],
  ['/api/browser-sessions/s1/input', { kind: 'mouse', type: 'click', x: 1, y: 1, leaseId: 'bail-fictif', generation: 0 }],
  ['/api/commands', { type: 'bot.select', requestId: 'requete-1', botId: 'nova' }],
  ['/api/events/commands', {}],
];

test('each seam of the PC server refuses its decisions during a session, and lets a stop of a mission through', async t => {
  const s = await start(t);
  s.say('acting', 'consentement-1');
  const loose: string[] = [];
  for (const [path, body] of SEAMS) {
    const what = `${path} ${String(body.type ?? '')}`.trim();
    try {
      assertHeld(await s.post(path, body), what);
    } catch {
      loose.push(what);
    }
  }
  assert.deepEqual(loose, [], 'every seam waits during a session');
  assert.deepEqual(s.applied, []);
  const stop = await s.post('/api/agents/commands', { type: 'mission.stop', requestId: 'requete-1', missionId: 'm1' });
  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  assert.deepEqual(s.applied, ['mission.stop']);
  assert.notEqual((await s.post('/api/channels/telegram/stop', {})).body.message, BUSY, 'a channel stop is not a decision');
  s.say('idle');
  const create = SEAMS.find(([, body]) => body.type === 'mission.create')![1];
  assert.equal((await s.post('/api/agents/commands', create)).status, 200);
  assert.deepEqual(s.applied, ['mission.stop', 'mission.create']);
});

test('an active routine keeps its cap during a session: its update waits, then goes once the pilot is idle', async t => {
  const s = await start(t);
  s.say('idle');
  const created = s.dispatch({ type: 'routine.create', botId: 'nova', ...ROUTINE });
  assert(created.ok && created.result.kind === 'routine', JSON.stringify(created));
  const { routineId } = created.result;
  const routine = () => s.store.view().routines.find(r => r.id === routineId)!;
  assert.equal(s.dispatch({ type: 'routine.activate', routineId, expectedRevision: routine().revision }).ok, true);
  s.say('acting', 'consentement-1');
  const widen = { type: 'routine.update', requestId: randomUUID(), routineId, expectedRevision: routine().revision, ...ROUTINE, cap: 50 };
  assertHeld(await s.post('/api/commands', widen), 'a wider cap on an active routine');
  assert.deepEqual([routine().state, routine().cap], ['active', 2]);
  s.say('idle');
  assert.equal((await s.post('/api/commands', { ...widen, requestId: randomUUID() })).status, 200);
  assert.deepEqual([routine().state, routine().cap], ['active', 50]);
});

test('giving a browser session back to the Bot stays open: closing the panel’s stream gives it back too', async t => {
  const s = await start(t);
  s.say('acting', 'consentement-1');
  const release = await s.post(`/api/browser-sessions/${SESSION}/release`, { leaseId: 'bail-fictif' });
  assert.equal(release.body.code, 'stale_lease', JSON.stringify(release.body));
});

test('a route in neither list is a decision: a new route waits during a session until someone opens it', () => {
  assert.equal(decisionRoute('POST', '/api/route-nouvelle'), true);
  assert.equal(decisionRoute('DELETE', '/api/route-nouvelle'), true);
  assert.equal(decisionRoute('GET', '/api/route-nouvelle'), false, 'a read is never a decision');
  assert.equal(decisionRoute('POST', '/api/commands'), false, 'a command route judges each command by its type');
});

/** Every command type the PC's command routes parse. */
const PC_COMMAND_TYPES = [CommandSchema, AgentCommandSchema, ToolCommandSchema, MemoryCommandSchema, EventCommandSchema]
  .flatMap(schema => schema.options.map(option => option.shape.type.value as string));

test('each command type of the PC is either a decision or open, never both, never neither', () => {
  const unsorted = PC_COMMAND_TYPES.filter(type => DECISION_COMMANDS.has(type) === OPEN_COMMANDS.has(type));
  assert.deepEqual(unsorted, [], 'put each new command type in one list of server/src/pc-decisions.ts');
  const known = new Set(PC_COMMAND_TYPES);
  assert.deepEqual([...DECISION_COMMANDS, ...OPEN_COMMANDS].filter(type => !known.has(type)), [], 'no list keeps a type that no route parses');
});

/** A path of `PC_ROUTES` as a request names it: samples filled in, query left out. */
const concrete = (route: string) => route.replace(/\?.*$/, '').replace(/:[a-z0-9-]+/g, 'x1');

test('each route of the PC is either a decision or open, never both, never neither', () => {
  const routes = PC_ROUTES.filter(route => route !== '/api/browser-sessionsx').map(concrete);
  const unsorted = routes.filter(path => DECISION_ROUTES.some(r => r.test(path)) === OPEN_ROUTES.some(r => r.test(path)));
  assert.deepEqual(unsorted, [], 'put each new route in one list of server/src/pc-decisions.ts');
  assert.equal(OPEN_ROUTES.some(r => r.test('/api/browser-sessionsx')), false, 'a path that only starts like a route is none');
});
