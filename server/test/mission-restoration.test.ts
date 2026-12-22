import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { AgentEngine, ExecInput, ExecOutcome } from '../src/agent-engine.js';
import type { ObservedView } from '../src/agent-protocol.js';
import { createAgentWorker } from '../src/agent-worker.js';
import { loadMascots } from '../src/domain.js';
import { openMissions, type AttemptClaim, type CoordinationDeps, type Missions } from '../src/missions.js';
import { openStore } from '../src/store.js';
import { UNDO_V36 } from './fixtures/undo-v36.js';
import { UNDO_V38 } from './fixtures/undo-v38.js';
import { UNDO_V39 } from './fixtures/undo-v39.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const OBSERVED: ObservedView = { git: true, head: null, status: [], diffStat: '', at: '2026-12-21T00:00:00.000Z', error: null, changedDuringAttempt: [] };
const deps: CoordinationDeps = { bot: () => ({ botId: 'nova', name: 'Nova', shape: 'cloud', color: '#5b7bd5' }), origin: () => null };
const decision = (fields: Record<string, unknown>) => JSON.stringify({
  kind: 'delegate', why: 'Étape suivante.', childId: null, title: null, goal: null, note: null, question: null, summary: null, limits: null, evidence: [], ...fields,
});

function sandbox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mino-mission-restoration-')));
  const home = join(base, 'home');
  const project = join(home, 'projets', 'site');
  const dataDir = join(base, 'mino', 'data');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  writeFileSync(join(project, 'marquer.cjs'), "require('node:fs').appendFileSync('effets.txt', 'x');");
  execFileSync('git', ['add', '.'], { cwd: project });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: project });
  return { base, home, project, dataDir, minoRoot: join(base, 'mino'), chatDb: join(dataDir, 'mino.sqlite'), missionsDb: join(dataDir, 'missions.sqlite') };
}
type Box = ReturnType<typeof sandbox>;

function registries(box: Box, now = () => new Date().toISOString()) {
  const store = openStore({ path: box.chatDb, mascots, now });
  const missions = openMissions({ path: box.missionsDb, minoRoot: box.minoRoot, dataDir: box.dataDir, home: box.home, admission: store.admission, now });
  missions.recoverInterrupted();
  store.recoverInterrupted();
  return { store, missions, close() { missions.close(); store.close(); } };
}

function reopened<T>(box: Box, body: (missions: Missions) => T): T {
  const open = registries(box);
  try { return body(open.missions); } finally { open.close(); }
}

function backupOf(box: Box): () => void {
  const copy = join(box.base, `${randomUUID()}.sqlite`);
  copyFileSync(box.missionsDb, copy);
  return () => {
    copyFileSync(copy, box.missionsDb);
    for (const companion of ['-wal', '-shm']) rmSync(box.missionsDb + companion, { force: true });
  };
}

