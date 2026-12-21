import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY } from '../src/admission.js';
import type { AdmissionPolicy } from '../src/admission-protocol.js';
import { createAgentEngine, type AgentEngine, type AgentRunInput, type AgentRunOutcome, type ExecInput, type ExecOutcome } from '../src/agent-engine.js';
import { refusedDecisionReason, type ObservedView } from '../src/agent-protocol.js';
import { createAgentWorker } from '../src/agent-worker.js';
import { loadMascots } from '../src/domain.js';
import { openMissions, type AttemptClaim, type Missions } from '../src/missions.js';
import { openStore, type Store } from '../src/store.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/fake-agent-server.js', import.meta.url));
const rid = () => randomUUID();
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const CODEX_ONLY = (callsPerDay: number): AdmissionPolicy => ({ ...DEFAULT_POLICY, budgets: { ...DEFAULT_POLICY.budgets, codex: { callsPerDay } } });
const OBSERVED: ObservedView = { git: true, head: null, status: [], diffStat: '', at: '2026-11-14T00:00:00.000Z', error: null, changedDuringAttempt: [] };

function sandbox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mino-mission-admission-')));
  const home = join(base, 'home');
  const project = join(home, 'projets', 'site');
  const dataDir = join(base, 'mino', 'data');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  writeFileSync(join(project, 'README.md'), 'site\n');
  execFileSync('git', ['add', '.'], { cwd: project });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: project });
  return { base, home, project, dataDir, minoRoot: join(base, 'mino'), chatDb: join(dataDir, 'mino.sqlite'), missionsDb: join(dataDir, 'missions.sqlite') };
}
type Box = ReturnType<typeof sandbox>;

/** Both registries of one data folder, as `main.ts` opens them: the chat store first, the missions on its admission. */
function registries(box: Box, policy: AdmissionPolicy = DEFAULT_POLICY, now?: () => string) {
  const store = openStore({ path: box.chatDb, mascots, policy, ...(now ? { now } : {}) });
  store.recoverInterrupted();
  const missions = openMissions({ path: box.missionsDb, minoRoot: box.minoRoot, dataDir: box.dataDir, home: box.home, admission: store.admission });
  missions.recoverInterrupted();
  return { store, missions, close() { missions.close(); store.close(); } };
}

function created(missions: Missions, box: Box): string {
  const project = missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand: '' });
  assert.equal(project.ok, true, JSON.stringify(project));
  const mission = missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.ok ? project.id : '', goal: 'Ajoute une page contact.', model: null, effort: null });
  assert.equal(mission.ok, true, JSON.stringify(mission));
  return mission.ok ? mission.id : '';
}
const claimed = (missions: Missions): AttemptClaim => {
  const claim = missions.claimNext();
  assert(claim, 'a queued attempt is claimable');
  missions.setBaseline(claim, OBSERVED);
  return claim;
};
const lastAttempt = (missions: Missions, missionId: string) => {
  const attempt = missions.detail(missionId)?.attempts.at(-1);
  assert(attempt);
  return attempt;
};
const codexCalls = (store: Store) => store.admission.usage().find(entry => entry.budget === 'codex')?.calls;
const reservations = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare('SELECT capability, target_id, target_revision, source_kind, state FROM reservations ORDER BY rowid').all().map(row => ({ ...row }));
  } finally {
    db.close();
  }
};

/** The real agent worker and engine over the fake App Server, with every request it receives written to a file. */
function realWorker(box: Box, missions: Missions, scenario = 'edit', onFatal?: () => void) {
  const probe = join(box.dataDir, 'rpc.log');
  process.env.MINO_TEST_RPC_PROBE = probe;
  const engine = createAgentEngine({ command: process.execPath, args: [fixture, scenario], tmpDir: join(box.dataDir, 'agent-tmp'), clientVersion: 'test', interruptGraceMs: 300 });
  const worker = createAgentWorker({ missions, engine, ...(onFatal ? { onFatal } : {}) });
  return {
    worker,
    received: (method: string) => (existsSync(probe) ? readFileSync(probe, 'utf8').split('\n').filter(line => line === method).length : 0),
    async ended(missionId: string) {
      for (let i = 0; i < 600; i += 1) {
        if (!['queued', 'running', 'verifying', 'stopping'].includes(lastAttempt(missions, missionId).state)) break;
        await pause(10);
      }
      await worker.idle();
      return lastAttempt(missions, missionId);
    },
    async close() {
      await worker.close();
      await engine.close();
      delete process.env.MINO_TEST_RPC_PROBE;
    },
  };
}

test('a mission turn and a chat call share one ceiling: the mission uses the last call, the chat is refused', async () => {
  const box = sandbox();
  const { store, missions, close } = registries(box, CODEX_ONLY(1));
  const real = realWorker(box, missions);
  try {
    const missionId = created(missions, box);
    real.worker.kick();
    const attempt = await real.ended(missionId);
    assert.equal(attempt.state, 'completed');
    assert.equal(real.received('turn/start'), 1);
    assert.equal(codexCalls(store), 1);

    assert.equal(store.dispatch({ type: 'message.send', requestId: rid(), botId: 'nova', text: 'Bonjour', attachments: [] }).ok, true);
    assert.equal(store.claimNext('chat'), null);
    assert.match(store.view().works[0]?.attempt?.error ?? '', /Plafond d’appels du jour atteint pour « codex » : 1 sur 1/);
  } finally {
    await real.close();
    close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

test('a mission reservation from yesterday cannot leave outside today\'s ceiling', async () => {
  const box = sandbox();
  let clock = '2026-11-14T23:59:59.000Z';
  const { store, missions, close } = registries(box, CODEX_ONLY(1), () => clock);
  const real = realWorker(box, missions);
  try {
    const first = created(missions, box);
    real.worker.kick();
    clock = '2026-11-15T00:00:01.000Z';
    await real.ended(first);
    assert.equal(real.received('turn/start'), 0, 'a permit from yesterday must not start a turn today');
    assert.equal(codexCalls(store), 0);
    const second = created(missions, box);
    real.worker.kick();
    await real.ended(second);
    assert.equal(real.received('turn/start'), 1);
    const third = created(missions, box);
    real.worker.kick();
    await real.ended(third);
    assert.equal(real.received('turn/start'), 1, 'only one mission actually leaves in the new UTC day');
  } finally {
    await real.close();
    close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

test('when the chat used the last call, the mission attempt fails before its start and Codex receives no turn', async () => {
  const box = sandbox();
  const { store, missions, close } = registries(box, CODEX_ONLY(1));
  const real = realWorker(box, missions);
  try {
    assert.equal(store.dispatch({ type: 'message.send', requestId: rid(), botId: 'nova', text: 'Bonjour', attachments: [] }).ok, true);
    const chat = store.claimNext('chat');
    assert(chat);
    const missionId = created(missions, box);
    real.worker.kick();
    const attempt = await real.ended(missionId);
    assert.equal(attempt.state, 'failed');
    assert.match(attempt.errorMessage ?? '', /Tentative non démarrée : Plafond d’appels du jour atteint pour « codex » : 1 sur 1\. Aucun appel n’est parti/);
    assert.equal(attempt.startedAt, null);
    assert.equal(real.received('thread/start') + real.received('turn/start'), 0);
    assert.equal(codexCalls(store), 1, 'only the chat call holds a slot');
  } finally {
    await real.close();
    close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

test('a goal revised between the claim and the departure stops the mission turn on the old goal', async () => {
  const box = sandbox();
  const { store, missions, close } = registries(box);
  const real = realWorker(box, missions);
  try {
    const missionId = created(missions, box);
    real.worker.kick();
    assert.equal(lastAttempt(missions, missionId).state, 'running', 'claimed and reserved, Codex is still starting');
    assert.equal(missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId, goal: 'Plutôt une page tarifs.', start: false }).ok, true);
    const attempt = await real.ended(missionId);
    assert.equal(attempt.state, 'failed');
    assert.match(attempt.errorMessage ?? '', /L’objectif a changé entre la réservation et le départ.*Aucune action n’a été lancée/);
    assert.equal(real.received('thread/start'), 1, 'the engine went as far as the last point before the turn');
    assert.equal(real.received('turn/start'), 0);
    assert.equal(codexCalls(store), 0, 'the unused permit freed its slot');
  } finally {
    await real.close();
    close();
  }
  assert.deepEqual(reservations(box.chatDb).map(row => [row.capability, row.target_revision, row.source_kind, row.state]), [['codex.mission', '1', 'human', 'released']]);
  rmSync(box.base, { recursive: true, force: true });
});

test('a stop asked before the departure refuses the permit, and a permit is given once', () => {
  const box = sandbox();
  const { store, missions, close } = registries(box);
  try {
    const stopped = created(missions, box);
    const first = claimed(missions);
    assert.equal(missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId: stopped }).ok, true);
    const refused = missions.depart(first);
    assert.match(refused.ok ? '' : refused.reason, /arrêtée avant son départ/);
    assert.equal(missions.finish(first, { kind: 'stopped', threadId: null, turnId: null }), 'stopped');
    assert.equal(codexCalls(store), 0);

    assert.equal(missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: stopped }).ok, true);
    const second = claimed(missions);
    assert.deepEqual(missions.depart(second), { ok: true });
    const twice = missions.depart(second);
    assert.match(twice.ok ? '' : twice.reason, /Le permis de cet appel a déjà servi/);
    assert.equal(missions.finish(second, { kind: 'interrupted', message: 'Codex n’a pas confirmé la fin.' }), 'interrupted');
    assert.equal(codexCalls(store), 1, 'an unknown result keeps its slot');
  } finally {
    close();
  }
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['released', 'unknown']);
  rmSync(box.base, { recursive: true, force: true });
});

test('after a crash between the two databases, a turn that never left is released and a turn that may have left stays unknown', () => {
  const box = sandbox();
  let open = registries(box, CODEX_ONLY(3));
  const missionId = created(open.missions, box);
  const queued = lastAttempt(open.missions, missionId);
  assert.equal(open.store.admission.reserve({ capability: 'codex.mission', source: { kind: 'human', id: missionId }, target: { kind: 'mission', id: queued.id, revision: '1' } }).ok, true);
  open.close();

  open = registries(box, CODEX_ONLY(3));
  assert.equal(codexCalls(open.store), 0, 'reserved in the chat store, never linked: released');
  assert.equal(lastAttempt(open.missions, missionId).state, 'queued');
  const linked = claimed(open.missions);
  assert.equal(linked.attemptId, queued.id, 'the same attempt is reserved again and starts');
  open.close();

  open = registries(box, CODEX_ONLY(3));
  assert.equal(lastAttempt(open.missions, missionId).state, 'interrupted');
  assert.equal(codexCalls(open.store), 0, 'linked, permit unused: the turn never left');
  assert.equal(open.missions.depart(linked).ok, false, 'a claim of the previous run cannot leave');
  assert.equal(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok, true);
  const leaving = claimed(open.missions);
  assert.deepEqual(open.missions.depart(leaving), { ok: true });
  open.close();

  open = registries(box, CODEX_ONLY(3));
  assert.equal(lastAttempt(open.missions, missionId).state, 'interrupted');
  assert.equal(codexCalls(open.store), 1, 'permit used, no recorded end: unknown, the slot stays');
  assert.equal(open.missions.claimNext(), null, 'nothing restarts by itself');
  const again = open.store.admission.reserve({ capability: 'codex.mission', source: { kind: 'human', id: missionId }, target: { kind: 'mission', id: leaving.attemptId, revision: '1' } });
  assert.equal(!again.ok && again.code, 'already_departed');
  open.close();
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['released', 'released', 'unknown']);
  open = registries(box, CODEX_ONLY(3));
  assert.equal(codexCalls(open.store), 1, 'another restart changes nothing');
  open.close();
  rmSync(box.base, { recursive: true, force: true });
});

test('a used permit whose turn the missions registry recorded as ended is settled from it, never released', () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  const claim = claimed(open.missions);
  assert.deepEqual(open.missions.depart(claim), { ok: true });
  open.missions.bindThread(claim, 'thread-1', 'fake', null);
  open.missions.bindTurn(claim, 'turn-1');
  open.close();
  // The end reached missions.sqlite and the chat store lost its own record of it, as after a restored copy.
  const db = new DatabaseSync(box.missionsDb);
  db.prepare(`UPDATE attempts SET state = 'completed', ended_at = ? WHERE id = ?`).run('2026-11-14T00:00:00.000Z', claim.attemptId);
  db.close();

  open = registries(box);
  assert.equal(lastAttempt(open.missions, missionId).state, 'completed');
  assert.equal(codexCalls(open.store), 1);
  open.close();
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['settled']);
  rmSync(box.base, { recursive: true, force: true });
});

test('a missions registry restored from before a departure cannot start that attempt a second time', () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  open.close();
  const backup = join(box.base, 'missions-before-the-claim.sqlite');
  copyFileSync(box.missionsDb, backup);

  open = registries(box);
  const claim = claimed(open.missions);
  open.missions.bindThread(claim, 'thread-1', 'fake-sol', 'low');
  assert.deepEqual(open.missions.depart(claim), { ok: true });
  open.close();
  copyFileSync(backup, box.missionsDb);
  for (const companion of ['-wal', '-shm']) rmSync(box.missionsDb + companion, { force: true });

  open = registries(box);
  assert.equal(codexCalls(open.store), 1, 'the chat store knows its permit was used: unknown');
  assert.equal(open.missions.claimNext(), null);
  const attempt = lastAttempt(open.missions, missionId);
  assert.equal(attempt.state, 'interrupted', 'an attempt that may have left has an unknown result');
  assert.equal(attempt.errorCode, 'unknown_result');
  assert.doesNotMatch(attempt.errorMessage ?? '', /non démarrée/);
  assert.match(attempt.errorMessage ?? '', /déjà parti/);
  assert.deepEqual(open.missions.unobserved(), [attempt.id], 'Mino observes the folder after it');
  assert.equal(open.missions.detail(missionId)?.status, 'interrupted');
  open.close();
  open = registries(box);
  assert.equal(open.missions.claimNext(), null, 'a second opening starts nothing');
  assert.equal(lastAttempt(open.missions, missionId).state, 'interrupted');
  assert.equal(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok, true, 'the person resumes explicitly');
  assert.equal(open.missions.claimNext(), null, 'the restored copy lost the thread of the departed turn: no new thread receives the goal');
  const refused = lastAttempt(open.missions, missionId);
  assert.deepEqual([refused.kind, refused.state, refused.errorCode, refused.startedAt], ['resume', 'failed', 'thread_refused', null]);
  assert.equal(open.missions.detail(missionId)?.status, 'interrupted');
  open.close();
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['unknown']);
  rmSync(box.base, { recursive: true, force: true });
});

test('a turn that completes is settled when it ends and keeps its slot through Mino’s check', () => {
  const box = sandbox();
  const { store, missions, close } = registries(box);
  try {
    const missionId = created(missions, box);
    const claim = claimed(missions);
    assert.deepEqual(missions.depart(claim), { ok: true });
    assert.equal(missions.finish(claim, { kind: 'completed', finalText: 'Fait.', threadId: 'thread-1', turnId: 'turn-1' }), 'verifying');
    assert.equal(missions.verified(claim, { check: null, observed: OBSERVED, end: 'done' }), 'completed');
    assert.equal(lastAttempt(missions, missionId).state, 'completed');
    assert.equal(codexCalls(store), 1);
  } finally {
    close();
  }
  assert.deepEqual(reservations(box.chatDb).map(row => [row.capability, row.state]), [['codex.mission', 'settled']]);
  rmSync(box.base, { recursive: true, force: true });
});

for (const scenario of ['hang', 'deaf'] as const) {
  test(`closing Mino during a turn ${scenario === 'hang' ? 'that Codex confirms stopped records the stop and settles its permit' : 'that Codex never confirms leaves it unknown'}; nothing restarts`, async () => {
    const box = sandbox();
    let open = registries(box);
    const real = realWorker(box, open.missions, scenario);
    const missionId = created(open.missions, box);
    try {
      real.worker.kick();
      for (let i = 0; i < 500 && lastAttempt(open.missions, missionId).turnId === null; i += 1) await pause(10);
      assert.notEqual(lastAttempt(open.missions, missionId).turnId, null, 'the turn left');
      await real.close();
      assert.equal(lastAttempt(open.missions, missionId).state, scenario === 'hang' ? 'stopped' : 'running', 'what was confirmed before the close is written');
    } finally {
      await real.close();
      open.close();
    }
    const expected = scenario === 'hang' ? { state: 'stopped', permit: 'settled' } : { state: 'interrupted', permit: 'unknown' };
    assert.deepEqual(reservations(box.chatDb).map(row => row.state), [scenario === 'hang' ? 'settled' : 'started']);
    for (let restart = 0; restart < 2; restart += 1) {
      open = registries(box);
      assert.equal(lastAttempt(open.missions, missionId).state, expected.state);
      assert.equal(open.missions.claimNext(), null);
      open.close();
      assert.deepEqual(reservations(box.chatDb).map(row => row.state), [expected.permit]);
    }
    assert.equal(real.received('turn/start'), 1, 'the turn is never sent again');
    rmSync(box.base, { recursive: true, force: true });
  });
}

