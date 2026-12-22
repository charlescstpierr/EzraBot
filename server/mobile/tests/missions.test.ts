import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RemoteError, scope, type Transport } from '../src/controller';
import { createMissionsClient, missionDrafts } from '../src/missions/client';
import { backTarget, budgetLine, coordinationActions, decisionOutcome, draftKey, group, latestReview, latestWork, leadSays, lines, minoCoordinationSays, minoSays, missingObservation, plain, unknownLeadTurn } from '../src/missions/present';
import * as protocol from '../src/generated/agent-protocol';
import type { AgentEventView, AttemptView, DecisionView, MissionDetail } from '../src/generated/agent-protocol';

const session = { kind: 'cookie' as const, url: 'https://pc.example:4319', spaceId: 'space', deviceId: '9d6ec9ba-f35f-4b3b-b9f1-a0ae9e517004' };
const storage = { readSecret: async () => JSON.stringify({ session, claim: null }) };

test('mission commands travel on the paired session with a fresh request id, and a refusal keeps the PC message', async () => {
  const calls: { path: string; body?: string }[] = [];
  const transport: Transport = async (s, path, body) => {
    assert.deepEqual(s, session);
    calls.push({ path, ...(body === undefined ? {} : { body }) });
    if (path === '/m/agents/commands' && body?.includes('mission.budget')) throw new RemoteError(409, 'budget', 'Le plafond de 10 tentatives par mission est atteint.');
    return { ok: true, id: 'msn_1' };
  };
  const client = createMissionsClient(storage, transport, () => 'req-fixed-0001');
  assert.deepEqual(await client.send({ type: 'mission.stop', missionId: 'msn_1' }), { ok: true, id: 'msn_1' });
  assert.equal(JSON.parse(calls[0]?.body ?? '{}').requestId, 'req-fixed-0001');
  assert.deepEqual(await client.send({ type: 'mission.budget', missionId: 'msn_1' }), { ok: false, message: 'Le plafond de 10 tentatives par mission est atteint.' });
  await client.view(7);
  assert.equal(calls.at(-1)?.path, '/m/agents/view?after=7');
});

test('a lost reply is not reported as a refusal or a success', async () => {
  const client = createMissionsClient(storage, async () => { throw new TypeError('Failed to fetch'); }, () => 'req-fixed-0002');
  const result = await client.send({ type: 'mission.resume', missionId: 'msn_1' });
  assert.equal(result.ok, false);
  assert.match(result.ok ? '' : result.message, /peut-être arrivée/);
});

const event = (seq: number, kind: AgentEventView['kind'], data: Record<string, unknown>, attemptId = 'att_1'): AgentEventView => ({ id: `e${seq}`, attemptId, seq, at: '2026-11-07T00:00:00Z', kind, data });

test('the executor thread shows commands, results and file changes, and a command never seen ending stays unfinished', () => {
  const events = [
    event(1, 'command_started', { itemId: 'c1', command: "/bin/bash -lc 'node --test'", cwd: '/p' }),
    event(2, 'command', { itemId: 'c1', command: "/bin/bash -lc 'node --test'", status: 'completed', exitCode: 0 }),
    event(3, 'file_change', { status: 'completed', changes: [{ path: '/home/x/site/src/sum.js', kind: 'update', diff: '' }] }),
    event(4, 'command_started', { itemId: 'c2', command: "/bin/bash -lc 'npm run build'", cwd: '/p' }),
    event(5, 'approval_declined', { method: 'item/commandExecution/requestApproval', command: 'curl x', reason: null }),
    event(6, 'agent_message', { text: 'Autre essai' }, 'att_2'),
  ];
  const shown = lines(events, 'att_1', true);
  assert.deepEqual(shown.map(l => [l.icon, l.text, l.detail]), [
    ['✓', 'node --test', undefined],
    ['✎', 'src/sum.js', undefined],
    ['?', 'npm run build', 'Commencée, fin non observée'],
    ['⊘', 'Autorisation refusée par Mino', 'curl x'],
  ]);
  assert.equal(lines(events, 'att_1', false).find(l => l.text === 'npm run build')?.detail, 'En cours');
});

