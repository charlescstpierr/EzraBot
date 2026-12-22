import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { composeContext, MINO_OUTPUT_SCHEMA, OUTPUT_SCHEMA, type ContextSource } from '../src/context.js';
import { loadMascots, parseEngineReply, type EngineOutcome } from '../src/domain.js';
import { buildMissionChatContext } from '../src/mission-context.js';
import { openMissions } from '../src/missions.js';
import { openStore, type Store } from '../src/store.js';
import { admissionIn } from './fixtures/admission.js';

const source = (extra: Partial<ContextSource>): ContextSource => ({ bot: { name: 'Mino', title: '', instructions: '', replyStyle: 'normal', contextSize: 'standard' }, memories: [], exchanges: [], request: { text: 'Où en est ma mission ?', attachments: [] }, ...extra });

test('mission facts are private to Mino’s own chat, hashed and bounded, and not instructions or actions', () => {
  const facts = { state: 'available' as const, observedAt: '2026-11-07T00:00:00Z', projects: [], projectsOmitted: 0, omitted: 0, missions: [] };
  const first = composeContext(source({ orchestrator: true, missions: facts }));
  assert.match(first.turn.input, /Registre des missions sur le PC/);
  assert.match(first.turn.baseInstructions, /aucun outil d’action/);
  assert.match(first.turn.baseInstructions, /ne prétends jamais avoir arrêté/);
  assert.notEqual(first.sha256, composeContext(source({ orchestrator: true, missions: { state: 'unavailable' } })).sha256);
  assert.doesNotMatch(composeContext(source({ missions: facts })).turn.input, /Registre des missions/);
});

test('Mino receives current registry facts at claim, before the persisted context hash is made; Nova does not', () => {
  const base = mkdtempSync(join(tmpdir(), 'mino-chat-facts-'));
  const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
  let unavailable = false, reads = 0;
  const store = openStore({ path: join(base, 'chat.sqlite'), mascots, missionContext: () => { reads++; return unavailable ? { state: 'unavailable' } : { state: 'available', observedAt: '2026-11-07T00:00:00Z', projects: [], projectsOmitted: 0, omitted: 0, missions: [] }; } });
  let closed = false;
  try {
    assert.ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'mino', text: 'Un statut ?', attachments: [] }).ok);
    unavailable = true;
    const claim = store.claimNextJob(); assert.ok(claim);
    assert.match(claim.turn.input, /"state":"unavailable"/);
    assert.equal(reads, 1);
    const view = store.view().works.find(w => w.id === claim.workId);
    assert.ok(view?.attempt?.plan, 'the recorded attempt carries the composed context plan');
    assert.equal(view?.attempt?.plan?.policyVersion, 17);
    const bot = store.view().bots.find(b => b.id === 'mino'); assert.ok(bot);
    const expected = composeContext({ bot, memories: [], exchanges: [], request: { text: 'Un statut ?', attachments: [] }, orchestrator: true, missions: { state: 'unavailable' } });
    assert.deepEqual(claim.turn, expected.turn);
    store.finishJob(claim, { kind: 'failed', code: 'engine_exited', message: 'fixture' });
    assert.ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Bonjour', attachments: [] }).ok);
    const other = store.claimNextJob(); assert.ok(other);
    assert.doesNotMatch(other.turn.input, /Registre des missions/);
    assert.equal(reads, 1);
    store.close(); closed = true;
    const db = new DatabaseSync(join(base, 'chat.sqlite'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT context_sha256 FROM attempts WHERE id=?').get(claim.attemptId)?.context_sha256, expected.sha256); }
    finally { db.close(); }
  } finally { if (!closed) store.close(); rmSync(base, { recursive: true, force: true }); }
});