test('after a fatal registry write, the worker writes nothing more and the departed turn stays unknown', async () => {
  const box = sandbox();
  let open = registries(box);
  let fatal = 0;
  const failing: Missions = { ...open.missions, recordEvent() { throw new Error('Écriture refusée (simulée).'); } };
  const real = realWorker(box, failing, 'edit', () => { fatal += 1; });
  const missionId = created(open.missions, box);
  try {
    real.worker.kick();
    for (let i = 0; i < 500 && fatal === 0; i += 1) await pause(10);
    await real.worker.idle();
    assert.equal(fatal, 1);
    for (let i = 0; i < 50; i += 1) await pause(10);
    assert.equal(lastAttempt(open.missions, missionId).state, 'running', 'the end is not written after the fatal error');
  } finally {
    await real.close();
    open.close();
  }
  open = registries(box);
  assert.equal(lastAttempt(open.missions, missionId).state, 'interrupted');
  assert.equal(open.missions.claimNext(), null);
  open.close();
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['unknown']);
  assert.equal(real.received('turn/start'), 1);
  rmSync(box.base, { recursive: true, force: true });
});

test('a restored missions registry: a stop asked before any claim keeps the attempt that may have left unknown, over two restarts', () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  open.close();
  const backup = join(box.base, 'missions-before-the-claim.sqlite');
  copyFileSync(box.missionsDb, backup);
  open = registries(box);
  assert.deepEqual(open.missions.depart(claimed(open.missions)), { ok: true });
  open.close();
  copyFileSync(backup, box.missionsDb);
  for (const companion of ['-wal', '-shm']) rmSync(box.missionsDb + companion, { force: true });

  open = registries(box);
  open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId });
  for (let restart = 0; restart < 3; restart += 1) {
    if (restart) open = registries(box);
    const attempt = lastAttempt(open.missions, missionId);
    assert.equal(attempt.state, 'interrupted');
    assert.doesNotMatch(attempt.errorMessage ?? '', /aucune action/);
    assert.equal(attempt.startedAt, null, 'no start time is invented');
    assert.equal(open.missions.detail(missionId)?.status, 'interrupted');
    assert.equal(open.missions.claimNext(), null);
    open.close();
    assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['unknown']);
  }
  rmSync(box.base, { recursive: true, force: true });
});

test('a restored missions registry: the lead turn that may have left counts in the shared budget and among the turns without usage', () => {
  const box = sandbox();
  const bot = { bot: () => ({ botId: 'nova', name: 'Nova', shape: 'cloud', color: '#5b7bd5' }), origin: () => null };
  let open = registries(box);
  const project = open.missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand: '' });
  assert.ok(project.ok);
  const root = open.missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.id, goal: 'Coordonne.', model: null, effort: null, mode: 'coordinated', leadBotId: 'nova' }, bot);
  assert.ok(root.ok, JSON.stringify(root));
  open.close();
  const backup = join(box.base, 'missions-before-the-claim.sqlite');
  copyFileSync(box.missionsDb, backup);
  open = registries(box);
  assert.deepEqual(open.missions.depart(claimed(open.missions)), { ok: true });
  open.close();
  copyFileSync(backup, box.missionsDb);
  for (const companion of ['-wal', '-shm']) rmSync(box.missionsDb + companion, { force: true });

  for (let restart = 0; restart < 2; restart += 1) {
    open = registries(box);
    assert.equal(open.missions.claimNext(), null);
    const detail = open.missions.detail(root.id);
    assert.deepEqual(detail?.attempts.map(a => [a.kind, a.state, a.startedAt]), [['lead', 'interrupted', null]]);
    assert.deepEqual(detail?.tree, { used: 1, max: detail?.maxAttempts }, 'the departed turn uses the shared budget');
    assert.deepEqual(detail?.tokens, { total: 0, unknownAttempts: 1 }, 'its usage is unknown, not zero');
    open.close();
  }
  rmSync(box.base, { recursive: true, force: true });
});

function unknownThenResume(missions: Missions, box: Box): string {
  const missionId = created(missions, box);
  const first = claimed(missions);
  missions.bindThread(first, 'thread-1', 'fake-sol', 'low');
  assert.deepEqual(missions.depart(first), { ok: true });
  missions.bindTurn(first, 'turn-1');
  assert.equal(missions.finish(first, { kind: 'interrupted', message: 'Réponse perdue.' }), 'interrupted');
  missions.setObserved(first.attemptId, { ...OBSERVED, status: ['?? effet-premier-essai.txt'] });
  assert.ok(missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
  return missionId;
}
const gitAnswers = async (input: ExecInput): Promise<ExecOutcome> => ({ kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : '', stderr: '' });

for (const end of ['closing before the permit', 'an unknown initial observation'] as const) {
  test(`a resume that never left after ${end} keeps the first attempt’s unknown result and what Mino observed, over two restarts`, async () => {
    const box = sandbox();
    let open = registries(box);
    const missionId = unknownThenResume(open.missions, box);
    let runs = 0;
    let running: () => void = () => {};
    const reached = new Promise<void>(resolve => { running = resolve; });
    const engine = {
      exec: end === 'closing before the permit' ? gitAnswers : async (): Promise<ExecOutcome> => ({ kind: 'unknown', message: 'Lecture Git interrompue.' }),
      run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
        runs += 1;
        running();
        await new Promise(resolve => input.signal.addEventListener('abort', resolve));
        const departure = input.depart();
        assert.equal(departure.ok, false);
        return { kind: 'failed', code: 'admission_refused', message: departure.ok ? '' : departure.reason, effects: false };
      },
    } as unknown as AgentEngine;
    const worker = createAgentWorker({ missions: open.missions, engine, sandbox: null });
    try {
      worker.kick();
      if (end === 'closing before the permit') await reached;
      else await worker.idle();
      await worker.close();
      assert.equal(runs, end === 'closing before the permit' ? 1 : 0);
      assert.equal(lastAttempt(open.missions, missionId).state, 'failed', 'the resume is known not to have left');
    } finally { await worker.close(); open.close(); }
    assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['unknown', 'released']);
    for (let restart = 0; restart < 2; restart += 1) {
      open = registries(box);
      assert.equal(lastAttempt(open.missions, missionId).state, 'failed');
      assert.equal(open.missions.detail(missionId)?.status, 'interrupted');
      assert.equal(open.missions.claimNext(), null);
      if (restart === 1) {
        assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
        const next = claimed(open.missions);
        assert.match(next.input, /n° 1\) s’est terminée sans confirmation de résultat \(interrupted\)/);
        assert.ok(next.input.includes('effet-premier-essai.txt'), 'the next request carries the first attempt’s observation');
      }
      open.close();
    }
    rmSync(box.base, { recursive: true, force: true });
  });
}

const nova = { bot: () => ({ botId: 'nova', name: 'Nova', shape: 'cloud', color: '#5b7bd5' }), origin: () => null };
const decision = (fields: Record<string, unknown>) => JSON.stringify({
  kind: 'delegate', why: 'Étape suivante.', childId: null, title: null, goal: null, note: null, question: null, summary: null, limits: null, evidence: [], ...fields,
});
function departed(missions: Missions, claim: AttemptClaim): void {
  if (claim.kind === 'final') return;
  missions.bindThread(claim, claim.threadId ?? `thread-${claim.kind}`, 'fake-sol', 'low');
  assert.deepEqual(missions.depart(claim), { ok: true });
  missions.bindTurn(claim, `turn-${claim.attemptId}`);
}
function completed(missions: Missions, claim: AttemptClaim, finalText: string | null): void {
  departed(missions, claim);
  assert.equal(missions.finish(claim, { kind: 'completed', finalText, threadId: 'x', turnId: 'y' }), 'verifying');
  assert.equal(missions.verified(claim, { check: null, observed: OBSERVED, end: 'done' }), 'completed');
}
function copyMissions(from: string, to: string): void {
  for (const suffix of ['', '-wal']) {
    if (existsSync(from + suffix)) copyFileSync(from + suffix, to + suffix);
    else rmSync(to + suffix, { force: true });
  }
  rmSync(`${to}-shm`, { force: true });
}

const USED_AFTER_RESTORE = { lead: 2, step: 3, final: 4 } as const;
for (const active of ['lead', 'step', 'final'] as const) {
  const what = { lead: 'a lead turn', step: 'a step', final: 'Mino’s final check' }[active];
  test(`a restored missions registry: ${what} still active and the goal-change wake whose permit left both stay unknown and counted, over two restarts`, () => {
    const box = sandbox();
    let open = registries(box);
    const project = open.missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand: '' });
    assert.ok(project.ok);
    const root = open.missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.id, goal: 'Coordonne.', model: null, effort: null, mode: 'coordinated', leadBotId: 'nova' }, nova);
    assert.ok(root.ok, JSON.stringify(root));
    let claim = claimed(open.missions);
    if (active !== 'lead') {
      completed(open.missions, claim, decision({ title: 'Étape', goal: 'Teste.' }));
      claim = claimed(open.missions);
      if (active === 'final') {
        const step = claim;
        completed(open.missions, step, 'Conforme.');
        completed(open.missions, claimed(open.missions), decision({ kind: 'finish', summary: 'S', limits: 'L', evidence: [{ childId: step.missionId, attemptId: step.attemptId }] }));
        claim = claimed(open.missions);
        assert.equal(open.missions.finish(claim, { kind: 'completed', finalText: null, threadId: '', turnId: '' }), 'verifying');
      }
    }
    departed(open.missions, claim);
    assert.ok(open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId: root.id, goal: 'Objectif deux.', start: true }, nova).ok);
    const backup = join(box.base, 'missions-backup.sqlite');
    copyMissions(box.missionsDb, backup);
    if (active === 'final') assert.equal(open.missions.verified(claim, { check: null, observed: OBSERVED, end: 'cancelled' }), 'stopped');
    else assert.equal(open.missions.finish(claim, { kind: 'stopped', threadId: 'x', turnId: 'y' }), 'stopped');
    const wake = claimed(open.missions);
    assert.equal(wake.kind, 'lead');
    assert.deepEqual(open.missions.depart(wake), { ok: true });
    open.close();
    copyMissions(backup, box.missionsDb);

    for (let restart = 0; restart < 2; restart += 1) {
      open = registries(box);
      const detail = open.missions.detail(root.id);
      const stateOf = (c: AttemptClaim) => open.missions.detail(c.missionId)?.attempts.find(a => a.id === c.attemptId)?.state;
      assert.deepEqual([stateOf(claim), stateOf(wake)], ['interrupted', 'interrupted'], 'both attempts may have acted');
      assert.equal(detail?.tree?.used, USED_AFTER_RESTORE[active], 'the departed wake uses the shared budget');
      assert.equal(detail?.tokens.unknownAttempts, USED_AFTER_RESTORE[active]);
      assert.equal(open.missions.claimNext(), null, 'nothing leaves a second time');
      open.close();
      const permits = reservations(box.chatDb);
      assert.equal(permits.find(row => row.target_id === wake.attemptId)?.state, 'unknown');
      assert.equal(permits.some(row => row.state === 'released'), false, 'no used permit is released');
    }
    open = registries(box);
    const resumed = active === 'step' ? claim.missionId : root.id;
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: resumed }, nova).ok);
    const next = claimed(open.missions);
    assert.equal(next.missionId, resumed, 'the person may still resume what has the unknown result');
    if (active === 'step') {
      completed(open.missions, next, 'Constat relu.');
      assert.equal(open.missions.claimNext(), null, 'no wake starts by itself');
      assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: root.id }, nova).ok);
      assert.equal(claimed(open.missions).kind, 'lead', 'then the person wakes the lead');
    }
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  });
}

test('closing Mino during the observation before a turn starts no Codex process and releases the permit, over two restarts', async () => {
  const box = sandbox();
  let open = registries(box);
  const probe = join(box.dataDir, 'rpc.log');
  process.env.MINO_TEST_RPC_PROBE = probe;
  const codex = createAgentEngine({ command: process.execPath, args: [fixture, 'edit'], tmpDir: join(box.dataDir, 'agent-tmp'), clientVersion: 'test', interruptGraceMs: 300 });
  let closing: Promise<void> | undefined;
  const worker: ReturnType<typeof createAgentWorker> = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
    ...codex,
    exec: input => { closing ??= worker.close(); return gitAnswers(input); },
  } });
  const missionId = created(open.missions, box);
  try {
    worker.kick();
    await worker.idle();
    await closing;
    assert.equal(existsSync(probe) ? readFileSync(probe, 'utf8').trim() : '', '', 'Codex receives no request');
    const attempt = lastAttempt(open.missions, missionId);
    assert.equal(attempt.state, 'failed');
    assert.match(attempt.errorMessage ?? '', /n’est pas partie/);
    assert.doesNotMatch(attempt.errorMessage ?? '', /Codex/, 'no stop is attributed to Codex');
  } finally {
    await worker.close();
    await codex.close();
    delete process.env.MINO_TEST_RPC_PROBE;
    open.close();
  }
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['released']);
  for (let restart = 0; restart < 2; restart += 1) {
    open = registries(box);
    assert.equal(lastAttempt(open.missions, missionId).state, 'failed');
    assert.equal(open.missions.claimNext(), null);
    open.close();
  }
  rmSync(box.base, { recursive: true, force: true });
});

const untilAborted = (signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) resolve();
  else signal.addEventListener('abort', () => resolve());
});
for (const end of ['the turn completes', 'Mino’s check is cancelled', 'Codex confirms the stop'] as const) {
  test(`closing Mino when ${end} starts no check afterwards and Mino observes the folder at the next start, over two restarts`, async () => {
    const box = sandbox();
    let open = registries(box);
    const missionId = created(open.missions, box);
    assert.ok(open.missions.dispatch({ type: 'project.update', requestId: rid(), projectId: open.missions.detail(missionId)?.projectId ?? '', checkCommand: 'verifie' }).ok);
    let status = '';
    const git = async (input: ExecInput): Promise<ExecOutcome> => ({ kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : input.argv.includes('status') ? status : '', stderr: '' });
    const checks: boolean[] = [];
    let closing: Promise<void> | undefined;
    const worker: ReturnType<typeof createAgentWorker> = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (input.argv[0] !== 'verifie') return git(input);
        checks.push(input.signal.aborted);
        if (input.signal.aborted) return { kind: 'cancelled' };
        closing ??= worker.close();
        await untilAborted(input.signal);
        return { kind: 'cancelled' };
      },
      run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
        assert.equal(input.depart().ok, true);
        input.onTurn('turn-1');
        status = '?? fait-par-le-tour.txt\n';
        if (end !== 'Mino’s check is cancelled') {
          closing ??= worker.close();
          await untilAborted(input.signal);
        }
        return end === 'Codex confirms the stop' ? { kind: 'stopped', threadId: 't', turnId: 'turn-1' } : { kind: 'completed', finalText: 'RAPPORT', threadId: 't', turnId: 'turn-1' };
      },
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      await closing;
      const attempt = lastAttempt(open.missions, missionId);
      assert.deepEqual(checks, end === 'Mino’s check is cancelled' ? [false] : [], 'no check starts after the close');
      assert.equal(attempt.state, end === 'the turn completes' ? 'verifying' : 'stopped');
      assert.equal(attempt.observed, null);
    } finally {
      await worker.close();
      open.close();
    }
    for (let restart = 0; restart < 2; restart += 1) {
      open = registries(box);
      const again = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
        exec: (input: ExecInput) => input.argv[0] === 'git' ? git(input) : assert.fail('no check after a restart'),
        run: () => assert.fail('nothing starts after a restart'),
      } as unknown as AgentEngine });
      again.kick();
      await again.idle();
      await again.close();
      const attempt = lastAttempt(open.missions, missionId);
      assert.equal(attempt.state, end === 'the turn completes' ? 'interrupted' : 'stopped');
      assert.deepEqual(attempt.observed?.status, ['?? fait-par-le-tour.txt'], 'what the turn left is observed at the next start');
      if (end !== 'Codex confirms the stop') assert.equal(attempt.finalText, 'RAPPORT', 'the report stays');
      assert.equal(open.missions.claimNext(), null);
      open.close();
    }
    rmSync(box.base, { recursive: true, force: true });
  });
}

