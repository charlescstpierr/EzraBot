import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAgentEngine, type AgentEngineOptions } from '../src/agent-engine.js';
import type { TurnTools } from '../src/engine.js';
import { createAgentRoutes } from '../src/agent-http.js';
import { createAgentWorker } from '../src/agent-worker.js';
import { missionOrigins } from '../src/routines.js';
import { MissionsLockedError, openMissions, titleOf, type CoordinationDeps } from '../src/missions.js';
import { checkProjectPath, parseCheckCommand } from '../src/project-guard.js';
import { admissionIn } from './fixtures/admission.js';
import { viewTypes } from './fixtures/view-types.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-agent-server.js', import.meta.url));

function gitRepo(path: string) {
  mkdirSync(path, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: path });
  writeFileSync(join(path, 'README.md'), 'site\n');
  execFileSync('git', ['add', '.'], { cwd: path });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: path });
}

function sandbox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mino-missions-')));
  const home = join(base, 'home');
  const project = join(home, 'projets', 'site');
  const dataDir = join(base, 'mino', 'data');
  mkdirSync(dataDir, { recursive: true });
  gitRepo(project);
  return { base, home, project, dataDir, minoRoot: join(base, 'mino'), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

const ended = (status: string) => !['queued', 'running', 'stopping'].includes(status);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function harness(scenario: string, box = sandbox(), dbName = 'missions.sqlite', requestTimeoutMs?: number, extra: Partial<AgentEngineOptions> = {}) {
  const missions = openMissions({ path: join(box.dataDir, dbName), minoRoot: box.minoRoot, dataDir: box.dataDir, home: box.home, admission: admissionIn(box.dataDir) });
  const engine = createAgentEngine({ command: process.execPath, args: [fixture, scenario], tmpDir: join(box.dataDir, 'agent-tmp'), clientVersion: 'test', interruptGraceMs: 300, ...(requestTimeoutMs ? { requestTimeoutMs } : {}), ...extra });
  const worker = createAgentWorker({ missions, engine });
  let n = 0;
  const say = (command: Record<string, unknown>) => {
    const outcome = missions.dispatch({ requestId: `req-${scenario}-${++n}-xxxx`, ...command });
    worker.sync();
    return outcome;
  };
  const addProject = (checkCommand = '') => {
    const outcome = say({ type: 'project.add', path: box.project, checkCommand });
    assert.ok(outcome.ok, JSON.stringify(outcome));
    return outcome.id;
  };
  const settle = async (missionId: string, done: (status: string) => boolean) => {
    for (let i = 0; i < 400; i += 1) {
      const status = missions.detail(missionId)?.status ?? '';
      if (done(status)) {
        if (ended(status)) await worker.idle();
        return missions.detail(missionId);
      }
      await pause(10);
    }
    throw new Error(`mission bloquée: ${missions.detail(missionId)?.status}`);
  };
  const attemptIn = async (missionId: string, state: string) => {
    for (let i = 0; i < 400; i += 1) {
      const attempt = missions.detail(missionId)?.attempts.at(-1);
      if (attempt?.state === state) return missions.detail(missionId);
      await pause(10);
    }
    throw new Error(`essai jamais ${state}: ${missions.detail(missionId)?.attempts.at(-1)?.state}`);
  };
  const close = async () => { await worker.close(); await engine.close(); missions.close(); };
  return { box, missions, engine, worker, say, addProject, settle, attemptIn, close };
}

test('a project folder must be a real, precise, writable folder away from Mino, its data and private settings', () => {
  const box = sandbox();
  try {
    const guard = { minoRoot: box.minoRoot, dataDir: box.dataDir, home: box.home };
    assert.equal(checkProjectPath(box.project, guard).ok, true);
    assert.equal(checkProjectPath('projets/site', guard).ok, false, 'relative path refused');
    assert.equal(checkProjectPath(box.home, guard).ok, false, 'whole home refused');
    assert.equal(checkProjectPath(box.base, guard).ok, false, 'ancestor of home refused');
    assert.equal(checkProjectPath(box.minoRoot, guard).ok, false, 'Mino itself refused');
    mkdirSync(join(box.home, '.codex', 'x'), { recursive: true });
    assert.equal(checkProjectPath(join(box.home, '.codex', 'x'), guard).ok, false, 'Codex account folder refused');
    symlinkSync(box.project, join(box.home, 'lien'));
    assert.equal(checkProjectPath(join(box.home, 'lien'), guard).ok, false, 'symlink refused');
    assert.equal(checkProjectPath(join(box.home, 'absent'), guard).ok, false, 'missing folder refused');
    assert.deepEqual(parseCheckCommand('npm test'), { ok: true, argv: ['npm', 'test'] });
    assert.equal(parseCheckCommand('npm test && curl x').ok, false, 'no shell syntax');
    assert.equal(titleOf('Le test échoue. Corrige sum.js.'), 'Le test échoue.');
    assert.equal(titleOf('Ajoute une page de contact avec un formulaire accessible, une validation côté client et un message de confirmation'), 'Ajoute une page de contact avec un formulaire accessible, une…');
  } finally { box.cleanup(); }
});

test('a mission runs a real executor turn in the chosen folder, keeps its thread, events, observed change and check, then can be accepted', async () => {
  const h = harness('edit');
  try {
    const projectId = h.addProject('true');
    const created = h.say({ type: 'mission.create', projectId, goal: 'Écrire result.txt', model: null, effort: null });
    assert.ok(created.ok);
    const mission = await h.settle(created.id, s => s === 'review');
    assert.ok(mission);
    const [attempt] = mission.attempts;
    assert.equal(attempt?.state, 'completed');
    assert.equal(attempt?.threadId, 'thread-1');
    assert.equal(mission.threadId, 'thread-1');
    assert.equal(attempt?.model, 'fake-sol');
    assert.match(attempt?.finalText ?? '', /OBJECTIF_V1/);
    assert.deepEqual(attempt?.usage, { input: 150, cachedInput: 0, output: 20, reasoningOutput: 0, total: 170 }, 'usage summed over the turn');
    assert.ok(mission.events.some(e => e.kind === 'command' && e.data.exitCode === 0));
    assert.ok(mission.events.some(e => e.kind === 'file_change'));
    assert.equal(readFileSync(join(h.box.project, 'result.txt'), 'utf8').startsWith('fait'), true);
    assert.deepEqual(attempt?.observed?.changedDuringAttempt, ['?? result.txt'], 'Mino observes the new file itself');
    assert.equal(attempt?.check?.exitCode, 0);
    assert.equal(mission.can.accept, attempt?.id);
    const accepted = h.say({ type: 'mission.accept', missionId: created.id, attemptId: attempt?.id ?? '' });
    assert.ok(accepted.ok);
    assert.equal(h.missions.detail(created.id)?.status, 'accepted');
  } finally { await h.close(); h.box.cleanup(); }
});

test('a failed check blocks acceptance; a goal changed after the result keeps the old output but refuses it, and continuing resumes the same thread with the new version', async () => {
  const h = harness('edit');
  try {
    const projectId = h.addProject('false');
    const created = h.say({ type: 'mission.create', projectId, goal: 'Version un', model: null, effort: null });
    assert.ok(created.ok);
    let mission = await h.settle(created.id, s => s === 'review');
    const first = mission?.attempts[0];
    assert.equal(first?.check?.exitCode, 1);
    assert.equal(mission?.can.accept, null, 'failed check is not acceptable');
    assert.ok(h.say({ type: 'mission.revise', missionId: created.id, goal: 'Version deux', start: false }).ok);
    mission = h.missions.detail(created.id);
    assert.equal(mission?.status, 'outdated');
    assert.equal(mission?.goals.length, 2);
    const stale = h.say({ type: 'mission.accept', missionId: created.id, attemptId: first?.id ?? '' });
    assert.equal(stale.ok, false);
    assert.equal(!stale.ok && stale.code, 'stale');
    assert.ok(h.say({ type: 'mission.continue', missionId: created.id, note: 'garde le style' }).ok);
    mission = await h.settle(created.id, s => s === 'review');
    const second = mission?.attempts[1];
    assert.equal(second?.kind, 'continue');
    assert.equal(second?.goalRev, 2);
    assert.equal(second?.threadId, 'thread-1', 'same native session');
    assert.match(second?.finalText ?? '', /OBJECTIF_V2/);
    assert.match(mission?.attempts[0]?.finalText ?? '', /OBJECTIF_V1/, 'old output kept');
  } finally { await h.close(); h.box.cleanup(); }
});

test('stopping waits for Codex to confirm; a harness that never confirms leaves an unknown result, and resuming asks to inspect before acting', async () => {
  const confirmed = harness('hang');
  try {
    const projectId = confirmed.addProject();
    const created = confirmed.say({ type: 'mission.create', projectId, goal: 'Long travail', model: null, effort: null });
    assert.ok(created.ok);
    await confirmed.settle(created.id, s => s === 'running');
    for (let i = 0; i < 200 && !confirmed.missions.detail(created.id)?.events.some(e => e.kind === 'command_started'); i += 1) await new Promise(r => setTimeout(r, 10));
    assert.ok(confirmed.say({ type: 'mission.stop', missionId: created.id }).ok);
    assert.equal(confirmed.missions.detail(created.id)?.status, 'stopping', 'stop is asked, not yet confirmed');
    const stopped = await confirmed.settle(created.id, s => s === 'stopped');
    assert.match(stopped?.attempts[0]?.errorMessage ?? '', /confirmé par Codex/);
    assert.ok(stopped?.events.some(e => e.kind === 'command_started'));
  } finally { await confirmed.close(); confirmed.box.cleanup(); }

  const deaf = harness('deaf');
  try {
    const projectId = deaf.addProject();
    const created = deaf.say({ type: 'mission.create', projectId, goal: 'Long travail', model: null, effort: null });
    assert.ok(created.ok);
    await deaf.settle(created.id, s => s === 'running');
    for (let i = 0; i < 200 && !deaf.missions.detail(created.id)?.events.some(e => e.kind === 'command_started'); i += 1) await new Promise(r => setTimeout(r, 10));
    assert.ok(deaf.say({ type: 'mission.stop', missionId: created.id }).ok);
    const unknown = await deaf.settle(created.id, s => s === 'interrupted');
    assert.match(unknown?.attempts[0]?.errorMessage ?? '', /n’a pas confirmé/);
    assert.equal(unknown?.can.resume, true);
    assert.equal(unknown?.can.continue, false, 'no blind continue after an unknown result');
  } finally { await deaf.close(); deaf.box.cleanup(); }
});

test('a server stop mid-attempt survives restart as an unknown result, never restarts on its own, and the explicit resume reuses the session', async () => {
  const box = sandbox();
  const first = harness('exit-mid', box);
  const projectId = first.addProject();
  const created = first.say({ type: 'mission.create', projectId, goal: 'Travail', model: null, effort: null });
  assert.ok(created.ok);
  const lost = await first.settle(created.id, s => s === 'interrupted');
  assert.match(lost?.attempts[0]?.errorMessage ?? '', /inconnu/);
  await first.close();

  const second = harness('edit', box);
  try {
    assert.equal(second.missions.recoverInterrupted(), 0);
    const reopened = second.missions.detail(created.id);
    assert.equal(reopened?.status, 'interrupted');
    assert.equal(reopened?.threadId, 'thread-1');
    second.worker.kick();
    await second.worker.idle();
    assert.equal(second.missions.detail(created.id)?.attempts.length, 1, 'nothing restarted by itself');
    assert.ok(second.say({ type: 'mission.resume', missionId: created.id }).ok);
    const inspected = await second.attemptIn(created.id, 'completed');
    await second.worker.idle();
    const inspection = inspected?.attempts[1];
    assert.deepEqual([inspection?.sandbox, inspection?.threadId, inspected?.status], ['read-only', 'thread-1', 'interrupted'], 'the first resume only inspects, in the same session (#426)');
    assert.ok(second.say({ type: 'mission.authorize', missionId: created.id, inspectionId: inspection?.id ?? '' }).ok);
    const resumed = await second.settle(created.id, s => s === 'review');
    assert.equal(resumed?.attempts[2]?.kind, 'resume');
    assert.equal(resumed?.attempts[2]?.threadId, 'thread-1');
    assert.match(resumed?.attempts[2]?.finalText ?? '', /INSPECTION_DEMANDEE/, 'the resume prompt asks to inspect the folder first');
  } finally { await second.close(); box.cleanup(); }
});

const codexCalls = (dataDir: string) => admissionIn(dataDir).usage().find(entry => entry.budget === 'codex')?.calls ?? 0;
const answering = (threadId: string) => ({ args: [fixture, `thread-id@${threadId}`] });

async function interruptedMission(box: ReturnType<typeof sandbox>) {
  const first = harness('exit-mid', box);
  try {
    const created = first.say({ type: 'mission.create', projectId: first.addProject(), goal: 'Travail', model: null, effort: null });
    assert.ok(created.ok);
    assert.equal((await first.settle(created.id, s => s === 'interrupted'))?.threadId, 'thread-1');
    return created.id;
  } finally { await first.close(); }
}

test('a resume that Codex answers on another thread is refused before the turn, releases the permit and keeps the original thread for a later resume', async () => {
  const box = sandbox();
  const missionId = await interruptedMission(box);
  const calls = codexCalls(box.dataDir);
  const swapped = harness('swapped', box, 'missions.sqlite', undefined, answering('thread-autre'));
  try {
    assert.ok(swapped.say({ type: 'mission.resume', missionId }).ok);
    const refused = await swapped.settle(missionId, ended);
    assert.equal(refused?.status, 'interrupted', 'a resume refused before its turn leaves the earlier unknown result standing');
    assert.equal(refused?.attempts[1]?.state, 'failed');
    assert.equal(refused?.attempts[1]?.errorCode, 'thread_refused');
    assert.match(refused?.attempts[1]?.errorMessage ?? '', /Aucune action/);
    assert.equal(refused?.attempts[1]?.threadId, null);
    assert.equal(refused?.attempts[1]?.turnId, null);
    assert.equal(refused?.threadId, 'thread-1');
    assert.equal(existsSync(join(box.project, 'result.txt')), false, 'no turn ran');
    assert.equal(codexCalls(box.dataDir), calls, 'the permit was not used');
  } finally { await swapped.close(); }

  const later = harness('edit', box);
  try {
    assert.equal(later.missions.detail(missionId)?.threadId, 'thread-1', 'the first thread survives a restart');
    assert.ok(later.say({ type: 'mission.resume', missionId }).ok);
    const inspected = await later.attemptIn(missionId, 'completed');
    await later.worker.idle();
    assert.equal(inspected?.status, 'interrupted', 'the first resume only inspects (#426)');
    assert.equal(inspected?.attempts[2]?.threadId, 'thread-1');
    assert.equal(inspected?.attempts.length, inspected?.maxAttempts, 'the inspection uses the last attempt of the budget');
    assert.ok(later.say({ type: 'mission.budget', missionId }).ok);
    assert.ok(later.say({ type: 'mission.authorize', missionId, inspectionId: inspected?.attempts[2]?.id ?? '' }).ok);
    const resumed = await later.settle(missionId, ended);
    assert.equal(resumed?.status, 'review');
    assert.equal(resumed?.attempts[3]?.threadId, 'thread-1');
    assert.equal(resumed?.threadId, 'thread-1');
    assert.ok(existsSync(join(box.project, 'result.txt')));
    assert.equal(codexCalls(box.dataDir), calls + 2, 'one call for the inspection, one for the write');
  } finally { await later.close(); box.cleanup(); }
});

for (const threadId of ['', '   ']) test(`a thread that Codex opens with the id ${JSON.stringify(threadId)} is refused before the turn and never kept`, async () => {
  const h = harness('blank', sandbox(), 'missions.sqlite', undefined, answering(threadId));
  try {
    const created = h.say({ type: 'mission.create', projectId: h.addProject(), goal: 'Travail', model: null, effort: null });
    assert.ok(created.ok);
    const refused = await h.settle(created.id, ended);
    assert.equal(refused?.status, 'failed');
    assert.equal(refused?.attempts[0]?.errorCode, 'thread_refused');
    assert.equal(refused?.attempts[0]?.turnId, null);
    assert.equal(refused?.threadId, null);
    assert.equal(existsSync(join(h.box.project, 'result.txt')), false, 'no turn ran');
    assert.equal(codexCalls(h.box.dataDir), 0, 'the permit was not used');
  } finally { await h.close(); h.box.cleanup(); }
});

for (const threadId of ['', '   ']) test(`a mission thread stored empty or blank (${JSON.stringify(threadId)}) is refused before contacting Codex`, async () => {
  const box = sandbox();
  const missionId = await interruptedMission(box);
  const db = new DatabaseSync(join(box.dataDir, 'missions.sqlite'));
  try {
    db.prepare('UPDATE missions SET thread_id = ? WHERE id = ?').run(threadId, missionId);
  } finally { db.close(); }
  const calls = codexCalls(box.dataDir);
  const h = harness('edit', box, 'missions.sqlite', undefined, { command: join(box.base, 'no-codex') });
  try {
    assert.ok(h.say({ type: 'mission.resume', missionId }).ok);
    const refused = await h.settle(missionId, ended);
    assert.equal(refused?.status, 'interrupted', 'a resume refused before its turn leaves the earlier unknown result standing');
    assert.equal(refused?.attempts[1]?.state, 'failed');
    assert.equal(refused?.attempts[1]?.errorCode, 'thread_refused');
    assert.equal(refused?.threadId, threadId);
    assert.equal(codexCalls(box.dataDir), calls);
    assert.equal(existsSync(join(box.project, 'result.txt')), false);
  } finally { await h.close(); box.cleanup(); }
});

test('a second instance of the registry is refused with the text the desktop launcher reads', () => {
  const box = sandbox();
  const { dataDir, minoRoot, home } = box;
  const options = { path: join(dataDir, 'm.sqlite'), minoRoot, dataDir, home, admission: admissionIn(dataDir) };
  const one = openMissions(options);
  try {
    // `desktop/src/backend.ts:374` finds a locked registry by this text: copy its expression again if it changes.
    assert.throws(() => openMissions(options), error => error instanceof MissionsLockedError
      && /Une autre instance de Mino utilise déjà/.test(error.message));
  } finally { one.close(); box.cleanup(); }
});

test('a crash while the registry marks an attempt running is recovered as interrupted on the next open', () => {
  const box = sandbox();
  try {
    const one = openMissions({ path: join(box.dataDir, 'm.sqlite'), minoRoot: box.minoRoot, dataDir: box.dataDir, home: box.home, admission: admissionIn(box.dataDir) });
    const p = one.dispatch({ type: 'project.add', requestId: 'req-crash-1', path: box.project });
    assert.ok(p.ok);
    const m = one.dispatch({ type: 'mission.create', requestId: 'req-crash-2', projectId: p.id, goal: 'X', model: null, effort: null });
    assert.ok(m.ok);
    assert.ok(one.claimNext());
    one.close();
    const two = openMissions({ path: join(box.dataDir, 'm.sqlite'), minoRoot: box.minoRoot, dataDir: box.dataDir, home: box.home, admission: admissionIn(box.dataDir) });
    assert.equal(two.recoverInterrupted(), 1);
    assert.equal(two.detail(m.id)?.status, 'interrupted');
    assert.equal(two.claimNext(), null);
    two.close();
  } finally { box.cleanup(); }
});

test('budget, idempotent commands and a refused sandbox are enforced by the registry, not by the page', async () => {
  const h = harness('wide-sandbox');
  try {
    const projectId = h.addProject();
    const replay = h.missions.dispatch({ type: 'project.add', requestId: 'req-wide-sandbox-1-xxxx', path: h.box.project, checkCommand: '' });
    assert.ok(replay.ok && replay.replayed && replay.id === projectId, 'same request replays');
    const clash = h.missions.dispatch({ type: 'project.archive', requestId: 'req-wide-sandbox-1-xxxx', projectId });
    assert.equal(!clash.ok && clash.code, 'duplicate');
    const created = h.say({ type: 'mission.create', projectId, goal: 'Essai', model: null, effort: null });
    assert.ok(created.ok);
    const refused = await h.settle(created.id, s => s === 'failed');
    assert.equal(refused?.attempts[0]?.errorCode, 'sandbox_mismatch');
    assert.match(refused?.attempts[0]?.errorMessage ?? '', /Aucune action/);
    assert.equal(refused?.events.length, 0);
    assert.ok(h.say({ type: 'mission.resume', missionId: created.id }).ok);
    await h.settle(created.id, s => s === 'failed' && (h.missions.detail(created.id)?.attempts.length ?? 0) === 2);
    assert.ok(h.say({ type: 'mission.resume', missionId: created.id }).ok);
    await h.settle(created.id, s => s === 'failed' && (h.missions.detail(created.id)?.attempts.length ?? 0) === 3);
    const over = h.say({ type: 'mission.resume', missionId: created.id });
    assert.equal(!over.ok && over.code, 'budget');
    const revise = { type: 'mission.revise', requestId: 'req-revise-over-budget', missionId: created.id, goal: 'Essai, version deux', start: true };
    const refusedRevision = h.missions.dispatch(revise);
    assert.equal(!refusedRevision.ok && refusedRevision.code, 'budget');
    assert.doesNotMatch(!refusedRevision.ok ? refusedRevision.message : '', /enregistré/, 'a refusal never claims the goal was saved');
    assert.equal(h.missions.detail(created.id)?.goalRev, 1, 'the registry keeps the previous goal');
    assert.equal(h.missions.detail(created.id)?.goals.length, 1);
    assert.ok(h.say({ type: 'mission.budget', missionId: created.id }).ok);
    assert.equal(h.missions.detail(created.id)?.maxAttempts, 5);
    assert.equal(h.missions.detail(created.id)?.can.resume, true);
    const retried = h.missions.dispatch(revise);
    assert.ok(retried.ok && !retried.replayed, 'the refused request left nothing behind, so the same request now runs');
    assert.equal(h.missions.detail(created.id)?.goalRev, 2);
  } finally { await h.close(); h.box.cleanup(); }
});

test('approvals are declined and recorded, and a tool outside the allowed set stops the turn', async () => {
  const asked = harness('approval');
  try {
    const projectId = asked.addProject();
    const created = asked.say({ type: 'mission.create', projectId, goal: 'Réseau', model: null, effort: null });
    assert.ok(created.ok);
    const done = await asked.settle(created.id, s => s === 'review');
    const declined = done?.events.find(e => e.kind === 'approval_declined');
    assert.equal(declined?.data.method, 'item/commandExecution/requestApproval');
    assert.equal(declined?.data.command, 'curl https://example.com');
  } finally { await asked.close(); asked.box.cleanup(); }

  const tool = harness('mcp');
  try {
    const projectId = tool.addProject();
    const created = tool.say({ type: 'mission.create', projectId, goal: 'Outil', model: null, effort: null });
    assert.ok(created.ok);
    const blocked = await tool.settle(created.id, s => s === 'failed' || s === 'stopped' || s === 'interrupted');
    assert.ok(blocked?.events.some(e => e.kind === 'blocked_tool' && e.data.type === 'mcpToolCall'));
    assert.notEqual(blocked?.status, 'review');
  } finally { await tool.close(); tool.box.cleanup(); }
});

test('a paired device can follow and steer missions but cannot hand a folder to Mino', async () => {
  const h = harness('edit');
  // A coordinated mission needs the chat: the lead's identity and the message it comes from.
  const lead = { botId: 'nova', name: 'Nova', shape: 'radish', color: '#5b7bd5' };
  const coordination: CoordinationDeps = {
    bot: id => id === 'nova' ? lead : null,
    origin: id => id === 'msg-origine' ? { text: 'Ajoute une page.' } : null,
  };
  const routes = createAgentRoutes({ missions: h.missions, worker: h.worker, engine: h.engine, longPollMs: 50, coordination });
  // As the phone server does, the caller checks the device again after a wait: a revoked device gets 401.
  let revoked = false;
  const recheck = () => { if (revoked) throw new Error('Appareil retiré.'); };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const scope = url.pathname.startsWith('/m/') ? 'device' : 'pc';
    const answer = (status: number) => { res.writeHead(status); res.end(); };
    void routes.handle(req, res, url, scope, recheck).then(handled => { if (!handled) answer(404); }, () => answer(401));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const phoneAdd = await post('/m/agents/commands', { type: 'project.add', requestId: 'req-phone-add', path: h.box.project });
    assert.equal(phoneAdd.status, 403);
    const pcAdd = await post('/api/agents/commands', { type: 'project.add', requestId: 'req-pc-add-1', path: h.box.project });
    const added = await pcAdd.json() as { ok: boolean; id: string };
    assert.ok(added.ok);
    const reused = await post('/api/agents/commands', { type: 'project.add', requestId: 'req-pc-add-1', path: `${h.box.project}-autre` });
    // The page reads a refusal as `refused` only when it carries `ok`, `code`, `message` and the view (`src/api.ts`).
    const refusal = await reused.json() as { ok?: unknown; code?: unknown; message?: unknown; view?: object };
    const message = 'Cet identifiant de demande a déjà servi pour une autre commande.';
    const answered = [reused.status, refusal.ok, refusal.code, refusal.message];
    assert.deepEqual(answered, [409, false, 'duplicate', message], 'a refusal other than not_found answers 409');
    const agentsView = await (await fetch(`${base}/api/agents/view`)).json() as object;
    // The page reads the lists of this view: a field of another type, such as a `null` queue, breaks it.
    assert.deepEqual(viewTypes(refusal.view ?? {}), viewTypes(agentsView), 'a 409 refusal carries the whole missions view, with its field types');
    const phoneMission = await post('/m/agents/commands', { type: 'mission.create', requestId: 'req-phone-msn', projectId: added.id, goal: 'Depuis le téléphone', model: null, effort: null });
    const createdMission = await phoneMission.json() as { ok: boolean; id: string; view: { missions: unknown[] } };
    assert.ok(createdMission.ok);
    await h.settle(createdMission.id, s => s === 'review');
    const detail = await (await fetch(`${base}/m/agents/missions/${createdMission.id}`)).json() as { mission: { status: string }; project: { name: string } };
    assert.equal(detail.mission.status, 'review');
    assert.equal(detail.project.name, 'site');
    // The lead's turn ends without a decision: the coordinated mission waits for the person, with its lead and shared budget.
    const coordinated = await post('/api/agents/commands', {
      type: 'mission.create', requestId: 'req-pc-coord', projectId: added.id, goal: 'Une page', model: null, effort: null,
      mode: 'coordinated', leadBotId: 'nova', origin: { messageId: 'msg-origine' },
    });
    const coordinatedReply = await coordinated.json() as { ok: boolean; id: string };
    assert.ok(coordinatedReply.ok, JSON.stringify(coordinatedReply));
    const coordinatedId = coordinatedReply.id;
    const waiting = await h.settle(coordinatedId, s => s === 'waiting');
    // One turn of the lead, out of the shared budget of a coordinated mission (`AGENT_LIMITS.coordinatedAttempts`).
    assert.deepEqual([waiting?.lead, waiting?.tree, typeof waiting?.waiting], [lead, { used: 1, max: 8 }, 'string']);
    // The page and the phone read these answers without a schema: each field as the missions give it, a finished attempt included.
    const asSource = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
    const source = h.missions.detail(createdMission.id);
    const project = h.missions.view().projects.find(item => item.id === source?.projectId) ?? null;
    for (const prefix of ['/api', '/m']) {
      for (const id of [createdMission.id, coordinatedId]) {
        const read = await (await fetch(`${base}${prefix}/agents/missions/${id}`)).json();
        assert.deepEqual(read, asSource({ rev: h.missions.rev, mission: h.missions.detail(id), project }), `${prefix}/agents/missions/${id}`);
      }
      const projects = h.missions.view().projects.filter(item => prefix === '/api' || !item.archived);
      const agents = await (await fetch(`${base}${prefix}/agents/view`)).json();
      assert.deepEqual(agents, asSource({ ...h.missions.view(), projects, engine: h.engine.status() }), `${prefix}/agents/view`);
    }
    assert.notEqual(source?.attempts.at(-1)?.endedAt ?? null, null, 'a finished attempt');
    const invalid = await post('/m/agents/commands', { type: 'shell', command: 'rm -rf /' });
    assert.equal(invalid.status, 422);
    const waitingMission = fetch(`${base}/m/agents/missions/${createdMission.id}?after=${h.missions.rev}`);
    const waitingView = fetch(`${base}/m/agents/view?after=${h.missions.rev}`);
    await new Promise(resolve => setTimeout(resolve, 10));
    revoked = true;
    assert.equal((await waitingMission).status, 401, 'a device revoked during the wait gets no mission');
    assert.equal((await waitingView).status, 401, 'a device revoked during the wait gets no view');
  } finally {
    server.close();
    await h.close();
    h.box.cleanup();
  }
});