const attempt = (over: Partial<AttemptView>): AttemptView => ({
  id: 'att_1', n: 1, kind: 'start', goalRev: 1, state: 'completed', sandbox: 'workspace-write', threadId: 't', turnId: 'u', model: 'm', effort: null, note: null,
  createdAt: '', startedAt: '', endedAt: '', errorCode: null, errorMessage: null, finalText: 'ok', usage: null, checkCommand: null, check: null, observed: null, input: null, trigger: null, inspects: null, proposal: null, ...over,
});
const mission = (over: Partial<MissionDetail>): MissionDetail => ({
  id: 'msn_1', projectId: 'prj', title: 'T', status: 'review', goalRev: 1, attemptsUsed: 1, maxAttempts: 3, threadId: 't', acceptedAttemptId: null, originMessageId: null, createdAt: '', updatedAt: '',
  goals: [], attempts: [attempt({})], events: [], eventsOmitted: 0, live: null, acceptBlocked: null,
  can: { stop: false, resume: false, continue: true, revise: true, review: true, accept: null, budget: true, authorize: null, inspect: null },
  mode: 'direct', parentId: null, lead: null, waiting: null, tree: null, authorizeBlocked: null, inspectWarning: null,
  children: [], decisions: [], origin: null, parent: null, tokens: { total: 0, unknownAttempts: 0 }, synthesis: null, ...over,
});

test('Mino only claims what was observed: a failing check, a replaced goal and an unknown result each say so', () => {
  assert.match(minoSays(mission({ attempts: [attempt({ check: { command: ['npm', 'test'], exitCode: 1, output: '', at: '', error: null } })] }), 'site'), /contrôle échoue/);
  assert.match(minoSays(mission({ status: 'outdated', goalRev: 2 }), 'site'), /version 1, pas à la version 2/);
  assert.match(minoSays(mission({ status: 'interrupted', attempts: [attempt({ state: 'interrupted' })] }), 'site'), /sans confirmation/);
  const order = group([
    { ...mission({ status: 'accepted' }), id: 'a' }, { ...mission({ status: 'running' }), id: 'b' }, { ...mission({ status: 'interrupted' }), id: 'c' },
  ]);
  assert.deepEqual(order.map(g => [g.title, g.items.map(i => i.id)]), [['À regarder', ['c']], ['En cours', ['b']], ['Terminées', ['a']]]);
});

test('executor reports read as plain text', () => {
  assert.equal(plain('- `sum.js` corrigé : **a + b**.\n## Tests\n- `node --test` réussit.'), '• sum.js corrigé : a + b.\nTests\n• node --test réussit.');
});

const nova = { botId: 'nova', name: 'Nova', shape: 'radish', color: '#ff2b76' };
const coordinated = (over: Partial<MissionDetail>): MissionDetail => mission({
  mode: 'coordinated', lead: nova, status: 'waiting', tree: { used: 5, max: 8 }, tokens: { total: 41200, unknownAttempts: 1 },
  can: { stop: true, resume: true, continue: true, revise: true, review: false, accept: null, budget: true, authorize: null, inspect: null }, ...over,
});

test('le refus du fil reste lisible à côté du constat inconnu, jusqu’au prochain essai', () => {
  const reason = 'Les fils enregistrés ne concordent pas. Aucun tour envoyé.';
  const previous = attempt({ state: 'interrupted', finalText: null, errorMessage: 'Tour non confirmé.' });
  const refused = attempt({ id: 'att_2', n: 2, kind: 'resume', state: 'failed', errorCode: 'thread_refused', errorMessage: reason, startedAt: null, turnId: null });
  const direct = mission({ status: 'interrupted', attempts: [previous, refused] });
  assert.equal(latestWork(direct)?.id, previous.id);
  assert.ok(minoSays(direct, 'site').includes(reason));
  const lead = coordinated({ attempts: [{ ...previous, kind: 'lead' }, { ...refused, kind: 'lead' }] });
  assert.ok(leadSays(lead).includes(reason));
  assert.ok(minoCoordinationSays(lead).includes(reason));
  lead.attempts.push(attempt({ kind: 'lead', state: 'completed', n: 3, id: 'att_3' }));
  assert.ok(!minoCoordinationSays(lead).includes(reason));
});