const ask = (missions: Missions, command: Record<string, unknown>) => missions.dispatch({ requestId: randomUUID(), ...command }, deps);
function done(missions: Missions, command: Record<string, unknown>): string {
  const outcome = ask(missions, command);
  assert.ok(outcome.ok, JSON.stringify(outcome));
  return outcome.id;
}
function detailOf(missions: Missions, id: string) {
  const detail = missions.detail(id);
  assert(detail);
  return detail;
}
function claimed(missions: Missions): AttemptClaim {
  const claim = missions.claimNext();
  assert(claim, 'an attempt is queued');
  missions.setBaseline(claim, OBSERVED);
  return claim;
}
function departed(missions: Missions, claim: AttemptClaim): void {
  missions.bindThread(claim, claim.threadId ?? `thread-${claim.missionId}`, 'fake-sol', 'low');
  assert.deepEqual(missions.depart(claim), { ok: true });
}
function ended(missions: Missions, claim: AttemptClaim, finalText = 'Rapport.'): void {
  const turnId = `turn-${claim.attemptId}`;
  missions.bindTurn(claim, turnId);
  assert.equal(missions.finish(claim, { kind: 'completed', finalText, threadId: `thread-${claim.missionId}`, turnId }), 'verifying');
  assert.equal(missions.verified(claim, { check: null, observed: OBSERVED, end: 'done' }), 'completed');
}
function turn(missions: Missions, finalText?: string): AttemptClaim {
  const claim = claimed(missions);
  departed(missions, claim);
  ended(missions, claim, finalText);
  return claim;
}
const project = (missions: Missions, box: Box, checkCommand = '') => done(missions, { type: 'project.add', path: box.project, checkCommand });
function finishedMission(missions: Missions, projectId: string): string {
  const id = done(missions, { type: 'mission.create', projectId, goal: 'Ajoute une page.', model: null, effort: null });
  turn(missions);
  return id;
}
const coordinated = (missions: Missions, projectId: string) =>
  done(missions, { type: 'mission.create', projectId, goal: 'Livre le site.', model: null, effort: null, mode: 'coordinated', leadBotId: 'nova' });

function reservations(box: Box): number {
  const db = new DatabaseSync(box.chatDb, { readOnly: true });
  try { return Number(db.prepare('SELECT COUNT(*) AS n FROM reservations').get()?.n); } finally { db.close(); }
}

type Stage = 'queued' | 'reserved' | 'departed' | 'ended';
function advance(missions: Missions, stage: Stage): void {
  if (stage === 'queued') return;
  const claim = claimed(missions);
  if (stage === 'reserved') return;
  departed(missions, claim);
  if (stage === 'ended') ended(missions, claim);
}

for (const stage of ['departed', 'ended'] as const) {
  test(`a restored registry that lost a later ${stage} attempt never validates the earlier result, and offers a read-only inspection`, () => {
    const box = sandbox();
    let open = registries(box);
    const projectId = project(open.missions, box);
    const other = finishedMission(open.missions, projectId);
    const id = finishedMission(open.missions, projectId);
    const old = detailOf(open.missions, id).can.accept;
    assert(old);
    open.close();
    const restore = backupOf(box);
    open = registries(box);
    done(open.missions, { type: 'mission.continue', missionId: id, note: 'Encore.' });
    advance(open.missions, stage);
    open.close();
    restore();

    for (let restart = 0; restart < 2; restart += 1) {
      reopened(box, missions => {
        const mission = detailOf(missions, id);
        assert.equal(mission.status, 'interrupted');
        assert.equal(mission.can.accept, null);
        assert.equal(mission.attempts.length, 2, 'the lost attempt is counted once');
        assert.match(mission.attempts.at(-1)?.errorMessage ?? '', /copie restaurée/);
        assert.equal(ask(missions, { type: 'mission.accept', missionId: id, attemptId: old }).ok, false);
        assert.equal(missions.claimNext(), null, 'nothing leaves without a request');
      });
    }
    reopened(box, missions => {
      const lost = detailOf(missions, id).can.inspect;
      assert(lost);
      done(missions, { type: 'mission.inspect', missionId: id, unknownId: lost });
      assert.equal(claimed(missions).sandbox, 'read-only');
      const result = detailOf(missions, other).can.accept;
      done(missions, { type: 'mission.accept', missionId: other, attemptId: result });
    });
    rmSync(box.base, { recursive: true, force: true });
  });
}

for (const stage of ['queued', 'reserved'] as const) {
  test(`a restored registry that lost an attempt only ${stage} still validates the earlier result`, () => {
    const box = sandbox();
    let open = registries(box);
    const id = finishedMission(open.missions, project(open.missions, box));
    open.close();
    const restore = backupOf(box);
    open = registries(box);
    done(open.missions, { type: 'mission.continue', missionId: id, note: 'Encore.' });
    advance(open.missions, stage);
    open.close();
    restore();
    reopened(box, missions => assert.equal(detailOf(missions, id).attempts.length, 1));
    reopened(box, missions => done(missions, { type: 'mission.accept', missionId: id, attemptId: detailOf(missions, id).can.accept }));
    rmSync(box.base, { recursive: true, force: true });
  });
}