test('observing a repository never runs the fsmonitor program its settings name', async () => {
  const h = harness('edit');
  try {
    const marker = join(h.box.base, 'hook-ran-outside-the-project');
    const hook = join(h.box.project, '.git', 'benign-hook.sh');
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    chmodSync(hook, 0o755);
    execFileSync('git', ['config', 'core.fsmonitor', hook], { cwd: h.box.project });
    const projectId = h.addProject();
    const created = h.say({ type: 'mission.create', projectId, goal: 'Écrire result.txt', model: null, effort: null });
    assert.ok(created.ok);
    const mission = await h.settle(created.id, s => s === 'review');
    assert.deepEqual(mission?.attempts[0]?.observed?.changedDuringAttempt, ['?? result.txt'], 'the observation still works');
    assert.equal(existsSync(marker), false, 'the hook did not run');
  } finally { await h.close(); h.box.cleanup(); }
});

test('late turn notifications cannot release an ambiguous run before its connection has closed', async () => {
  const h = harness('turn-late-close', sandbox(), 'missions.sqlite', 300);
  try {
    const run = h.engine.run({
      cwd: h.box.project, sandbox: 'workspace-write', threadId: null, model: null, effort: null,
      developerInstructions: '', input: 'Travail', signal: new AbortController().signal, depart: () => ({ ok: true }),
      onThread() {}, onTurn() {}, onEvent() {}, onActivity() {}, onUsage() {},
    });
    for (let i = 0; i < 400 && !existsSync(join(h.box.project, 'connection-closing.txt')); i += 1) await pause(5);
    assert.equal(existsSync(join(h.box.project, 'connection-closing.txt')), true, 'the fake server entered delayed shutdown');
    const catalog = h.engine.catalog().then(result => {
      assert.equal(existsSync(join(h.box.project, 'old-connection-closed.txt')), true, 'catalog waits for the closing connection too');
      assert.equal(result.ok, true);
    });
    const outcome = await run;
    assert.equal(existsSync(join(h.box.project, 'old-connection-closed.txt')), true, `the old process exited before run resolved: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.kind, 'interrupted', 'late completion cannot turn an unknown result into success');
    await catalog;
    const check = await h.engine.exec({ cwd: h.box.project, argv: ['true'], sandbox: 'read-only', signal: new AbortController().signal });
    assert.equal(check.kind, 'exited', 'the next command uses a fresh connection');
    assert.equal(existsSync(join(h.box.project, 'request-during-close.txt')), false, 'no command reused the closing connection');
  } finally { await h.close(); h.box.cleanup(); }
});

async function runAlone(scenario: string, options: { stopOnTurn?: true; stopAtDepart?: true; lingerMs?: number; tools?: TurnTools } = {}) {
  const h = harness(scenario, sandbox(), 'missions.sqlite', undefined, { turnTimeoutMs: 3000, ...(options.tools ? { dynamicTools: true } : {}) });
  const seen = { turns: [] as string[], events: [] as string[], usage: [] as number[], activities: [] as string[] };
  const controller = new AbortController();
  try {
    const outcome = await h.engine.run({
      cwd: h.box.project, sandbox: 'workspace-write', threadId: null, model: null, effort: null, developerInstructions: '', input: 'Travail',
      signal: controller.signal, depart: () => { if (options.stopAtDepart) controller.abort(); return { ok: true }; }, ...(options.tools ? { tools: options.tools } : {}),
      onThread() {}, onTurn: id => { seen.turns.push(id); if (options.stopOnTurn) controller.abort(); }, onEvent: event => seen.events.push(JSON.stringify(event)),
      onActivity: (activity, text) => seen.activities.push(`${activity ?? ''}|${text}`), onUsage: usage => seen.usage.push(usage.total),
    });
    if (options.lingerMs) await pause(options.lingerMs);
    return { outcome, seen };
  } finally { await h.close(); h.box.cleanup(); }
}

test('only the turn named in the answer to turn/start reports, spends and ends the attempt; another turn that ends first changes nothing', async () => {
  const { outcome, seen } = await runAlone('turn-stale');
  assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
  if (outcome.kind !== 'completed') return;
  assert.match(outcome.finalText ?? '', /OBJECTIF_V1/);
  assert.notEqual(outcome.turnId, 'turn-stale');
  assert.deepEqual(seen.turns, [outcome.turnId]);
  assert.ok(seen.events.every(event => !event.includes('PÉRIMÉ')), seen.events.join('\n'));
  assert.equal(seen.usage.at(-1), 170, 'only the usage of the requested turn is counted');

  const h = harness('turn-stale');
  try {
    const created = h.say({ type: 'mission.create', projectId: h.addProject(), goal: 'Écrire result.txt', model: null, effort: null });
    assert.ok(created.ok);
    const mission = await h.settle(created.id, s => s === 'review');
    assert.match(mission?.attempts[0]?.finalText ?? '', /OBJECTIF_V1/);
    assert.ok(mission?.events.every(event => !JSON.stringify(event).includes('PÉRIMÉ')));
  } finally { await h.close(); h.box.cleanup(); }
});

test('a refused turn/start ends the attempt as refused even when another turn of the thread reported and ended first', async () => {
  const { outcome, seen } = await runAlone('turn-stale-refused');
  assert.equal(outcome.kind, 'failed', JSON.stringify(outcome));
  assert.equal(outcome.kind === 'failed' ? outcome.code : '', 'turn_refused');
  assert.deepEqual(seen.turns, []);
  assert.ok(seen.events.every(event => !event.includes('PÉRIMÉ')));
});

test('the requested turn that ends before the answer to turn/start still completes the attempt once that answer names it', async () => {
  const { outcome, seen } = await runAlone('turn-early-end');
  assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
  if (outcome.kind !== 'completed') return;
  assert.match(outcome.finalText ?? '', /OBJECTIF_V1/);
  assert.deepEqual(seen.turns, [outcome.turnId]);
  assert.ok(seen.events.some(event => event.includes('file_change')));
  assert.equal(seen.usage.at(-1), 170);
});

test('a blank turn id in the answer to turn/start leaves the result unknown, and nothing of that turn is taken', async () => {
  const { outcome, seen } = await runAlone('turn-blank');
  assert.equal(outcome.kind, 'interrupted', JSON.stringify(outcome));
  assert.deepEqual(seen.turns, []);
  assert.deepEqual(seen.events, []);
  assert.deepEqual(seen.usage, []);
});

test('a stop interrupts only the turn named in the answer to turn/start, never another turn of the thread', async () => {
  const probe = join(mkdtempSync(join(tmpdir(), 'mino-interrupt-')), 'interrupts.log');
  process.env.MINO_TEST_INTERRUPT_PROBE = probe;
  try {
    const { outcome, seen } = await runAlone('turn-stale-hang', { stopOnTurn: true });
    assert.equal(outcome.kind, 'stopped', JSON.stringify(outcome));
    assert.equal(seen.turns.length, 1);
    assert.notEqual(seen.turns[0], 'turn-stale');
    assert.deepEqual([...new Set(readFileSync(probe, 'utf8').trim().split('\n'))], seen.turns);
  } finally { delete process.env.MINO_TEST_INTERRUPT_PROBE; }
});

test('early events of the confirmed turn are taken in their order and stop at its end: later text, another turn’s error and usage are dropped', async () => {
  const { outcome, seen } = await runAlone('turn-after-end');
  assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
  if (outcome.kind !== 'completed') return;
  assert.equal(outcome.finalText, 'AVANT_FIN');
  assert.ok(seen.events.every(event => !/APRES_FIN|ERREUR_AUTRE_TOUR/.test(event)), seen.events.join('\n'));
  assert.deepEqual(seen.usage, [110]);
});

test('an error, a declined approval or a model change announced for another turn leaves the requested turn and its journal alone', async () => {
  const failed = await runAlone('turn-foreign-error');
  assert.equal(failed.outcome.kind === 'failed' && failed.outcome.code, 'turn_failed', JSON.stringify(failed.outcome));
  assert.ok(failed.seen.events.every(event => !event.includes('ERREUR_AUTRE_TOUR')), failed.seen.events.join('\n'));

  const declined = await runAlone('turn-foreign-approval');
  assert.equal(declined.outcome.kind, 'completed', 'the approval of the other turn was declined at once, so the turn could start');
  assert.ok(declined.seen.events.every(event => !event.includes('MOTIF_AUTRE_TOUR')), declined.seen.events.join('\n'));

  const probe = join(mkdtempSync(join(tmpdir(), 'mino-interrupt-')), 'interrupts.log');
  process.env.MINO_TEST_INTERRUPT_PROBE = probe;
  try {
    const rerouted = await runAlone('turn-foreign-reroute');
    assert.equal(rerouted.outcome.kind, 'completed', JSON.stringify(rerouted.outcome));
    assert.equal(existsSync(probe), false, 'no turn was interrupted');
  } finally { delete process.env.MINO_TEST_INTERRUPT_PROBE; }
  for (const scenario of ['turn-reroute-own', 'turn-reroute-unscoped', 'turn-reroute-blank']) {
    const { outcome } = await runAlone(scenario);
    assert.equal(outcome.kind === 'failed' && outcome.code, 'model_changed', scenario);
  }
});

function readNote() {
  const calls: unknown[] = [];
  const tools: TurnTools = {
    specs: [{ name: 'read_note', description: 'Lecture synthétique de test.', inputSchema: { type: 'object', properties: {} } }],
    async call(call) { calls.push(call); return { success: true, text: 'LECTURE' }; },
  };
  return { calls, tools };
}

test('a read requested by another turn before the answer to turn/start is never run', async () => {
  const { calls, tools } = readNote();
  const { outcome } = await runAlone('turn-stale-read', { tools });
  assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
  assert.deepEqual(calls, []);
});

test('an approval is declined at once but journaled only for the confirmed turn of this thread, in order and before its end', async () => {
  const refused = await runAlone('turn-order-approval-refused');
  assert.equal(refused.outcome.kind === 'failed' && refused.outcome.code, 'turn_refused', JSON.stringify(refused.outcome));
  assert.deepEqual(refused.seen.events, []);

  const late = await runAlone('turn-order-approval-after-end');
  assert.equal(late.outcome.kind, 'completed', JSON.stringify(late.outcome));
  assert.equal(late.outcome.kind === 'completed' && late.outcome.finalText, 'AVANT_FIN');
  assert.ok(late.seen.events.every(event => !event.includes('APRES_FIN')), late.seen.events.join('\n'));

  const threads = await runAlone('turn-order-approval-threads');
  assert.equal(threads.outcome.kind, 'completed', JSON.stringify(threads.outcome));
  assert.ok(threads.seen.events.every(event => !event.includes('AUTRE_FIL')), threads.seen.events.join('\n'));
  assert.ok(threads.seen.events.some(event => event.includes('SANS_TOUR_LEGITIME')), 'an approval of this thread without a turn id is still journaled');
});

test('after a blocked item the attempt shows no more text or writing, keeps the usage of its turn, and asks that turn to stop once', async () => {
  const probe = join(mkdtempSync(join(tmpdir(), 'mino-interrupt-')), 'interrupts.log');
  process.env.MINO_TEST_INTERRUPT_PROBE = probe;
  try {
    const { outcome, seen } = await runAlone('turn-order-blocked-then-text');
    assert.equal(outcome.kind === 'failed' && outcome.code, 'blocked_tool', JSON.stringify(outcome));
    assert.deepEqual(seen.events.map(event => (JSON.parse(event) as { kind: string }).kind), ['blocked_tool']);
    assert.ok(seen.activities.every(activity => !/TEXTE_APRES_BLOCAGE|^Rédaction/.test(activity)), seen.activities.join('\n'));
    assert.deepEqual(seen.usage, [220]);
    assert.deepEqual(readFileSync(probe, 'utf8').trim().split('\n'), seen.turns);
  } finally { delete process.env.MINO_TEST_INTERRUPT_PROBE; }
});

test('a stop asked before the answer to turn/start sends no interrupt once the replayed end of the turn settled it', async () => {
  const probe = join(mkdtempSync(join(tmpdir(), 'mino-interrupt-')), 'interrupts.log');
  process.env.MINO_TEST_INTERRUPT_PROBE = probe;
  try {
    const { outcome } = await runAlone('turn-early-end', { stopAtDepart: true, lingerMs: 100 });
    assert.equal(outcome.kind, 'stopped', JSON.stringify(outcome));
    assert.equal(existsSync(probe), false, 'the turn had already ended');
  } finally { delete process.env.MINO_TEST_INTERRUPT_PROBE; }
});

test('a tool that was not offered is refused at once and never runs; it stops the attempt only when it names the confirmed turn', async () => {
  const { calls, tools } = readNote();
  for (const scenario of ['turn-order-foreign-tool-after-end', 'turn-order-foreign-tool']) {
    const { outcome, seen } = await runAlone(scenario, { tools });
    assert.equal(outcome.kind, 'completed', `${scenario}: ${JSON.stringify(outcome)}`);
    assert.ok(seen.events.every(event => !event.includes('blocked_tool')), `${scenario}: ${seen.events.join('\n')}`);
  }
  const own = await runAlone('turn-order-own-tool', { tools });
  assert.equal(own.outcome.kind === 'failed' && own.outcome.code, 'blocked_tool', JSON.stringify(own.outcome));
  assert.ok(own.seen.events.some(event => event.includes('unoffered_tool')), own.seen.events.join('\n'));
  assert.deepEqual(calls, []);
});

test('a legacy approval names its thread by conversationId: it is declined at once and journaled only for this thread', async () => {
  const { outcome, seen } = await runAlone('turn-order-approval-legacy');
  assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
  assert.ok(seen.events.every(event => !event.includes('AUTRE_FIL_ANCIEN')), seen.events.join('\n'));
  assert.ok(seen.events.some(event => event.includes('MEME_FIL_ANCIEN')), seen.events.join('\n'));
});

test('an approval cannot suppress its audit event by adding the field from a different protocol', async () => {
  const { seen, outcome } = await runAlone('turn-order-approval-fields');
  assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
  assert.ok(seen.events.some(event => event.includes('MODERN')));
  assert.ok(seen.events.some(event => event.includes('LEGACY')));
});

test('a legacy approval is audited by conversation even when a modern turnId was added', async () => {
  const { seen, outcome } = await runAlone('turn-order-legacy-turn');
  assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
  assert.ok(seen.events.some(event => event.includes('ANCIEN_FORMAT')));
});

test('a legacy conversationId does not excuse a garbled tool call on the current turn', async () => {
  const { calls, tools } = readNote();
  const { seen, outcome } = await runAlone('turn-order-tool-fields', { tools });
  assert.equal(outcome.kind === 'failed' && outcome.code, 'blocked_tool', JSON.stringify(outcome));
  assert.ok(seen.events.some(event => event.includes('blocked_tool')));
  assert.deepEqual(calls, []);
});

test('a stop replayed with the end of the confirmed turn sends no interrupt: the refusal or the stop stays, and that turn already ended', async () => {
  const probe = join(mkdtempSync(join(tmpdir(), 'mino-interrupt-')), 'interrupts.log');
  process.env.MINO_TEST_INTERRUPT_PROBE = probe;
  try {
    const blocked = await runAlone('turn-order-blocked-then-end', { lingerMs: 100 });
    assert.equal(blocked.outcome.kind === 'failed' && blocked.outcome.code, 'blocked_tool', JSON.stringify(blocked.outcome));
    const stopped = await runAlone('turn-early-end', { stopOnTurn: true, lingerMs: 100 });
    assert.equal(stopped.outcome.kind, 'stopped', JSON.stringify(stopped.outcome));
    assert.equal(existsSync(probe), false, 'both turns had already ended');
  } finally { delete process.env.MINO_TEST_INTERRUPT_PROBE; }
});

test('an unrecognised end status stops the confirmed turn without waiting for the turn timeout and leaves a different turn alone', async () => {
  const own = await runAlone('turn-order-unknown-status');
  assert.equal(own.outcome.kind === 'failed' && own.outcome.code, 'turn_failed', JSON.stringify(own.outcome));
  assert.equal(own.outcome.kind === 'failed' && own.outcome.effects, true);
  const other = await runAlone('turn-order-foreign-status');
  assert.equal(other.outcome.kind, 'completed', JSON.stringify(other.outcome));
});

test('a nonterminal completion of the current turn cannot be overwritten by later text and success', async () => {
  const { seen, outcome } = await runAlone('turn-order-in-progress');
  assert.equal(outcome.kind === 'failed' && outcome.code, 'turn_failed', JSON.stringify(outcome));
  assert.ok(seen.events.every(event => !event.includes('AVANT_FIN')));
});

test('a blank turn id never proves that a forbidden item belongs to another turn', async () => {
  const { outcome, seen } = await runAlone('turn-order-blank-item');
  assert.equal(outcome.kind === 'failed' && outcome.code, 'blocked_tool', JSON.stringify(outcome));
  assert.ok(seen.events.some(event => event.includes('mcpToolCall')), seen.events.join('\n'));
});

test('an end still in progress never confirms a stop: the attempt stays unknown and its connection is closed', async () => {
  const { outcome } = await runAlone('in-progress-on-stop', { stopOnTurn: true });
  assert.equal(outcome.kind, 'interrupted', JSON.stringify(outcome));
});

test('a tool call refused for another thread, or for another turn before the start is refused, never enters the journal; one Mino cannot place still blocks the confirmed turn', async () => {
  const { calls, tools } = readNote();
  for (const scenario of ['turn-order-tool-other-thread', 'turn-order-garbled-tool-other-thread']) {
    const { outcome, seen } = await runAlone(scenario, { tools });
    assert.equal(outcome.kind, 'completed', `${scenario}: ${JSON.stringify(outcome)}`);
    assert.ok(seen.events.every(event => !event.includes('blocked_tool')), `${scenario}: ${seen.events.join('\n')}`);
  }
  const refused = await runAlone('turn-order-garbled-tool-refused', { tools });
  assert.equal(refused.outcome.kind === 'failed' && refused.outcome.code, 'turn_refused', JSON.stringify(refused.outcome));
  assert.deepEqual(refused.seen.events, []);
  const unplaced = await runAlone('turn-order-garbled-tool', { tools });
  assert.equal(unplaced.outcome.kind === 'failed' && unplaced.outcome.code, 'blocked_tool', JSON.stringify(unplaced.outcome));
  assert.deepEqual(unplaced.seen.turns.length, 1);
  assert.ok(unplaced.seen.events.some(event => event.includes('blocked_tool')), unplaced.seen.events.join('\n'));
  assert.deepEqual(calls, []);
});

for (const scenario of ['turn-silent', 'turn-garbled']) {
  test(`a turn/start without a readable acknowledgement (${scenario}) is an unknown result, and the executor process ends before the queue moves on`, async () => {
    const h = harness(scenario, sandbox(), 'missions.sqlite', 300);
    try {
      const projectId = h.addProject();
      const created = h.say({ type: 'mission.create', projectId, goal: 'Travail', model: null, effort: null });
      assert.ok(created.ok);
      const mission = await h.settle(created.id, ended);
      const attempt = mission?.attempts[0];
      assert.equal(mission?.status, 'interrupted');
      assert.equal(attempt?.errorCode, 'unknown_result');
      assert.doesNotMatch(attempt?.errorMessage ?? '', /Aucune action/);
      assert.ok(existsSync(join(h.box.project, 'effect.txt')), 'the unacknowledged turn did act');
      assert.ok(attempt?.observed, 'Mino observed the folder');
      assert.equal(mission?.can.resume, true);
      assert.equal(mission?.can.continue, false);
      assert.match(attempt?.errorMessage ?? '', /relevés sous Codex sont arrêtés/, 'the tools under Codex were listed before closing it');
      await pause(1700);
      assert.equal(existsSync(join(h.box.project, 'alive-after.txt')), false, 'the executor process was ended');
      assert.equal(existsSync(join(h.box.project, 'tool-after.txt')), false, 'the tool the turn started was ended too');
    } finally { await h.close(); h.box.cleanup(); }
  });
}

test('the check is part of the attempt: Mino observes after it, and only then is the result available', async () => {
  const h = harness('edit');
  try {
    const projectId = h.addProject('make-report');
    const created = h.say({ type: 'mission.create', projectId, goal: 'Écrire result.txt', model: null, effort: null });
    assert.ok(created.ok);
    const mission = await h.settle(created.id, s => s === 'review');
    const attempt = mission?.attempts[0];
    assert.equal(attempt?.check?.exitCode, 0);
    assert.ok(attempt?.observed?.status.includes('?? report.txt'), 'what the check wrote is in the observation');
    assert.equal(mission?.can.accept, attempt?.id);
  } finally { await h.close(); h.box.cleanup(); }
});

test('a running check can be stopped and the stop is confirmed; an unconfirmed stop is an unknown result; closing Mino does not wait for it', async () => {
  const h = harness('edit');
  try {
    const projectId = h.addProject('slow');
    const created = h.say({ type: 'mission.create', projectId, goal: 'Écrire result.txt', model: null, effort: null });
    assert.ok(created.ok);
    const checking = await h.attemptIn(created.id, 'verifying');
    assert.equal(checking?.status, 'running', 'the mission is still at work while Mino checks');
    assert.equal(checking?.can.stop, true);
    assert.equal(checking?.can.accept, null, 'nothing to accept before the check ends');
    assert.match(checking?.attempts[0]?.finalText ?? '', /OBJECTIF_V1/, 'the executor report is kept');
    assert.ok(h.say({ type: 'mission.stop', missionId: created.id }).ok);
    const stopped = await h.settle(created.id, s => s === 'stopped');
    const attempt = stopped?.attempts[0];
    assert.match(attempt?.errorMessage ?? '', /pendant le contrôle/);
    assert.equal(attempt?.check?.error, 'Contrôle arrêté avant sa fin.');
    assert.ok(attempt?.observed, 'observed after the check ended');
    assert.equal(stopped?.can.accept, null);
    assert.equal(stopped?.can.resume, true);
    await pause(1300);
    assert.equal(existsSync(join(h.box.project, 'late-check.txt')), false, 'the stopped check did not finish its work');
  } finally { await h.close(); h.box.cleanup(); }

  const deaf = harness('deaf-check');
  try {
    const projectId = deaf.addProject('slow');
    const created = deaf.say({ type: 'mission.create', projectId, goal: 'Écrire result.txt', model: null, effort: null });
    assert.ok(created.ok);
    await deaf.attemptIn(created.id, 'verifying');
    assert.ok(deaf.say({ type: 'mission.stop', missionId: created.id }).ok);
    const unknown = await deaf.settle(created.id, s => s === 'interrupted');
    assert.equal(unknown?.attempts[0]?.errorCode, 'unknown_result');
    assert.match(unknown?.attempts[0]?.errorMessage ?? '', /n’a pas confirmé/);
  } finally { await deaf.close(); deaf.box.cleanup(); }

  const closing = harness('deaf-check');
  try {
    const projectId = closing.addProject('slow');
    const created = closing.say({ type: 'mission.create', projectId, goal: 'Écrire result.txt', model: null, effort: null });
    assert.ok(created.ok);
    await closing.attemptIn(created.id, 'verifying');
    const started = Date.now();
    await closing.worker.close();
    assert.ok(Date.now() - started < 3000, `close waited ${Date.now() - started} ms`);
  } finally { await closing.close(); closing.box.cleanup(); }
});

test('a crash during the check leaves an unknown result that never restarts on its own', () => {
  const box = sandbox();
  try {
    const one = openMissions({ path: join(box.dataDir, 'm.sqlite'), minoRoot: box.minoRoot, dataDir: box.dataDir, home: box.home, admission: admissionIn(box.dataDir) });
    const p = one.dispatch({ type: 'project.add', requestId: 'req-crash-check-1', path: box.project, checkCommand: 'npm test' });
    assert.ok(p.ok);
    const m = one.dispatch({ type: 'mission.create', requestId: 'req-crash-check-2', projectId: p.id, goal: 'X', model: null, effort: null });
    assert.ok(m.ok);
    const claim = one.claimNext();
    assert.ok(claim);
    assert.equal(one.finish(claim, { kind: 'completed', finalText: 'fait', threadId: 't', turnId: 'u' }), 'verifying');
    one.close();
    const two = openMissions({ path: join(box.dataDir, 'm.sqlite'), minoRoot: box.minoRoot, dataDir: box.dataDir, home: box.home, admission: admissionIn(box.dataDir) });
    assert.equal(two.recoverInterrupted(), 1);
    const after = two.detail(m.id);
    assert.equal(after?.status, 'interrupted');
    assert.equal(after?.can.accept, null);
    assert.equal(two.claimNext(), null, 'nothing restarts');
    two.close();
  } finally { box.cleanup(); }
});

test('acceptance is held to the check the attempt ran under: a pass under check A does not validate check B, and removing a failed check does not validate', async () => {
  const h = harness('edit');
  try {
    const projectId = h.addProject('true');
    const first = h.say({ type: 'mission.create', projectId, goal: 'Version un', model: null, effort: null });
    assert.ok(first.ok);
    const passed = await h.settle(first.id, s => s === 'review');
    assert.equal(passed?.can.accept, passed?.attempts[0]?.id);
    assert.ok(h.say({ type: 'project.update', projectId, checkCommand: 'false' }).ok);
    const changed = h.missions.detail(first.id);
    assert.equal(changed?.can.accept, null, 'proof under A does not validate B');
    assert.match(changed?.acceptBlocked ?? '', /contrôle du projet a changé/);
    const refused = h.say({ type: 'mission.accept', missionId: first.id, attemptId: passed?.attempts[0]?.id ?? '' });
    assert.equal(!refused.ok && refused.code, 'stale');

    const second = h.say({ type: 'mission.create', projectId, goal: 'Version un', model: null, effort: null });
    assert.ok(second.ok);
    const failedCheck = await h.settle(second.id, s => s === 'review');
    assert.equal(failedCheck?.attempts[0]?.check?.exitCode, 1);
    assert.deepEqual(failedCheck?.attempts[0]?.checkCommand, ['false']);
    assert.ok(h.say({ type: 'project.update', projectId, checkCommand: '' }).ok);
    const removed = h.missions.detail(second.id);
    assert.equal(removed?.can.accept, null, 'removing the check does not validate a failed one');
    const stillRefused = h.say({ type: 'mission.accept', missionId: second.id, attemptId: failedCheck?.attempts[0]?.id ?? '' });
    assert.equal(!stillRefused.ok && stillRefused.code, 'stale');
    assert.ok(h.say({ type: 'project.update', projectId, checkCommand: '' }).ok, 'saving the same setting again');
    assert.ok(h.say({ type: 'mission.continue', missionId: second.id, note: '' }).ok);
    const next = await h.settle(second.id, s => s === 'review' && (h.missions.detail(second.id)?.attempts.length ?? 0) === 2);
    assert.equal(next?.attempts[1]?.checkCommand, null);
    assert.equal(next?.can.accept, next?.attempts[1]?.id, 'a new attempt under the current setting can be accepted');
  } finally { await h.close(); h.box.cleanup(); }
});

test('a queued attempt whose folder became invalid fails visibly and the queue goes on with the next mission', async () => {
  const h = harness('edit');
  try {
    const other = join(h.box.home, 'projets', 'autre');
    gitRepo(other);
    const a = h.missions.dispatch({ type: 'project.add', requestId: 'req-queue-a', path: h.box.project });
    const b = h.missions.dispatch({ type: 'project.add', requestId: 'req-queue-b', path: other });
    assert.ok(a.ok && b.ok);
    const first = h.missions.dispatch({ type: 'mission.create', requestId: 'req-queue-1', projectId: a.id, goal: 'Dans site', model: null, effort: null });
    const second = h.missions.dispatch({ type: 'mission.create', requestId: 'req-queue-2', projectId: b.id, goal: 'Dans autre', model: null, effort: null });
    assert.ok(first.ok && second.ok);
    renameSync(h.box.project, `${h.box.project}-deplace`);
    let notified = 0;
    h.missions.onChange(() => { notified += 1; });
    h.worker.kick();
    const done = await h.settle(second.id, s => s === 'review');
    assert.equal(done?.attempts[0]?.state, 'completed');
    const refused = h.missions.detail(first.id);
    assert.equal(refused?.status, 'failed');
    assert.equal(refused?.attempts[0]?.errorCode, 'path_refused');
    assert.ok(notified > 0);
  } finally { await h.close(); h.box.cleanup(); }
});

for (const command of ['hold', 'hold-pipe']) test(`an unanswered command (${command}) ends its observed processes before the next command`, async () => {
  const h = harness('edit', sandbox(), 'missions.sqlite', 300);
  try {
    const lost = await h.engine.exec({ cwd: h.box.project, argv: [command], sandbox: 'workspace-write', signal: new AbortController().signal, timeoutMs: 100 });
    assert.equal(lost.kind, 'unknown');
    assert.match(lost.kind === 'unknown' ? lost.message : '', /relevés sous Codex sont arrêtés/);
    const next = await h.engine.exec({ cwd: h.box.project, argv: ['true'], sandbox: 'read-only', signal: new AbortController().signal });
    assert.equal(next.kind, 'exited', 'the next command runs on a fresh connection');
    await pause(1300);
    assert.equal(existsSync(join(h.box.project, 'late-hold.txt')), false, 'the unanswered command did not finish its work');
  } finally { await h.close(); h.box.cleanup(); }
});

test('without a readable process listing, a check Codex answered after the stop is an unknown result, not a confirmed stop', async () => {
  const h = harness('edit', sandbox(), 'missions.sqlite', undefined, { procRoot: join(tmpdir(), `mino-no-proc-${process.pid}-${Date.now()}`) });
  try {
    const projectId = h.addProject('slow');
    const created = h.say({ type: 'mission.create', projectId, goal: 'Écrire result.txt', model: null, effort: null });
    assert.ok(created.ok);
    await h.attemptIn(created.id, 'verifying');
    assert.ok(h.say({ type: 'mission.stop', missionId: created.id }).ok);
    const mission = await h.settle(created.id, ended);
    assert.equal(mission?.status, 'interrupted');
    assert.equal(mission?.attempts[0]?.errorCode, 'unknown_result');
    assert.match(mission?.attempts[0]?.errorMessage ?? '', /n’a pas pu lire la liste des processus/);
    assert.match(mission?.attempts[0]?.errorMessage ?? '', /n’a pas pu vérifier que les outils/);
  } finally { await h.close(); h.box.cleanup(); }
});

for (const stage of ['initial', 'final']) test(`an unknown stop of the ${stage} observation ${stage === 'initial' ? 'starts no turn and says so' : 'stays unknown'} after the next observation succeeds`, async () => {
  const h = harness(stage === 'initial' ? 'slow-initial-observe' : 'slow-observe', sandbox(), 'missions.sqlite', undefined, { procRoot: join(tmpdir(), `mino-no-proc-${stage}-${process.pid}-${Date.now()}`) });
  try {
    const projectId = h.addProject('true');
    const created = h.say({ type: 'mission.create', projectId, goal: 'Écrire result.txt', model: null, effort: null });
    assert.ok(created.ok);
    const held = join(h.box.dataDir, 'agent-tmp', 'observing.txt');
    for (let i = 0; i < 400 && !existsSync(held); i += 1) await pause(10);
    assert.ok(existsSync(held));
    assert.ok(h.say({ type: 'mission.stop', missionId: created.id }).ok);
    const result = await h.settle(created.id, ended);
    const outcome = stage === 'initial' ? { state: 'failed', code: 'tools_alive' } : { state: 'interrupted', code: 'unknown_result' };
    assert.equal(result?.status, outcome.state);
    assert.equal(result?.attempts[0]?.state, outcome.state);
    assert.equal(result?.attempts[0]?.errorCode, outcome.code);
    assert.match(result?.attempts[0]?.errorMessage ?? '', /n’a pas pu vérifier que les outils/);
    assert.equal(result?.can.accept, null);
    assert.equal(result?.attempts[0]?.observed?.error, null, 'a later successful observation does not confirm the earlier stop');
    if (stage === 'initial') {
      assert.equal(result?.threadId, null, 'no executor started after the initial observation became unknown');
      assert.equal(existsSync(join(h.box.project, 'result.txt')), false);
    }
  } finally { await h.close(); h.box.cleanup(); }
});

test('a process Mino saw and could not confirm ended keeps Codex from starting again until it is gone', async () => {
  const procDir = realpathSync(mkdtempSync(join(tmpdir(), 'mino-fake-proc-')));
  const h = harness(`immortal@${procDir}`, sandbox(), 'missions.sqlite', 300, { procRoot: procDir });
  try {
    const lost = await h.engine.exec({ cwd: h.box.project, argv: ['hold'], sandbox: 'workspace-write', signal: new AbortController().signal, timeoutMs: 100 });
    assert.equal(lost.kind, 'unknown');
    assert.match(lost.kind === 'unknown' ? lost.message : '', /tournent encore/);
    const refused = await h.engine.exec({ cwd: h.box.project, argv: ['true'], sandbox: 'read-only', signal: new AbortController().signal });
    assert.equal(refused.kind, 'refused', 'no new Codex while a seen tool still runs');
    assert.match(refused.kind === 'refused' ? refused.message : '', /ne relance pas Codex/);
    assert.equal(h.engine.status().state, 'unavailable');
    rmSync(join(procDir, '4194999'), { recursive: true });
    const again = await h.engine.exec({ cwd: h.box.project, argv: ['true'], sandbox: 'read-only', signal: new AbortController().signal });
    assert.equal(again.kind, 'exited', 'once it is gone, Codex starts again');
    rmSync(join(procDir, '4194999'), { recursive: true, force: true });
  } finally { await h.close(); h.box.cleanup(); rmSync(procDir, { recursive: true, force: true }); }
});

test('a stop during the observation after the check cuts it; Mino observes again once the attempt is stopped', async () => {
  const h = harness('slow-observe');
  const held = join(h.box.dataDir, 'agent-tmp', 'observing.txt');
  try {
    const projectId = h.addProject('true');
    const created = h.say({ type: 'mission.create', projectId, goal: 'Écrire result.txt', model: null, effort: null });
    assert.ok(created.ok);
    for (let i = 0; i < 400 && !existsSync(held); i += 1) await pause(10);
    assert.ok(existsSync(held), 'the observation after the check is waiting on git');
    const started = Date.now();
    assert.ok(h.say({ type: 'mission.stop', missionId: created.id }).ok);
    const stopped = await h.settle(created.id, s => s === 'stopped');
    assert.ok(Date.now() - started < 2000, `the stop waited ${Date.now() - started} ms for the observation`);
    assert.equal(stopped?.attempts[0]?.check?.exitCode, 0);
    let observed = stopped?.attempts[0]?.observed ?? null;
    for (let i = 0; i < 400 && observed?.error; i += 1) { await pause(10); observed = h.missions.detail(created.id)?.attempts[0]?.observed ?? null; }
    assert.equal(observed?.error, null, 'the later observation completed');
    assert.ok(observed?.status.includes('?? result.txt'), 'the later observation shows the change');
  } finally { await h.close(); h.box.cleanup(); }

  const closing = harness('slow-observe');
  try {
    const projectId = closing.addProject('true');
    const created = closing.say({ type: 'mission.create', projectId, goal: 'Écrire result.txt', model: null, effort: null });
    assert.ok(created.ok);
    const held2 = join(closing.box.dataDir, 'agent-tmp', 'observing.txt');
    for (let i = 0; i < 400 && !existsSync(held2); i += 1) await pause(10);
    const started = Date.now();
    await closing.worker.close();
    assert.ok(Date.now() - started < 3000, `close waited ${Date.now() - started} ms for the observation`);
  } finally { await closing.close(); closing.box.cleanup(); }
});

for (const route of ['commands', 'catalog']) test(`device revocation during pending ${route} is checked at the final boundary`, async () => {
  const h = harness('edit');
  const projectId = h.addProject();
  let revoked = false;
  let signalReady: () => void = () => {};
  const ready = new Promise<void>(r => { signalReady = r; });
  let releaseCatalog: () => void = () => {};
  const catalog = new Promise<void>(r => { releaseCatalog = r; });
  const routes = createAgentRoutes({ missions: h.missions, worker: h.worker, engine: { ...h.engine, catalog: async () => { await catalog; return { ok: true, models: [] }; } } });
  const server = createServer((req, res) => {
    signalReady();
    void routes.handle(req, res, new URL(req.url ?? '/', 'http://test'), 'device', () => {
      if (revoked) throw new Error('revoked');
    }).catch(() => { res.writeHead(403); res.end(); });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const response = new Promise<number>(resolve => {
    const req = request({ hostname: '127.0.0.1', port: address.port, path: `/m/agents/${route}`, method: route === 'commands' ? 'POST' : 'GET', headers: { 'content-type': 'application/json' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
    req.flushHeaders();
    void ready.then(() => {
      revoked = true;
      releaseCatalog();
      req.end(route === 'commands' ? JSON.stringify({ type: 'mission.create', requestId: 'revoked-command-0001', projectId, goal: 'Ne doit pas partir', model: null, effort: null }) : undefined);
    });
  });
  try {
    assert.equal(await response, 403);
    assert.equal(h.missions.view().missions.length, 0);
  } finally {
    server.closeAllConnections(); await new Promise<void>(r => server.close(() => r()));
    await h.close(); h.box.cleanup();
  }
});

test('routine mission facts distinguish successive interrupted attempts of one mission', () => {
  const box = sandbox();
  const options = {
    path: join(box.dataDir, 'routines.sqlite'),
    minoRoot: box.minoRoot,
    dataDir: box.dataDir,
    home: box.home,
    admission: admissionIn(box.dataDir),
  };
  let registry = openMissions(options);
  try {
    const project = registry.dispatch({ type: 'project.add', requestId: 'routine-project', path: box.project });
    assert(project.ok);
    const mission = registry.dispatch(
      {
        type: 'mission.create',
        requestId: 'routine-mission',
        projectId: project.id,
        goal: 'Preuve synthétique',
        model: null,
        effort: null,
        origin: { messageId: 'routine-reply' },
      },
      { bot: () => null, origin: () => ({ text: 'Demande synthétique' }) },
    );
    assert(mission.ok);
    assert(registry.claimNext());
    registry.close();
    registry = openMissions(options);
    assert.equal(registry.recoverInterrupted(), 1);
    const first = missionOrigins(registry).find((m) => m.missionId === mission.id);
    assert(first);
    assert.equal(first.status, 'interrupted');
    assert.equal(first.interruptions.length, 1);
    assert(registry.dispatch({ type: 'mission.resume', requestId: 'routine-resume', missionId: mission.id }).ok);
    assert(registry.claimNext());
    registry.close();
    registry = openMissions(options);
    assert.equal(registry.recoverInterrupted(), 1);
    const second = missionOrigins(registry).find((m) => m.missionId === mission.id);
    assert(second);
    assert.equal(second.status, 'interrupted');
    assert.equal(second.interruptions.length, 2);
    assert.notDeepEqual(second.interruptions, first.interruptions);
  } finally {
    registry.close();
    box.cleanup();
  }
});

test("the agents view revision advances across process restarts", (t) => {
  const base = mkdtempSync(join(tmpdir(), "ezrabot-revision-"));
  const home = join(base, "home"),
    project = join(home, "project"),
    dataDir = join(base, "service", "data");
  mkdirSync(project, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const options = {
    path: join(dataDir, "missions.sqlite"),
    minoRoot: join(base, "service"),
    dataDir,
    home,
    admission: admissionIn(dataDir),
  };
  const first = openMissions(options);
  const added = first.dispatch({
    type: "project.add",
    requestId: "revision-project-0001",
    path: project,
  });
  assert(added.ok);
  const before = first.view().rev;
  first.close();
  t.mock.method(Date, "now", () => 0);
  const second = openMissions(options);
  try {
    assert(
      second.view().rev > before,
      "a browser holding the old revision must accept the restarted server snapshot",
    );
    assert.equal(second.view().projects[0]?.id, added.id);
  } finally {
    second.close();
  }
});

test("the first upgrade of a legacy database advances past an open browser revision", () => {
  const base = mkdtempSync(join(tmpdir(), "ezrabot-legacy-revision-"));
  const project = join(base, "home", "project");
  const dataDir = join(base, "service", "data");
  mkdirSync(project, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const options = {
    path: join(dataDir, "missions.sqlite"),
    minoRoot: join(base, "service"),
    dataDir,
    home: join(base, "home"),
    admission: admissionIn(dataDir),
  };
  const initial = openMissions(options);
  assert(
    initial.dispatch({
      type: "project.add",
      requestId: "legacy-project-0001",
      path: project,
    }).ok,
  );
  initial.close();
  const legacy = new DatabaseSync(options.path);
  legacy.prepare("DELETE FROM meta WHERE key = 'view_rev'").run();
  legacy.close();
  const browserRevision = 10;
  const upgraded = openMissions(options);
  try {
    assert(
      upgraded.view().rev > browserRevision,
      "the first upgraded snapshot must replace the old process snapshot without a reload",
    );
    assert.equal(upgraded.view().projects.length, 1);
    const before = upgraded.view().rev;
    assert(
      upgraded.dispatch({
        type: "project.update",
        requestId: "legacy-project-0002",
        projectId: upgraded.view().projects[0]!.id,
        checkCommand: "node --version",
      }).ok,
    );
    assert(upgraded.view().rev > before);
  } finally {
    upgraded.close();
  }
});