test('un refus de Codex complète le constat et le budget sans masquer un arrêt ou une nouvelle étape', () => {
  const previous = attempt({ state: 'interrupted', finalText: null });
  const reason = 'Codex a refusé de reprendre le fil.';
  const refused = attempt({ n: 2, kind: 'resume', state: 'failed', errorCode: 'thread_refused', errorMessage: reason, turnId: null });
  const direct = mission({ status: 'interrupted', attempts: [previous, refused] });
  assert.match(minoSays(direct, 'site'), /sans confirmation/);
  assert.ok(minoSays(direct, 'site').includes(reason));
  const waiting = 'Tour non confirmé. Budget commun atteint : 2 essais sur 2.';
  const lead = coordinated({ waiting, attempts: [{ ...previous, kind: 'lead' }, { ...refused, kind: 'lead' }] });
  for (const explain of [leadSays, minoCoordinationSays]) {
    assert.ok(explain(lead).includes(waiting));
    assert.ok(explain(lead).includes(reason));
    assert.match(explain({ ...lead, status: 'stopped' }), /Arrêt/);
    assert.ok(!explain({ ...lead, status: 'queued' }).includes(reason));
  }
});

test('le refus concerne une seule tentative et disparaît après un changement d’objectif ou l’interruption d’une étape', () => {
  const reason = 'Codex a refusé le fil. Aucune action n’a été lancée.';
  const refused = attempt({ n: 2, kind: 'lead', state: 'failed', turnId: null, errorCode: 'thread_refused', errorMessage: reason });
  const previous = attempt({ kind: 'lead', state: 'interrupted' });
  const lead = coordinated({ attempts: [previous, refused], waiting: 'Tour non confirmé.' });
  for (const explain of [leadSays, minoCoordinationSays]) {
    assert.match(explain(lead), /Tentative n° 2/);
    assert.ok(!explain({ ...lead, goalRev: 2 }).includes(reason));
    const step = mission({ status: 'interrupted' });
    assert.equal(explain({ ...lead, children: [step], waiting: 'Étape à vérifier.' }), 'Étape à vérifier.');
  }
  const review = mission({ status: 'failed', attempts: [attempt({}), { ...refused, kind: 'review', n: 2 }] });
  assert.ok(minoSays(review, 'site').includes(reason));
  const accepted = minoSays({ ...review, status: 'accepted' }, 'site');
  assert.match(accepted, /validé/);
  assert.ok(accepted.includes(reason));
});

test('un identifiant de tour sur un essai refusé avant le départ ne masque pas le constat inconnu', () => {
  const previous = attempt({ state: 'interrupted', finalText: null });
  const refused = attempt({ id: 'att_2', n: 2, kind: 'resume', state: 'failed', startedAt: null, turnId: 'illégitime', errorCode: 'thread_refused' });
  assert.equal(latestWork(mission({ status: 'interrupted', attempts: [previous, refused] }))?.id, previous.id);
});

test('le motif courant du responsable ne répète pas le refus et suit la dernière étape', () => {
  const reason = 'Le fil du responsable a été refusé.';
  const refused = attempt({ kind: 'lead', state: 'failed', turnId: null, errorCode: 'thread_refused', errorMessage: reason });
  const lead = coordinated({ attempts: [refused], waiting: 'Le responsable n’a pas rendu de décision. ' + reason });
  const after = coordinated({ attempts: [refused], children: [mission({ status: 'failed' })], waiting: 'Une étape n’est pas terminée.' });
  for (const explain of [leadSays, minoCoordinationSays]) {
    assert.equal(explain(lead), lead.waiting);
    assert.equal(explain(after), after.waiting);
  }
});