type Check = 'confirmed' | 'cut after the effect' | 'cut before the effect';
/** Runs the queue through the real worker; the check is a real local process that adds one character to a file. */
async function drain(box: Box, check: Check): Promise<void> {
  const open = registries(box);
  const exec = async ({ argv, cwd }: ExecInput): Promise<ExecOutcome> => {
    if (argv[0] === 'git') return { kind: 'exited', exitCode: 0, stdout: execFileSync('git', argv.slice(1), { cwd, encoding: 'utf8' }), stderr: '' };
    assert.deepEqual(argv, ['node', 'marquer.cjs']);
    if (check === 'cut before the effect') throw new Error('coupure');
    execFileSync(process.execPath, ['marquer.cjs'], { cwd });
    if (check === 'cut after the effect') throw new Error('coupure');
    return { kind: 'exited', exitCode: 0, stdout: '', stderr: '' };
  };
  const engine = { run: () => Promise.reject(new Error('tour de modèle inattendu')), exec, close: async () => {} } as unknown as AgentEngine;
  const worker = createAgentWorker({ missions: open.missions, engine, sandbox: null });
  try {
    worker.kick();
    await worker.idle();
  } finally {
    await worker.close();
    open.close();
  }
}
const effects = (box: Box) => existsSync(join(box.project, 'effets.txt')) ? readFileSync(join(box.project, 'effets.txt'), 'utf8').length : 0;

/** A coordinated mission whose final check is queued, with the registry backed up before or after the decision that queued it. */
function finalCheckQueued(box: Box, backup: 'with the check queued' | 'before its decision') {
  const open = registries(box);
  const { missions } = open;
  const rootId = coordinated(missions, project(missions, box, 'node marquer.cjs'));
  turn(missions, decision({ title: 'Étape', goal: 'Fais la page.' }));
  const step = claimed(missions);
  departed(missions, step);
  missions.bindTurn(step, 'turn-step');
  assert.equal(missions.finish(step, { kind: 'completed', finalText: 'Fait.', threadId: 'thread-step', turnId: 'turn-step' }), 'verifying');
  missions.verified(step, { check: { command: ['node', 'marquer.cjs'], exitCode: 0, output: '', at: OBSERVED.at, error: null }, observed: OBSERVED, end: 'done' });
  open.close();
  const early = backupOf(box);
  const again = registries(box);
  turn(again.missions, decision({ kind: 'finish', summary: 'Site livré.', limits: 'Aucune.', evidence: [{ childId: step.missionId, attemptId: step.attemptId }] }));
  again.close();
  return { rootId, restore: backup === 'before its decision' ? early : backupOf(box) };
}

for (const check of ['confirmed', 'cut after the effect', 'cut before the effect'] as const) {
  test(`a restored registry never repeats a final check that was ${check}, and bills no turn for it`, async () => {
    const box = sandbox();
    const { rootId, restore } = finalCheckQueued(box, 'with the check queued');
    const billed = reservations(box);
    await drain(box, check);
    const ran = effects(box);
    assert.equal(ran, check === 'cut before the effect' ? 0 : 1);
    const used = reopened(box, missions => detailOf(missions, rootId).tree?.used);
    restore();

    for (let restart = 0; restart < 2; restart += 1) {
      await drain(box, 'confirmed');
      assert.equal(effects(box), ran, 'the check does not run again without a request');
      reopened(box, missions => {
        const root = detailOf(missions, rootId);
        assert.deepEqual([root.status, root.can.accept, root.can.resume, root.tree?.used], ['waiting', null, true, used]);
        assert.match(root.waiting ?? '', /résultat est inconnu/i);
      });
    }
    assert.equal(reservations(box), billed);
    reopened(box, missions => {
      done(missions, { type: 'mission.resume', missionId: rootId });
      assert.equal(claimed(missions).kind, 'lead');
    });
    rmSync(box.base, { recursive: true, force: true });
  });
}