for (const end of ['the turn completes', 'Mino’s check is cancelled', 'Codex confirms the stop'] as const) {
  test(`after closing Mino when ${end}, a file changed while Mino was closed is shown in the folder, never as a change of the attempt`, async () => {
    const box = sandbox();
    let open = registries(box);
    const missionId = created(open.missions, box);
    assert.ok(open.missions.dispatch({ type: 'project.update', requestId: rid(), projectId: open.missions.detail(missionId)?.projectId ?? '', checkCommand: 'verifie' }).ok);
    let status = '';
    const git = async (input: ExecInput): Promise<ExecOutcome> => ({ kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : input.argv.includes('status') ? status : '', stderr: '' });
    let closing: Promise<void> | undefined;
    const worker: ReturnType<typeof createAgentWorker> = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (input.argv[0] !== 'verifie') return git(input);
        closing ??= worker.close();
        await untilAborted(input.signal);
        return { kind: 'cancelled' };
      },
      run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
        assert.equal(input.depart().ok, true);
        input.onTurn('turn-1');
        status = '?? fait-par-le-tour.txt\n';
        if (end !== 'Mino’s check is cancelled') {
          closing ??= worker.close();
          await untilAborted(input.signal);
        }
        return end === 'Codex confirms the stop' ? { kind: 'stopped', threadId: 't', turnId: 'turn-1' } : { kind: 'completed', finalText: 'RAPPORT', threadId: 't', turnId: 'turn-1' };
      },
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      await closing;
    } finally {
      await worker.close();
      open.close();
    }
    status = '?? fait-par-le-tour.txt\n?? ajoute-pendant-la-fermeture.txt\n';
    for (let restart = 0; restart < 2; restart += 1) {
      open = registries(box);
      const again = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
        exec: (input: ExecInput) => input.argv[0] === 'git' ? git(input) : assert.fail('no check after a restart'),
        run: () => assert.fail('nothing starts after a restart'),
      } as unknown as AgentEngine });
      again.kick();
      await again.idle();
      await again.close();
      const attempt = lastAttempt(open.missions, missionId);
      assert.deepEqual(attempt.observed?.status, ['?? fait-par-le-tour.txt', '?? ajoute-pendant-la-fermeture.txt'], 'the folder as it is now');
      assert.deepEqual(attempt.observed?.changedDuringAttempt, [], 'nothing observed after a close is attributed to the attempt');
      open.close();
    }
    rmSync(box.base, { recursive: true, force: true });
  });
}

for (const end of ['stopped', 'failed'] as const) {
  test(`a bound turn that ${end === 'stopped' ? 'Codex stopped' : 'failed after acting'}, then a close during the observation after it: Mino observes the folder at the next start without attributing later changes`, async () => {
    const box = sandbox();
    let open = registries(box);
    const missionId = created(open.missions, box);
    let status = '';
    let ran = false;
    let closing: Promise<void> | undefined;
    const git = async (input: ExecInput): Promise<ExecOutcome> => ({ kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : input.argv.includes('status') ? status : '', stderr: '' });
    const worker: ReturnType<typeof createAgentWorker> = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (!ran) return git(input);
        closing ??= worker.close();
        return { kind: 'cancelled' };
      },
      run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
        assert.equal(input.depart().ok, true);
        input.onTurn('turn-1');
        status = '?? fait-par-le-tour.txt\n';
        ran = true;
        return end === 'stopped' ? { kind: 'stopped', threadId: 't', turnId: 'turn-1' } : { kind: 'failed', code: 'turn_failed', message: 'Le tour a échoué.', effects: true };
      },
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      await closing;
      assert.equal(lastAttempt(open.missions, missionId).observed, null);
    } finally {
      await worker.close();
      open.close();
    }
    status = '?? fait-par-le-tour.txt\n?? modifie-mino-ferme.txt\n';
    for (let restart = 0; restart < 2; restart += 1) {
      open = registries(box);
      const again = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
        exec: (input: ExecInput) => input.argv[0] === 'git' ? git(input) : assert.fail('no check'),
        run: () => assert.fail('nothing starts'),
      } as unknown as AgentEngine });
      again.kick();
      await again.idle();
      await again.close();
      const attempt = lastAttempt(open.missions, missionId);
      assert.equal(attempt.state, end);
      assert.deepEqual(attempt.observed?.status, ['?? fait-par-le-tour.txt', '?? modifie-mino-ferme.txt'], 'the attempt may have acted: Mino observes the folder');
      assert.deepEqual(attempt.observed?.changedDuringAttempt, []);
      open.close();
    }
    rmSync(box.base, { recursive: true, force: true });
  });
}

test('a stopped attempt left without observation by an earlier version is observed later without the changes another mission made in the same folder', async () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  const first = claimed(open.missions);
  open.missions.setBaseline(first, OBSERVED);
  open.missions.bindThread(first, 'thread-1', 'fake-sol', 'low');
  assert.deepEqual(open.missions.depart(first), { ok: true });
  open.missions.bindTurn(first, 'turn-a1');
  assert.equal(open.missions.finish(first, { kind: 'stopped', threadId: 'thread-1', turnId: 'turn-a1' }), 'stopped');
  const other = open.missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: open.missions.detail(missionId)?.projectId ?? '', goal: 'Autre mission, même dossier.', model: null, effort: null });
  assert.ok(other.ok, JSON.stringify(other));
  const second = claimed(open.missions);
  open.missions.setBaseline(second, OBSERVED);
  assert.deepEqual(open.missions.depart(second), { ok: true });
  open.missions.bindTurn(second, 'turn-a2');
  assert.equal(open.missions.finish(second, { kind: 'completed', finalText: 'A2', threadId: 'thread-2', turnId: 'turn-a2' }), 'verifying');
  const seen = { ...OBSERVED, status: ['?? cree-par-a2.txt'], changedDuringAttempt: ['?? cree-par-a2.txt'] };
  assert.equal(open.missions.verified(second, { check: null, observed: seen, end: 'done' }), 'completed');
  open.close();
  open = registries(box);
  const git = async (input: ExecInput): Promise<ExecOutcome> => ({ kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : input.argv.includes('status') ? '?? cree-par-a2.txt\n' : '', stderr: '' });
  const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: { exec: git, run: () => assert.fail('nothing starts') } as unknown as AgentEngine });
  worker.kick();
  await worker.idle();
  await worker.close();
  const late = open.missions.detail(missionId)?.attempts.find(a => a.id === first.attemptId);
  open.close();
  assert.deepEqual(late?.observed?.status, ['?? cree-par-a2.txt']);
  assert.deepEqual(late?.observed?.changedDuringAttempt, [], 'the other mission’s file is not attributed to this attempt');
  rmSync(box.base, { recursive: true, force: true });
});

for (const variant of ['a stop during the check, then a close during the observation', 'a stop during the observation, then a close during the next one', 'an unknown check, then a close during the observation'] as const) {
  test(`after ${variant}, Mino observes the folder again at the next start and never replays the check`, async () => {
    const box = sandbox();
    let open = registries(box);
    const missionId = created(open.missions, box);
    assert.ok(open.missions.dispatch({ type: 'project.update', requestId: rid(), projectId: open.missions.detail(missionId)?.projectId ?? '', checkCommand: 'verifie' }).ok);
    let status = '';
    let observations = 0;
    let closing: Promise<void> | undefined;
    const stop = () => {
      assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
      worker.sync();
    };
    const worker: ReturnType<typeof createAgentWorker> = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (input.argv[0] === 'verifie') {
          if (variant.startsWith('a stop during the check')) {
            stop();
            await untilAborted(input.signal);
            return { kind: 'cancelled' };
          }
          if (variant.startsWith('an unknown check')) return { kind: 'unknown', message: 'Contrôle sans confirmation.' };
          return { kind: 'exited', exitCode: 0, stdout: 'ok', stderr: '' };
        }
        if (input.argv.includes('status')) {
          observations += 1;
          if (observations === 2 && variant.startsWith('a stop during the observation')) {
            stop();
            await untilAborted(input.signal);
            return { kind: 'cancelled' };
          }
          if (observations === (variant.startsWith('a stop during the observation') ? 3 : 2)) {
            closing ??= worker.close();
            await untilAborted(input.signal);
            return { kind: 'cancelled' };
          }
          return { kind: 'exited', exitCode: 0, stdout: status, stderr: '' };
        }
        if (input.signal.aborted) return { kind: 'cancelled' };
        return { kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : '', stderr: '' };
      },
      run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
        assert.equal(input.depart().ok, true);
        input.onTurn('turn-1');
        status = '?? fait-par-le-tour.txt\n';
        return { kind: 'completed', finalText: 'RAPPORT', threadId: 't', turnId: 'turn-1' };
      },
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      await closing;
      assert.equal(lastAttempt(open.missions, missionId).observed, null, 'an observation that did not finish is not kept as Mino’s evidence');
    } finally {
      await worker.close();
      open.close();
    }
    const state = variant.startsWith('an unknown check') ? 'interrupted' : 'stopped';
    for (let restart = 0; restart < 2; restart += 1) {
      open = registries(box);
      const again = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
        exec: (input: ExecInput) => input.argv[0] === 'git'
          ? Promise.resolve({ kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : input.argv.includes('status') ? status : '', stderr: '' })
          : assert.fail('the check is never replayed'),
        run: () => assert.fail('nothing starts'),
      } as unknown as AgentEngine });
      again.kick();
      await again.idle();
      await again.close();
      const attempt = lastAttempt(open.missions, missionId);
      assert.equal(attempt.state, state);
      assert.deepEqual(attempt.observed?.status, ['?? fait-par-le-tour.txt']);
      assert.equal(attempt.observed?.error, null);
      assert.equal(attempt.finalText, 'RAPPORT');
      if (state === 'interrupted') {
        assert.equal(attempt.check?.error, 'Contrôle sans confirmation.', 'the diagnostic of the unknown check stays');
        assert.match(attempt.errorMessage ?? '', /n’a pas confirmé sa fin/);
      }
      assert.equal(open.missions.claimNext(), null);
      open.close();
    }
    rmSync(box.base, { recursive: true, force: true });
  });
}

for (const how of ['a stop asked by the person', 'closing Mino'] as const) {
  test(`${how} during the observation before a lead turn sends no turn, releases the permit and reports no missing usage`, async () => {
    const box = sandbox();
    const open = registries(box);
    const project = open.missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand: '' });
    assert.ok(project.ok);
    const root = open.missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.id, goal: 'Coordonne.', model: null, effort: null, mode: 'coordinated', leadBotId: 'nova' }, nova);
    assert.ok(root.ok, JSON.stringify(root));
    let runs = 0;
    let closing: Promise<void> | undefined;
    let first = true;
    const worker: ReturnType<typeof createAgentWorker> = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (!first || !input.argv.includes('status')) return gitAnswers(input);
        first = false;
        if (how === 'closing Mino') closing ??= worker.close();
        else {
          assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId: root.id }, nova).ok);
          worker.sync();
        }
        await untilAborted(input.signal);
        return { kind: 'cancelled' };
      },
      run: async () => { runs += 1; return assert.fail('no turn is sent'); },
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      await closing;
      await worker.close();
      assert.equal(runs, 0, 'the engine never receives the turn');
      const detail = open.missions.detail(root.id);
      const attempt = detail?.attempts.at(-1);
      if (how === 'closing Mino') assert.equal(attempt?.state, 'failed');
      else {
        assert.equal(attempt?.state, 'stopped', 'an explicit stop, not an unknown turn');
        assert.doesNotMatch(attempt?.errorMessage ?? '', /confirmé par Codex/, 'no stop is attributed to Codex');
        assert.match(attempt?.errorMessage ?? '', /avant son départ/);
      }
      assert.equal(detail?.tree?.used, 1, 'the started attempt keeps its place in the shared budget');
      assert.equal(detail?.tokens.unknownAttempts, 0, 'a turn that never left has no missing usage');
      assert.equal(codexCalls(open.store), 0);
    } finally {
      await worker.close();
      open.close();
    }
    assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['released']);
    rmSync(box.base, { recursive: true, force: true });
  });
}

test('after a resumed step settles the unknown step, a lead wake that may have left keeps the coordinated mission waiting on the lead’s unknown turn, over two restarts', () => {
  const box = sandbox();
  let open = registries(box);
  const project = open.missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand: '' });
  assert.ok(project.ok);
  const root = open.missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.id, goal: 'Coordonne.', model: null, effort: null, mode: 'coordinated', leadBotId: 'nova' }, nova);
  assert.ok(root.ok, JSON.stringify(root));
  completed(open.missions, claimed(open.missions), decision({ title: 'Étape', goal: 'Teste.' }));
  const step = claimed(open.missions);
  departed(open.missions, step);
  assert.ok(open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId: root.id, goal: 'Objectif deux.', start: true }, nova).ok);
  const backup = join(box.base, 'missions-backup.sqlite');
  copyMissions(box.missionsDb, backup);
  assert.equal(open.missions.finish(step, { kind: 'stopped', threadId: 'x', turnId: 'y' }), 'stopped');
  const wake = claimed(open.missions);
  assert.deepEqual(open.missions.depart(wake), { ok: true });
  open.close();
  copyMissions(backup, box.missionsDb);
  open = registries(box);
  assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: step.missionId }, nova).ok);
  completed(open.missions, claimed(open.missions), 'Constat relu.');
  open.close();
  for (let restart = 0; restart < 2; restart += 1) {
    open = registries(box);
    const detail = open.missions.detail(root.id);
    assert.equal(detail?.attempts.find(a => a.id === wake.attemptId)?.state, 'interrupted');
    assert.doesNotMatch(detail?.waiting ?? '', /Objectif modifié/, 'the goal change does not hide the unknown lead turn');
    assert.match(detail?.waiting ?? '', /résultat est inconnu/);
    const refusal = open.missions.dispatch({ type: 'mission.review', requestId: rid(), missionId: step.missionId }, nova);
    assert.match(refusal.ok ? '' : refusal.message, /dernier tour du responsable a un résultat inconnu/);
    assert.equal(detail?.can.resume, true, 'the person may wake the lead');
    open.close();
  }
  rmSync(box.base, { recursive: true, force: true });
});

const storedColumn = (path: string, attemptId: string, column: 'check_result' | 'observed'): string | null => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const value = db.prepare(`SELECT ${column} AS value FROM attempts WHERE id=?`).get(attemptId)?.value;
    return typeof value === 'string' ? value : null;
  } finally {
    db.close();
  }
};
const checkResult = (check: { exitCode: number | null; output: string; error: string | null } | null) => check && { exitCode: check.exitCode, output: check.output, error: check.error };

function missionWithFinalCheckQueued(missions: Missions, box: Box): string {
  const project = missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand: 'verifie' });
  assert.ok(project.ok);
  const root = missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.id, goal: 'Coordonne.', model: null, effort: null, mode: 'coordinated', leadBotId: 'nova' }, nova);
  assert.ok(root.ok, JSON.stringify(root));
  const passed = (kind: AttemptClaim['kind'], finalText: string) => {
    const claim = claimed(missions);
    assert.equal(claim.kind, kind);
    departed(missions, claim);
    assert.equal(missions.finish(claim, { kind: 'completed', finalText, threadId: 'x', turnId: 'y' }), 'verifying');
    const check = claim.checkCommand ? { command: claim.checkCommand, exitCode: 0, output: 'OK', at: OBSERVED.at, error: null } : null;
    assert.equal(missions.verified(claim, { check, observed: OBSERVED, end: 'done' }), 'completed');
    return claim;
  };
  passed('lead', decision({ title: 'Étape', goal: 'Écris un rapport.' }));
  const step = passed('start', 'RAPPORT');
  passed('lead', decision({ kind: 'finish', summary: 'Synthèse.', evidence: [{ childId: step.missionId, attemptId: step.attemptId }] }));
  assert.equal(lastAttempt(missions, root.id).kind, 'final');
  return root.id;
}