test('le refus du contrôle final ne double pas le motif et cède la place à une étape plus récente', () => {
  const reason = 'Le contrôle en file portait déjà un fil.';
  const refused = attempt({ kind: 'final', state: 'failed', startedAt: null, turnId: null, errorCode: 'thread_refused', errorMessage: reason });
  const final = coordinated({ attempts: [refused], waiting: reason });
  const after = coordinated({ attempts: [refused], children: [mission({ status: 'failed' })], waiting: 'Une étape n’est pas terminée.' });
  for (const explain of [leadSays, minoCoordinationSays]) {
    assert.equal(explain(final), final.waiting);
    assert.equal(explain(after), after.waiting);
  }
});

test('a coordinated mission shows its shared budget, its usage and the attempts without usage', () => {
  assert.equal(budgetLine(coordinated({})), `5 / 8 essais · ${(41200).toLocaleString('fr-FR')} jetons (non fournie pour 1 essai)`);
  assert.equal(budgetLine(mission({})), '', 'a direct mission keeps its own counter');
});

test('the buttons of a coordinated mission follow exactly what the PC admits', () => {
  assert.deepEqual(coordinationActions(coordinated({})).map(a => a.label), ['Arrêter tout', 'Préciser au responsable', 'Réveiller le responsable', 'Modifier l’objectif']);
  const spent = coordinated({ tree: { used: 8, max: 8 }, can: { stop: false, resume: false, continue: false, revise: true, review: false, accept: null, budget: true, authorize: null, inspect: null } });
  assert.deepEqual(coordinationActions(spent).map(a => a.id), ['revise', 'budget']);
  const ready = coordinated({ status: 'review', can: { stop: true, resume: false, continue: false, revise: true, review: false, accept: 'att_final', budget: false, authorize: null, inspect: null } });
  assert.equal(coordinationActions(ready)[0]?.label, 'Valider la synthèse');
  assert.deepEqual(coordinationActions(coordinated({ status: 'accepted', can: { stop: false, resume: false, continue: false, revise: true, review: false, accept: null, budget: true, authorize: null, inspect: null } })), []);
});

test('after an unknown result, the phone offers a read-only inspection first, then a distinct accord on the inspection it shows (#426)', () => {
  const unknown = attempt({ state: 'interrupted', finalText: null });
  const inspection = attempt({ id: 'att_2', n: 2, kind: 'resume', sandbox: 'read-only', finalText: 'Le rapport est à moitié écrit.', inspects: 'att_1' });
  assert.equal(latestWork(mission({ status: 'interrupted', attempts: [unknown, inspection] }))?.id, 'att_1', 'an inspection never stands in for the unknown result');
  assert.equal(unknownLeadTurn({ attempts: [attempt({ kind: 'lead', state: 'interrupted' }), { ...inspection, kind: 'lead' }] })?.id, 'att_1');
  const can = { stop: false, resume: true, continue: false, revise: true, review: false, accept: null, budget: false, authorize: null, inspect: 'att_1' };
  assert.deepEqual(coordinationActions(coordinated({ can })).map(a => [a.id, a.label]), [['inspect', 'Demander un constat au responsable'], ['revise', 'Modifier l’objectif']], 'the inspection is never sent as an ordinary resume');
  assert.deepEqual(coordinationActions(coordinated({ can: { ...can, authorize: 'att_2' } })).map(a => a.id), ['inspect', 'authorize', 'revise']);
});

test('an inspection reads as its report, a lead’s one as a proposal that was not applied, never as JSON', () => {
  const { inspectionReport } = protocol;
  const inspection = attempt({ kind: 'resume', sandbox: 'read-only', finalText: 'Le rapport est à moitié écrit.', inspects: 'att_0' });
  assert.equal(inspectionReport(inspection), 'Le rapport est à moitié écrit.');
  assert.equal(inspectionReport({ ...inspection, finalText: ' \n' }), null);
  const json = JSON.stringify({ kind: 'delegate', why: 'Une étape reste à faire.' });
  assert.equal(inspectionReport({ ...inspection, finalText: json }), json, 'the report of an executor is never read as a decision');
  const lead = attempt({ kind: 'lead', sandbox: 'read-only', finalText: json, inspects: 'att_0' });
  const shown = inspectionReport({ ...lead, proposal: { kind: 'delegate', why: 'Une étape reste à faire.', target: 'Bilan', content: 'Écris le bilan.' } }) ?? '';
  for (const part of ['Une étape reste à faire.', 'non appliquée', '« Bilan »', 'Écris le bilan.']) assert.ok(shown.includes(part), shown);
  assert.doesNotMatch(inspectionReport(lead) ?? '', /[{}]/);
});