test('a final check still queued in a healthy restored registry runs once', async () => {
  const box = sandbox();
  const { rootId, restore } = finalCheckQueued(box, 'with the check queued');
  restore();
  await drain(box, 'confirmed');
  await drain(box, 'confirmed');
  assert.equal(effects(box), 1);
  reopened(box, missions => done(missions, { type: 'mission.accept', missionId: rootId, attemptId: detailOf(missions, rootId).can.accept }));
  rmSync(box.base, { recursive: true, force: true });
});

test('a restored registry that lost the final check itself shows it as unknown and starts nothing', async () => {
  const box = sandbox();
  const { rootId, restore } = finalCheckQueued(box, 'before its decision');
  await drain(box, 'cut after the effect');
  restore();
  for (let restart = 0; restart < 2; restart += 1) {
    await drain(box, 'confirmed');
    assert.equal(effects(box), 1);
    reopened(box, missions => {
      const root = detailOf(missions, rootId);
      assert.equal(root.can.accept, null);
      assert.deepEqual([root.attempts.at(-1)?.kind, root.attempts.at(-1)?.state], ['final', 'interrupted']);
      assert.match(root.waiting ?? '', /copie restaurée/);
    });
  }
  rmSync(box.base, { recursive: true, force: true });
});

for (const stage of ['reserved', 'departed', 'ended'] as const) {
  test(`a restored registry without a whole step that was ${stage} ${stage === 'reserved' ? 'lets' : 'does not let'} the lead be woken`, () => {
    const box = sandbox();
    const open = registries(box);
    const projectId = project(open.missions, box);
    const other = finishedMission(open.missions, projectId);
    const rootId = coordinated(open.missions, projectId);
    turn(open.missions, decision({ kind: 'ask', question: 'Quelle page ?' }));
    done(open.missions, { type: 'mission.continue', missionId: rootId, note: 'La page contact.' });
    open.close();
    const restore = backupOf(box);
    const later = registries(box);
    turn(later.missions, decision({ title: 'Étape', goal: 'Fais la page.' }));
    const stepId = detailOf(later.missions, rootId).children[0]?.id;
    advance(later.missions, stage);
    later.close();
    restore();

    for (let restart = 0; restart < 2; restart += 1) {
      reopened(box, missions => {
        const root = detailOf(missions, rootId);
        assert.equal(missions.claimNext(), null);
        assert.equal(root.can.resume, stage === 'reserved');
        assert.deepEqual(root.children.map(child => [child.id, child.status]), stage === 'reserved' ? [] : [[stepId, 'interrupted']]);
        if (stage === 'reserved') return;
        assert.match(root.waiting ?? '', /consigne.*disparu.*créez une nouvelle mission/i);
        const step = detailOf(missions, stepId ?? '');
        assert.deepEqual([step.can.resume, step.can.inspect, step.can.continue, step.can.revise], [false, null, false, false], 'a step without its instructions cannot be redone');
        assert.match(step.attempts.at(-1)?.errorMessage ?? '', /copie restaurée/);
      });
    }
    reopened(box, missions => {
      assert.equal(ask(missions, { type: 'mission.resume', missionId: rootId }).ok, stage === 'reserved');
      assert.equal(missions.claimNext()?.kind, stage === 'reserved' ? 'lead' : undefined);
      done(missions, { type: 'mission.accept', missionId: other, attemptId: detailOf(missions, other).can.accept });
    });
    rmSync(box.base, { recursive: true, force: true });
  });
}