for (const variant of ['a direct mission whose check fails', 'a coordinated final check that fails', 'a direct mission whose check is unknown', 'a direct mission without check'] as const) {
  test(`closing Mino during the observation after ${variant}: the registry keeps the check from its end, never as the mission's end, and never replays it, over two restarts`, async () => {
    const box = sandbox();
    let open = registries(box);
    const final = variant.startsWith('a coordinated');
    const missionId = final ? missionWithFinalCheckQueued(open.missions, box) : created(open.missions, box);
    if (!final && !variant.endsWith('without check')) {
      assert.ok(open.missions.dispatch({ type: 'project.update', requestId: rid(), projectId: open.missions.detail(missionId)?.projectId ?? '', checkCommand: 'verifie' }).ok);
    }
    const expected = variant.endsWith('without check') ? null
      : variant.endsWith('is unknown') ? { exitCode: null, output: '', error: 'Contrôle sans confirmation.' }
        : { exitCode: 7, output: 'ERREUR DE CONTRÔLE CONFIRMÉE', error: null };
    let status = final ? '?? fait-par-le-tour.txt\n' : '';
    const git = async (input: ExecInput): Promise<ExecOutcome> => ({ kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : input.argv.includes('status') ? status : '', stderr: '' });
    let turnEnded = false;
    let checks = 0;
    let during: { attemptId: string; stored: string | null; state: string; shown: unknown; status: string | undefined } | undefined;
    let closing: Promise<void> | undefined;
    const worker: ReturnType<typeof createAgentWorker> = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (input.argv[0] === 'verifie') {
          checks += 1;
          return variant.endsWith('is unknown') ? { kind: 'unknown', message: 'Contrôle sans confirmation.' } : { kind: 'exited', exitCode: 7, stdout: 'ERREUR DE CONTRÔLE CONFIRMÉE', stderr: '' };
        }
        if (input.argv.includes('status') && (turnEnded || checks > 0)) {
          const attempt = lastAttempt(open.missions, missionId);
          const snapshot = join(box.base, 'pendant-le-constat.sqlite');
          copyMissions(box.missionsDb, snapshot);
          during ??= { attemptId: attempt.id, stored: storedColumn(snapshot, attempt.id, 'check_result'), state: attempt.state, shown: attempt.check, status: open.missions.detail(missionId)?.status };
          closing ??= worker.close();
          await untilAborted(input.signal);
          return { kind: 'cancelled' };
        }
        if (input.signal.aborted) return { kind: 'cancelled' };
        return git(input);
      },
      run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
        assert.equal(input.depart().ok, true);
        input.onTurn('turn-1');
        status = '?? fait-par-le-tour.txt\n';
        turnEnded = true;
        return { kind: 'completed', finalText: 'RAPPORT', threadId: 't', turnId: 'turn-1' };
      },
    } as unknown as AgentEngine });
    let attempts = 0;
    let attemptId = '';
    try {
      worker.kick();
      await worker.idle();
      await closing;
      assert.ok(during, 'Mino closed during the observation after the work');
      assert.deepEqual(checkResult(during.stored === null ? null : JSON.parse(during.stored)), expected, 'the check is on disk as soon as it ends, before the observation');
      assert.equal(during.state, 'verifying');
      assert.equal(during.shown, null, 'the check is not shown as the end of the mission while Mino observes');
      assert.equal(during.status, 'running');
      assert.equal(checks, expected === null ? 0 : 1);
      attempts = open.missions.detail(missionId)?.attempts.length ?? 0;
      attemptId = during.attemptId;
    } finally {
      await worker.close();
      open.close();
    }
    for (let restart = 0; restart < 2; restart += 1) {
      const stored = storedColumn(box.missionsDb, attemptId, 'check_result');
      assert.deepEqual(checkResult(stored === null ? null : JSON.parse(stored)), expected, 'the registry still holds the check before this reopening');
      open = registries(box);
      let observations = 0;
      const again = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
        exec: (input: ExecInput) => {
          if (input.argv[0] !== 'git') return assert.fail('the check is never replayed');
          assert.equal(input.sandbox, 'read-only');
          if (input.argv.includes('status')) observations += 1;
          return git(input);
        },
        run: () => assert.fail('nothing starts after a restart'),
      } as unknown as AgentEngine });
      again.kick();
      await again.idle();
      await again.close();
      const attempt = lastAttempt(open.missions, missionId);
      assert.equal(attempt.id, attemptId);
      assert.equal(attempt.state, 'interrupted');
      assert.deepEqual(checkResult(attempt.check), expected);
      assert.deepEqual(attempt.observed?.status, ['?? fait-par-le-tour.txt']);
      assert.deepEqual(attempt.observed?.changedDuringAttempt, []);
      assert.equal(observations, restart === 0 ? 1 : 0);
      assert.equal(open.missions.detail(missionId)?.attempts.length, attempts, 'nothing is decided, woken or queued');
      assert.equal(open.missions.claimNext(), null);
      open.close();
    }
    rmSync(box.base, { recursive: true, force: true });
  });
}

test('an observation an earlier version stored although git was cut short is redone once at the next start, without attributing files and without touching other observations', async () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  const projectId = open.missions.detail(missionId)?.projectId ?? '';
  const first = claimed(open.missions);
  open.missions.setBaseline(first, OBSERVED);
  departed(open.missions, first);
  assert.equal(open.missions.finish(first, { kind: 'completed', finalText: 'RAPPORT', threadId: 'x', turnId: 'y' }), 'verifying');
  const cancelledCheck = { command: ['verifie'], exitCode: null, output: '', at: OBSERVED.at, error: 'Contrôle arrêté avant sa fin.' };
  assert.equal(open.missions.verified(first, { check: cancelledCheck, observed: null, end: 'cancelled' }), 'stopped');
  const others = ['git error', 'listing', 'malformed'].map(name => {
    const other = open.missions.dispatch({ type: 'mission.create', requestId: rid(), projectId, goal: `Autre mission : ${name}.`, model: null, effort: null });
    assert.ok(other.ok, JSON.stringify(other));
    const claim = claimed(open.missions);
    open.missions.setBaseline(claim, OBSERVED);
    departed(open.missions, claim);
    assert.equal(open.missions.finish(claim, { kind: 'stopped', threadId: 'x', turnId: 'y' }), 'stopped');
    return claim.attemptId;
  });
  open.close();
  const legacy = { ...OBSERVED, error: 'Constat arrêté avant sa fin.' };
  const kept = [
    JSON.stringify({ ...OBSERVED, error: 'git status a échoué dans ce dossier, lancé par Mino dans le bac à sable en lecture seule.' }),
    JSON.stringify({ ...OBSERVED, status: ['?? ancien.txt'] }),
    '{"error":"Constat arrêté avant sa fin.","status":[',
  ];
  const db = new DatabaseSync(box.missionsDb);
  try {
    db.prepare('UPDATE attempts SET observed=? WHERE id=?').run(JSON.stringify(legacy), first.attemptId);
    others.forEach((attemptId, i) => db.prepare('UPDATE attempts SET observed=? WHERE id=?').run(kept[i] ?? null, attemptId));
  } finally {
    db.close();
  }
  for (let restart = 0; restart < 2; restart += 1) {
    open = registries(box);
    let observations = 0;
    const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        assert.equal(input.argv[0], 'git', 'the check is never replayed');
        assert.equal(input.sandbox, 'read-only');
        if (input.argv.includes('status')) observations += 1;
        return { kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : input.argv.includes('status') ? '?? apres-fermeture.txt\n?? tour.txt\n' : '', stderr: '' };
      },
      run: () => assert.fail('nothing starts'),
    } as unknown as AgentEngine });
    worker.kick();
    await worker.idle();
    await worker.close();
    const attempt = open.missions.detail(missionId)?.attempts.find(a => a.id === first.attemptId);
    assert.equal(attempt?.state, 'stopped');
    assert.equal(attempt?.observed?.error, null);
    assert.deepEqual(attempt?.observed?.status, ['?? apres-fermeture.txt', '?? tour.txt']);
    assert.deepEqual(attempt?.observed?.changedDuringAttempt, [], 'no file is attributed to the attempt');
    assert.deepEqual(attempt?.check, cancelledCheck, 'the cancelled check stays');
    assert.equal(attempt?.finalText, 'RAPPORT');
    assert.equal(observations, restart === 0 ? 1 : 0, 'git runs once, for the cut observation only');
    open.close();
    assert.deepEqual(others.map(id => storedColumn(box.missionsDb, id, 'observed')), kept, 'other observations, a git error and unreadable data stay as they are');
  }
  open = registries(box);
  assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
  const resume = claimed(open.missions);
  assert.equal(resume.missionId, missionId);
  assert.match(resume.input, /\?\? apres-fermeture\.txt/);
  assert.doesNotMatch(resume.input, /Constat arrêté avant sa fin/);
  open.close();
  rmSync(box.base, { recursive: true, force: true });
});

for (const end of ['failed', 'stopped'] as const) {
  test(`a ${end} turn whose observation stays unknown is observed once per start, before the first departure, not before every claim of another mission`, async () => {
    const box = sandbox();
    let open = registries(box);
    const a = created(open.missions, box);
    const first = claimed(open.missions);
    open.missions.setBaseline(first, OBSERVED);
    departed(open.missions, first);
    const outcome: AgentRunOutcome = end === 'failed' ? { kind: 'failed', code: 'turn_failed', message: 'Le tour a échoué.', effects: true } : { kind: 'stopped', threadId: 'x', turnId: 'y' };
    assert.equal(open.missions.finish(first, outcome), end);
    const elsewhere = join(box.home, 'projets', 'autre');
    mkdirSync(join(elsewhere, '.git'), { recursive: true });
    const other = open.missions.dispatch({ type: 'project.add', requestId: rid(), path: elsewhere, checkCommand: '' });
    assert.ok(other.ok, JSON.stringify(other));
    const order: string[] = [];
    const engine = {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (input.argv.includes('status')) order.push(input.cwd === box.project ? 'A' : 'autre');
        if (input.cwd === box.project) return { kind: 'unknown', message: 'Codex n’a pas confirmé la fin de git.' };
        return { kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : input.argv.includes('status') ? '?? autre.txt\n' : '', stderr: '' };
      },
      run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
        order.push('tour');
        assert.equal(input.depart().ok, true);
        input.onTurn('turn-b');
        return { kind: 'stopped', threadId: 't', turnId: 'turn-b' };
      },
    } as unknown as AgentEngine;
    const queued = (goal: string) => {
      const mission = open.missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: other.id, goal, model: null, effort: null });
      assert.ok(mission.ok, JSON.stringify(mission));
      return mission.id;
    };
    let worker = createAgentWorker({ missions: open.missions, sandbox: null, engine });
    const others: string[] = [];
    for (let kick = 1; kick <= 3; kick += 1) {
      others.push(queued(`Mission B${kick}.`));
      worker.kick();
      await worker.idle();
    }
    assert.equal(order.filter(step => step === 'A').length, 1, 'the unknown observation is not redone before each claim');
    assert.equal(order[0], 'A', 'it runs before the first departure');
    const ended = queued('Mission terminée hors du travailleur.');
    const late = claimed(open.missions);
    assert.equal(late.missionId, ended);
    open.missions.setBaseline(late, OBSERVED);
    departed(open.missions, late);
    assert.equal(open.missions.finish(late, { kind: 'stopped', threadId: 'x', turnId: 'y' }), 'stopped');
    worker.kick();
    await worker.idle();
    await worker.close();
    assert.deepEqual(lastAttempt(open.missions, ended).observed?.status, ['?? autre.txt'], 'an attempt that ended since this start is still observed');
    assert.deepEqual(others.map(id => lastAttempt(open.missions, id).observed?.status), others.map(() => ['?? autre.txt']), 'the observations after each turn stay');
    assert.equal(order.filter(step => step === 'A').length, 1);
    assert.equal(lastAttempt(open.missions, a).observed, null, 'an unknown observation stays unknown');
    assert.equal(lastAttempt(open.missions, a).state, end);
    open.close();
    open = registries(box);
    order.length = 0;
    worker = createAgentWorker({ missions: open.missions, sandbox: null, engine });
    queued('Mission après redémarrage.');
    worker.kick();
    await worker.idle();
    await worker.close();
    assert.deepEqual(order, ['A', 'autre', 'tour', 'autre'], 'the next start tries the unknown observation again, before the first departure');
    assert.equal(lastAttempt(open.missions, a).observed, null);
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  });
}

for (const first of ['stopped by Codex', 'failed after acting', 'interrupted', 'stopped before leaving'] as const) {
  test(`after a first attempt ${first}, then a resume stopped before leaving, the next resume names the attempt that may have acted and its own observation`, () => {
    const box = sandbox();
    const open = registries(box);
    const missionId = created(open.missions, box);
    const stoppedBeforeLeaving = (claim: AttemptClaim) => {
      assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
      assert.equal(open.missions.finish(claim, { kind: 'stopped', threadId: null, turnId: null }), 'stopped');
      assert.equal(lastAttempt(open.missions, missionId).errorMessage, 'Arrêtée avant son départ : aucun tour n’a été envoyé.');
    };
    const one = claimed(open.missions);
    open.missions.setBaseline(one, OBSERVED);
    if (first === 'stopped before leaving') stoppedBeforeLeaving(one);
    else {
      departed(open.missions, one);
      const outcome: AgentRunOutcome = first === 'stopped by Codex' ? { kind: 'stopped', threadId: 'x', turnId: 'y' }
        : first === 'failed after acting' ? { kind: 'failed', code: 'turn_failed', message: 'Le tour a échoué.', effects: true }
          : { kind: 'interrupted', message: 'Réponse perdue.' };
      open.missions.finish(one, outcome);
    }
    open.missions.setObserved(one.attemptId, { ...OBSERVED, status: ['?? effet-essai-1.txt'], changedDuringAttempt: ['?? effet-essai-1.txt'] });
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    const two = claimed(open.missions);
    stoppedBeforeLeaving(two);
    open.missions.setObserved(two.attemptId, { ...OBSERVED, status: ['?? vu-apres-essai-2.txt'] });
    const status = open.missions.detail(missionId)?.status;
    assert.equal(status, first === 'interrupted' ? 'interrupted' : 'stopped');
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok, 'the resume stays allowed');
    const input = claimed(open.missions).input;
    if (first === 'interrupted') assert.match(input, /constat en lecture seule\. Inspecte l’état réel du dossier .* sans rien modifier ni rien refaire/, 'after an unknown result, the resume only inspects (#426)');
    else assert.match(input, /Avant toute action, inspecte l’état réel du dossier/, 'the precautions stay');
    assert.doesNotMatch(input, /\(n° 2\)/, 'the resume that never left is not presented as having acted');
    if (first === 'stopped before leaving') {
      assert.match(input, /aucun tour n’a été envoyé/);
      assert.doesNotMatch(input, /ont pu être appliquées|sans confirmation de résultat/, 'no risk is invented');
      assert.match(input, /\?\? vu-apres-essai-2\.txt/);
    } else {
      const acted = input.split('\n').find(line => line.includes('ont pu être appliquées')) ?? '';
      assert.match(acted, /n° 1\b/, 'the attempt that may have acted is named with its number');
      assert.match(input, /\?\? effet-essai-1\.txt/, 'with its own observation');
      assert.doesNotMatch(input, /vu-apres-essai-2/);
      if (first === 'interrupted') assert.match(input, /n° 1\) s’est terminée sans confirmation de résultat \(interrupted\)/);
      else assert.doesNotMatch(input, /sans confirmation de résultat/, 'a confirmed end is not called unconfirmed');
    }
    assert.equal(open.missions.detail(missionId)?.status, 'running');
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  });
}

for (const end of ['stop', 'refusal'] as const) {
  test(`a ${end} before departure shows the file in the folder without attributing it to the attempt`, async () => {
    const box = sandbox();
    const open = registries(box);
    const missionId = created(open.missions, box);
    let readings = 0;
    const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput) => {
        let stdout = '';
        if (input.argv.includes('status')) {
          readings += 1;
          if (readings === 1 && end === 'stop') assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
          if (readings > 1) stdout = '?? externe.txt\n';
        }
        return { kind: 'exited', exitCode: 0, stdout, stderr: '' };
      },
      run: async () => ({ kind: 'failed', code: 'thread_refused', message: 'Fil refusé.', effects: false }),
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      const attempt = lastAttempt(open.missions, missionId);
      assert.equal(attempt.state, end === 'stop' ? 'stopped' : 'failed');
      assert.equal(attempt.turnId, null);
      assert.deepEqual(attempt.observed?.status, ['?? externe.txt']);
      assert.deepEqual(attempt.observed?.changedDuringAttempt, []);
    } finally {
      await worker.close();
      open.close();
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

function coordinatedRoot(missions: Missions, box: Box): string {
  const project = missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand: '' });
  assert.ok(project.ok);
  const root = missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.id, goal: 'Coordonne.', model: null, effort: null, mode: 'coordinated', leadBotId: 'nova' }, nova);
  assert.ok(root.ok, JSON.stringify(root));
  return root.id;
}
function interruptedStep(missions: Missions, box: Box): { rootId: string; stepId: string } {
  const rootId = coordinatedRoot(missions, box);
  completed(missions, claimed(missions), decision({ title: 'Étape', goal: 'Écris un rapport.' }));
  const step = claimed(missions);
  departed(missions, step);
  assert.equal(missions.finish(step, { kind: 'interrupted', message: 'Réponse perdue.' }), 'interrupted');
  return { rootId, stepId: step.missionId };
}
function queuedLegacy(box: Box, row: { id: string; missionId: string; kind: string; sandbox: string; createdAt: string; trigger?: string; note?: string }): void {
  const db = new DatabaseSync(box.missionsDb);
  try {
    const n = Number(db.prepare('SELECT MAX(n) AS n FROM attempts WHERE mission_id=?').get(row.missionId)?.n ?? 0) + 1;
    db.prepare(`INSERT INTO attempts(id, mission_id, n, kind, goal_rev, state, sandbox, note, created_at, trigger)
      VALUES (?, ?, ?, ?, 1, 'queued', ?, ?, ?, ?)`).run(row.id, row.missionId, n, row.kind, row.sandbox, row.note ?? null, row.createdAt, row.trigger ?? null);
  } finally { db.close(); }
}