test('registry projection and origin binding survive reopen; identical confirmations share a mission while changed goals do not', () => {
  const base = mkdtempSync(join(tmpdir(), 'mino-chat-registry-'));
  const project = join(base, 'project'), data = join(base, 'data');
  mkdirSync(project); mkdirSync(data);
  const options = { path: join(data, 'missions.sqlite'), minoRoot: join(base, 'app'), dataDir: data, admission: admissionIn(data) };
  let missions = openMissions(options);
  const deps = { bot: () => null, origin: () => ({ text: 'Demande exacte' }) };
  const send = (command: Record<string, unknown>) => missions.dispatch({ requestId: randomUUID(), ...command }, deps);
  try {
    const p = send({ type: 'project.add', path: project, name: 'Produit' }); assert.ok(p.ok);
    const empty = buildMissionChatContext(missions);
    assert.equal(empty.state, 'available');
    if (empty.state === 'available') assert.deepEqual(empty.projects, [{ id: p.id, name: 'Produit' }], 'Mino knows the allowed project even before its first mission');
    const command = { type: 'mission.create', projectId: p.id, goal: 'Ajoute la fonction.', model: null, effort: null, origin: { messageId: 'msg_proposal_001' } };
    const one = send(command), two = send(command); assert.ok(one.ok && two.ok);
    assert.equal(one.id, two.id);
    assert.equal(missions.view().queue.length, 1, 'two independent request identities do not reserve two executions');
    missions.close(); missions = openMissions(options);
    assert.equal(missions.view().missions[0]?.originMessageId, 'msg_proposal_001');
    const again = send(command); assert.ok(again.ok); assert.equal(again.id, one.id);
    const changed = send({ ...command, goal: 'Une autre amélioration.' }); assert.ok(changed.ok); assert.notEqual(changed.id, one.id);
    for (let i = 0; i < 4; i++) assert.ok(send({ ...command, goal: 'Autre ' + i, origin: undefined }).ok);
    const facts = buildMissionChatContext(missions);
    assert.equal(facts.state, 'available');
    if (facts.state === 'available') { assert.equal(facts.missions.length, 3); assert.equal(facts.omitted, 3); }
    assert.ok(JSON.stringify(facts).length < 8_000);
    assert.equal(JSON.stringify(facts).includes(project), false, 'raw project paths are not added to the conversation');
    assert.deepEqual(buildMissionChatContext({ view: () => { throw new Error('db failed'); }, detail: () => null }), { state: 'unavailable' });
  } finally { missions.close(); rmSync(base, { recursive: true, force: true }); }
});

for (const observed of [true, false]) test(`after a resume stopped before it left, Mino’s chat reads the attempt whose result is unknown${observed ? '' : ', even with nothing observed'}`, () => {
  const base = mkdtempSync(join(tmpdir(), 'mino-chat-unknown-'));
  const project = join(base, 'project'), data = join(base, 'data');
  mkdirSync(project); mkdirSync(data);
  const missions = openMissions({ path: join(data, 'missions.sqlite'), minoRoot: join(base, 'app'), dataDir: data, admission: admissionIn(data) });
  const send = (command: Record<string, unknown>) => missions.dispatch({ requestId: randomUUID(), ...command });
  try {
    const p = send({ type: 'project.add', path: project, name: 'Produit' }); assert.ok(p.ok);
    const m = send({ type: 'mission.create', projectId: p.id, goal: 'Ajoute la fonction.', model: null, effort: null }); assert.ok(m.ok);
    const first = missions.claimNext(); assert.ok(first);
    assert.ok(missions.depart(first).ok);
    missions.bindTurn(first, 'turn-1');
    assert.equal(missions.finish(first, { kind: 'interrupted', message: 'MARQUEUR_ESSAI_INCONNU' }), 'interrupted');
    if (observed) missions.setObserved(first.attemptId, { git: true, head: null, status: ['?? effet.txt'], diffStat: '', at: '2026-12-21T00:00:00Z', error: null, changedDuringAttempt: [] });
    assert.ok(send({ type: 'mission.resume', missionId: m.id }).ok);
    assert.ok(send({ type: 'mission.stop', missionId: m.id }).ok);
    const facts = buildMissionChatContext(missions);
    assert.equal(facts.state, 'available');
    const mission = facts.state === 'available' ? facts.missions[0] : undefined;
    assert.equal(mission?.status, 'interrupted');
    assert.deepEqual([mission?.lastAttempt?.state, mission?.lastAttempt?.error], ['interrupted', 'MARQUEUR_ESSAI_INCONNU']);
    assert.equal(JSON.stringify(facts).includes(project), false, 'raw project paths are not added to the conversation');
  } finally { missions.close(); rmSync(base, { recursive: true, force: true }); }
});

