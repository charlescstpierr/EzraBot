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
import type { AgentOutcome, MissionDetail, ObservedView } from '../src/agent-protocol.js';
import { createAgentWorker } from '../src/agent-worker.js';
import { loadMascots } from '../src/domain.js';
import { openMissions, type AttemptClaim, type Missions } from '../src/missions.js';
import { openStore } from '../src/store.js';

// #426: after an unknown result, a resume first inspects the folder in read-only; writing again needs a distinct accord on that inspection.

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

/** The sandbox of every turn and check the fake App Server received, in order. */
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
  return claim;
};
const authorize = (missions: Missions, missionId: string, inspectionId: string, requestId = rid()) =>
  missions.dispatch({ type: 'mission.authorize', requestId, missionId, inspectionId }, nova);
const resume = (missions: Missions, missionId: string, requestId = rid()) => missions.dispatch({ type: 'mission.resume', requestId, missionId }, nova);

function departed(missions: Missions, claim: AttemptClaim): void {
  if (claim.kind === 'final') return;
  missions.bindThread(claim, claim.threadId ?? 'thread-1', 'fake-sol', 'low');
  assert.deepEqual(missions.depart(claim), { ok: true });
  missions.bindTurn(claim, `turn-${claim.attemptId}`);
}
function completed(missions: Missions, claim: AttemptClaim, finalText: string | null): void {
  departed(missions, claim);
  assert.equal(missions.finish(claim, { kind: 'completed', finalText, threadId: 'x', turnId: 'y' }), 'verifying');
  assert.equal(missions.verified(claim, { check: null, observed: OBSERVED, end: 'done' }), 'completed');
}
function interrupted(missions: Missions, claim: AttemptClaim): void {
  departed(missions, claim);
  assert.equal(missions.finish(claim, { kind: 'interrupted', message: 'Connexion perdue après la modification.' }), 'interrupted');
  missions.setObserved(claim.attemptId, OBSERVED);
}

/** A direct mission whose first attempt wrote, then lost its connection before Codex confirmed the end. */
function unknownAfterWrite(missions: Missions, box: Box, checkCommand = 'make-report', goal = 'Ajoute une page contact.'): string {
  const project = missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand });
  assert.ok(project.ok);
  const mission = ok(missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.id, goal, model: null, effort: null }));
  assert.ok(mission.ok);
  interrupted(missions, claimed(missions));
  return mission.id;
}

/** Runs every queued attempt on the real worker and engine over the fake App Server. */
async function drain(box: Box, missions: Missions, scenario = 'edit'): Promise<void> {
  process.env.MINO_TEST_TURN_PROBE = box.probe;
  const engine = createAgentEngine({ command: process.execPath, args: [fixture, scenario], tmpDir: join(box.dataDir, 'agent-tmp'), clientVersion: 'test', interruptGraceMs: 300 });
  const worker = createAgentWorker({ missions, engine, sandbox: null });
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
      assert.equal(m.resumeInspects, true);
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
    assert.equal(m.resumeInspects, false);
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
    assert.equal(detail(open.missions, rootId).resumeInspects, true);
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