for (const where of ['step', 'direct mission'] as const) {
  test(`a legacy write continuation queued over the ${where}’s own unknown review is stopped at the start without a permit; only the review is resumed, over two restarts`, () => {
    const box = sandbox();
    let open = registries(box);
    let missionId = '';
    let rootId: string | null = null;
    if (where === 'step') {
      rootId = coordinatedRoot(open.missions, box);
      completed(open.missions, claimed(open.missions), decision({ title: 'Étape', goal: 'Écris un rapport.' }));
      const step = claimed(open.missions);
      completed(open.missions, step, 'Travail terminé.');
      missionId = step.missionId;
      completed(open.missions, claimed(open.missions), decision({ kind: 'review', childId: missionId }));
    } else {
      missionId = created(open.missions, box);
      assert.ok(open.missions.dispatch({ type: 'mission.budget', requestId: rid(), missionId }).ok);
      completed(open.missions, claimed(open.missions), 'Travail terminé.');
      assert.ok(open.missions.dispatch({ type: 'mission.review', requestId: rid(), missionId }).ok);
    }
    const review = claimed(open.missions);
    assert.equal(review.kind, 'review');
    departed(open.missions, review);
    assert.equal(open.missions.finish(review, { kind: 'interrupted', message: 'Fin de relecture inconnue.' }), 'interrupted');
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
    open.close();
    queuedLegacy(box, { id: 'att_legacy_continue', missionId, kind: 'continue', sandbox: 'workspace-write', createdAt: new Date().toISOString(), note: 'Ajoute une seconde modification.' });
    for (let restart = 0; restart < 2; restart += 1) {
      open = registries(box);
      const detail = open.missions.detail(missionId);
      const legacy = detail?.attempts.find(a => a.id === 'att_legacy_continue');
      assert.deepEqual([legacy?.state, legacy?.startedAt], ['stopped', null], 'stopped at the start, before any claim');
      assert.match(legacy?.errorMessage ?? '', /résultat inconnu/);
      assert.equal(detail?.status, 'interrupted', 'the unknown review stays visible');
      assert.equal(detail?.can.resume, true);
      if (rootId) assert.match(open.missions.detail(rootId)?.waiting ?? '', /« Étape » s’est arrêtée sans résultat confirmé/);
      if (restart === 0) assert.equal(open.missions.claimNext(), null, 'nothing leaves in write mode');
      else {
        assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok, 'the explicit resume stays allowed');
        const retry = claimed(open.missions);
        assert.deepEqual([retry.missionId, retry.kind, retry.sandbox], [missionId, 'review', 'read-only']);
      }
      open.close();
      assert.deepEqual(reservations(box.chatDb).filter(row => row.target_id === 'att_legacy_continue'), [], 'no permit is reserved for it');
    }
    rmSync(box.base, { recursive: true, force: true });
  });
}

test('while the resume of a step with an unknown result is claimed but has not left, the goal is saved but never changed with a start', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const { rootId, stepId } = interruptedStep(open.missions, box);
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: stepId }).ok);
    const resume = claimed(open.missions);
    assert.deepEqual([resume.missionId, resume.kind], [stepId, 'resume']);
    const refused = open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId: rootId, goal: 'Objectif deux.', start: true }, nova);
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? '' : refused.message, /rien n’a démarré\. « Étape » a un résultat inconnu/);
    assert.equal(open.missions.detail(rootId)?.goalRev, 1);
    assert.deepEqual(open.missions.detail(rootId)?.attempts.map(a => a.kind), ['lead'], 'no wake is queued');
    assert.equal(lastAttempt(open.missions, stepId).state, 'running');
    assert.ok(open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId: rootId, goal: 'Objectif deux.', start: false }, nova).ok, 'the goal can still be saved');
    assert.equal(open.missions.detail(rootId)?.goalRev, 2);
  } finally {
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

test('a legacy lead wake queued before the resume of a step with an unknown result never leaves; the resume does, over two restarts', () => {
  const box = sandbox();
  let open = registries(box);
  const { rootId, stepId } = interruptedStep(open.missions, box);
  assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: stepId }).ok);
  open.close();
  queuedLegacy(box, { id: 'att_legacy_wake', missionId: rootId, kind: 'lead', sandbox: 'read-only', createdAt: '2026-01-01T00:00:00.000Z', trigger: 'child:old' });
  for (let restart = 0; restart < 2; restart += 1) {
    open = registries(box);
    const wake = open.missions.detail(rootId)?.attempts.find(a => a.id === 'att_legacy_wake');
    assert.deepEqual([wake?.state, wake?.startedAt], ['stopped', null]);
    assert.match(wake?.errorMessage ?? '', /« Étape » a un résultat inconnu/);
    if (restart === 1) {
      const next = claimed(open.missions);
      assert.deepEqual([next.missionId, next.kind], [stepId, 'resume'], 'the explicit resume of the step leaves first');
    }
    open.close();
  }
  assert.deepEqual(reservations(box.chatDb).filter(row => row.target_id === 'att_legacy_wake'), []);
  rmSync(box.base, { recursive: true, force: true });
});

test('a legacy automatic wake above an unknown lead turn does not block the explicit wake right after the start, before any claim', () => {
  const box = sandbox();
  let open = registries(box);
  const rootId = coordinatedRoot(open.missions, box);
  const lead = claimed(open.missions);
  departed(open.missions, lead);
  assert.equal(open.missions.finish(lead, { kind: 'interrupted', message: 'Tour du responsable perdu.' }), 'interrupted');
  open.close();
  queuedLegacy(box, { id: 'att_legacy_wake', missionId: rootId, kind: 'lead', sandbox: 'read-only', createdAt: new Date().toISOString(), trigger: 'child:old' });
  for (let restart = 0; restart < 2; restart += 1) {
    open = registries(box);
    const detail = open.missions.detail(rootId);
    assert.equal(detail?.attempts.find(a => a.id === 'att_legacy_wake')?.state, 'stopped');
    assert.equal(detail?.status, 'waiting');
    assert.equal(detail?.can.resume, true, 'the person may wake the lead at once');
    if (restart === 1) {
      assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: rootId }, nova).ok);
      const wake = claimed(open.missions);
      assert.deepEqual([wake.kind, wake.queuedBy], ['lead', 'human']);
      assert.match(wake.input, /Tour du responsable perdu\./);
    }
    open.close();
  }
  rmSync(box.base, { recursive: true, force: true });
});

for (const mode of ['direct', 'coordinated'] as const) {
  test(`after the first git read of a start stays unknown, the explicit ${mode === 'direct' ? 'resume' : 'wake of the lead'} receives the observation of the interrupted attempt, read once more and attributed to nothing`, async () => {
    const box = sandbox();
    let open = registries(box);
    const missionId = mode === 'direct' ? created(open.missions, box) : coordinatedRoot(open.missions, box);
    const first = claimed(open.missions);
    open.missions.bindThread(first, 'thread-1', 'fake-sol', 'low');
    assert.deepEqual(open.missions.depart(first), { ok: true });
    open.close();
    open = registries(box);
    assert.equal(lastAttempt(open.missions, missionId).state, 'interrupted');
    let reads = 0;
    const prompts: string[] = [];
    const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (input.argv.includes('status') && ++reads === 1) return { kind: 'unknown', message: 'Premier git status non confirmé.' };
        return { kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : input.argv.includes('status') ? '?? effet-synthetique.txt\n' : '', stderr: '' };
      },
      run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
        assert.equal(input.depart().ok, true);
        prompts.push(input.input);
        input.onTurn('turn-2');
        return { kind: 'stopped', threadId: 't', turnId: 'turn-2' };
      },
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      assert.equal(reads, 1);
      assert.equal(open.missions.detail(missionId)?.attempts[0]?.observed, null);
      assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }, nova).ok);
      worker.kick();
      await worker.idle();
      assert.equal(prompts.length, 1);
      assert.ok(prompts[0]?.includes('?? effet-synthetique.txt'), 'the request carries the observation now available');
      assert.doesNotMatch(prompts[0] ?? '', /Mino n’a pas encore observé le dossier/);
      const observed = open.missions.detail(missionId)?.attempts[0]?.observed;
      assert.deepEqual([observed?.status, observed?.changedDuringAttempt], [['?? effet-synthetique.txt'], []]);
      const settled = reads;
      worker.kick();
      await worker.idle();
      assert.equal(reads, settled, 'nothing is read again');
    } finally {
      await worker.close();
      open.close();
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

for (const when of ['before its command', 'after its command'] as const) {
  test(`a final check stopped ${when} attributes to it only what may follow its command`, async () => {
    const box = sandbox();
    const open = registries(box);
    const rootId = missionWithFinalCheckQueued(open.missions, box);
    let reads = 0;
    let checks = 0;
    const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (input.argv[0] === 'verifie') { checks += 1; return { kind: 'exited', exitCode: 0, stdout: 'OK', stderr: '' }; }
        let stdout = input.argv.includes('rev-parse') ? 'abc\n' : '';
        if (input.argv.includes('status')) {
          reads += 1;
          if (reads === 1 && when === 'before its command') assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId: rootId }).ok);
          if (reads > 1) stdout = '?? ecrit-ailleurs.txt\n';
        }
        return { kind: 'exited', exitCode: 0, stdout, stderr: '' };
      },
      run: async () => assert.fail('a final check sends no turn'),
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      const final = lastAttempt(open.missions, rootId);
      assert.equal(final.kind, 'final');
      assert.deepEqual(final.observed?.status, ['?? ecrit-ailleurs.txt']);
      if (when === 'before its command') {
        assert.deepEqual([final.state, checks], ['stopped', 0]);
        assert.deepEqual(final.observed?.changedDuringAttempt, [], 'no command ran: nothing is attributed to it');
      } else {
        assert.deepEqual([final.state, checks], ['completed', 1]);
        assert.deepEqual(final.observed?.changedDuringAttempt, ['?? ecrit-ailleurs.txt'], 'the command ran: the evidence stays');
      }
    } finally {
      await worker.close();
      open.close();
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

test('a resume after a stopped attempt on goal 1 and a resume of goal 2 that never left still announces the goal change', () => {
  const box = sandbox();
  const open = registries(box);
  try {
    const missionId = created(open.missions, box);
    const one = claimed(open.missions);
    departed(open.missions, one);
    assert.equal(open.missions.finish(one, { kind: 'stopped', threadId: 'x', turnId: 'y' }), 'stopped');
    assert.ok(open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId, goal: 'Objectif deux.', start: true }).ok);
    assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    const input = claimed(open.missions).input;
    assert.match(input, /La tentative n° 1 est partie/);
    assert.match(input, /L’objectif a changé depuis ta tentative précédente \(version 1\)\. Seule la version 2 compte maintenant\./);
  } finally {
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

for (const before of ['nothing', 'an attempt that acted'] as const) {
  test(`after ${before}, a request Codex refused is reported as sent and refused, never as not sent`, async () => {
    const box = sandbox();
    const open = registries(box);
    const real = realWorker(box, open.missions, 'turn-refused');
    try {
      const missionId = created(open.missions, box);
      if (before === 'an attempt that acted') {
        const one = claimed(open.missions);
        departed(open.missions, one);
        assert.equal(open.missions.finish(one, { kind: 'stopped', threadId: 'x', turnId: 'y' }), 'stopped');
        assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
      }
      real.worker.kick();
      const refused = await real.ended(missionId);
      assert.deepEqual([refused.state, refused.errorCode, refused.turnId], ['failed', 'turn_refused', null]);
      assert.equal(real.received('turn/start'), 1);
      assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
      const input = claimed(open.missions).input;
      assert.match(input, new RegExp(`n° ${refused.n} a envoyé sa demande de tour`));
      assert.doesNotMatch(input, /aucun tour n’a été envoyé|Aucune tentative suivante n’a envoyé de tour/);
      if (before === 'an attempt that acted') assert.match(input, /La tentative n° 1 est partie, puis s’est terminée \(stopped\)/);
      else assert.doesNotMatch(input, /ont pu être appliquées/);
    } finally {
      await real.close();
      open.close();
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

const FOUND = '?? effet-synthetique.txt';
const anotherProject = (missions: Missions, box: Box, goal: string) => {
  const path = join(box.home, 'projets', 'autre');
  mkdirSync(join(path, '.git'), { recursive: true });
  const project = missions.dispatch({ type: 'project.add', requestId: rid(), path, checkCommand: '' });
  assert.ok(project.ok, JSON.stringify(project));
  const mission = missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.id, goal, model: null, effort: null });
  assert.ok(mission.ok, JSON.stringify(mission));
  return { path, missionId: mission.id };
};

for (const mode of ['direct', 'coordinated'] as const) {
  for (const when of ['before the start', 'during the startup read', 'while another mission runs', 'behind a refused request'] as const) {
    test(`a ${mode === 'direct' ? 'resume' : 'wake of the lead'} queued ${when} re-reads the unknown observation it quotes, once, before it leaves`, async () => {
      const box = sandbox();
      let open = registries(box);
      const missionId = mode === 'direct' ? created(open.missions, box) : coordinatedRoot(open.missions, box);
      const first = claimed(open.missions);
      departed(open.missions, first);
      assert.equal(open.missions.finish(first, { kind: 'interrupted', message: 'Réponse perdue.' }), 'interrupted');
      const resume = () => assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }, nova).ok);
      if (when === 'before the start') resume();
      open.close();
      open = registries(box);
      const other = when === 'while another mission runs' || when === 'behind a refused request' ? anotherProject(open.missions, box, 'Mission B.') : null;
      if (when === 'behind a refused request') {
        rmSync(other?.path ?? '', { recursive: true, force: true });
        resume();
      }
      let reads = 0;
      const departures: { reads: number; input: string }[] = [];
      const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
        exec: async (input: ExecInput): Promise<ExecOutcome> => {
          const status = input.argv.includes('status') && input.cwd === box.project;
          if (status && ++reads === 1) {
            if (when === 'during the startup read') { resume(); worker.sync(); }
            return { kind: 'unknown', message: 'Premier git status non confirmé.' };
          }
          return { kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : status ? `${FOUND}\n` : '', stderr: '' };
        },
        run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
          assert.equal(input.depart().ok, true);
          if (input.cwd === box.project) departures.push({ reads, input: input.input });
          else { resume(); worker.sync(); }
          input.onTurn(`turn-${rid()}`);
          return { kind: 'stopped', threadId: 't', turnId: 'x' };
        },
      } as unknown as AgentEngine });
      try {
        worker.kick();
        await worker.idle();
        assert.equal(departures.length, 1);
        assert.equal(departures[0]?.reads, 3, 'the startup read, one more read of the quoted observation, then the read before the turn');
        assert.ok(departures[0]?.input.includes(FOUND), 'the request carries the observation it quotes');
        assert.doesNotMatch(departures[0]?.input ?? '', /Mino n’a pas encore observé le dossier/);
        const observed = open.missions.detail(missionId)?.attempts[0]?.observed;
        assert.deepEqual([observed?.status, observed?.changedDuringAttempt], [[FOUND], []], 'stored on the attempt it quotes, attributed to nothing');
        if (other) assert.equal(lastAttempt(open.missions, other.missionId).state, when === 'behind a refused request' ? 'failed' : 'stopped');
      } finally {
        await worker.close();
        open.close();
        rmSync(box.base, { recursive: true, force: true });
      }
    });
  }
}