test('a resume names the attempt on screen, and only the inspection of the current unknown result is shown', () => {
  const unknown = attempt({ state: 'interrupted', finalText: null });
  const read = attempt({ id: 'att_2', n: 2, kind: 'resume', sandbox: 'read-only', finalText: 'Ancien rapport.', inspects: 'att_1' });
  const accord = attempt({ id: 'att_3', n: 3, kind: 'resume', state: 'interrupted', trigger: 'accord:att_2' });
  const cancelled = attempt({ id: 'att_4', n: 4, kind: 'resume', sandbox: 'read-only', state: 'stopped', finalText: null, inspects: 'att_3' });
  const blocked = { status: 'interrupted' as const, authorizeBlocked: 'Le constat n’a pas abouti.' };
  const shown = (attempts: AttemptView[]) => protocol.inspectionToRead(mission({ ...blocked, attempts }))?.id;
  assert.equal(shown([unknown, read, accord, cancelled]), undefined);
  assert.equal(shown([unknown, read, { ...cancelled, inspects: 'att_1' }]), undefined);
  assert.equal(shown([unknown, read]), 'att_2');
  assert.equal(shown([unknown, read, { ...accord, state: 'failed' }]), 'att_2', 'an accord refused before it left keeps its inspection on screen');
  assert.deepEqual(protocol.resumeCommand(mission({ attempts: [unknown, attempt({ id: 'att_9', n: 2, state: 'stopped' })] })),
    { type: 'mission.resume', missionId: 'msn_1', attemptId: 'att_9' });
});

test('a lead’s accord that lacks room in the shared budget offers the grant before the budget is spent', () => {
  const can = { stop: false, resume: true, continue: false, revise: false, review: false, accept: null, budget: true, authorize: null, inspect: 'att_1' };
  const blocked = coordinated({ can, tree: { used: 7, max: 8 }, authorizeBlocked: 'Budget commun insuffisant.' });
  assert.deepEqual(coordinationActions(blocked).map(a => a.id), ['inspect', 'budget']);
  assert.deepEqual(coordinationActions({ ...blocked, authorizeBlocked: null }).map(a => a.id), ['inspect']);
});

test('the lead says why it waits, and a refused decision says what Mino refused', () => {
  assert.equal(leadSays(coordinated({ waiting: 'Question du responsable : quel dossier ?' })), 'Question du responsable : quel dossier ?');
  assert.equal(minoSays(coordinated({ waiting: 'Budget commun atteint' }), 'site'), 'Budget commun atteint');
  const refused: DecisionView = { id: 'd', n: 2, attemptId: 'a', attemptN: 2, goalRev: 1, kind: 'finish', decision: null, raw: '{}', outcome: 'refused', refusal: 'une étape n’est pas citée', childId: null, createdAt: '' };
  assert.equal(decisionOutcome(refused), 'Refusée par Mino : une étape n’est pas citée');
  assert.match(leadSays(coordinated({ status: 'review', synthesis: { decisionId: 'd', summary: 's', limits: '', evidence: [], final: attempt({ kind: 'final', checkCommand: null }) } })), /Aucun contrôle n’est configuré/);
});

test('a step goes back to its coordinated mission; a mission without parent goes back to the list', () => {
  const step = mission({ parentId: 'msn_root', parent: { id: 'msn_root', title: 'Slugify', lead: nova, decisionN: 1, current: true } });
  assert.deepEqual(backTarget(step), { kind: 'mission', id: 'msn_root' });
  assert.deepEqual(backTarget(mission({})), { kind: 'list' });
});