test('a departure of an earlier version, without the link to its coordinated mission, is kept but invents no step', () => {
  const box = sandbox();
  const open = registries(box);
  const rootId = coordinated(open.missions, project(open.missions, box));
  turn(open.missions, decision({ kind: 'ask', question: 'Quelle page ?' }));
  open.close();
  const restore = backupOf(box);
  const later = registries(box);
  done(later.missions, { type: 'mission.continue', missionId: rootId, note: 'La page contact.' });
  turn(later.missions, decision({ title: 'Étape', goal: 'Fais la page.' }));
  advance(later.missions, 'departed');
  later.close();
  restore();
  const old = new DatabaseSync(box.chatDb);
  old.exec(`${UNDO_V36} PRAGMA user_version = 35;`);
  old.close();

  const billed = reservations(box);
  reopened(box, missions => {
    const root = detailOf(missions, rootId);
    assert.deepEqual(root.children, []);
    assert.equal(root.attempts.at(-1)?.state, 'interrupted', 'the lead turn names its own mission');
  });
  assert.equal(reservations(box), billed);
  rmSync(box.base, { recursive: true, force: true });
});

for (const accepted of [false, true]) {
  test(`a missing step takes priority over an earlier ${accepted ? 'acceptance' : 'unknown step'} on both restarts`, () => {
    const box = sandbox();
    try {
      const open = registries(box);
      const m = open.missions;
      const rootId = coordinated(m, project(m, box));
      turn(m, decision({ title: 'Étape initiale', goal: 'Faire la page.' }));
      const first = turn(m);
      if (accepted) {
        const evidence = [{ childId: first.missionId, attemptId: first.attemptId }];
        turn(m, decision({ kind: 'finish', summary: 'Page livrée.', limits: 'Aucune.', evidence }));
        const final = claimed(m);
        assert.equal(final.kind, 'final');
        assert.equal(m.finish(final, { kind: 'completed', finalText: '', threadId: '', turnId: '' }), 'verifying');
        assert.equal(m.verified(final, { check: null, observed: OBSERVED, end: 'done' }), 'completed');
        done(m, { type: 'mission.accept', missionId: rootId, attemptId: detailOf(m, rootId).can.accept });
      } else {
        turn(m, decision({ kind: 'ask', question: 'Continuer ?' }));
      }
      open.close();
      const restore = backupOf(box);
      const later = registries(box);
      if (accepted) {
        done(later.missions, { type: 'mission.revise', missionId: rootId, goal: 'Livre la suite.', start: true });
      } else {
        done(later.missions, { type: 'mission.continue', missionId: first.missionId, note: 'Complète la page.' });
        turn(later.missions);
      }
      turn(later.missions, decision({ title: 'Étape perdue', goal: 'Faire la suite.' }));
      const second = claimed(later.missions);
      departed(later.missions, second);
      later.close();
      restore();
      for (let restart = 0; restart < 2; restart++) reopened(box, missions => {
        const root = detailOf(missions, rootId);
        assert.match(root.waiting ?? '', /consigne.*disparu.*créez une nouvelle mission/i);
        assert.equal(root.acceptedAttemptId, null);
        assert.equal(root.can.accept, null);
        assert.equal(root.can.resume, false);
        assert.equal(detailOf(missions, second.missionId).status, 'interrupted');
        assert.equal(detailOf(missions, first.missionId).can.inspect, null);
        assert.equal(missions.claimNext(), null);
      });
    } finally { rmSync(box.base, { recursive: true, force: true }); }
  });
}

type Turn = { says: string | null; writes?: string };
const CUT: Turn = { says: null };
const DRAFT = 'brouillon.txt';
const draftOf = (box: Box) => readFileSync(join(box.project, DRAFT), 'utf8');