// --- Mino’s handoff proposal: who may make one, and what it may become. ---

const REQUEST = 'Ajoute une fonction slugify avec tests,  puis documente-la dans le README.';
const proposal = { goal: 'Ajoute une fonction slugify avec tests, puis documente-la dans le README.', coordinated: true, why: 'Deux étapes séparables.' };
const reply = (handoff: typeof proposal | null): EngineOutcome => ({
  kind: 'succeeded', reply: { reply: 'Je peux confier ça.', deliverable: null, handoff },
  used: { model: 'gpt-test', effort: 'low', speed: 'standard' }, threadId: 'thread-1', turnId: 'turn-1',
});
function ask(store: Store, botId: string, text = REQUEST) {
  const sent = store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text, attachments: [] });
  assert.ok(sent.ok);
  const claim = store.claimNextJob();
  assert.ok(claim);
  return claim;
}

test('only Mino’s own chat turn may propose a mission, other bots keep their schema, and a malformed proposal fails like any invalid reply', () => {
  const mino = composeContext(source({ orchestrator: true }));
  assert.equal(mino.turn.outputSchema, MINO_OUTPUT_SCHEMA);
  assert.match(mino.turn.baseInstructions, /`handoff` : null, sauf/);
  const nova = composeContext(source({}));
  assert.equal(nova.turn.outputSchema, OUTPUT_SCHEMA);
  assert.doesNotMatch(nova.turn.baseInstructions, /handoff/);
  assert.notEqual(mino.sha256, nova.sha256);

  assert.equal(parseEngineReply(JSON.stringify({ reply: 'x', deliverable: null, handoff: { goal: 'g', coordinated: 'oui', why: 'w' } })), null);
  assert.equal(parseEngineReply(JSON.stringify({ reply: 'x', deliverable: null, handoff: { goal: 'g', coordinated: true, why: 'w', projectId: 'p' } })), null);
  assert.deepEqual(parseEngineReply(JSON.stringify({ reply: 'x', deliverable: null }))?.handoff, undefined, 'an older reply shape stays valid');
});

test('Mino’s proposal is recorded on its reply, resolves to the person’s exact words, and creates nothing; one from another bot or a reply without one is no origin', () => {
  const store = openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-handoff-')), 'mino.sqlite'), mascots: loadMascots(new URL('../../assets/mascots.json', import.meta.url)) });
  const messageOf = (role: 'user' | 'assistant', workId: string) => store.view().messages.find(m => m.role === role && m.workId === workId);
  try {
    const claim = ask(store, 'mino');
    assert.equal(claim.turn.outputSchema, MINO_OUTPUT_SCHEMA);
    store.finishJob(claim, reply(proposal));
    const answer = messageOf('assistant', claim.workId);
    assert.deepEqual(answer?.handoff, proposal);
    assert.deepEqual(store.missionOrigin(answer?.id ?? ''), { text: REQUEST }, 'the exact request, byte for byte');
    assert.equal(store.missionOrigin(messageOf('user', claim.workId)?.id ?? ''), null, 'a person’s message is not a proposal');
    assert.equal(store.leadCandidate('nova')?.name, 'Nova');
    assert.equal(store.leadCandidate('inconnu'), null);

    const other = ask(store, 'nova');
    assert.equal(other.turn.outputSchema, OUTPUT_SCHEMA);
    store.finishJob(other, reply(proposal));
    const dropped = messageOf('assistant', other.workId);
    assert.equal(dropped?.handoff, null, 'a proposal from another bot is dropped');
    assert.equal(store.missionOrigin(dropped?.id ?? ''), null);

    const plain = ask(store, 'mino', 'Bonjour');
    store.finishJob(plain, reply(null));
    const hello = messageOf('assistant', plain.workId);
    assert.equal(hello?.handoff, null);
    assert.equal(store.missionOrigin(hello?.id ?? ''), null, 'a reply without proposal is not an origin');
  } finally { store.close(); }
});