test('a mission goal draft survives closing the sheet and never touches the chat drafts', async () => {
  const kept = new Map<string, string>([[scope(session), JSON.stringify({ drafts: { mino: { text: 'brouillon du chat' } } })]]);
  const store = { read: async (k: string) => kept.get(k) ?? null, write: async (k: string, v: string) => { kept.set(k, v); }, remove: async (k: string) => { kept.delete(k); } };
  const drafts = missionDrafts(store, 'space-one');
  const key = draftKey('m_proposal');
  await drafts.save(key, 'Ajoute slugify, puis le README.');
  const otherSpace = missionDrafts(store, 'space-two');
  assert.equal(await otherSpace.load(key), null, 'another PC space cannot read this draft');
  await otherSpace.save(key, 'Autre projet');
  assert.equal(await drafts.load(key), 'Ajoute slugify, puis le README.');
  const reopened = missionDrafts(store, 'space-one');
  assert.equal(await reopened.load(key), 'Ajoute slugify, puis le README.', 'found again after the sheet closed');
  assert.equal(await reopened.load(draftKey(null)), null, 'one draft per proposal');
  await reopened.clear(key);
  assert.equal(await reopened.load(key), null);
  assert.equal(kept.get(scope(session)), JSON.stringify({ drafts: { mino: { text: 'brouillon du chat' } } }), 'the chat draft is unchanged');
  const broken = missionDrafts({ read: async () => { throw new Error('x'); }, write: async () => { throw new Error('x'); }, remove: async () => { throw new Error('x'); } }, 'space-one');
  assert.equal(await broken.load(key), null, 'a storage failure never blocks the form');
  await broken.save(key, 'x');
});


test('a handoff retains its request identity after a lost answer and another tap', async () => {
  const requests: string[] = [];
  let n = 0;
  const client = createMissionsClient(storage, async (_session, _path, body) => {
    requests.push(JSON.parse(body ?? '{}').requestId);
    if (requests.length === 1) throw new TypeError('lost answer');
    return { ok: true, id: 'mission_existing' };
  }, () => `fresh-request-${++n}`);
  const command = { type: 'mission.create' as const, projectId: 'project_1', goal: 'Contact', model: null, effort: null, origin: { messageId: 'msg_proposal_1' } };
  assert.equal((await client.send(command)).ok, false);
  assert.deepEqual(await client.send(command), { ok: true, id: 'mission_existing' });
  assert.equal(requests[0], requests[1], 'the server receipt is replayed rather than creating a second mission');
  assert.equal((await client.send({ ...command, goal: 'Contact et adresse', projectId: 'project_2' })).ok, true);
  assert.notEqual(requests[1], requests[2], 'a deliberately changed request has its own identity');
  await client.send(command);
  assert.equal(requests[0], requests[3], 'the original request still replays its receipt');
});

test('the phone shows the work whose result stands: a resume that never left does not hide the unknown attempt before it', () => {
  const stoppedInQueue = attempt({ id: 'att_2', n: 2, kind: 'resume', state: 'stopped', threadId: null, turnId: null, finalText: null, errorMessage: 'Arrêtée avant son démarrage : aucune action n’a eu lieu.' });
  for (const observed of [{ git: true, head: null, status: ['?? CONSTAT'], diffStat: '', at: '', error: null, changedDuringAttempt: [] }, null]) {
    const unknown = attempt({ state: 'interrupted', finalText: null, errorMessage: 'Réponse perdue.', observed });
    assert.equal(latestWork(mission({ status: 'interrupted', attempts: [unknown, stoppedInQueue] }))?.id, 'att_1');
  }
  const left = attempt({ id: 'att_2', n: 2, kind: 'resume', state: 'stopped', turnId: 'turn-2', errorMessage: 'Arrêt confirmé par Codex.' });
  assert.equal(latestWork(mission({ status: 'stopped', attempts: [attempt({ state: 'interrupted' }), left] }))?.id, 'att_2', 'a resume that left replaces it');
});