test('a resume re-reads only the unknown observation it quotes, never an older one of its mission', async () => {
  const box = sandbox();
  const open = registries(box);
  const missionId = created(open.missions, box);
  for (const message of ['Premier arrêt inconnu.', 'Deuxième arrêt inconnu.']) {
    const claim = claimed(open.missions);
    departed(open.missions, claim);
    assert.equal(open.missions.finish(claim, { kind: 'interrupted', message }), 'interrupted');
    if (message.startsWith('Premier')) {
      assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
      const inspection = claimed(open.missions);
      completed(open.missions, inspection, 'Constat en lecture seule.');
      assert.ok(open.missions.dispatch({ type: 'mission.authorize', requestId: rid(), missionId, inspectionId: inspection.attemptId }).ok);
    }
  }
  assert.ok(open.missions.dispatch({ type: 'mission.budget', requestId: rid(), missionId }).ok);
  let reads = 0;
  const departures: { reads: number; input: string }[] = [];
  const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
    exec: async (input: ExecInput): Promise<ExecOutcome> => {
      if (input.argv.includes('status') && ++reads <= 2) return { kind: 'unknown', message: 'Constat synthétique non confirmé.' };
      return { kind: 'exited', exitCode: 0, stdout: input.argv.includes('status') ? `${FOUND}\n` : '', stderr: '' };
    },
    run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
      assert.ok(input.depart().ok);
      departures.push({ reads, input: input.input });
      input.onTurn('tour-3');
      return { kind: 'stopped', threadId: 't', turnId: 'tour-3' };
    },
  } as unknown as AgentEngine });
  try {
    worker.kick();
    await worker.idle();
    assert.equal(reads, 2, 'both unknown observations are read once at the start');
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    worker.kick();
    await worker.idle();
    assert.equal(departures[0]?.reads, 4, 'the observation of attempt 2, then the read before the turn');
    assert.match(departures[0]?.input ?? '', /La tentative précédente \(n° 3\)/);
    assert.ok(departures[0]?.input.includes(FOUND));
    const [one, , three] = open.missions.detail(missionId)?.attempts ?? [];
    assert.deepEqual([one?.observed, three?.observed?.status], [null, [FOUND]], 'attempt 1 is not quoted, so it is not read again');
  } finally {
    await worker.close();
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

test('while observations stay unknown, each resume reads again only the one it quotes, once', async () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  const first = claimed(open.missions);
  open.missions.bindThread(first, 'thread-1', 'fake-sol', 'low');
  assert.deepEqual(open.missions.depart(first), { ok: true });
  open.close();
  open = registries(box);
  let reads = 0;
  let turns = 0;
  const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
    exec: async (input: ExecInput): Promise<ExecOutcome> => {
      if (input.argv.includes('status') && ++reads !== 2) return { kind: 'unknown', message: 'git status non confirmé.' };
      return { kind: 'exited', exitCode: 0, stdout: input.argv.includes('rev-parse') ? 'abc\n' : '', stderr: '' };
    },
    run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
      turns += 1;
      assert.equal(input.depart().ok, true);
      input.onTurn(`turn-${rid()}`);
      return { kind: 'stopped', threadId: 't', turnId: 'x' };
    },
  } as unknown as AgentEngine });
  try {
    worker.kick();
    await worker.idle();
    assert.equal(reads, 1);
    const perResume: number[] = [];
    for (let k = 1; k <= 4; k += 1) {
      reads = 0;
      open.missions.dispatch({ type: 'mission.budget', requestId: rid(), missionId });
      assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
      worker.kick();
      await worker.idle();
      perResume.push(reads);
      assert.equal(turns, k);
      assert.equal(lastAttempt(open.missions, missionId).observed, null);
    }
    assert.deepEqual(perResume, [3, 3, 3, 3], 'the quoted observation once, then the initial and final observations of this resume');
  } finally {
    await worker.close();
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

test('the resume of an unknown review re-reads that review’s observation before it leaves', async () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  assert.ok(open.missions.dispatch({ type: 'mission.budget', requestId: rid(), missionId }).ok);
  completed(open.missions, claimed(open.missions), 'Travail terminé.');
  assert.ok(open.missions.dispatch({ type: 'mission.review', requestId: rid(), missionId }).ok);
  const review = claimed(open.missions);
  departed(open.missions, review);
  assert.equal(open.missions.finish(review, { kind: 'interrupted', message: 'Fin de relecture inconnue.' }), 'interrupted');
  assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
  open.close();
  open = registries(box);
  let reads = 0;
  const inputs: string[] = [];
  const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
    exec: async (input: ExecInput): Promise<ExecOutcome> => {
      if (input.argv.includes('status') && ++reads === 1) return { kind: 'unknown', message: 'Premier git status non confirmé.' };
      return { kind: 'exited', exitCode: 0, stdout: input.argv.includes('status') ? `${FOUND}\n` : '', stderr: '' };
    },
    run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
      assert.equal(input.depart().ok, true);
      inputs.push(input.input);
      input.onTurn('tour-relecture');
      return { kind: 'stopped', threadId: 't', turnId: 'tour-relecture' };
    },
  } as unknown as AgentEngine });
  try {
    worker.kick();
    await worker.idle();
    assert.equal(inputs.length, 1);
    assert.ok(inputs[0]?.includes(`État observé après cette relecture :\n${FOUND}`), 'the retried review carries what Mino observed after the unknown one');
    assert.deepEqual(open.missions.detail(missionId)?.attempts.find(a => a.id === review.attemptId)?.observed?.status, [FOUND]);
  } finally {
    await worker.close();
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

test('a stop with all three observation commands in flight keeps their completed read and sends no turn', async () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  const first = claimed(open.missions);
  open.missions.bindThread(first, 'thread-1', 'fake-sol', 'low');
  assert.deepEqual(open.missions.depart(first), { ok: true });
  open.close();
  open = registries(box);
  assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
  let reads = 0;
  let turns = 0;
  const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
    exec: async (input: ExecInput): Promise<ExecOutcome> => {
      if (input.argv.includes('status')) {
        reads += 1;
        if (reads === 1) return { kind: 'unknown', message: 'Premier git status non confirmé.' };
        if (reads === 2) {
          await Promise.resolve();
          assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
          worker.sync();
        }
      }
      return { kind: 'exited', exitCode: 0, stdout: input.argv.includes('status') ? `${FOUND}\n` : '', stderr: '' };
    },
    run: async () => { turns += 1; return { kind: 'stopped', threadId: null, turnId: null }; },
  } as unknown as AgentEngine });
  try {
    worker.kick();
    await worker.idle();
    const resume = lastAttempt(open.missions, missionId);
    assert.deepEqual([resume.kind, resume.state, resume.turnId, turns], ['resume', 'stopped', null, 0]);
    assert.equal(resume.errorMessage, 'Arrêtée avant son départ : aucun tour n’a été envoyé.');
    assert.deepEqual(open.missions.detail(missionId)?.attempts[0]?.observed?.status, [FOUND], 'the read that had started is kept');
  } finally {
    await worker.close();
    open.close();
  }
  assert.deepEqual(reservations(box.chatDb).filter(row => row.target_id !== first.attemptId).map(row => row.state), ['released']);
  rmSync(box.base, { recursive: true, force: true });
});

for (const failure of ['a turn Codex refused', 'a turn that failed after acting'] as const) {
  test(`after ${failure}, Mino ${failure.includes('refused') ? 'shows a file written elsewhere without attributing it' : 'still attributes the new file'}`, async () => {
    const box = sandbox();
    const open = registries(box);
    const missionId = created(open.missions, box);
    let reads = 0;
    const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        const stdout = input.argv.includes('status') && ++reads > 1 ? '?? externe.txt\n' : '';
        return { kind: 'exited', exitCode: 0, stdout, stderr: '' };
      },
      run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
        assert.equal(input.depart().ok, true);
        return failure.includes('refused')
          ? { kind: 'failed', code: 'turn_refused', message: 'Codex a refusé de démarrer le tour.', effects: false }
          : { kind: 'failed', code: 'turn_failed', message: 'Le tour a échoué.', effects: true };
      },
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      const attempt = lastAttempt(open.missions, missionId);
      assert.deepEqual([attempt.state, attempt.errorCode], ['failed', failure.includes('refused') ? 'turn_refused' : 'turn_failed']);
      assert.deepEqual(attempt.observed?.status, ['?? externe.txt']);
      assert.deepEqual(attempt.observed?.changedDuringAttempt, failure.includes('refused') ? [] : ['?? externe.txt']);
    } finally {
      await worker.close();
      open.close();
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

for (const before of ['nothing', 'a turn'] as const) {
  test(`a check the executor refuses before its command, after ${before}, ${before === 'nothing' ? 'attributes nothing' : 'keeps what the turn may have done'}`, async () => {
    const box = sandbox();
    const open = registries(box);
    let missionId: string;
    if (before === 'nothing') missionId = missionWithFinalCheckQueued(open.missions, box);
    else {
      const project = open.missions.dispatch({ type: 'project.add', requestId: rid(), path: box.project, checkCommand: 'verifie' });
      assert.ok(project.ok);
      const mission = open.missions.dispatch({ type: 'mission.create', requestId: rid(), projectId: project.id, goal: 'Ajoute une page contact.', model: null, effort: null });
      assert.ok(mission.ok);
      missionId = mission.id;
    }
    let reads = 0;
    const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (input.argv[0] === 'verifie') return { kind: 'refused', message: 'Exécuteur indisponible avant de lancer le contrôle.' };
        const stdout = input.argv.includes('status') && ++reads > 1 ? '?? ecrit-ailleurs.txt\n' : '';
        return { kind: 'exited', exitCode: 0, stdout, stderr: '' };
      },
      run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
        assert.equal(input.depart().ok, true);
        input.onTurn('tour');
        return { kind: 'completed', finalText: 'Fait.', threadId: 't', turnId: 'tour' };
      },
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      const attempt = lastAttempt(open.missions, missionId);
      assert.equal(attempt.kind, before === 'nothing' ? 'final' : 'start');
      assert.equal(attempt.check?.error, 'Exécuteur indisponible avant de lancer le contrôle.');
      assert.deepEqual(attempt.observed?.status, ['?? ecrit-ailleurs.txt']);
      assert.deepEqual(attempt.observed?.changedDuringAttempt, before === 'nothing' ? [] : ['?? ecrit-ailleurs.txt']);
    } finally {
      await worker.close();
      open.close();
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

test('a legacy review queued by the lead over the step’s own unknown review is stopped at the start without a permit; the person’s resume still leaves', () => {
  const box = sandbox();
  let open = registries(box);
  const rootId = coordinatedRoot(open.missions, box);
  completed(open.missions, claimed(open.missions), decision({ title: 'Étape', goal: 'Écris un rapport.' }));
  const work = claimed(open.missions);
  completed(open.missions, work, 'Étape terminée.');
  completed(open.missions, claimed(open.missions), decision({ kind: 'review', childId: work.missionId }));
  const review = claimed(open.missions);
  departed(open.missions, review);
  assert.equal(open.missions.finish(review, { kind: 'interrupted', message: 'Relecture inconnue.' }), 'interrupted');
  open.close();
  queuedLegacy(box, { id: 'att_legacy_lead_review', missionId: work.missionId, kind: 'review', sandbox: 'read-only', trigger: 'decision:ancienne', createdAt: new Date().toISOString() });
  open = registries(box);
  try {
    const legacy = open.missions.detail(work.missionId)?.attempts.find(a => a.id === 'att_legacy_lead_review');
    assert.deepEqual([legacy?.state, legacy?.startedAt], ['stopped', null]);
    assert.match(legacy?.errorMessage ?? '', /résultat inconnu/);
    assert.equal(open.missions.claimNext(), null);
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: work.missionId }).ok);
    const retry = claimed(open.missions);
    assert.deepEqual([retry.missionId, retry.kind, retry.sandbox, retry.queuedBy], [work.missionId, 'review', 'read-only', 'human']);
    assert.equal(open.missions.detail(rootId)?.status, 'running');
  } finally {
    open.close();
  }
  assert.deepEqual(reservations(box.chatDb).filter(row => row.target_id === 'att_legacy_lead_review'), []);
  rmSync(box.base, { recursive: true, force: true });
});

test('a legacy write resume of a step from an older goal is stopped at the start without a permit; the person’s resume leaves read-only', () => {
  const box = sandbox();
  let open = registries(box);
  const { rootId, stepId } = interruptedStep(open.missions, box);
  assert.ok(open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId: rootId, goal: 'Objectif deux.', start: false }, nova).ok);
  open.close();
  queuedLegacy(box, { id: 'att_legacy_write_resume', missionId: stepId, kind: 'resume', sandbox: 'workspace-write', createdAt: new Date().toISOString() });
  open = registries(box);
  try {
    const legacy = open.missions.detail(stepId)?.attempts.find(a => a.id === 'att_legacy_write_resume');
    assert.deepEqual([legacy?.state, legacy?.startedAt], ['stopped', null]);
    assert.match(legacy?.errorMessage ?? '', /ancien objectif/);
    assert.equal(open.missions.claimNext(), null);
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: stepId }).ok);
    const resume = claimed(open.missions);
    assert.deepEqual([resume.missionId, resume.kind, resume.sandbox, resume.checkCommand], [stepId, 'resume', 'read-only', null]);
    assert.match(resume.input, /Cette reprise est en lecture seule/);
  } finally {
    open.close();
  }
  assert.deepEqual(reservations(box.chatDb).filter(row => row.target_id === 'att_legacy_write_resume'), []);
  rmSync(box.base, { recursive: true, force: true });
});