/** Runs the queue through the real worker: a simulated turn that may write really replaces the untracked draft. Returns the sandbox of each departure. */
async function play(box: Box, turns: Turn[], now?: () => string): Promise<string[]> {
  const open = registries(box, now);
  const left: string[] = [];
  const engine: Pick<AgentEngine, 'exec' | 'run' | 'close'> = {
    exec: async ({ argv: [command = '', ...args], cwd }) => ({ kind: 'exited', exitCode: 0, stdout: execFileSync(command, args, { cwd, encoding: 'utf8' }), stderr: '' }),
    close: async () => {},
    run: async input => {
      const next = turns.shift();
      assert(next, 'no other turn is expected');
      const threadId = input.threadId ?? `thread-${randomUUID()}`;
      input.onThread(threadId, 'fake-sol', 'low');
      const departure = input.depart();
      if (!departure.ok) return { kind: 'failed', code: 'admission_refused', message: departure.reason, effects: false };
      left.push(input.sandbox);
      const turnId = `turn-${randomUUID()}`;
      input.onTurn(turnId);
      if (next.writes !== undefined && input.sandbox === 'workspace-write') writeFileSync(join(input.cwd, DRAFT), next.writes);
      return next.says === null ? { kind: 'interrupted', message: 'coupure' } : { kind: 'completed', finalText: next.says, threadId, turnId };
    },
  };
  const worker = createAgentWorker({ missions: open.missions, engine: engine as AgentEngine, sandbox: null });
  try {
    worker.kick();
    await worker.idle();
  } finally {
    await worker.close();
    open.close();
  }
  return left;
}

const direct = (missions: Missions, projectId: string, goal: string) =>
  done(missions, { type: 'mission.create', projectId, goal, model: null, effort: null });

function folder(box: Box, name: string): string {
  const path = join(box.home, 'projets', name);
  mkdirSync(path);
  execFileSync('git', ['init', '-q'], { cwd: path });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init', '--allow-empty'], { cwd: path });
  return path;
}

async function inspected(box: Box, missionId: string): Promise<string> {
  reopened(box, missions => done(missions, { type: 'mission.inspect', missionId, unknownId: detailOf(missions, missionId).can.inspect }));
  assert.deepEqual(await play(box, [{ says: 'Constat.' }]), ['read-only']);
  const inspectionId = reopened(box, missions => detailOf(missions, missionId).can.authorize);
  assert(inspectionId);
  return inspectionId;
}

/** A mission cut after its departure, then inspected, in a folder that already holds an untracked draft. */
async function cutThenInspected(box: Box) {
  writeFileSync(join(box.project, DRAFT), 'avant');
  const projectId = reopened(box, missions => project(missions, box));
  const missionId = reopened(box, missions => direct(missions, projectId, 'Écris A.'));
  await play(box, [CUT]);
  reopened(box, missions => done(missions, { type: 'mission.budget', missionId }));
  return { projectId, missionId, inspectionId: await inspected(box, missionId) };
}

const authorize = (missionId: string, inspectionId: string) => ({ type: 'mission.authorize', missionId, inspectionId });

/** The older inspection starts nothing on two restarts and says why. A new one is valid, stays valid, and starts one write. */
async function onlyANewInspectionAuthorizes(box: Box, missionId: string, inspectionId: string): Promise<void> {
  const kept = draftOf(box);
  const known = reopened(box, missions => missions.view().missions.length);
  for (let restart = 0; restart < 2; restart += 1) {
    assert.deepEqual(await play(box, [{ says: 'Repris.', writes: 'écrasé par A' }]), [], 'nothing leaves');
    reopened(box, missions => {
      const refused = ask(missions, authorize(missionId, inspectionId));
      assert(!refused.ok);
      assert.equal(refused.code, 'stale');
      const mission = detailOf(missions, missionId);
      assert.equal(mission.can.authorize, null);
      assert.match(mission.authorizeBlocked ?? '', /a pu écrire.*Refaites un constat en lecture seule/);
      assert.equal(missions.view().missions.length, known, 'no mission is invented');
    });
  }
  assert.equal(draftOf(box), kept);
  const fresh = await inspected(box, missionId);
  reopened(box, () => {});
  reopened(box, missions => done(missions, authorize(missionId, fresh)));
  assert.deepEqual(await play(box, [{ says: 'Repris.', writes: 'repris par A' }]), ['workspace-write']);
  assert.equal(draftOf(box), 'repris par A');
}