test('a stopped coordinated mission names what has the unknown result: a step, the lead’s turn or Mino’s final check', () => {
  const step = (status: MissionDetail['status']) => mission({ id: 'msn_step', parentId: 'msn_1', status });
  const stoppedInQueue = attempt({ id: 'att_9', n: 9, kind: 'lead', state: 'stopped', threadId: null, turnId: null, finalText: null, errorMessage: 'Arrêtée avant son démarrage : aucune action n’a eu lieu.' });
  const unknownStep = coordinated({ status: 'interrupted', children: [step('interrupted')], attempts: [attempt({ kind: 'lead' })] });
  assert.match(leadSays(unknownStep), /étape/);
  assert.match(minoCoordinationSays(unknownStep), /étape/);
  for (const [kind, named] of [['lead', /responsable/], ['final', /contrôle final/]] as const) {
    const unknown = attempt({ id: 'att_2', n: 2, kind, state: 'interrupted', finalText: null, errorMessage: 'Résultat inconnu.' });
    const m = coordinated({ status: 'interrupted', children: [step('review')], attempts: [attempt({ kind: 'lead' }), unknown, stoppedInQueue] });
    for (const said of [leadSays(m), minoCoordinationSays(m)]) {
      assert.doesNotMatch(said, /étape/, `${kind}: no step is unknown`);
      assert.match(said, named);
    }
  }
});

test('the phone keeps an unknown review apart from the work: a review resume stopped in the queue or refused before leaving shows the review’s own result and observation', () => {
  const seen = (line: string) => ({ git: true, head: null, status: [line], diffStat: '', at: '', error: null, changedDuringAttempt: [] });
  const work = attempt({ observed: seen('?? CONSTAT_TRAVAIL') });
  const review = attempt({ id: 'att_2', n: 2, kind: 'review', state: 'interrupted', finalText: 'AVIS_PARTIEL', errorMessage: 'Mino s’est arrêté pendant la relecture.', observed: seen('?? CONSTAT_RELECTURE') });
  const notLeft = [
    attempt({ id: 'att_3', n: 3, kind: 'review', state: 'stopped', threadId: null, turnId: null, finalText: null, errorMessage: 'Arrêtée avant son démarrage : aucune action n’a eu lieu.' }),
    attempt({ id: 'att_3', n: 3, kind: 'review', state: 'failed', threadId: null, turnId: null, finalText: null, errorMessage: 'Tentative non démarrée : plafond atteint.' }),
  ];
  for (const after of [[], ...notLeft.map(a => [a])]) {
    const m = mission({ status: 'interrupted', attempts: [work, review, ...after] });
    assert.equal(latestWork(m)?.id, 'att_1', 'the work keeps its own evidence');
    assert.deepEqual(latestWork(m)?.observed?.status, ['?? CONSTAT_TRAVAIL']);
    const shown = latestReview(m);
    assert.deepEqual([shown?.id, shown?.state, shown?.errorMessage, shown?.finalText], ['att_2', 'interrupted', 'Mino s’est arrêté pendant la relecture.', 'AVIS_PARTIEL']);
    assert.deepEqual(shown?.observed?.status, ['?? CONSTAT_RELECTURE']);
  }
  const left = attempt({ id: 'att_3', n: 3, kind: 'review', state: 'completed', finalText: 'AVIS', observed: seen('?? CONSTAT_RELECTURE_2') });
  assert.equal(latestReview(mission({ attempts: [work, review, left] }))?.id, 'att_3', 'a review that left replaces it');
});