for (const answer of ['refused', 'ask', 'unknown'] as const) {
  test(`after a lead turn ${answer === 'unknown' ? 'with an unknown result' : `whose decision was ${answer === 'ask' ? 'a question' : 'refused'}`}, a goal saved without a wake ${answer === 'unknown' ? 'keeps the uncertainty first' : 'is what the mission waits for'}`, () => {
    const box = sandbox();
    const open = registries(box);
    try {
      const rootId = coordinatedRoot(open.missions, box);
      const lead = claimed(open.missions);
      let current: string;
      if (answer === 'unknown') {
        departed(open.missions, lead);
        assert.equal(open.missions.finish(lead, { kind: 'interrupted', message: 'Tour du responsable perdu.' }), 'interrupted');
        current = 'Le responsable n’a pas rendu de décision. Tour du responsable perdu.';
      } else {
        completed(open.missions, lead, answer === 'ask' ? decision({ kind: 'ask', question: 'Quelle couleur ?' }) : decision({ kind: 'finish', summary: 'Tout fait.', limits: '', evidence: [] }));
        const made = open.missions.detail(rootId)?.decisions.at(-1);
        assert.equal(made?.outcome, answer === 'ask' ? 'applied' : 'refused');
        current = answer === 'ask' ? 'Question du responsable : Quelle couleur ?' : refusedDecisionReason(made?.refusal ?? null);
      }
      assert.equal(open.missions.detail(rootId)?.waiting, current, 'the decision of the current goal stays');
      assert.ok(open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId: rootId, goal: 'Objectif deux.', start: false }, nova).ok);
      const after = open.missions.detail(rootId);
      assert.deepEqual([after?.goalRev, after?.status], [2, 'waiting']);
      assert.equal(after?.waiting, answer === 'unknown' ? current : 'Objectif modifié : réveillez le responsable pour la version 2.');
    } finally {
      open.close();
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

test('a failed write of the renewed prompt stops the worker before any further departure', async () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  const first = claimed(open.missions);
  departed(open.missions, first);
  open.missions.finish(first, { kind: 'interrupted', message: 'Réponse perdue.' });
  assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
  open.close();
  const db = new DatabaseSync(box.missionsDb);
  db.exec(`CREATE TRIGGER refuse_new_input BEFORE UPDATE OF input ON attempts
    WHEN OLD.state='running' AND OLD.input<>NEW.input
    BEGIN SELECT RAISE(ABORT, 'Écriture du constat refusée.'); END`);
  db.close();
  open = registries(box);
  let reads = 0, fatal = 0, turns = 0;
  const worker = createAgentWorker({ missions: open.missions, sandbox: null, onFatal: () => { fatal += 1; }, engine: {
    exec: async (input: ExecInput): Promise<ExecOutcome> => {
      if (input.argv.includes('status') && ++reads === 1) return { kind: 'unknown', message: 'Premier constat interrompu.' };
      return gitAnswers(input);
    },
    run: async () => { turns += 1; throw new Error('Départ inattendu.'); },
  } as unknown as AgentEngine });
  try {
    worker.kick();
    await worker.idle();
    const other = anotherProject(open.missions, box, 'Mission suivante.');
    worker.kick();
    await worker.idle();
    assert.equal(lastAttempt(open.missions, other.missionId).state, 'queued');
    assert.equal(reads, 2);
    assert.equal(fatal, 1);
    assert.equal(turns, 0);
    assert.equal(lastAttempt(open.missions, missionId).state, 'running');
  } finally {
    await worker.close();
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

for (const read of ['quoted', 'initial'] as const) for (const action of ['stop', 'close'] as const) {
  test(`a ${action} cancels the ${read} read and starts no further command`, async () => {
    const box = sandbox();
    const open = registries(box);
    const missionId = created(open.missions, box);
    const first = claimed(open.missions);
    departed(open.missions, first);
    open.missions.finish(first, { kind: 'interrupted', message: 'Réponse perdue.' });
    if (read === 'initial') open.missions.setObserved(first.attemptId, OBSERVED);
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    let reads = 0;
    let turns = 0;
    let cancelled = false;
    let callsAfterCancellation = 0;
    const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (cancelled) callsAfterCancellation += 1;
        if (!input.argv.includes('status')) return gitAnswers(input);
        reads += 1;
        if (read === 'quoted' && reads === 1) return { kind: 'unknown', message: 'Lecture sans réponse.' };
        if (reads === (read === 'quoted' ? 2 : 1)) {
          if (action === 'close') void worker.close();
          else {
            assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
            worker.sync();
          }
          cancelled = input.signal.aborted;
          if (cancelled) return { kind: 'cancelled' };
        }
        return gitAnswers(input);
      },
      run: async () => { turns += 1; throw new Error('Tour inattendu.'); },
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      const resume = lastAttempt(open.missions, missionId);
      assert.deepEqual([cancelled, reads, turns, resume.state], [true, read === 'quoted' ? 2 : 1, 0, action === 'close' ? 'failed' : 'stopped']);
      assert.equal(callsAfterCancellation, 0);
      assert.deepEqual(open.missions.detail(missionId)?.attempts[0]?.observed, read === 'quoted' ? null : OBSERVED);
    } finally {
      await worker.close();
      open.close();
    }
    assert.deepEqual(reservations(box.chatDb).map(row => row.state).sort(), ['released', 'unknown']);
    rmSync(box.base, { recursive: true, force: true });
  });
}

test('a resume quotes the missing observation of a first refused turn without claiming its files', async () => {
  const box = sandbox();
  const open = registries(box);
  const missionId = created(open.missions, box);
  const first = claimed(open.missions);
  open.missions.bindThread(first, 'thread-1', 'fake-sol', 'low');
  assert.ok(open.missions.depart(first).ok);
  open.missions.finish(first, { kind: 'failed', code: 'turn_refused', message: 'Tour refusé.', effects: false });
  assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
  let prompt = '';
  const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
    exec: async (input: ExecInput): Promise<ExecOutcome> => input.argv.includes('status')
      ? { kind: 'exited', exitCode: 0, stdout: FOUND, stderr: '' } : gitAnswers(input),
    run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
      prompt = input.input;
      return { kind: 'stopped', threadId: null, turnId: null };
    },
  } as unknown as AgentEngine });
  try {
    worker.kick();
    await worker.idle();
    assert.ok(prompt.includes(FOUND), prompt);
    assert.deepEqual(open.missions.detail(missionId)?.attempts[0]?.observed?.changedDuringAttempt, []);
  } finally {
    await worker.close();
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

for (const when of ['a refused turn', 'a final check'] as const) {
  test(`stopping before ${when} starts attributes no file to it`, async () => {
    const box = sandbox();
    const open = registries(box);
    const missionId = when === 'a final check' ? missionWithFinalCheckQueued(open.missions, box) : created(open.missions, box);
    let reads = 0;
    let checks = 0;
    const stop = () => assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
    open.missions.onChange(() => {
      if (lastAttempt(open.missions, missionId).state === 'verifying') stop();
    });
    const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => {
        if (input.argv[0] === 'verifie') {
          checks += 1;
          return { kind: 'cancelled' };
        }
        const stdout = input.argv.includes('status') && ++reads > 1 ? FOUND : '';
        return { kind: 'exited', exitCode: 0, stdout, stderr: '' };
      },
      run: async (input: AgentRunInput): Promise<AgentRunOutcome> => {
        input.onThread('thread-1', 'fake-sol', 'low');
        assert.ok(input.depart().ok);
        stop();
        return { kind: 'stopped', threadId: 't', turnId: null };
      },
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      const last = lastAttempt(open.missions, missionId);
      assert.equal(last.state, 'stopped');
      assert.deepEqual(last.observed?.status, [FOUND]);
      assert.deepEqual(last.observed?.changedDuringAttempt, []);
      assert.equal(checks, 0);
      if (when === 'a final check') assert.match(last.errorMessage ?? '', /avant le contrôle de Mino/);
      if (when === 'a refused turn') {
        assert.equal(last.errorCode, 'turn_refused');
        assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
        assert.match(claimed(open.missions).input, /a envoyé sa demande de tour/);
      }
    } finally {
      await worker.close();
      open.close();
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

for (const last of ['stopped lead', 'failed lead', 'queued step', 'queued final'] as const) {
  test(`saving the new goal after a ${last} shows the new waiting reason`, () => {
    const box = sandbox();
    const open = registries(box);
    try {
      const missionId = last === 'queued final' ? missionWithFinalCheckQueued(open.missions, box) : coordinatedRoot(open.missions, box);
      if (last !== 'queued final') {
        const lead = claimed(open.missions);
        if (last === 'queued step') completed(open.missions, lead, decision({ title: 'Étape', goal: 'Prépare.' }));
        else if (last === 'failed lead') open.missions.finish(lead, { kind: 'failed', code: 'admission_refused', message: 'Refus.', effects: false });
        else {
          departed(open.missions, lead);
          open.missions.finish(lead, { kind: 'stopped', threadId: 't', turnId: 'tour' });
        }
      }
      assert.ok(open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId, goal: 'Objectif deux.', start: false }, nova).ok);
      assert.equal(open.missions.detail(missionId)?.waiting, 'Objectif modifié : réveillez le responsable pour la version 2.');
    } finally {
      open.close();
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

for (const kind of ['start', 'continue'] as const) {
  test(`an obsolete step never claims an inherited write ${kind} for an earlier goal`, () => {
    const box = sandbox();
    let open = registries(box);
    const rootId = coordinatedRoot(open.missions, box);
    completed(open.missions, claimed(open.missions), decision({ title: 'Étape', goal: 'Prépare.' }));
    const step = claimed(open.missions);
    completed(open.missions, step, 'Fait.');
    assert.ok(open.missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId: rootId, goal: 'Objectif deux.', start: false }, nova).ok);
    open.close();
    const id = 'att_legacy_old_' + kind;
    queuedLegacy(box, { id, missionId: step.missionId, kind, sandbox: 'workspace-write', createdAt: new Date().toISOString() });
    open = registries(box);
    try {
      assert.equal(lastAttempt(open.missions, step.missionId).state, 'stopped');
      assert.equal(open.missions.claimNext(), null);
    } finally {
      open.close();
    }
    assert.equal(reservations(box.chatDb).some(row => row.target_id === id), false);
    rmSync(box.base, { recursive: true, force: true });
  });
}

for (const stage of ['previous', 'current', 'queued']) test(`stopping a resume keeps the question about the current goal (${stage})`, () => {
  const change = stage === 'previous';
  const box = sandbox();
  const open = registries(box);
  const { missions } = open;
  try {
    const missionId = coordinatedRoot(missions, box);
    completed(missions, claimed(missions), decision({ title: 'Étape', goal: 'Prépare.' }));
    const step = claimed(missions);
    departed(missions, step);
    missions.finish(step, { kind: 'stopped', threadId: 't', turnId: 'tour' });
    if (change) assert.ok(missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId, goal: 'Prépare la carte.', start: true }, nova).ok);
    else assert.ok(missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }, nova).ok);
    completed(missions, claimed(missions), decision({ kind: 'ask', question: 'Quelle couleur ?' }));
    const question = 'Question du responsable : Quelle couleur ?';
    assert.equal(missions.detail(missionId)?.waiting, question);
    assert.ok(missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: step.missionId }).ok);
    const retry = stage === 'queued' ? null : claimed(missions);
    if (retry && change) assert.equal(retry.sandbox, 'read-only');
    assert.ok(missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId: step.missionId }).ok);
    if (retry) assert.equal(missions.finish(retry, { kind: 'stopped', threadId: null, turnId: null }), 'stopped');
    assert.equal(missions.detail(missionId)?.waiting, question);
  } finally {
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

for (const before of ['refused', 'stopped during preparation', 'never claimed']) {
  test(`a resume after a queued stop attaches no observation to the unstarted attempt (previously ${before})`, async () => {
    const box = sandbox();
    const open = registries(box);
    const { missions } = open;
    const missionId = created(missions, box);
    const resume = () => assert.ok(missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    const refused = before === 'refused';
    if (refused) {
      const first = claimed(missions);
      missions.bindThread(first, 'thread-1', 'fake-sol', 'low');
      assert.ok(missions.depart(first).ok);
      missions.finish(first, { kind: 'failed', code: 'turn_refused', message: 'Tour refusé.', effects: false });
      resume();
    } else if (before === 'stopped during preparation') {
      const first = claimed(missions);
      assert.ok(missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
      missions.finish(first, { kind: 'stopped', threadId: null, turnId: null });
      resume();
    }
    assert.ok(missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
    resume();
    let prompt = '';
    const worker = createAgentWorker({ missions, sandbox: null, engine: {
      exec: async (input: ExecInput): Promise<ExecOutcome> => input.argv.includes('status')
        ? { kind: 'exited', exitCode: 0, stdout: FOUND, stderr: '' } : gitAnswers(input),
      run: async (input: AgentRunInput) => {
        prompt = input.input;
        return { kind: 'stopped', threadId: null, turnId: null };
      },
    } as unknown as AgentEngine });
    try {
      worker.kick();
      await worker.idle();
      const attempts = missions.detail(missionId)?.attempts;
      assert.equal(attempts?.at(-2)?.startedAt, null);
      assert.equal(attempts?.at(-2)?.observed, null);
      if (!refused) assert.equal(attempts?.[0]?.observed, null);
      assert.equal(prompt.includes(FOUND), refused);
      if (refused) assert.deepEqual(attempts?.[0]?.observed?.status, [FOUND]);
    } finally {
      await worker.close();
      open.close();
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

for (const stage of ['running', 'verifying']) test(`closing as a final check is claimed (${stage}) records a stop before its command`, async () => {
  const box = sandbox();
  const open = registries(box);
  const missionId = missionWithFinalCheckQueued(open.missions, box);
  let commands = 0;
  const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
    exec: async (input: ExecInput) => {
      commands++;
      assert.equal(input.argv[0], 'git');
      assert.equal(input.signal.aborted, false);
      return gitAnswers(input);
    },
    run: async () => assert.fail('Tour après fermeture'),
  } as unknown as AgentEngine });
  open.missions.onChange(() => {
    if (lastAttempt(open.missions, missionId).state === stage) void worker.close();
  });
  try {
    worker.kick();
    await worker.idle();
    const attempt = lastAttempt(open.missions, missionId);
    if (stage === 'running') assert.equal(commands, 0);
    assert.equal(attempt.state, 'stopped');
    assert.match(attempt.errorMessage ?? '', /avant le contrôle/);
  } finally {
    await worker.close();
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

for (const start of ['edit', 'initialize-refused']) test(`a final check cancelled while connecting never runs or claims a file (${start})`, async () => {
  const box = sandbox();
  const open = registries(box);
  const missionId = missionWithFinalCheckQueued(open.missions, box);
  const probe = join(box.dataDir, 'rpc.log');
  process.env.MINO_TEST_RPC_PROBE = probe;
  const engine = createAgentEngine({ command: process.execPath, args: [fixture, start], tmpDir: join(box.dataDir, 'agent-tmp'), clientVersion: 'test' });
  let reads = 0;
  const worker = createAgentWorker({ missions: open.missions, sandbox: null, engine: {
    ...engine,
    exec: async input => {
      if (input.argv[0] === 'verifie') {
        const result = engine.exec(input);
        assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
        worker.sync();
        return result;
      }
      const stdout = input.argv.includes('status') && ++reads > 1 ? FOUND : '';
      return { kind: 'exited', exitCode: 0, stdout, stderr: '' };
    },
  } });
  try {
    worker.kick();
    await worker.idle();
    const attempt = lastAttempt(open.missions, missionId);
    assert.equal(attempt.state, 'stopped');
    const calls = readFileSync(probe, 'utf8');
    assert.match(calls, /initialize/);
    assert.doesNotMatch(calls, /command\/exec/);
    assert.deepEqual(attempt.observed?.status, [FOUND]);
    assert.deepEqual(attempt.observed?.changedDuringAttempt, []);
    assert.match(attempt.errorMessage ?? '', /avant le contrôle/);
    assert.equal(attempt.check, null);
  } finally {
    await worker.close();
    await engine.close();
    delete process.env.MINO_TEST_RPC_PROBE;
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

test('a new goal without a wake still says when the shared budget is used up', () => {
  const box = sandbox();
  const open = registries(box);
  const { missions } = open;
  try {
    const missionId = coordinatedRoot(missions, box);
    const max = missions.detail(missionId)?.tree?.max ?? 0;
    assert.ok(max > 0);
    for (let i = 0; i < max; i++) {
      if (i > 0) assert.ok(missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
      const lead = claimed(missions);
      missions.bindThread(lead, lead.threadId ?? 'thread-lead', 'fake-sol', 'low');
      assert.ok(missions.depart(lead).ok);
      missions.finish(lead, { kind: 'stopped', threadId: 't', turnId: 'turn-' + i });
    }
    assert.ok(missions.dispatch({ type: 'mission.revise', requestId: rid(), missionId, goal: 'Second objectif.', start: false }, nova).ok);
    const detail = missions.detail(missionId);
    assert.equal(detail?.can.resume, false);
    assert.match(detail?.waiting ?? '', /version 2/);
    assert.match(detail?.waiting ?? '', /Budget commun atteint/);
  } finally {
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

test('a final check stopped before choosing a runner does not look for Podman', async () => {
  const box = sandbox();
  rmSync(join(box.project, '.git'), { recursive: true, force: true });
  const open = registries(box);
  const missionId = missionWithFinalCheckQueued(open.missions, box);
  let probes = 0;
  open.missions.onChange(() => {
    if (lastAttempt(open.missions, missionId).state === 'verifying') {
      assert.ok(open.missions.dispatch({ type: 'mission.stop', requestId: rid(), missionId }).ok);
    }
  });
  const worker = createAgentWorker({ missions: open.missions, sandbox: {
    status: async () => { probes++; return { state: 'ready', image: 'test' }; },
    exec: async () => assert.fail('Commande dans le conteneur'),
    sweep: async () => 'dead',
    close: async () => {},
  }, engine: { exec: async () => assert.fail('Commande dans Codex') } as unknown as AgentEngine });
  try {
    worker.kick();
    await worker.idle();
    assert.equal(lastAttempt(open.missions, missionId).state, 'stopped');
    assert.equal(probes, 0);
  } finally {
    await worker.close();
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

function unknownTurnsOnThread(box: Box, rounds: 1 | 2, withTurn: boolean): string {
  const open = registries(box);
  try {
    const missionId = created(open.missions, box);
    for (let round = 1; round <= rounds; round += 1) {
      if (round > 1) assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
      const claim = claimed(open.missions);
      assert.equal(claim.threadId, round === 1 ? null : 'thread-1');
      open.missions.bindThread(claim, 'thread-1', 'fake-sol', 'low');
      assert.deepEqual(open.missions.depart(claim), { ok: true });
      if (withTurn) open.missions.bindTurn(claim, `turn-${round}`);
      assert.equal(open.missions.finish(claim, { kind: 'interrupted', message: 'Réponse perdue.' }), 'interrupted');
    }
    return missionId;
  } finally { open.close(); }
}

type Pointers = { mission?: string | null; attempts?: Record<number, string | null> };
const THREAD_CASES: { name: string; rounds: 1 | 2; withTurn?: false; missingPermit?: true; stored: Pointers; expect: 'resume' | 'refused' }[] = [
  { name: 'both pointers agree', rounds: 1, stored: {}, expect: 'resume' },
  { name: 'the mission pointer is missing', rounds: 1, stored: { mission: null }, expect: 'resume' },
  { name: 'only the attempt pointer is missing', rounds: 1, stored: { attempts: { 1: null } }, expect: 'resume' },
  { name: 'the last attempt pointer is missing', rounds: 2, stored: { attempts: { 2: null } }, expect: 'resume' },
  { name: 'only the last attempt keeps a pointer', rounds: 2, stored: { mission: null, attempts: { 1: null } }, expect: 'resume' },
  { name: 'a turn lost before its id, pointers intact', rounds: 1, withTurn: false, stored: {}, expect: 'resume' },
  { name: 'the mission names another thread', rounds: 1, stored: { mission: 'thread-wrong' }, expect: 'refused' },
  { name: 'the mission pointer is empty', rounds: 1, stored: { mission: '' }, expect: 'refused' },
  { name: 'the mission pointer is blank', rounds: 1, stored: { mission: '  ' }, expect: 'refused' },
  { name: 'the only pointer is blank', rounds: 1, stored: { mission: null, attempts: { 1: '  ' } }, expect: 'refused' },
  { name: 'both pointers are empty', rounds: 1, stored: { mission: '', attempts: { 1: '' } }, expect: 'refused' },
  { name: 'the attempt names another thread', rounds: 1, stored: { attempts: { 1: 'thread-wrong' } }, expect: 'refused' },
  { name: 'the attempt pointer is blank', rounds: 1, stored: { attempts: { 1: '  ' } }, expect: 'refused' },
  { name: 'two attempts name different threads', rounds: 2, stored: { attempts: { 1: 'thread-wrong' } }, expect: 'refused' },
  { name: 'a turn left but no pointer remains', rounds: 1, stored: { mission: null, attempts: { 1: null } }, expect: 'refused' },
  { name: 'a departed turn without id and no pointer', rounds: 1, withTurn: false, stored: { mission: null, attempts: { 1: null } }, expect: 'refused' },
  { name: 'a lost reply without a permit or pointers', rounds: 1, withTurn: false, missingPermit: true, stored: { mission: null, attempts: { 1: null } }, expect: 'refused' },
];

for (const scenario of THREAD_CASES) test(`a resume after a restart where ${scenario.name} is ${scenario.expect === 'resume' ? 'sent on thread-1' : 'refused before its permit'}`, async () => {
  const box = sandbox();
  const before = join(box.base, 'avant.sqlite');
  if (scenario.missingPermit) {
    registries(box).close();
    copyFileSync(box.chatDb, before);
  }
  const missionId = unknownTurnsOnThread(box, scenario.rounds, scenario.withTurn ?? true);
  if (scenario.missingPermit) copyFileSync(before, box.chatDb);
  const db = new DatabaseSync(box.missionsDb);
  try {
    if ('mission' in scenario.stored) db.prepare('UPDATE missions SET thread_id=? WHERE id=?').run(scenario.stored.mission ?? null, missionId);
    for (const [n, thread] of Object.entries(scenario.stored.attempts ?? {})) db.prepare('UPDATE attempts SET thread_id=? WHERE mission_id=? AND n=?').run(thread, missionId, Number(n));
  } finally { db.close(); }
  const storedMission = 'mission' in scenario.stored ? scenario.stored.mission ?? null : 'thread-1';
  const permitsBefore = reservations(box.chatDb).map(row => row.state);
  let open = registries(box);
  const real = realWorker(box, open.missions);
  const resume = { type: 'mission.resume' as const, requestId: rid(), missionId };
  let settled: ReturnType<typeof lastAttempt>;
  try {
    const answer = open.missions.dispatch(resume);
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.deepEqual(open.missions.dispatch(resume), { ...answer, replayed: true }, 'the same command replayed gets the same answer');
    real.worker.kick();
    settled = await real.ended(missionId);
    const detail = open.missions.detail(missionId);
    if (scenario.expect === 'resume') {
      assert.deepEqual([real.received('thread/start'), real.received('thread/resume'), real.received('turn/start')], [0, 1, 1], 'Codex resumes the known thread');
      assert.equal(settled.state, 'completed');
      assert.equal(settled.threadId, 'thread-1');
      assert.equal(detail?.threadId, 'thread-1');
    } else {
      assert.deepEqual([real.received('thread/start'), real.received('thread/resume'), real.received('turn/start')], [0, 0, 0], 'Codex receives nothing');
      assert.equal(settled.state, 'failed');
      assert.equal(settled.errorCode, 'thread_refused');
      assert.equal(settled.startedAt, null);
      assert.equal(settled.threadId, null);
      assert.equal(settled.turnId, null);
      assert.match(settled.errorMessage ?? '', /fil/);
      assert.equal(detail?.status, 'interrupted', 'the earlier unknown result stays unknown');
      assert.equal(detail?.threadId, storedMission, 'nothing rewrites the stored identity');
      assert.equal(existsSync(join(box.project, 'result.txt')), false);
    }
  } finally {
    await real.close();
    open.close();
  }
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), scenario.expect === 'resume' ? [...permitsBefore, 'settled'] : permitsBefore);
  for (let restart = 0; restart < 2; restart += 1) {
    open = registries(box);
    try {
      assert.equal(open.missions.claimNext(), null, 'nothing starts by itself after a restart');
      const last = lastAttempt(open.missions, missionId);
      assert.deepEqual([last.id, last.state, last.errorCode], [settled.id, settled.state, settled.errorCode]);
    } finally { open.close(); }
  }
  rmSync(box.base, { recursive: true, force: true });
});

for (const field of ['thread_id', 'turn_id'] as const) test(`a queued resume that already carries a ${field} cannot overwrite it or take a permit`, () => {
  const box = sandbox();
  const missionId = unknownTurnsOnThread(box, 1, true);
  let open = registries(box);
  assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
  open.close();
  const db = new DatabaseSync(box.missionsDb);
  try {
    db.prepare(`UPDATE attempts SET ${field}=? WHERE mission_id=? AND n=2`).run('unexpected', missionId);
  } finally { db.close(); }
  open = registries(box);
  try {
    assert.equal(open.missions.claimNext(), null);
    const last = lastAttempt(open.missions, missionId);
    assert.equal(last.errorCode, 'thread_refused');
    assert.equal(field === 'thread_id' ? last.threadId : last.turnId, 'unexpected');
    assert.equal(open.missions.detail(missionId)?.threadId, 'thread-1');
  } finally { open.close(); }
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['unknown']);
  rmSync(box.base, { recursive: true, force: true });
});

test('a turn id on a refused resume cannot clear the unknown step or let its lead leave', () => {
  const box = sandbox();
  let open = registries(box);
  const { rootId, stepId } = interruptedStep(open.missions, box);
  const tokens = open.missions.detail(rootId)?.tokens;
  const unknown = lastAttempt(open.missions, stepId);
  open.missions.setObserved(unknown.id, OBSERVED);
  assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: stepId }).ok);
  const queued = lastAttempt(open.missions, stepId);
  open.close();
  const db = new DatabaseSync(box.missionsDb);
  try { db.prepare('UPDATE attempts SET turn_id=? WHERE id=?').run('not-a-departure', queued.id); }
  finally { db.close(); }
  for (let restart = 0; restart < 2; restart++) {
    open = registries(box);
    try {
      assert.equal(open.missions.claimNext(), null);
      assert.equal(lastAttempt(open.missions, stepId).errorCode, 'thread_refused');
      assert.equal(open.missions.detail(stepId)?.status, 'interrupted');
      assert.equal(open.missions.detail(rootId)?.can.resume, false);
      assert.equal(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId: rootId }).ok, false);
      assert.equal(open.missions.claimNext(), null);
      assert.ok(!open.missions.unobserved().includes(queued.id));
      assert.deepEqual(open.missions.detail(rootId)?.tokens, tokens);
    } finally { open.close(); }
  }
  rmSync(box.base, { recursive: true, force: true });
});

test('a used permit still blocks a fresh thread if an interrupted snapshot denies departure', () => {
  const box = sandbox();
  const missionId = unknownTurnsOnThread(box, 1, false);
  const db = new DatabaseSync(box.missionsDb);
  try {
    db.exec('UPDATE missions SET thread_id=NULL; UPDATE attempts SET thread_id=NULL, departure_authorized=0');
  } finally { db.close(); }
  const open = registries(box);
  try {
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    assert.equal(open.missions.claimNext(), null);
    assert.equal(lastAttempt(open.missions, missionId).errorCode, 'thread_refused');
  } finally { open.close(); }
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['unknown']);
  rmSync(box.base, { recursive: true, force: true });
});

test('a legacy queued request claimed by this version can still stop before departure', () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  open.close();
  const db = new DatabaseSync(box.missionsDb);
  try { db.exec('ALTER TABLE attempts DROP COLUMN departure_authorized'); } finally { db.close(); }
  open = registries(box);
  assert.equal(claimed(open.missions).threadId, null);
  open.close();
  open = registries(box);
  try {
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    assert.equal(claimed(open.missions).threadId, null);
  } finally { open.close(); }
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['released', 'reserved']);
  rmSync(box.base, { recursive: true, force: true });
});

test('a contradictory departure on a queued resume cannot be ignored on the next request', () => {
  const box = sandbox();
  const missionId = unknownTurnsOnThread(box, 1, true);
  let open = registries(box);
  assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
  open.close();
  const db = new DatabaseSync(box.missionsDb);
  try { db.exec('UPDATE attempts SET departure_authorized=1 WHERE n=2'); } finally { db.close(); }
  open = registries(box);
  try {
    assert.equal(open.missions.claimNext(), null);
    assert.equal(lastAttempt(open.missions, missionId).errorCode, 'thread_refused');
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    assert.equal(open.missions.claimNext(), null);
    assert.equal(lastAttempt(open.missions, missionId).errorCode, 'thread_refused');
  } finally { open.close(); }
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['unknown']);
  rmSync(box.base, { recursive: true, force: true });
});

for (const starts of [1, 2]) test(`a contradictory departure and a restored reservation cannot be reconciled as unused (${starts} starts)`, () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  const id = lastAttempt(open.missions, missionId).id;
  assert.ok(open.store.admission.reserve({
    capability: 'codex.mission', source: { kind: 'human', id: missionId }, target: { kind: 'mission', id, revision: '1' },
  }).ok);
  open.close();
  const db = new DatabaseSync(box.missionsDb);
  try { db.exec('UPDATE attempts SET departure_authorized=1'); } finally { db.close(); }
  for (let i = 1; i < starts; i++) registries(box).close();
  open = registries(box);
  try {
    assert.equal(open.missions.claimNext(), null);
    assert.equal(lastAttempt(open.missions, missionId).errorCode, 'thread_refused');
    assert.equal(open.missions.detail(missionId)?.tokens.unknownAttempts, 0);
    assert.deepEqual(open.missions.unobserved(), []);
  } finally { open.close(); }
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['unknown']);
  rmSync(box.base, { recursive: true, force: true });
});

for (const snapshot of ['queued', 'claimed']) test(`successive restores keep the departure learned from the other registry (${snapshot})`, () => {
  const box = sandbox();
  const queued = join(box.base, 'queued.sqlite');
  const reserved = join(box.base, 'reserved.sqlite');
  let open = registries(box);
  const missionId = created(open.missions, box);
  if (snapshot === 'queued') copyMissions(box.missionsDb, queued);
  const claim = claimed(open.missions);
  if (snapshot === 'claimed') copyMissions(box.missionsDb, queued);
  copyMissions(box.chatDb, reserved);
  departed(open.missions, claim);
  open.close();
  copyMissions(queued, box.missionsDb);
  open = registries(box);
  assert.equal(lastAttempt(open.missions, missionId).state, 'interrupted');
  open.close();
  copyMissions(reserved, box.chatDb);
  open = registries(box);
  try {
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    assert.equal(open.missions.claimNext(), null);
    assert.equal(lastAttempt(open.missions, missionId).errorCode, 'thread_refused');
  } finally { open.close(); }
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['unknown']);
  rmSync(box.base, { recursive: true, force: true });
});

test('a refused pointer on the first queued attempt cannot become the thread of the next resume', () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  open.close();
  const db = new DatabaseSync(box.missionsDb);
  try { db.prepare('UPDATE attempts SET thread_id=? WHERE mission_id=?').run('unexpected', missionId); }
  finally { db.close(); }
  open = registries(box);
  try {
    assert.equal(open.missions.claimNext(), null);
    assert.equal(lastAttempt(open.missions, missionId).errorCode, 'thread_refused');
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    assert.equal(open.missions.claimNext(), null);
    assert.equal(lastAttempt(open.missions, missionId).errorCode, 'thread_refused');
  } finally { open.close(); }
  assert.deepEqual(reservations(box.chatDb), []);
  rmSync(box.base, { recursive: true, force: true });
});

for (const legacy of [false, true]) test(`a reservation restored from before a lost reply cannot erase a departure without a turn id (legacy: ${legacy})`, async () => {
  const box = sandbox();
  const backup = join(box.base, 'reserved.sqlite');
  let open = registries(box);
  const missionId = created(open.missions, box);
  const first = realWorker(box, open.missions, 'turn-garbled');
  const depart = open.missions.depart.bind(open.missions);
  open.missions.depart = claim => {
    copyMissions(box.chatDb, backup);
    return depart(claim);
  };
  try {
    first.worker.kick();
    const attempt = await first.ended(missionId);
    assert.deepEqual([attempt.state, attempt.turnId, first.received('turn/start')], ['interrupted', null, 1]);
    assert.equal(readFileSync(join(box.project, 'effect.txt'), 'utf8'), 'the turn acted\n');
  } finally { await first.close(); open.close(); }
  copyMissions(backup, box.chatDb);
  const db = new DatabaseSync(box.missionsDb);
  try {
    if (legacy) db.exec('ALTER TABLE attempts DROP COLUMN departure_authorized');
    db.prepare('UPDATE missions SET thread_id=NULL WHERE id=?').run(missionId);
    db.prepare('UPDATE attempts SET thread_id=NULL WHERE mission_id=?').run(missionId);
  } finally { db.close(); }
  for (let restart = 0; restart < 2; restart++) {
    open = registries(box);
    try {
      assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
      assert.equal(open.missions.claimNext(), null);
      assert.equal(lastAttempt(open.missions, missionId).errorCode, 'thread_refused');
      assert.equal(open.missions.detail(missionId)?.status, 'interrupted');
    } finally { open.close(); }
    assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['unknown']);
  }
  rmSync(box.base, { recursive: true, force: true });
});

test('a resume opens a new thread when no earlier attempt reached Codex: a stop before the thread, then a thread Codex refused', async () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  assert.equal(claimed(open.missions).threadId, null);
  open.close();
  open = registries(box);
  try {
    assert.equal(lastAttempt(open.missions, missionId).state, 'interrupted', 'the stop left an unknown result');
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    const refused = claimed(open.missions);
    assert.equal(refused.threadId, null);
    assert.equal(open.missions.finish(refused, { kind: 'failed', code: 'thread_refused', message: 'Fil refusé.', effects: false }), 'failed');
  } finally { open.close(); }
  assert.deepEqual(reservations(box.chatDb).map(row => row.state), ['released', 'released']);
  open = registries(box);
  const real = realWorker(box, open.missions);
  try {
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    real.worker.kick();
    const resumed = await real.ended(missionId);
    assert.deepEqual([real.received('thread/start'), real.received('thread/resume'), real.received('turn/start')], [1, 0, 1]);
    assert.equal(resumed.state, 'completed');
    assert.equal(resumed.threadId, 'thread-1');
    assert.equal(open.missions.detail(missionId)?.threadId, 'thread-1');
  } finally {
    await real.close();
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});

test('a review keeps its own thread: its retry opens another one, and the next work resumes the mission thread', async () => {
  const box = sandbox();
  let open = registries(box);
  const missionId = created(open.missions, box);
  completed(open.missions, claimed(open.missions), 'Fait.');
  assert.ok(open.missions.dispatch({ type: 'mission.review', requestId: rid(), missionId }).ok);
  const review = claimed(open.missions);
  assert.equal(review.threadId, null, 'a review never reuses the mission thread');
  open.missions.bindThread(review, 'fil-relecteur', 'fake-sol', 'low');
  assert.deepEqual(open.missions.depart(review), { ok: true });
  open.missions.bindTurn(review, 'turn-review');
  assert.equal(open.missions.finish(review, { kind: 'interrupted', message: 'Réponse perdue.' }), 'interrupted');
  assert.equal(open.missions.detail(missionId)?.threadId, 'thread-start');
  open.close();

  open = registries(box);
  let real = realWorker(box, open.missions);
  try {
    assert.ok(open.missions.dispatch({ type: 'mission.resume', requestId: rid(), missionId }).ok);
    real.worker.kick();
    const retried = await real.ended(missionId);
    assert.equal(retried.kind, 'review');
    assert.deepEqual([real.received('thread/start'), real.received('thread/resume')], [1, 0], 'the retried review opens its own thread');
    assert.equal(retried.state, 'completed');
    assert.equal(open.missions.detail(missionId)?.threadId, 'thread-start');
  } finally {
    await real.close();
    open.close();
  }
  rmSync(join(box.dataDir, 'rpc.log'), { force: true });
  open = registries(box);
  real = realWorker(box, open.missions);
  try {
    assert.ok(open.missions.dispatch({ type: 'mission.budget', requestId: rid(), missionId }).ok);
    const more = open.missions.dispatch({ type: 'mission.continue', requestId: rid(), missionId, note: 'Ajoute un test.' });
    assert.ok(more.ok, JSON.stringify(more));
    real.worker.kick();
    const next = await real.ended(missionId);
    assert.deepEqual([real.received('thread/start'), real.received('thread/resume'), real.received('turn/start')], [0, 1, 1]);
    assert.equal(next.state, 'completed');
    assert.equal(next.threadId, 'thread-start');
  } finally {
    await real.close();
    open.close();
    rmSync(box.base, { recursive: true, force: true });
  }
});