const YESTERDAY = () => new Date(Date.now() - 86_400_000).toISOString();

for (const accord of ['not given', 'queued'] as const) {
  test(`an accord ${accord} never overwrites the work of a mission that the restored registry lost, whatever the clock said`, async () => {
    const box = sandbox();
    const { projectId, missionId, inspectionId } = await cutThenInspected(box);
    if (accord === 'queued') reopened(box, missions => done(missions, authorize(missionId, inspectionId)));
    const restore = backupOf(box);
    reopened(box, missions => {
      if (accord === 'queued') done(missions, { type: 'mission.stop', missionId });
      direct(missions, projectId, 'Écris B.');
    });
    assert.deepEqual(await play(box, [{ says: 'Fait.', writes: 'écrit par B' }], YESTERDAY), ['workspace-write']);
    restore();
    reopened(box, () => {});
    restore();
    await onlyANewInspectionAuthorizes(box, missionId, inspectionId);
  });
}

const finished = (children: { id: string; attemptId: string | null }[]) => decision({
  kind: 'finish', summary: 'Livré.', limits: 'Aucune.', evidence: children.map(child => ({ childId: child.id, attemptId: child.attemptId })),
});

/** A whole coordinated mission in this project: its lead, a step that writes, then the final check. */
async function coordinatedWork(box: Box, projectId: string, writes: string): Promise<void> {
  const rootId = reopened(box, missions => {
    done(missions, { type: 'project.update', projectId, checkCommand: 'git status' });
    return coordinated(missions, projectId);
  });
  await play(box, [{ says: decision({ title: 'Étape', goal: 'Écris B.' }) }, { says: 'Fait.', writes }, { says: decision({ kind: 'ask', question: 'Finir ?' }) }]);
  const children = reopened(box, missions => {
    done(missions, { type: 'mission.continue', missionId: rootId, note: 'Oui.', attemptId: detailOf(missions, rootId).attempts.at(-1)?.id });
    return detailOf(missions, rootId).children.map(({ id }) => ({ id, attemptId: detailOf(missions, id).attempts.at(-1)?.id ?? null }));
  });
  await play(box, [{ says: finished(children) }]);
  reopened(box, missions => assert.equal(detailOf(missions, rootId).attempts.at(-1)?.check?.exitCode, 0, 'the final check ran'));
}

test('a whole coordinated mission lost with the registry also invalidates the inspection', async () => {
  const box = sandbox();
  const { projectId, missionId, inspectionId } = await cutThenInspected(box);
  const restore = backupOf(box);
  await coordinatedWork(box, projectId, 'écrit par B');
  restore();
  assert.equal(draftOf(box), 'écrit par B');
  await onlyANewInspectionAuthorizes(box, missionId, inspectionId);
});

test('a lost read-only review of a known mission does not invalidate another mission’s inspection', async () => {
  const box = sandbox();
  const reviewed = reopened(box, missions => finishedMission(missions, project(missions, box)));
  const { missionId, inspectionId } = await cutThenInspected(box);
  const restore = backupOf(box);
  reopened(box, missions => done(missions, { type: 'mission.review', missionId: reviewed }));
  assert.deepEqual(await play(box, [{ says: 'Relu.' }]), ['read-only']);
  restore();
  reopened(box, missions => {
    const lost = detailOf(missions, reviewed);
    assert.equal(lost.status, 'interrupted');
    assert.equal(lost.can.accept, null);
    assert.equal(lost.attempts.at(-1)?.sandbox, 'read-only');
    assert.equal(detailOf(missions, missionId).can.authorize, inspectionId);
  });
  reopened(box, missions => done(missions, authorize(missionId, inspectionId)));
  assert.deepEqual(await play(box, [{ says: 'Repris.' }]), ['workspace-write']);
});