test('a coordinated mission shows what Mino observed after the lead’s turn or Mino’s final check whose result is unknown', () => {
  const seen = { git: true, head: null, status: ['?? CONSTAT_RESPONSABLE'], diffStat: '', at: '', error: null, changedDuringAttempt: [] };
  const stoppedInQueue = attempt({ id: 'att_9', n: 9, kind: 'lead', state: 'stopped', threadId: null, turnId: null, finalText: null, errorMessage: 'Réveil non démarré.' });
  for (const kind of ['lead', 'final'] as const) {
    const unknown = attempt({ id: 'att_2', n: 2, kind, state: 'interrupted', finalText: null, errorMessage: 'Résultat inconnu.', observed: seen });
    for (const status of ['interrupted', 'waiting'] as const) {
      const shown = unknownLeadTurn(coordinated({ status, attempts: [attempt({ kind: 'lead' }), unknown, stoppedInQueue] }));
      assert.deepEqual([shown?.id, shown?.kind, shown?.observed?.status], ['att_2', kind, ['?? CONSTAT_RESPONSABLE']]);
    }
  }
  const woken = attempt({ id: 'att_3', n: 3, kind: 'lead', state: 'completed' });
  assert.equal(unknownLeadTurn(coordinated({ attempts: [attempt({ kind: 'lead', state: 'interrupted' }), woken] })), undefined, 'a lead turn that left replaces it');
  assert.equal(unknownLeadTurn(coordinated({ attempts: [attempt({ kind: 'lead' })] })), undefined);
});

test('the inline message reports a refused proposal only for the current turn and keeps a later unknown result visible', () => {
  const refused: DecisionView = { id: 'd', n: 1, attemptId: 'a', attemptN: 1, goalRev: 1, kind: 'finish', decision: null, raw: '{}', outcome: 'refused', refusal: 'preuve absente', childId: null, createdAt: '' };
  const lead = attempt({ id: 'a', kind: 'lead' });
  const before = coordinated({ attempts: [lead], decisions: [refused], waiting: 'Décision du responsable refusée : preuve absente' });
  assert.match(minoCoordinationSays(before), /résultat proposé/);
  const after = coordinated({
    attempts: [lead, attempt({ id: 'b', n: 2, kind: 'lead', state: 'interrupted' })],
    decisions: [refused], waiting: 'Le dernier tour du responsable a un résultat inconnu.',
  });
  assert.equal(minoCoordinationSays(after), after.waiting);
});

test('a refused proposal stops being the inline message once a step moved after it', () => {
  const refused: DecisionView = { id: 'd', n: 2, attemptId: 'a', attemptN: 2, goalRev: 1, kind: 'finish', decision: null, raw: '{}', outcome: 'refused', refusal: 'preuve absente', childId: null, createdAt: '2026-12-21T10:00:00.000Z' };
  const lead = attempt({ id: 'a', n: 2, kind: 'lead' });
  const step = (status: MissionDetail['status'], updatedAt: string) => ({ ...mission({ id: 'msn_step', status, parentId: 'msn_1' }), updatedAt });
  for (const when of ['2026-12-21T09:00:00.000Z', refused.createdAt, '2026-12-21T10:05:00.000Z']) {
    const current = coordinated({ attempts: [lead], decisions: [refused], children: [step('review', when)], waiting: 'Décision du responsable refusée : preuve absente' });
    assert.match(minoCoordinationSays(current), /résultat proposé/, 'the refusal is current');
    for (const status of ['interrupted', 'failed', 'stopped', 'review'] as const) {
      const waiting = status === 'interrupted' ? '« Étape » s’est arrêtée sans résultat confirmé. Vérifiez ce que Mino a constaté dans le dossier, puis reprenez-la.' : 'Une étape a changé après la décision.';
      const later = coordinated({ attempts: [lead], decisions: [refused], children: [step(status, when)], waiting });
      assert.equal(minoCoordinationSays(later), waiting, `a ${status} step with date ${when} keeps the PC’s reason`);
    }
  }
});

test('an ended attempt without observation says it is unavailable, never that the check is still running', () => {
  assert.equal(missingObservation(attempt({ state: 'running' })), 'Vérification en cours…');
  assert.equal(missingObservation(attempt({ state: 'verifying' })), 'Vérification en cours…');
  for (const state of ['interrupted', 'stopped', 'failed', 'completed'] as const) {
    assert.equal(missingObservation(attempt({ state })), 'Constat du dossier indisponible.');
  }
});
