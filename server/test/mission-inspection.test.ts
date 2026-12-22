import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY } from '../src/admission.js';
import { createAgentEngine } from '../src/agent-engine.js';
import * as protocol from '../src/agent-protocol.js';
import type { AgentOutcome, AgentRefusalCode, CheckView, MissionDetail, ObservedView } from '../src/agent-protocol.js';
import { createAgentWorker } from '../src/agent-worker.js';
import { loadMascots } from '../src/domain.js';
import { openMissions, type AttemptClaim, type Missions } from '../src/missions.js';
import { openStore } from '../src/store.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/fake-agent-server.js', import.meta.url));
const rid = () => randomUUID();
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const OBSERVED: ObservedView = { git: true, head: null, status: ['?? result.txt'], diffStat: '', at: '2026-12-21T00:00:00.000Z', error: null, changedDuringAttempt: ['?? result.txt'] };
const READ = 'turn readOnly';
const WRITE = 'turn workspaceWrite';
const CHECK = 'check workspaceWrite';
const nova = { bot: () => ({ botId: 'nova', name: 'Nova', shape: 'cloud', color: '#5b7bd5' }), origin: () => null };

function sandbox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mino-mission-inspection-')));
  const home = join(base, 'home');
  const project = join(home, 'projets', 'site');
  const dataDir = join(base, 'mino', 'data');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  writeFileSync(join(project, 'README.md'), 'site\n');
  execFileSync('git', ['add', '.'], { cwd: project });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: project });
  return { base, home, project, dataDir, minoRoot: join(base, 'mino'), chatDb: join(dataDir, 'mino.sqlite'), missionsDb: join(dataDir, 'missions.sqlite'), probe: join(base, 'turns.log') };
}
type Box = ReturnType<typeof sandbox>;

function registries(box: Box) {
  const store = openStore({ path: box.chatDb, mascots, policy: DEFAULT_POLICY });
  store.recoverInterrupted();
  const missions = openMissions({ path: box.missionsDb, minoRoot: box.minoRoot, dataDir: box.dataDir, home: box.home, admission: store.admission });
  missions.recoverInterrupted();
  return { store, missions, close() { missions.close(); store.close(); } };
}

const probe = (box: Box) => existsSync(box.probe) ? readFileSync(box.probe, 'utf8').trim().split('\n').filter(Boolean) : [];
const detail = (missions: Missions, id: string): MissionDetail => {
  const found = missions.detail(id);
  assert(found);
  return found;
};
const ok = (outcome: AgentOutcome) => {
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  return outcome;
};
const refused = (outcome: AgentOutcome) => {
  assert.equal(outcome.ok, false, JSON.stringify(outcome));
  return outcome;
};
const claimed = (missions: Missions): AttemptClaim => {
  const claim = missions.claimNext();
  assert(claim, 'a queued attempt is claimable');
  missions.setBaseline(claim, OBSERVED);
  return claim;
};
const authorize = (missions: Missions, missionId: string, inspectionId: string, requestId = rid()) =>
  missions.dispatch({ type: 'mission.authorize', requestId, missionId, inspectionId }, nova);
const resume = (missions: Missions, missionId: string, requestId = rid()) => missions.dispatch({ type: 'mission.resume', requestId, missionId }, nova);
const inspect = (missions: Missions, missionId: string, unknownId: string, requestId = rid()) =>
  missions.dispatch({ type: 'mission.inspect', requestId, missionId, unknownId }, nova);

function departed(missions: Missions, claim: AttemptClaim): void {
  if (claim.kind === 'final') return;
  missions.bindThread(claim, claim.threadId ?? 'thread-1', 'fake-sol', 'low');
  assert.deepEqual(missions.depart(claim), { ok: true });
  missions.bindTurn(claim, `turn-${claim.attemptId}`);
}
function completed(missions: Missions, claim: AttemptClaim, finalText: string | null, seen: Partial<ObservedView> = {}): void {
  const observed = { ...OBSERVED, ...(claim.sandbox === 'read-only' ? { changedDuringAttempt: [] } : {}), ...seen };
  missions.setBaseline(claim, observed);
  departed(missions, claim);
  assert.equal(missions.finish(claim, { kind: 'completed', finalText, threadId: 'x', turnId: 'y' }), 'verifying');
  assert.equal(missions.verified(claim, { check: null, observed, end: 'done' }), 'completed');
}
function interrupted(missions: Missions, claim: AttemptClaim): void {
  departed(missions, claim);
  assert.equal(missions.finish(claim, { kind: 'interrupted', message: 'Connexion perdue après la modification.' }), 'interrupted');
  missions.setObserved(claim.attemptId, OBSERVED);
}

function unknownAfterWrite(missions: Missions, box: Box, checkCommand = 'make-report', goal = 'Ajoute une page contact.'): string {
  const project = missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand });
  assert.ok(project.ok);
  const mission = ok(missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.id, goal, model: null, effort: null }));
  assert.ok(mission.ok);
  interrupted(missions, claimed(missions));
  return mission.id;
}

async function drain(box: Box, missions: Missions, scenario = 'edit', beforeDeparture = () => {}): Promise<void> {
  process.env.MINO_TEST_TURN_PROBE = box.probe;
  const engine = createAgentEngine({ command: process.execPath, args: [fixture, scenario], tmpDir: join(box.dataDir, 'agent-tmp'), clientVersion: 'test', interruptGraceMs: 300 });
  const worker = createAgentWorker({ missions, sandbox: null, engine: {
    ...engine, run: input => engine.run({ ...input, depart: () => { beforeDeparture(); return input.depart(); } }),
  } });
  try {
    worker.kick();
    for (let i = 0; i < 600; i += 1) {
      await pause(10);
      await worker.idle();
      if (!missions.view().queue.length && !missions.view().missions.some(m => ['queued', 'running', 'stopping'].includes(m.status))) break;
    }
    await worker.idle();
  } finally {
    await worker.close();
    await engine.close();
    delete process.env.MINO_TEST_TURN_PROBE;
  }
}