test('the same folder is recognized when the lost work ran under another registration of it', async () => {
  const box = sandbox();
  reopened(box, () => {});
  const empty = backupOf(box);
  const { missionId, inspectionId } = await cutThenInspected(box);
  const restore = backupOf(box);
  empty();
  reopened(box, missions => direct(missions, project(missions, box), 'Écris B.'));
  await play(box, [{ says: 'Fait.', writes: 'écrit par B' }]);
  restore();
  await onlyANewInspectionAuthorizes(box, missionId, inspectionId);
});

const HARMLESS: Record<string, (box: Box, projectId: string) => Promise<void>> = {
  'only read this folder': async (box, projectId) => {
    reopened(box, missions => coordinated(missions, projectId));
    assert.deepEqual(await play(box, [{ says: decision({ kind: 'ask', question: 'Quelle page ?' }) }]), ['read-only']);
  },
  'never left': async (box, projectId) => reopened(box, missions => {
    direct(missions, projectId, 'Écris B.');
    advance(missions, 'reserved');
  }),
  'wrote and ran its final check in another project': async box => {
    const path = folder(box, 'autre');
    await coordinatedWork(box, reopened(box, missions => done(missions, { type: 'project.add', path, checkCommand: '' })), 'écrit ailleurs');
    assert.equal(readFileSync(join(path, DRAFT), 'utf8'), 'écrit ailleurs');
  },
};

for (const [what, lost] of Object.entries(HARMLESS)) {
  test(`a lost mission that ${what} leaves the inspection valid`, async () => {
    const box = sandbox();
    const { projectId, missionId, inspectionId } = await cutThenInspected(box);
    const restore = backupOf(box);
    await lost(box, projectId);
    restore();
    reopened(box, () => {});
    reopened(box, missions => done(missions, authorize(missionId, inspectionId)));
    assert.deepEqual(await play(box, [{ says: 'Repris.', writes: 'repris par A' }]), ['workspace-write']);
  });
}

function altered(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try { db.exec(sql); } finally { db.close(); }
}

for (const [version, undo] of [[37, UNDO_V38], [38, UNDO_V39]] as const) {
  test(`a lost v${version} departure names no folder and ends each earlier inspection once`, async () => {
    const box = sandbox();
    const { missionId, inspectionId } = await cutThenInspected(box);
    const restore = backupOf(box);
    const path = folder(box, 'autre');
    reopened(box, missions => direct(missions, done(missions, { type: 'project.add', path, checkCommand: '' }), 'Écris B.'));
    await play(box, [{ says: 'Fait.', writes: 'écrit ailleurs' }]);
    restore();
    altered(box.chatDb, `${undo} PRAGMA user_version = ${version};`);
    altered(box.missionsDb, 'DROP TABLE lost_writes; ALTER TABLE projects DROP COLUMN lost_write_rev;');
    await onlyANewInspectionAuthorizes(box, missionId, inspectionId);
  });

  test(`an upgrade from v${version} that lost nothing keeps the inspection made before the upgrade`, async () => {
    const box = sandbox();
    const { projectId, missionId, inspectionId } = await cutThenInspected(box);
    reopened(box, missions => coordinated(missions, projectId));
    await play(box, [{ says: decision({ kind: 'ask', question: 'Quelle page ?' }) }]);
    altered(box.chatDb, `${undo} PRAGMA user_version = ${version};`);
    altered(box.missionsDb, 'DROP TABLE lost_writes; ALTER TABLE projects DROP COLUMN lost_write_rev;');
    reopened(box, missions => done(missions, authorize(missionId, inspectionId)));
    assert.deepEqual(await play(box, [{ says: 'Repris.', writes: 'repris par A' }]), ['workspace-write']);
  });
}