test('after an unknown result, the first resume only inspects the folder in read-only: no write rights, no check, nothing to validate, the unknown stays over a restart', async () => {
  const box = sandbox();
  let open = registries(box);
  try {
    const id = unknownAfterWrite(open.missions, box);
    const unknownId = detail(open.missions, id).attempts[0]?.id;
    const first = { type: 'mission.resume', requestId: rid(), missionId: id } as const;
    ok(open.missions.dispatch(first));
    assert.equal(ok(open.missions.dispatch(first)).replayed, true, 'a double click replays the same inspection');
    refused(resume(open.missions, id));
    await drain(box, open.missions);
    assert.deepEqual(probe(box), [READ], 'the only turn carried read-only rights and no check ran');
    for (let restart = 0; restart < 2; restart += 1) {
      const m = detail(open.missions, id);
      const inspection = m.attempts[1];
      assert(inspection);
      assert.equal(m.attempts.length, 2);
      assert.deepEqual([inspection.kind, inspection.sandbox, inspection.state, inspection.inspects], ['resume', 'read-only', 'completed', unknownId]);
      assert.equal(inspection.checkCommand, null);
      assert.match(inspection.input ?? '', /constat en lecture seule/i);
      assert.equal(m.status, 'interrupted', 'the inspection does not settle the unknown result');
      assert.deepEqual({ accept: m.can.accept, continue: m.can.continue, review: m.can.review, resume: m.can.resume, authorize: m.can.authorize },
        { accept: null, continue: false, review: false, resume: true, authorize: inspection.id });
      assert.equal(m.can.inspect, unknownId);
      assert.equal(open.missions.claimNext(), null, 'nothing departs on its own');
      open.close();
      open = registries(box);
    }
    assert.deepEqual(probe(box), [READ]);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

test('a distinct accord on that inspection writes once with the project check and settles the unknown; replays and repeated accords never write again', async () => {
  const box = sandbox();
  let open = registries(box);
  try {
    const id = unknownAfterWrite(open.missions, box);
    const first = { type: 'mission.resume', requestId: rid(), missionId: id } as const;
    ok(open.missions.dispatch(first));
    await drain(box, open.missions);
    const inspection = detail(open.missions, id).attempts[1];
    assert(inspection?.finalText);
    open.close();
    open = registries(box);
    const accord = { type: 'mission.authorize', requestId: rid(), missionId: id, inspectionId: inspection.id } as const;
    ok(open.missions.dispatch(accord));
    assert.equal(ok(open.missions.dispatch(accord)).replayed, true, 'a lost answer replays the same accord');
    refused(authorize(open.missions, id, inspection.id));
    assert.equal(ok(open.missions.dispatch(first)).replayed, true, 'the first click, replayed, adds nothing');
    await drain(box, open.missions);
    assert.deepEqual(probe(box), [READ, WRITE, CHECK], 'one write turn, then the check');
    const m = detail(open.missions, id);
    const write = m.attempts[2];
    assert(write);
    assert.equal(m.attempts.length, 3);
    assert.deepEqual([write.kind, write.sandbox, write.state, write.trigger, write.inspects], ['resume', 'workspace-write', 'completed', `accord:${inspection.id}`, null]);
    assert.ok(write.input?.includes(inspection.finalText), 'the write resume carries the inspection the person read');
    assert.equal(m.status, 'review');
    assert.equal(m.can.accept, write.id);
    assert.equal(m.can.authorize, null);
    assert.equal(m.can.inspect, null);
    refused(authorize(open.missions, id, inspection.id));
    assert.equal(ok(open.missions.dispatch(accord)).replayed, true);
    open.close();
    open = registries(box);
    await drain(box, open.missions);
    assert.deepEqual(probe(box), [READ, WRITE, CHECK], 'nothing more after a restart');
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

test('an accord never covers a second unknown result: the write that ends unknown needs a new inspection', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const id = unknownAfterWrite(open.missions, box);
    ok(resume(open.missions, id));
    const inspection = claimed(open.missions);
    assert.equal(inspection.sandbox, 'read-only');
    completed(open.missions, inspection, 'CONSTAT : la page existe à moitié.');
    ok(authorize(open.missions, id, inspection.attemptId));
    const write = claimed(open.missions);
    assert.equal(write.sandbox, 'workspace-write');
    interrupted(open.missions, write);
    const m = detail(open.missions, id);
    assert.equal(m.status, 'interrupted');
    assert.equal(m.can.authorize, null);
    refused(authorize(open.missions, id, inspection.attemptId));
    assert.equal(open.missions.claimNext(), null);
    const spent = refused(resume(open.missions, id));
    assert.equal(!spent.ok && spent.code, 'budget', 'the inspection used one of the three attempts');
    ok(open.missions.dispatch({ type: 'mission.budget', requestId: rid(), missionId: id }));
    ok(resume(open.missions, id));
    const again = claimed(open.missions);
    assert.equal(again.sandbox, 'read-only', 'the next resume inspects again');
    assert.equal(detail(open.missions, id).attempts.at(-1)?.inspects, write.attemptId);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

const AT_THE_COMMAND = ['objectif modifié', 'contrôle modifié', 'contrôle modifié puis remis', 'constat refusé', 'constat annulé en file', 'constat interrompu', 'essai inconnu cité', 'constat d’une autre mission'] as const;
for (const change of AT_THE_COMMAND) {
  test(`no accord after « ${change} »: the write is refused at the command and nothing departs`, () => {
    const box = sandbox();
    const open = registries(box);
    try {
      const id = unknownAfterWrite(open.missions, box);
      const projectId = detail(open.missions, id).projectId;
      const unknownId = detail(open.missions, id).attempts[0]?.id ?? '';
      ok(resume(open.missions, id));
      let cited = '';
      if (change === 'constat annulé en file') {
        cited = detail(open.missions, id).attempts[1]?.id ?? '';
        ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId: id }));
      } else {
        const inspection = claimed(open.missions);
        cited = inspection.attemptId;
        if (change === 'constat refusé') {
          departed(open.missions, inspection);
          assert.equal(open.missions.finish(inspection, { kind: 'failed', code: 'turn_refused', message: 'Tour refusé.', effects: false }), 'failed');
        } else if (change === 'constat interrompu') interrupted(open.missions, inspection);
        else completed(open.missions, inspection, 'CONSTAT : rien de plus.');
      }
      if (change === 'objectif modifié') ok(open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId: id, goal: 'Ajoute une page tarifs.', start: false }));
      if (change.startsWith('contrôle modifié')) ok(open.missions.dispatch({ type: 'project.update', requestId: rid(), projectId, checkCommand: '' }));
      if (change === 'contrôle modifié puis remis') ok(open.missions.dispatch({ type: 'project.update', requestId: rid(), projectId, checkCommand: 'make-report' }));
      if (change === 'essai inconnu cité') cited = unknownId;
      let target = id;
      if (change === 'constat d’une autre mission') {
        const other = unknownAfterWrite(open.missions, box, 'make-report', 'Ajoute une page tarifs.');
        target = other;
      }
      const m = detail(open.missions, target);
      if (change === 'essai inconnu cité') assert.notEqual(m.can.authorize, cited, 'only the inspection itself can be authorized');
      else assert.equal(m.can.authorize, null);
      refused(authorize(open.missions, target, cited));
      assert.equal(open.missions.claimNext(), null, 'nothing departs');
      assert.equal(detail(open.missions, id).status, 'interrupted', 'the first unknown result stays');
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

for (const change of ['objectif modifié', 'contrôle modifié', 'contrôle modifié puis remis', 'aucun, après redémarrage'] as const) {
  test(`an accord waiting in the queue is checked again at its departure: « ${change} »`, () => {
    const box = sandbox();
    let open = registries(box);
    try {
      const id = unknownAfterWrite(open.missions, box);
      const projectId = detail(open.missions, id).projectId;
      ok(resume(open.missions, id));
      const inspection = claimed(open.missions);
      completed(open.missions, inspection, 'CONSTAT : la moitié est faite.');
      ok(authorize(open.missions, id, inspection.attemptId));
      if (change === 'objectif modifié') ok(open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId: id, goal: 'Ajoute une page tarifs.', start: false }));
      if (change.startsWith('contrôle modifié')) ok(open.missions.dispatch({ type: 'project.update', requestId: rid(), projectId, checkCommand: '' }));
      if (change === 'contrôle modifié puis remis') ok(open.missions.dispatch({ type: 'project.update', requestId: rid(), projectId, checkCommand: 'make-report' }));
      open.close();
      open = registries(box);
      const claim = open.missions.claimNext();
      const last = detail(open.missions, id).attempts.at(-1);
      if (change === 'aucun, après redémarrage') {
        assert(claim);
        assert.equal(claim.sandbox, 'workspace-write', 'an accord still valid departs after a restart');
      } else {
        assert.equal(claim, null);
        assert.equal(last?.state, 'stopped');
        assert.match(last?.errorMessage ?? '', /constat/);
        assert.equal(detail(open.missions, id).status, 'interrupted');
      }
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

test('a write resume queued by the previous version over an unknown result is stopped without a permit; a goal change that restarts only inspects', () => {
  const box = sandbox();
  let open = registries(box);
  try {
    const id = unknownAfterWrite(open.missions, box);
    open.close();
    const db = new DatabaseSync(box.missionsDb);
    db.prepare(`INSERT INTO attempts(id, mission_id, n, kind, goal_rev, state, sandbox, created_at)
      VALUES ('att_ancienne_reprise', ?, 2, 'resume', 1, 'queued', 'workspace-write', '2026-12-20T00:00:00.000Z')`).run(id);
    db.close();
    open = registries(box);
    const legacy = detail(open.missions, id).attempts[1];
    assert.equal(legacy?.state, 'stopped');
    assert.match(legacy?.errorMessage ?? '', /constat/);
    assert.equal(open.missions.claimNext(), null);
    ok(open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId: id, goal: 'Ajoute une page tarifs.', start: true }));
    const claim = claimed(open.missions);
    assert.equal(claim.sandbox, 'read-only');
    assert.equal(claim.checkCommand, null);
    assert.equal(detail(open.missions, id).attempts.at(-1)?.inspects, detail(open.missions, id).attempts[0]?.id);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

function coordinatedRoot(missions: Missions, box: Box): string {
  const project = ok(missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand: '' }));
  const root = ok(missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.ok ? project.id : '', goal: 'Coordonne.', model: null, effort: null, mode: 'coordinated', leadBotId: 'nova' }, nova));
  return root.ok ? root.id : '';
}
const decision = (fields: Record<string, unknown>) => JSON.stringify({
  kind: 'delegate', why: 'Étape suivante.', childId: null, title: null, goal: null, note: null, question: null, summary: null, limits: null, evidence: [], ...fields,
});

test('a step with an unknown result is inspected in read-only before a distinct accord lets it write; the lead is not woken by the inspection', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const rootId = coordinatedRoot(open.missions, box);
    completed(open.missions, claimed(open.missions), decision({ title: 'Étape', goal: 'Écris un rapport.' }));
    const step = claimed(open.missions);
    interrupted(open.missions, step);
    ok(resume(open.missions, step.missionId));
    const inspection = claimed(open.missions);
    assert.equal(inspection.sandbox, 'read-only');
    completed(open.missions, inspection, 'CONSTAT : le rapport est écrit à moitié.');
    assert.equal(open.missions.claimNext(), null, 'neither the lead nor a write departs');
    assert.equal(detail(open.missions, step.missionId).status, 'interrupted');
    assert.equal(detail(open.missions, step.missionId).can.authorize, inspection.attemptId);
    refused(resume(open.missions, rootId));
    ok(authorize(open.missions, step.missionId, inspection.attemptId));
    const write = claimed(open.missions);
    assert.equal(write.sandbox, 'workspace-write');
    completed(open.missions, write, 'Rapport terminé.');
    assert.equal(claimed(open.missions).kind, 'lead', 'the finished step wakes the lead as before');
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

test('waking the lead after its unknown turn only inspects: its decision is shown, not applied, until a distinct accord', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const rootId = coordinatedRoot(open.missions, box);
    const lost = claimed(open.missions);
    interrupted(open.missions, lost);
    assert.equal(detail(open.missions, rootId).can.inspect, lost.attemptId);
    ok(resume(open.missions, rootId));
    const inspection = claimed(open.missions);
    assert.equal(inspection.kind, 'lead');
    completed(open.missions, inspection, decision({ title: 'Étape', goal: 'Écris un rapport.' }));
    let m = detail(open.missions, rootId);
    assert.equal(m.attempts.at(-1)?.inspects, lost.attemptId);
    assert.deepEqual(m.children, [], 'the decision of an inspection creates no step');
    assert.equal(open.missions.claimNext(), null);
    assert.equal(m.can.authorize, inspection.attemptId);
    ok(authorize(open.missions, rootId, inspection.attemptId));
    const accorded = claimed(open.missions);
    assert.equal(accorded.kind, 'lead');
    completed(open.missions, accorded, decision({ title: 'Étape', goal: 'Écris un rapport.' }));
    m = detail(open.missions, rootId);
    assert.equal(m.children.length, 1, 'after the accord, the decision applies');
    assert.equal(claimed(open.missions).sandbox, 'workspace-write');
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

const revise = (missions: Missions, missionId: string, goal: string, start: boolean) =>
  missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId, goal, start }, nova);
const grant = (missions: Missions, missionId: string) => ok(missions.dispatch({ type: 'mission.budget', requestId: rid(), missionId }));
const setCheck = (missions: Missions, projectId: string, checkCommand: string) => ok(missions.dispatch({ type: 'project.update', requestId: rid(), projectId, checkCommand }));
function newMission(missions: Missions, projectId: string, goal = 'Écris une autre page.'): string {
  const mission = ok(missions.dispatch({ type: 'mission.create', requestId: rid(), projectId, goal, model: null, effort: null }));
  return mission.ok ? mission.id : '';
}
const INSPECTED = 'CONSTAT : la page existe à moitié.';
const CHECKED: CheckView = { command: ['make-report'], exitCode: 0, output: '', at: '', error: null };
function inspected(missions: Missions, box: Box, checkCommand?: string) {
  const id = unknownAfterWrite(missions, box, checkCommand);
  ok(resume(missions, id));
  const inspection = claimed(missions);
  completed(missions, inspection, INSPECTED);
  assert.equal(detail(missions, id).can.authorize, inspection.attemptId);
  return { id, projectId: detail(missions, id).projectId, inspectionId: inspection.attemptId };
}
const STEP = decision({ title: 'Étape', goal: 'Écris un rapport.' });
function unknownLead(missions: Missions, box: Box) {
  const rootId = coordinatedRoot(missions, box);
  completed(missions, claimed(missions), STEP);
  const step = claimed(missions);
  completed(missions, step, 'Rapport écrit.');
  const lost = claimed(missions);
  assert.equal(lost.kind, 'lead');
  interrupted(missions, lost);
  return { rootId, stepId: step.missionId, unknownId: lost.attemptId };
}

for (const mode of ['directe', 'coordonnée'] as const) {
  test(`an inspection asked from an old view never writes: mission ${mode}, first delivery after a restart included`, () => {
    const box = sandbox();
    let open = registries(box);
    try {
      let id: string;
      let unknownId: string;
      if (mode === 'directe') {
        id = unknownAfterWrite(open.missions, box);
        unknownId = detail(open.missions, id).attempts[0]?.id ?? '';
        grant(open.missions, id);
      } else ({ rootId: id, unknownId } = unknownLead(open.missions, box));
      const seen = detail(open.missions, id).can.inspect;
      assert.equal(seen, unknownId);
      ok(inspect(open.missions, id, unknownId));
      const inspection = claimed(open.missions);
      assert.deepEqual([inspection.sandbox, inspection.inspects], ['read-only', unknownId]);
      completed(open.missions, inspection, mode === 'directe' ? INSPECTED : STEP);
      ok(authorize(open.missions, id, inspection.attemptId));
      const accorded = claimed(open.missions);
      if (mode === 'directe') {
        departed(open.missions, accorded);
        ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId: id }));
        assert.equal(open.missions.finish(accorded, { kind: 'stopped', threadId: 'thread-1', turnId: 'turn' }), 'stopped');
      } else completed(open.missions, accorded, decision({ kind: 'ask', question: 'Quel format ?' }));
      const m = detail(open.missions, id);
      assert.deepEqual([m.can.inspect, m.can.resume], [null, true], 'the unknown result is settled; an ordinary resume would write');
      open.close();
      open = registries(box);
      const late = refused(inspect(open.missions, id, unknownId));
      assert.equal(!late.ok && late.code, 'stale');
      assert.equal(open.missions.claimNext(), null, 'nothing departs');
      assert.equal(detail(open.missions, id).attempts.length, m.attempts.length);
      assert.equal(open.missions.dispatch({ type: 'mission.inspect', requestId: rid(), missionId: id }).ok, false, 'the result to inspect is always named');
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

test('an inspection still queued at a restart keeps its read-only intent and the result it looks at', () => {
  const box = sandbox();
  let open = registries(box);
  try {
    const { rootId, unknownId } = unknownLead(open.missions, box);
    ok(inspect(open.missions, rootId, unknownId));
    assert.equal(detail(open.missions, rootId).attempts.at(-1)?.inspects, unknownId);
    open.close();
    open = registries(box);
    const claim = claimed(open.missions);
    assert.equal(claim.inspects, unknownId);
    completed(open.missions, claim, STEP);
    assert.equal(detail(open.missions, rootId).children.length, 1, 'its decision is not applied');
    assert.equal(open.missions.claimNext(), null);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

for (const change of ['aucun', 'même contrôle réécrit', 'contrôle retiré', 'contrôle remis', 'nouveau contrôle'] as const) {
  test(`the accord is checked once more between the claim and the departure: « ${change} »`, () => {
    const box = sandbox();
    const open = registries(box);
    try {
      const { id, projectId, inspectionId } = inspected(open.missions, box);
      ok(authorize(open.missions, id, inspectionId));
      const write = claimed(open.missions);
      if (change === 'même contrôle réécrit') setCheck(open.missions, projectId, 'make-report');
      if (change === 'contrôle retiré' || change === 'contrôle remis') setCheck(open.missions, projectId, '');
      if (change === 'contrôle remis') setCheck(open.missions, projectId, 'make-report');
      if (change === 'nouveau contrôle') setCheck(open.missions, projectId, 'node --test');
      open.missions.bindThread(write, 'thread-1', 'fake-sol', 'low');
      const departure = open.missions.depart(write);
      if (change === 'aucun' || change === 'même contrôle réécrit') {
        assert.deepEqual(departure, { ok: true });
        return;
      }
      assert(!departure.ok);
      assert.match(departure.reason, /Le contrôle du projet a changé/);
      assert.equal(open.missions.finish(write, { kind: 'failed', code: 'admission_refused', message: departure.reason, effects: false }), 'failed');
      assert.equal(open.store.admission.reservationState('codex.mission', { kind: 'mission', id: write.attemptId }), 'released');
      const m = detail(open.missions, id);
      assert.equal(m.status, 'interrupted', 'the unknown result stays');
      assert.match(m.authorizeBlocked ?? '', /Le contrôle du projet a changé/);
      grant(open.missions, id);
      assert.equal(detail(open.missions, id).can.inspect, m.attempts[0]?.id, 'a new inspection stays possible');
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

test('a check changed while the worker prepares the authorized write stops it before Codex receives a turn', async () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const id = unknownAfterWrite(open.missions, box);
    ok(resume(open.missions, id));
    await drain(box, open.missions);
    const m = detail(open.missions, id);
    ok(authorize(open.missions, id, m.can.authorize ?? ''));
    await drain(box, open.missions, 'edit', () => { setCheck(open.missions, m.projectId, ''); });
    assert.deepEqual(probe(box), [READ]);
    assert.equal(existsSync(join(box.project, 'result.txt')), false);
    assert.equal(detail(open.missions, id).status, 'interrupted');
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

for (const when of ['avant l’accord', 'accord en file', 'accord en file, après redémarrage', 'accord pris en charge'] as const) {
  test(`a write of another mission in the same project voids the inspection: ${when}`, () => {
    const box = sandbox();
    let open = registries(box);
    try {
      const { id, projectId, inspectionId } = inspected(open.missions, box);
      const other = newMission(open.missions, projectId);
      const otherWrite = claimed(open.missions);
      assert.equal(otherWrite.missionId, other);
      if (when !== 'avant l’accord') ok(authorize(open.missions, id, inspectionId));
      const taken = when === 'accord pris en charge' ? claimed(open.missions) : null;
      completed(open.missions, otherWrite, 'README réécrit.');
      if (when === 'accord en file, après redémarrage') { open.close(); open = registries(box); }
      if (taken) {
        const departure = open.missions.depart(taken);
        assert(!departure.ok);
        assert.match(departure.reason, /autre travail/);
        return;
      }
      if (when === 'avant l’accord') {
        const late = refused(authorize(open.missions, id, inspectionId));
        assert.equal(!late.ok && late.code, 'stale');
      }
      assert.equal(open.missions.claimNext(), null);
      const m = detail(open.missions, id);
      assert.deepEqual([m.status, m.can.authorize], ['interrupted', null]);
      assert.match(m.authorizeBlocked ?? '', /autre travail/);
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

function inspectedBesideFinalCheck(missions: Missions, box: Box) {
  const id = unknownAfterWrite(missions, box);
  coordinatedRoot(missions, box);
  completed(missions, claimed(missions), STEP);
  const step = claimed(missions);
  assert.deepEqual(step.checkCommand, ['make-report']);
  departed(missions, step);
  missions.finish(step, { kind: 'completed', finalText: 'Rapport écrit.', threadId: 'x', turnId: 'y' });
  assert.equal(missions.verified(step, { check: CHECKED, observed: OBSERVED, end: 'done' }), 'completed');
  const lead = claimed(missions);
  assert.equal(lead.kind, 'lead');
  ok(resume(missions, id));
  const inspection = claimed(missions);
  completed(missions, inspection, INSPECTED);
  assert.equal(detail(missions, id).can.authorize, inspection.attemptId);
  completed(missions, lead, decision({ kind: 'finish', summary: 'Prêt.', limits: '', evidence: [{ childId: step.missionId, attemptId: step.attemptId }] }));
  assert.equal(detail(missions, id).can.authorize, inspection.attemptId, 'a lead turn only reads');
  const final = claimed(missions);
  assert.equal(final.kind, 'final');
  return { id, inspectionId: inspection.attemptId, final };
}

test('the final check of a coordinated mission in the same project voids the inspection too', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { id } = inspectedBesideFinalCheck(open.missions, box);
    assert.match(detail(open.missions, id).authorizeBlocked ?? '', /autre travail/);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

for (const [when, end, writes] of [
  ['avant la vérification', (missions, final) => missions.finish(final, { kind: 'stopped', threadId: null, turnId: null }), false],
  ['pendant la vérification, commande non lancée', (missions, final) => {
    missions.finish(final, { kind: 'completed', finalText: null, threadId: '', turnId: '' });
    return missions.verified(final, { check: null, observed: null, end: 'cancelled' });
  }, false],
  ['commande lancée', (missions, final) => {
    missions.finish(final, { kind: 'completed', finalText: null, threadId: '', turnId: '' });
    return missions.verified(final, { check: { ...CHECKED, exitCode: null, error: 'Contrôle arrêté avant sa fin.' }, observed: null, end: 'cancelled' });
  }, true],
] as [string, (missions: Missions, final: AttemptClaim) => string | null, boolean][]) {
  test(`a final check stopped in the same project voids a neighbour’s inspection only once its command was launched: ${when}`, () => {
    const box = sandbox();
    let open = registries(box);
    try {
      const { id, inspectionId, final } = inspectedBesideFinalCheck(open.missions, box);
      assert.equal(end(open.missions, final), 'stopped');
      open.close();
      open = registries(box);
      if (writes) {
        assert.match(detail(open.missions, id).authorizeBlocked ?? '', /autre travail/);
        refused(authorize(open.missions, id, inspectionId));
        return;
      }
      assert.equal(detail(open.missions, id).can.authorize, inspectionId);
      ok(authorize(open.missions, id, inspectionId));
      departed(open.missions, claimed(open.missions));
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

for (const harmless of ['lecture d’une autre mission', 'autre projet', 'commande refusée', 'tour refusé par Codex', 'essai arrêté en file'] as const) {
  test(`what wrote nothing in the project keeps the inspection valid: ${harmless}`, () => {
    const box = sandbox();
    const open = registries(box);
    try {
      let readOnly: string | null = null;
      if (harmless === 'lecture d’une autre mission') readOnly = unknownAfterWrite(open.missions, box, 'make-report', 'Ajoute une page tarifs.');
      const { id, projectId, inspectionId } = inspected(open.missions, box);
      if (readOnly) {
        ok(resume(open.missions, readOnly));
        completed(open.missions, claimed(open.missions), INSPECTED);
      }
      if (harmless === 'autre projet') {
        const path = join(box.home, 'projets', 'autre');
        mkdirSync(path);
        const project = ok(open.missions.dispatch({ type: 'project.add', requestId: rid(), path, checkCommand: '' }));
        newMission(open.missions, project.ok ? project.id : '');
        completed(open.missions, claimed(open.missions), 'Écrit ailleurs.');
      }
      if (harmless === 'commande refusée') {
        refused(open.missions.dispatch({ type: 'project.update', requestId: rid(), projectId, checkCommand: 'npm test && rm x' }));
        refused(open.missions.dispatch({ type: 'mission.review', requestId: rid(), missionId: id }));
      }
      if (harmless === 'tour refusé par Codex') {
        newMission(open.missions, projectId);
        const write = claimed(open.missions);
        open.missions.bindThread(write, 'thread-2', 'fake-sol', 'low');
        assert.deepEqual(open.missions.depart(write), { ok: true });
        assert.equal(open.missions.finish(write, { kind: 'failed', code: 'turn_refused', message: 'Tour refusé.', effects: false }), 'failed');
      }
      if (harmless === 'essai arrêté en file') ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId: newMission(open.missions, projectId) }));
      assert.equal(detail(open.missions, id).can.authorize, inspectionId);
      ok(authorize(open.missions, id, inspectionId));
      departed(open.missions, claimed(open.missions));
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

test('an accord queued on an inspection recorded before the writes were numbered is stopped at the next start', () => {
  const box = sandbox();
  let open = registries(box);
  try {
    const { id, inspectionId } = inspected(open.missions, box);
    ok(authorize(open.missions, id, inspectionId));
    open.close();
    const db = new DatabaseSync(box.missionsDb);
    db.exec('ALTER TABLE attempts DROP COLUMN write_rev');
    db.close();
    open = registries(box);
    assert.equal(open.missions.claimNext(), null);
    assert.match(detail(open.missions, id).authorizeBlocked ?? '', /depuis ce constat\. Budget atteint.*Accordez-en deux/);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

for (const moment of ['pendant le constat', 'avant le départ'] as const) {
  test(`a change of the folder that Mino itself observed voids the inspection: ${moment}`, async () => {
    const box = sandbox();
    const open = registries(box);
    try {
      const id = unknownAfterWrite(open.missions, box);
      ok(resume(open.missions, id));
      const edit = () => { writeFileSync(join(box.project, 'extern.txt'), 'changé par la personne\n'); };
      await drain(box, open.missions, 'edit', moment === 'pendant le constat' ? edit : undefined);
      const m = detail(open.missions, id);
      if (moment === 'pendant le constat') {
        assert.equal(m.can.authorize, null);
        assert.match(m.authorizeBlocked ?? '', /dossier a changé/);
        return;
      }
      ok(authorize(open.missions, id, m.can.authorize ?? ''));
      edit();
      await drain(box, open.missions);
      assert.deepEqual(probe(box), [READ]);
      assert.match(detail(open.missions, id).authorizeBlocked ?? '', /dossier a changé/);
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

const UNREADABLE = [
  ['rapport nul', null, {}, /rien rapporté/],
  ['rapport blanc', ' \n ', {}, /rien rapporté/],
  ['Git indisponible', INSPECTED, { status: [], error: 'git status a échoué dans ce dossier.' }, /git status a échoué/],
] as const;
for (const [name, text, seen, reason] of UNREADABLE) {
  test(`an inspection that shows nothing readable allows no write and can be done again: ${name}`, () => {
    const box = sandbox();
    const open = registries(box);
    try {
      const id = unknownAfterWrite(open.missions, box);
      ok(resume(open.missions, id));
      const inspection = claimed(open.missions);
      completed(open.missions, inspection, text, { ...seen, status: [] });
      grant(open.missions, id);
      const m = detail(open.missions, id);
      assert.deepEqual([m.status, m.can.authorize, m.can.inspect], ['interrupted', null, m.attempts[0]?.id]);
      assert.match(m.authorizeBlocked ?? '', reason);
      refused(authorize(open.missions, id, inspection.attemptId));
      assert.equal(open.missions.claimNext(), null);
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

test('a folder without Git keeps a readable inspection usable: Mino only says it cannot list the files', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const id = unknownAfterWrite(open.missions, box);
    ok(resume(open.missions, id));
    const inspection = claimed(open.missions);
    completed(open.missions, inspection, INSPECTED, { git: false, status: [], error: 'Ce dossier n’est pas un dépôt git.' });
    assert.equal(detail(open.missions, id).can.authorize, inspection.attemptId);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

for (const [name, text, reason] of [
  ['JSON illisible', '{"kind":', /JSON lisible/],
  ['décision incomplète', decision({ title: null, goal: null }), /« title » vide/],
  ['décision que Mino refuserait', decision({ kind: 'review', childId: 'msn_absente' }), /n’appartient pas/],
] as const) {
  test(`a lead inspection without a decision Mino could apply keeps the uncertainty: ${name}`, () => {
    const box = sandbox();
    const open = registries(box);
    try {
      const { rootId, unknownId } = unknownLead(open.missions, box);
      ok(inspect(open.missions, rootId, unknownId));
      const inspection = claimed(open.missions);
      completed(open.missions, inspection, text);
      const m = detail(open.missions, rootId);
      assert.deepEqual([m.can.authorize, m.can.inspect, m.children.length], [null, unknownId, 1]);
      assert.match(m.authorizeBlocked ?? '', reason);
      refused(authorize(open.missions, rootId, inspection.attemptId));
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

test('the lead’s inspection reads as a proposal with its target, and the authorized turn receives what the person read', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { rootId, stepId, unknownId } = unknownLead(open.missions, box);
    ok(inspect(open.missions, rootId, unknownId));
    const inspection = claimed(open.missions);
    completed(open.missions, inspection, decision({ kind: 'continue', why: 'RAISON_LUE', childId: stepId, note: 'CONSIGNE_LUE' }));
    const shown = detail(open.missions, rootId).attempts.at(-1);
    assert(shown);
    const report = protocol.inspectionReport(shown) ?? '';
    for (const part of ['RAISON_LUE', 'non appliquée', '« Étape »', 'CONSIGNE_LUE']) assert.ok(report.includes(part), `${part}: ${report}`);
    assert.doesNotMatch(report, /[{}]|childId|msn_/);
    ok(authorize(open.missions, rootId, inspection.attemptId));
    const accorded = claimed(open.missions);
    assert.ok(accorded.input.includes(report), 'the rebuilt dossier carries the inspection');
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

test('a direct report is shown as written, even when it is JSON with a « why »', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const id = unknownAfterWrite(open.missions, box);
    ok(resume(open.missions, id));
    const report = JSON.stringify({ kind: 'delegate', why: 'Extrait du fichier de configuration.' });
    completed(open.missions, claimed(open.missions), report);
    const shown = detail(open.missions, id).attempts.at(-1);
    assert(shown);
    assert.deepEqual([shown.proposal, protocol.inspectionReport(shown)], [null, report]);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

test('a step rewritten after the lead’s inspection voids the accord', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { rootId, stepId, unknownId } = unknownLead(open.missions, box);
    ok(inspect(open.missions, rootId, unknownId));
    const inspection = claimed(open.missions);
    completed(open.missions, inspection, STEP);
    ok(authorize(open.missions, rootId, inspection.attemptId));
    ok(revise(open.missions, stepId, 'Écris le rapport en anglais.', false));
    assert.equal(open.missions.claimNext(), null);
    assert.match(detail(open.missions, rootId).authorizeBlocked ?? '', /étape a été modifiée/);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

test('a step of an older goal says that no write can be authorized any more, without asking for another inspection', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const rootId = coordinatedRoot(open.missions, box);
    completed(open.missions, claimed(open.missions), STEP);
    const step = claimed(open.missions);
    interrupted(open.missions, step);
    ok(resume(open.missions, step.missionId));
    const inspection = claimed(open.missions);
    completed(open.missions, inspection, INSPECTED);
    ok(revise(open.missions, rootId, 'Coordonne autrement.', false));
    const late = refused(authorize(open.missions, step.missionId, inspection.attemptId));
    assert(!late.ok);
    assert.match(late.message, /ancien objectif.*lecture seule/);
    assert.doesNotMatch(late.message, /Refaites|avant d’autoriser/);
    assert.equal(detail(open.missions, step.missionId).authorizeBlocked, late.message);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

for (const target of ['mission directe', 'étape'] as const) {
  test(`a goal changed and restarted after a finished inspection asks for a new read-only inspection: ${target}`, () => {
    const box = sandbox();
    const open = registries(box);
    try {
      let id: string;
      if (target === 'mission directe') ({ id } = inspected(open.missions, box));
      else {
        coordinatedRoot(open.missions, box);
        completed(open.missions, claimed(open.missions), STEP);
        const step = claimed(open.missions);
        interrupted(open.missions, step);
        id = step.missionId;
        ok(resume(open.missions, id));
        completed(open.missions, claimed(open.missions), INSPECTED);
      }
      ok(revise(open.missions, id, 'Ajoute une page tarifs.', true));
      const claim = claimed(open.missions);
      assert.deepEqual([claim.goalRev, claim.sandbox, claim.inspects], [2, 'read-only', detail(open.missions, id).attempts[0]?.id]);
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

test('at the ceiling of a direct mission, the last inspection warns first, then says what to do without offering an impossible grant', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const project = ok(open.missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand: '' }));
    const id = newMission(open.missions, project.ok ? project.id : '');
    for (let n = 1; n < 8; n += 1) {
      completed(open.missions, claimed(open.missions), 'fait');
      if (n % 2 && n >= 3) grant(open.missions, id);
      ok(open.missions.dispatch({ type: 'mission.continue', requestId: rid(), missionId: id, note: '' }));
    }
    interrupted(open.missions, claimed(open.missions));
    let m = detail(open.missions, id);
    assert.deepEqual([m.attemptsUsed, m.maxAttempts, m.can.budget], [8, 9, false]);
    assert.match(m.inspectWarning ?? '', /plus assez d’essais.*nouvelle mission/);
    ok(inspect(open.missions, id, m.can.inspect ?? ''));
    const inspection = claimed(open.missions);
    completed(open.missions, inspection, INSPECTED);
    m = detail(open.missions, id);
    assert.deepEqual([m.attemptsUsed, m.can.inspect, m.can.resume, m.can.authorize, m.can.budget], [9, null, false, null, false]);
    const late = refused(authorize(open.missions, id, inspection.attemptId));
    assert(!late.ok);
    assert.equal(late.code, 'budget');
    for (const text of [m.authorizeBlocked ?? '', late.message]) {
      assert.match(text, /Budget atteint : 9 tentatives sur 9.*nouvelle mission/);
      assert.doesNotMatch(text, /Accordez|Refaites/);
    }
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

test('a direct mission that can still be granted attempts says so after its last inspection, without a warning', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const id = unknownAfterWrite(open.missions, box);
    ok(resume(open.missions, id));
    interrupted(open.missions, claimed(open.missions));
    assert.equal(detail(open.missions, id).inspectWarning, null);
    ok(resume(open.missions, id));
    const inspection = claimed(open.missions);
    completed(open.missions, inspection, INSPECTED);
    assert.match(detail(open.missions, id).authorizeBlocked ?? '', /3 tentatives sur 3\. Accordez-en deux de plus/);
    grant(open.missions, id);
    ok(authorize(open.missions, id, inspection.attemptId));
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

test('a coordinated mission needs room for the lead and its step: the shared budget is granted before the accord, and the ceiling warns', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { rootId, unknownId } = unknownLead(open.missions, box);
    const failedInspection = () => {
      ok(inspect(open.missions, rootId, unknownId));
      completed(open.missions, claimed(open.missions), 'illisible');
    };
    const goodInspection = () => {
      ok(inspect(open.missions, rootId, unknownId));
      const claim = claimed(open.missions);
      completed(open.missions, claim, STEP);
      return claim.attemptId;
    };
    for (let used = 3; used < 6; used += 1) failedInspection();
    const early = goodInspection();
    let m = detail(open.missions, rootId);
    assert.deepEqual(m.tree, { used: 7, max: 8 });
    assert.match(m.authorizeBlocked ?? '', /Budget commun.*Accordez-en 4 de plus/);
    refused(authorize(open.missions, rootId, early));
    grant(open.missions, rootId);
    assert.equal(detail(open.missions, rootId).can.authorize, early);
    for (let used = 7; used < 18; used += 1) {
      if (!detail(open.missions, rootId).can.inspect) grant(open.missions, rootId);
      assert.equal(detail(open.missions, rootId).inspectWarning, null);
      failedInspection();
    }
    if (detail(open.missions, rootId).can.budget) grant(open.missions, rootId);
    m = detail(open.missions, rootId);
    assert.deepEqual([m.tree, m.can.budget], [{ used: 18, max: 20 }, false]);
    assert.match(m.inspectWarning ?? '', /nouvelle mission/);
    goodInspection();
    m = detail(open.missions, rootId);
    assert.deepEqual([m.tree?.used, m.can.authorize], [19, null]);
    assert.match(m.authorizeBlocked ?? '', /Budget commun.*nouvelle mission/);
    assert.doesNotMatch(m.authorizeBlocked ?? '', /Accordez/);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

const gitIn = (box: Box, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: box.project });
const inProject = (box: Box, ...path: string[]) => join(box.project, ...path);
const NOTE = 'note.txt';
const removeGit = (box: Box) => rmSync(inProject(box, '.git'), { recursive: true, force: true });
const breakIndex = (box: Box) => writeFileSync(inProject(box, '.git', 'index'), 'illisible');
const commitNothing = (box: Box) => { gitIn(box, 'commit', '--allow-empty', '-qm', 'deux'); };
const editReadme = (text: string) => (box: Box) => writeFileSync(inProject(box, 'README.md'), text);
const nothing = () => {};

/** Mino's real worker and Git; only the lead's answers are scripted. Returns the sandbox of each turn that left. */
async function drainLead(box: Box, missions: Missions, beforeDeparture = nothing): Promise<string[]> {
  const left: string[] = [];
  const engine = createAgentEngine({ command: process.execPath, args: [fixture, 'edit'], tmpDir: join(box.dataDir, 'agent-tmp'), clientVersion: 'test', interruptGraceMs: 300 });
  const worker = createAgentWorker({ missions, sandbox: null, engine: { ...engine, run: async input => {
    beforeDeparture();
    const departure = input.depart();
    if (!departure.ok) return { kind: 'failed', code: 'admission_refused', message: departure.reason, effects: false };
    left.push(input.sandbox);
    input.onThread('thread-1', 'fake-sol', 'low');
    input.onTurn(rid());
    const finalText = input.outputSchema ? left.length > 2 ? decision({ kind: 'ask', question: 'La suite ?' }) : STEP : 'Rapport écrit.';
    return { kind: 'completed', finalText, threadId: 'thread-1', turnId: 'turn' };
  } } });
  try {
    worker.kick();
    await worker.idle();
  } finally {
    await worker.close();
    await engine.close();
  }
  return left;
}

for (const [name, before, during] of [
  ['Git ne peut pas comparer les fichiers à HEAD', box => {
    gitIn(box, 'checkout', '--orphan', 'sans-historique', '-q');
    editReadme('un\n')(box);
  }, editReadme('un\ndeux\ntrois\n')],
  ['un fichier non suivi disparaît', box => writeFileSync(inProject(box, NOTE), 'avant\n'), box => rmSync(inProject(box, NOTE))],
  ['une modification est annulée', editReadme('modifié\n'), editReadme('site\n')],
  ['le dépôt Git disparaît', nothing, removeGit],
  ['un autre commit garde la même liste', nothing, commitNothing],
  ['un fichier déjà modifié gagne une ligne', editReadme('modifié\n'), editReadme('modifié\nencore\n')],
  ['Git est illisible au départ, puis lisible', breakIndex, box => { rmSync(inProject(box, '.git', 'index')); gitIn(box, 'reset', '-q'); }],
  ['la liste dépasse ce que Mino garde', box => { for (let i = 0; i < 501; i += 1) writeFileSync(inProject(box, `a${i}.txt`), 'a'); }, nothing],
] as [string, (box: Box) => void, (box: Box) => void][]) {
  test(`an inspection whose folder cannot be vouched for from start to end allows no write: ${name}`, async () => {
    const box = sandbox();
    const open = registries(box);
    try {
      const id = unknownAfterWrite(open.missions, box);
      before(box);
      ok(resume(open.missions, id));
      await drain(box, open.missions, 'edit', () => during(box));
      const m = detail(open.missions, id);
      const inspection = m.attempts.at(-1);
      assert.deepEqual([inspection?.state, m.can.authorize, m.status], ['completed', null, 'interrupted']);
      assert.match(m.authorizeBlocked ?? '', /dossier|Git/);
      const late = refused(authorize(open.missions, id, inspection?.id ?? ''));
      assert.equal(!late.ok && late.code, 'stale');
      await drain(box, open.missions);
      assert.deepEqual(probe(box), [READ]);
      assert.equal(m.can.inspect, m.attempts[0]?.id, 'a new inspection stays possible');
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

for (const [name, change] of [
  ['le dépôt Git disparaît', removeGit],
  ['Git devient illisible', breakIndex],
  ['un autre commit garde la même liste', commitNothing],
  ['un fichier déjà modifié gagne une ligne', editReadme('modifié\nencore\n')],
] as const) {
  for (const mode of ['directe', 'coordonnée'] as const) {
    test(`an accord whose folder changed before the departure sends no turn and no check, after a restart: ${name}, mission ${mode}`, async () => {
      const box = sandbox();
      let open = registries(box);
      try {
        const run = async () => mode === 'coordonnée' ? drainLead(box, open.missions) : (await drain(box, open.missions), probe(box));
        const id = mode === 'directe' ? unknownAfterWrite(open.missions, box) : unknownLead(open.missions, box).rootId;
        editReadme('modifié\n')(box);
        ok(resume(open.missions, id));
        assert.deepEqual(await run(), [mode === 'directe' ? READ : 'read-only']);
        ok(authorize(open.missions, id, detail(open.missions, id).can.authorize ?? ''));
        open.close();
        open = registries(box);
        change(box);
        assert.deepEqual(await run(), mode === 'directe' ? [READ] : []);
        const m = detail(open.missions, id);
        assert.equal(m.attempts.at(-1)?.state, 'failed');
        assert.equal(m.can.authorize, null);
        assert.match(m.authorizeBlocked ?? '', /dossier|Git/);
        assert.equal(m.attempts.at(-1)?.check, null);
        assert.equal(open.store.admission.reservationState('codex.mission', { kind: 'mission', id: m.attempts.at(-1)?.id ?? '' }), 'released');
      } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
    });
  }
}

for (const [name, prepare] of [['Git avec un fichier modifié', editReadme('modifié\n')], ['sans Git', removeGit]] as const) {
  test(`a folder that stays the same lets the accord write once: ${name}`, async () => {
    const box = sandbox();
    let open = registries(box);
    try {
      const id = unknownAfterWrite(open.missions, box);
      prepare(box);
      ok(resume(open.missions, id));
      await drain(box, open.missions);
      ok(authorize(open.missions, id, detail(open.missions, id).can.authorize ?? ''));
      open.close();
      open = registries(box);
      await drain(box, open.missions);
      assert.deepEqual(probe(box), [READ, WRITE, CHECK]);
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

test('a coordinated accord on an unchanged folder wakes the lead, whose step then writes', async () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { rootId } = unknownLead(open.missions, box);
    ok(resume(open.missions, rootId));
    assert.deepEqual(await drainLead(box, open.missions), ['read-only']);
    ok(authorize(open.missions, rootId, detail(open.missions, rootId).can.authorize ?? ''));
    assert.deepEqual(await drainLead(box, open.missions), ['read-only', 'workspace-write', 'read-only']);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

const resumeShown = (missions: Missions, missionId: string, attemptId?: string, requestId = rid()) =>
  missions.dispatch({ type: 'mission.resume', requestId, missionId, ...(attemptId ? { attemptId } : {}) }, nova);
const stopMission = (missions: Missions, missionId: string) => ok(missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }));
/** The unknown result was inspected, an accord followed, and the mission can be resumed as an ordinary one. */
function settledAfterAccord(missions: Missions, box: Box, mode: 'directe' | 'coordonnée') {
  const lead = mode === 'directe' ? null : unknownLead(missions, box);
  const id = lead?.rootId ?? unknownAfterWrite(missions, box);
  const unknownId = detail(missions, id).can.inspect ?? '';
  if (!lead) grant(missions, id);
  ok(inspect(missions, id, unknownId));
  const inspection = claimed(missions);
  completed(missions, inspection, lead ? STEP : INSPECTED);
  ok(authorize(missions, id, inspection.attemptId));
  const accorded = claimed(missions);
  if (lead) completed(missions, accorded, decision({ kind: 'ask', question: 'Quel format ?' }));
  else {
    departed(missions, accorded);
    stopMission(missions, id);
    assert.equal(missions.finish(accorded, { kind: 'stopped', threadId: 'thread-1', turnId: 'turn' }), 'stopped');
  }
  const m = detail(missions, id);
  assert.deepEqual([m.can.inspect, m.can.resume], [null, true]);
  return { id, unknownId, inspectionId: inspection.attemptId, lastId: accorded.attemptId };
}

for (const mode of ['directe', 'coordonnée'] as const) {
  for (const gesture of ['ancien, sans essai nommé', 'sur le résultat inconnu', 'sur le constat'] as const) {
    test(`a resume that arrives after an inspection and its accord starts nothing: ${gesture}, mission ${mode}`, () => {
      const box = sandbox();
      let open = registries(box);
      try {
        const { id, unknownId, inspectionId } = settledAfterAccord(open.missions, box, mode);
        open.close();
        open = registries(box);
        const before = detail(open.missions, id).attempts.length;
        const shown = gesture === 'sur le constat' ? inspectionId : gesture === 'sur le résultat inconnu' ? unknownId : undefined;
        const requestId = rid();
        for (let delivery = 0; delivery < 2; delivery += 1) {
          const late = refused(resumeShown(open.missions, id, shown, requestId));
          assert(!late.ok);
          assert.equal(late.code, 'stale' satisfies AgentRefusalCode);
          assert.match(late.message, /Rouvrez la mission/);
        }
        assert.equal(detail(open.missions, id).attempts.length, before);
        assert.equal(open.missions.claimNext(), null);
      } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
    });
  }

  test(`a resume of the attempt on screen starts once, replays and a restart included: mission ${mode}`, () => {
    const box = sandbox();
    let open = registries(box);
    try {
      const { id, lastId } = settledAfterAccord(open.missions, box, mode);
      const before = detail(open.missions, id).attempts.length;
      const requestId = rid();
      ok(resumeShown(open.missions, id, lastId, requestId));
      open.close();
      open = registries(box);
      assert.equal(ok(resumeShown(open.missions, id, lastId, requestId)).replayed, true);
      assert.equal(detail(open.missions, id).attempts.length, before + 1);
      assert.equal(claimed(open.missions).sandbox, mode === 'directe' ? 'workspace-write' : 'read-only');
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });

  test(`an earlier client still resumes an ordinary stop and still inspects a current unknown result: mission ${mode}`, () => {
    const box = sandbox();
    const open = registries(box);
    try {
      const unknown = mode === 'directe' ? unknownAfterWrite(open.missions, box) : unknownLead(open.missions, box).rootId;
      ok(resume(open.missions, unknown));
      const inspection = claimed(open.missions);
      assert.deepEqual([inspection.sandbox, inspection.inspects], ['read-only', detail(open.missions, unknown).can.inspect ?? detail(open.missions, unknown).attempts.at(-1)?.inspects]);
      completed(open.missions, inspection, mode === 'directe' ? INSPECTED : STEP);
      ok(resume(open.missions, unknown));
      assert.equal(claimed(open.missions).inspects, inspection.inspects, 'a second read stays a read');

      const stopped = mode === 'directe' ? newMission(open.missions, detail(open.missions, unknown).projectId) : coordinatedRoot(open.missions, box);
      stopMission(open.missions, stopped);
      ok(resume(open.missions, stopped));
      const ordinary = claimed(open.missions);
      assert.deepEqual([ordinary.missionId, ordinary.inspects, ordinary.sandbox], [stopped, null, mode === 'directe' ? 'workspace-write' : 'read-only']);
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

test('an earlier client still asks again for a review that ended unknown after an inspection: it only reads', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { id, inspectionId } = inspected(open.missions, box);
    grant(open.missions, id);
    ok(authorize(open.missions, id, inspectionId));
    completed(open.missions, claimed(open.missions), 'Page écrite.');
    ok(open.missions.dispatch({ type: 'mission.review', requestId: rid(), missionId: id }));
    interrupted(open.missions, claimed(open.missions));
    ok(resume(open.missions, id));
    const again = claimed(open.missions);
    assert.deepEqual([again.kind, again.sandbox], ['review', 'read-only']);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

for (const mode of ['directe', 'coordonnée'] as const) {
  for (const end of ['annulé en file', 'refusé', 'interrompu'] as const) {
    test(`the report of an earlier unknown result never comes back when the new inspection does not finish: ${end}, mission ${mode}`, () => {
      const box = sandbox();
      const open = registries(box);
      try {
        const lead = mode === 'directe' ? null : unknownLead(open.missions, box);
        const id = lead?.rootId ?? unknownAfterWrite(open.missions, box);
        grant(open.missions, id);
        ok(resume(open.missions, id));
        const first = claimed(open.missions);
        completed(open.missions, first, lead ? STEP : INSPECTED);
        assert.equal(protocol.inspectionToRead(detail(open.missions, id))?.id, first.attemptId);
        ok(authorize(open.missions, id, first.attemptId));
        const write = claimed(open.missions);
        interrupted(open.missions, write);
        assert.equal(protocol.inspectionToRead(detail(open.missions, id)), undefined);
        ok(resume(open.missions, id));
        if (end === 'annulé en file') stopMission(open.missions, id);
        else {
          const second = claimed(open.missions);
          if (end === 'interrompu') interrupted(open.missions, second);
          else assert.equal(open.missions.finish(second, { kind: 'failed', code: 'turn_refused', message: 'Tour refusé.', effects: false }), 'failed');
        }
        const m = detail(open.missions, id);
        const last = m.attempts.at(-1);
        assert.equal(last?.inspects, write.attemptId);
        assert.equal(protocol.inspectionToRead(m), undefined, 'only the history keeps the earlier report');
        assert.equal(m.can.authorize, null);
        assert.ok(last?.errorMessage && m.authorizeBlocked?.includes(last.errorMessage), m.authorizeBlocked ?? 'aucune raison');
      } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
    });
  }
}

test('an accord refused before it left still shows the inspection it was given on', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { id, projectId, inspectionId } = inspected(open.missions, box);
    ok(authorize(open.missions, id, inspectionId));
    setCheck(open.missions, projectId, '');
    assert.equal(open.missions.claimNext(), null);
    const m = detail(open.missions, id);
    assert.equal(m.can.authorize, null);
    assert.equal(protocol.inspectionToRead(m)?.id, inspectionId);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

function useBudgetUpTo(missions: Missions, rootId: string, unknownId: string, target: number): void {
  while ((detail(missions, rootId).tree?.used ?? target) < target) {
    if (!detail(missions, rootId).can.inspect) grant(missions, rootId);
    ok(inspect(missions, rootId, unknownId));
    completed(missions, claimed(missions), 'illisible');
  }
}
function leadInspection(missions: Missions, rootId: string, unknownId: string, proposal: string): string {
  ok(inspect(missions, rootId, unknownId));
  const claim = claimed(missions);
  completed(missions, claim, proposal);
  return claim.attemptId;
}
const proposing = (kind: 'delegate' | 'continue' | 'review' | 'finish', childId: string, attemptId: string) => ({
  delegate: STEP,
  continue: decision({ kind, childId, note: 'Complète.' }),
  review: decision({ kind, childId }),
  finish: decision({ kind, summary: 'Fait.', limits: '', evidence: [{ childId, attemptId }] }),
})[kind];

for (const kind of ['delegate', 'continue', 'review', 'finish'] as const) {
  test(`a valid proposal over a spent budget only lacks attempts: « ${kind} » is refused once for the budget, then authorized after a grant`, () => {
    const box = sandbox();
    const open = registries(box);
    try {
      const { rootId, stepId, unknownId } = unknownLead(open.missions, box);
      useBudgetUpTo(open.missions, rootId, unknownId, 7);
      const inspectionId = leadInspection(open.missions, rootId, unknownId, proposing(kind, stepId, detail(open.missions, stepId).attempts[0]?.id ?? ''));
      const message = 'Budget commun atteint : 8 essais sur 8. Accordez-en 4 de plus pour continuer.';
      assert.equal(detail(open.missions, rootId).authorizeBlocked, message);
      const outcome = refused(authorize(open.missions, rootId, inspectionId));
      assert.deepEqual(!outcome.ok && [outcome.code, outcome.message], ['budget', message]);
      grant(open.missions, rootId);
      ok(authorize(open.missions, rootId, inspectionId));
      departed(open.missions, claimed(open.missions));
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}

test('at the ceiling, a valid proposal says the budget once; one Mino would refuse keeps its own reason', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { rootId, unknownId } = unknownLead(open.missions, box);
    useBudgetUpTo(open.missions, rootId, unknownId, 7);
    const absent = leadInspection(open.missions, rootId, unknownId, decision({ kind: 'review', childId: 'msn_absente' }));
    const unusable = refused(authorize(open.missions, rootId, absent));
    assert.equal(!unusable.ok && unusable.code, 'stale');
    assert.match(!unusable.ok ? unusable.message : '', /n’appartient pas.*Budget commun atteint : 8 essais sur 8/);
    useBudgetUpTo(open.missions, rootId, unknownId, 19);
    const last = leadInspection(open.missions, rootId, unknownId, STEP);
    const outcome = refused(authorize(open.missions, rootId, last));
    assert.deepEqual(!outcome.ok && [outcome.code, outcome.message], ['budget',
      'Budget commun atteint : 20 essais sur 20. Le plafond ne permet pas d’en accorder assez : vérifiez le dossier, puis créez une nouvelle mission.']);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

const QUESTION = 'Quel format pour le rapport ?';
const ASK = decision({ kind: 'ask', question: QUESTION });
const answer = (missions: Missions, missionId: string, note: string) =>
  ok(missions.dispatch({ ...protocol.continueCommand(detail(missions, missionId), note), requestId: rid() }, nova));

test('a question asked by the lead’s inspection is shown with one next step, and its answer carries it to a new read-only turn', () => {
  const box = sandbox();
  let open = registries(box);
  try {
    const { rootId, unknownId } = unknownLead(open.missions, box);
    const asked = leadInspection(open.missions, rootId, unknownId, ASK);
    const m = detail(open.missions, rootId);
    assert.equal(m.waiting, `Question du responsable : ${QUESTION} Répondez-lui dans une précision.`);
    assert.deepEqual([m.authorizeBlocked, m.can.authorize, m.can.continue], [m.waiting, null, true]);
    refused(authorize(open.missions, rootId, asked));
    answer(open.missions, rootId, 'EN_TEXTE');
    stopMission(open.missions, rootId);
    open.close();
    open = registries(box);
    answer(open.missions, rootId, 'EN_MARKDOWN');
    const next = claimed(open.missions);
    assert.deepEqual([next.sandbox, next.inspects], ['read-only', unknownId]);
    for (const part of [QUESTION, 'EN_MARKDOWN']) assert.ok(next.input.includes(part), `${part}: ${next.input}`);
    completed(open.missions, next, STEP);
    assert.equal(detail(open.missions, rootId).can.authorize, next.attemptId);
    answer(open.missions, rootId, 'Une remarque de plus.');
    assert.ok(!claimed(open.missions).input.includes(QUESTION), 'a question already answered is not asked again');
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

test('a question over a spent budget asks for attempts, not for an answer that could not leave', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { rootId, unknownId } = unknownLead(open.missions, box);
    useBudgetUpTo(open.missions, rootId, unknownId, 7);
    leadInspection(open.missions, rootId, unknownId, ASK);
    assert.equal(detail(open.missions, rootId).waiting,
      `Question du responsable : ${QUESTION} Budget commun atteint : 8 essais sur 8. Accordez-en 4 de plus pour continuer.`);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

test('a question about an earlier goal is no longer the current one', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { rootId, unknownId } = unknownLead(open.missions, box);
    leadInspection(open.missions, rootId, unknownId, ASK);
    ok(revise(open.missions, rootId, 'Coordonne autrement.', false));
    assert.doesNotMatch(detail(open.missions, rootId).authorizeBlocked ?? '', /Question du responsable/);
    answer(open.missions, rootId, 'EN_MARKDOWN');
    assert.ok(!claimed(open.missions).input.includes(QUESTION));
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

for (const named of [false, true]) {
  test('a delayed answer cannot name another question after restart, attempt included: ' + named, () => {
    const box = sandbox();
    let open = registries(box);
    try {
      const { rootId, unknownId } = unknownLead(open.missions, box);
      const first = leadInspection(open.missions, rootId, unknownId, ASK);
      const command = { type: 'mission.continue' as const, requestId: rid(), missionId: rootId, note: 'Non', ...(named ? { attemptId: first } : {}) };
      leadInspection(open.missions, rootId, unknownId, decision({ kind: 'ask', question: 'Garder les brouillons ?' }));
      open.close();
      open = registries(box);
      const stale = refused(open.missions.dispatch(command, nova));
      if (!stale.ok) assert.equal(stale.code, 'stale');
      assert.equal(open.missions.claimNext(), null);
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}


test('a final check refused before execution stops invalidating another inspection before Git finishes', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { id, inspectionId, final } = inspectedBesideFinalCheck(open.missions, box);
    const check = { ...CHECKED, exitCode: null, error: 'Commande refusée.' };
    open.missions.finish(final, { kind: 'completed', finalText: null, threadId: '', turnId: '' });
    open.missions.recordCheck(final, check, false);
    assert.equal(detail(open.missions, id).can.authorize, inspectionId);
    open.missions.verified(final, { check, observed: OBSERVED, end: 'done' });
    assert.equal(detail(open.missions, id).can.authorize, inspectionId);
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

test('a delayed wake cannot cover a later attempt of a step that the root has not seen', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const rootId = coordinatedRoot(open.missions, box);
    completed(open.missions, claimed(open.missions), STEP);
    const step = claimed(open.missions);
    const failStep = (claim: AttemptClaim) => {
      departed(open.missions, claim);
      open.missions.finish(claim, { kind: 'failed', code: 'turn_failed', message: 'Échec.', effects: true });
    };
    failStep(step);
    const shown = detail(open.missions, rootId);
    const queued = { ...protocol.resumeCommand(shown), requestId: rid() };
    ok(resume(open.missions, step.missionId));
    failStep(claimed(open.missions));
    assert.equal(detail(open.missions, rootId).attempts.at(-1)?.id, shown.attempts.at(-1)?.id);
    refused(open.missions.dispatch(queued, nova));
    assert.equal(open.missions.claimNext(), null);
    ok(open.missions.dispatch({ ...protocol.resumeCommand(detail(open.missions, rootId)), requestId: rid() }, nova));
  } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
});

for (const action of ['mission.resume', 'mission.continue'] as const) {
  test(`an older ${action} naming only the lead cannot cover a step retried after an accord`, () => {
    const box = sandbox();
    const open = registries(box);
    try {
      const m = open.missions;
      const { rootId, unknownId } = unknownLead(m, box);
      grant(m, rootId);
      const inspection = leadInspection(m, rootId, unknownId, STEP);
      ok(authorize(m, rootId, inspection));
      completed(m, claimed(m), decision({ title: 'Étape après accord', goal: 'Faire le bilan.' }));
      const step = claimed(m);
      const fail = (claim: AttemptClaim) => {
        departed(m, claim);
        m.finish(claim, { kind: 'failed', code: 'turn_failed', message: 'Échec.', effects: true });
      };
      fail(step);
      const shown = detail(m, rootId);
      const stale = {
        type: action, missionId: rootId, requestId: rid(), attemptId: shown.attempts.at(-1)?.id,
        ...(action === 'mission.continue' ? { note: 'Oui' } : {})
      };
      ok(resume(m, step.missionId));
      fail(claimed(m));
      const current = detail(m, rootId);
      assert.equal(current.attempts.at(-1)?.id, stale.attemptId);
      assert.notEqual(shown.tree?.used, current.tree?.used);
      const result = refused(m.dispatch(stale, nova));
      if (!result.ok) assert.equal(result.code, 'stale');
      assert.equal(m.claimNext(), null);
      ok(m.dispatch({ ...stale, requestId: rid(), treeUsed: current.tree?.used }, nova));
      assert.equal(claimed(m).sandbox, 'read-only');
    } finally { open.close(); rmSync(box.base, { recursive: true, force: true }); }
  });
}
