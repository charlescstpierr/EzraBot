import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ExecInput, ExecOutcome } from '../src/agent-engine.js';
import { createAgentEngine } from '../src/agent-engine.js';
import { createAgentWorker } from '../src/agent-worker.js';
import { openMissions } from '../src/missions.js';
import { createPodmanSandbox, freezeFile, podmanArgs, type Podman, type PodmanResult, type SandboxRuntime, type SandboxStatus } from '../src/sandbox.js';
import { admissionIn } from './fixtures/admission.js';

const ok = (stdout = ''): PodmanResult => ({ exitCode: 0, stdout, stderr: '' });
const fail = (exitCode: number | null, stderr = ''): PodmanResult => ({ exitCode, stdout: '', stderr });

/** A Podman that keeps its containers in a set; `rm` ends the client that runs the removed container. */
function fakePodman(overrides: { info?: PodmanResult; image?: PodmanResult; run?: (args: string[]) => PodmanResult | null; rmWorks?: boolean; ps?: () => PodmanResult } = {}) {
  const calls: string[][] = [];
  const alive = new Map<string, (result: PodmanResult) => void>();
  const podman: Podman = async (args, options = {}) => {
    calls.push(args);
    const [verb] = args;
    if (verb === 'info') return overrides.info ?? ok('true\n');
    if (verb === 'image') return overrides.image ?? ok();
    if (verb === 'container') return fail(alive.has(args[2] ?? '') ? 0 : 1);
    if (verb === 'ps') return overrides.ps?.() ?? ok();
    if (verb === 'rm') {
      if (overrides.rmWorks === false) return fail(125, 'rm failed');
      for (const name of args.slice(4)) { alive.get(name)?.({ exitCode: 137, stdout: 'partial', stderr: '' }); alive.delete(name); }
      return ok();
    }
    if (verb === 'run') {
      const immediate = overrides.run?.(args);
      if (immediate) return immediate;
      const name = args[args.indexOf('--name') + 1] ?? '';
      return new Promise(resolve => {
        alive.set(name, resolve);
        options.kill?.addEventListener('abort', () => resolve(fail(null)), { once: true });
      });
    }
    throw new Error(`unexpected podman ${args.join(' ')}`);
  };
  return { podman, calls, alive, verbs: () => calls.map(call => call.slice(0, 2).join(' ')) };
}

const workspace = () => realpathSync(mkdtempSync(join(tmpdir(), 'mino-sbx-unit-')));
const input = (cwd: string, extra: Partial<ExecInput> = {}): ExecInput => ({ cwd, argv: ['git', 'status'], sandbox: 'read-only', signal: new AbortController().signal, ...extra });
const BASE = { name: 'mino-sbx-1', instanceId: 'inst', image: 'alpine:3', workspace: '/home/u/projet', argv: ['git', 'status'] } as const;

test('podmanArgs confines a read-only observation: no network, no pull, no capability, only the workspace, read-only', () => {
  assert.deepEqual(podmanArgs({ ...BASE, mode: 'read-only' }), [
    'run', '--rm', '--pull=never', '--name', 'mino-sbx-1', '--label', 'mino.sandbox=inst',
    '--network=none', '--read-only', '--read-only-tmpfs=false', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128', '--memory=512m', '--userns=keep-id',
    '-v', '/home/u/projet:/workspace:ro', '--workdir', '/workspace', '--', 'alpine:3', 'git', 'status',
  ]);
});

test('podmanArgs mounts the workspace writable for a check, and relabels it only on request', () => {
  const args = podmanArgs({ ...BASE, mode: 'workspace-write' });
  assert.equal(args[args.indexOf('-v') + 1], '/home/u/projet:/workspace:rw');
  const relabeled = podmanArgs({ ...BASE, mode: 'workspace-write', relabel: true });
  assert.equal(relabeled[relabeled.indexOf('-v') + 1], '/home/u/projet:/workspace:rw,Z');
  assert.equal(args.filter(arg => arg === '-v').length, 1, 'the workspace is the only mount');
});

test('podmanArgs passes only the explicit variables, each with its value, never a host lookup', () => {
  process.env.MINO_UNIT_HOST_SECRET = 'host-secret';
  try {
    const args = podmanArgs({ ...BASE, mode: 'read-only', env: { GIT_PAGER: 'cat', GIT_DIR: null, EMPTY: '' } });
    const pairs = args.flatMap((arg, i) => arg === '-e' ? [args[i + 1]] : []);
    assert.deepEqual(pairs, ['GIT_PAGER=cat', 'EMPTY='], 'a null value stays unset; every -e carries "=" so Podman never copies a host value');
    assert.ok(!args.some(arg => arg.includes('host-secret') || arg === '--env-host' || arg.startsWith('--env-file')));
    assert.ok(args.indexOf('--') < args.indexOf('alpine:3') && args.indexOf('-e') < args.indexOf('--'), 'options end before the image');
  } finally {
    delete process.env.MINO_UNIT_HOST_SECRET;
  }
});

test('the sandbox is unavailable, and refuses to run, without rootless Podman or without the image; it never pulls', async () => {
  const cases: [Parameters<typeof fakePodman>[0], RegExp][] = [
    [{ info: fail(null, 'spawn podman ENOENT') }, /introuvable/],
    [{ info: ok('false\n') }, /rootless/],
    [{ image: fail(1) }, /absente.*podman pull alpine:3/],
  ];
  for (const [override, reason] of cases) {
    const fake = fakePodman(override);
    const sandbox = createPodmanSandbox({ image: 'alpine:3', podman: fake.podman });
    const status = await sandbox.status();
    assert.equal(status.state, 'unavailable');
    assert.match(status.state === 'unavailable' ? status.reason : '', reason);
    const outcome = await sandbox.exec(input(workspace()));
    assert.equal(outcome.kind, 'refused');
    assert.ok(!fake.calls.some(call => call[0] === 'run' || call[0] === 'pull' || call.includes('--pull=always')), fake.verbs().join(', '));
  }
});

test('exec maps the container exit: its code and output, or a refusal when Podman itself failed (125)', async () => {
  const dir = workspace();
  const codes = [ok('clean\n'), { exitCode: 3, stdout: 'o', stderr: 'e' }, fail(125, 'Error: alpine:3: image not known')];
  const fake = fakePodman({ run: () => codes.shift() ?? null });
  const sandbox = createPodmanSandbox({ image: 'alpine:3', podman: fake.podman, instanceId: 'unit' });
  assert.deepEqual(await sandbox.exec(input(dir)), { kind: 'exited', exitCode: 0, stdout: 'clean\n', stderr: '' });
  assert.deepEqual(await sandbox.exec(input(dir, { sandbox: 'workspace-write', argv: ['npm', 'test'] })), { kind: 'exited', exitCode: 3, stdout: 'o', stderr: 'e' });
  const refused = await sandbox.exec(input(dir));
  assert.equal(refused.kind, 'refused');
  assert.match(refused.kind === 'refused' ? refused.message : '', /image not known/);
  const runs = fake.calls.filter(call => call[0] === 'run');
  assert.equal(runs[0]?.[runs[0].indexOf('-v') + 1], `${dir}:/workspace:ro`);
  assert.equal(runs[1]?.[runs[1].indexOf('-v') + 1], `${dir}:/workspace:rw`);
  assert.ok(runs.every(run => run.includes('mino.sandbox=unit') && /^mino-sbx-[0-9a-f-]{36}$/.test(run[run.indexOf('--name') + 1] ?? '')));
  assert.equal(fake.calls.filter(call => call[0] === 'info').length, 1, 'a ready status is checked once');
});

test('a stop is cancelled only after rm -f -t 0 and Podman confirming the container no longer exists', async () => {
  const fake = fakePodman();
  const sandbox = createPodmanSandbox({ image: 'alpine:3', podman: fake.podman, stopGraceMs: 50 });
  const stop = new AbortController();
  const pending = sandbox.exec(input(workspace(), { signal: stop.signal }));
  while (fake.alive.size === 0) await new Promise(resolve => setTimeout(resolve, 5));
  const [name] = [...fake.alive.keys()];
  stop.abort();
  assert.deepEqual(await pending, { kind: 'cancelled' });
  assert.ok(fake.calls.some(call => call.join(' ') === `rm -f -t 0 ${name}`));
  assert.ok(fake.calls.some(call => call.join(' ') === `container exists ${name}`));
});

test('a stop whose removal Podman does not confirm is unknown, never cancelled', async () => {
  const fake = fakePodman({ rmWorks: false });
  const sandbox = createPodmanSandbox({ image: 'alpine:3', podman: fake.podman, stopGraceMs: 20 });
  const stop = new AbortController();
  const pending = sandbox.exec(input(workspace(), { signal: stop.signal }));
  while (fake.alive.size === 0) await new Promise(resolve => setTimeout(resolve, 5));
  stop.abort();
  const outcome = await pending;
  assert.equal(outcome.kind, 'unknown');
  assert.match(outcome.kind === 'unknown' ? outcome.message : '', /n’a pas confirmé la suppression du conteneur mino-sbx-/);
});

test('a command past its time limit exits 124 once its container is removed', async () => {
  const fake = fakePodman();
  const sandbox = createPodmanSandbox({ image: 'alpine:3', podman: fake.podman, stopGraceMs: 50 });
  const outcome = await sandbox.exec(input(workspace(), { timeoutMs: 30 }));
  assert.equal(outcome.kind, 'exited');
  assert.equal(outcome.kind === 'exited' ? outcome.exitCode : null, 124);
  assert.match(outcome.kind === 'exited' ? outcome.stderr : '', /dépassé 30 ms/);
  assert.equal(fake.alive.size, 0);
});

test('an aborted signal or a missing folder never starts a container', async () => {
  const fake = fakePodman();
  const sandbox = createPodmanSandbox({ image: 'alpine:3', podman: fake.podman });
  const stopped = new AbortController();
  stopped.abort();
  assert.deepEqual(await sandbox.exec(input(workspace(), { signal: stopped.signal })), { kind: 'cancelled' });
  assert.equal((await sandbox.exec(input(join(workspace(), 'absent')))).kind, 'refused');
  const odd = join(workspace(), 'a:b');
  mkdirSync(odd);
  assert.equal((await sandbox.exec(input(odd))).kind, 'refused', 'a colon would split the -v mount');
  assert.ok(!fake.calls.some(call => call[0] === 'run'));
});

test('sweep removes every container of its label and is dead only when none is listed after', async () => {
  const listings = [ok('aaa\nbbb\n'), ok('')];
  const fake = fakePodman({ ps: () => listings.shift() ?? ok('') });
  const sandbox = createPodmanSandbox({ image: 'alpine:3', podman: fake.podman, instanceId: 'inst-1' });
  assert.equal(await sandbox.sweep(), 'dead');
  assert.deepEqual(fake.calls, [
    ['ps', '-a', '-q', '--filter', 'label=mino.sandbox=inst-1'],
    ['rm', '-f', '-t', '0', 'aaa', 'bbb'],
    ['ps', '-a', '-q', '--filter', 'label=mino.sandbox=inst-1'],
  ]);
  assert.equal(await createPodmanSandbox({ image: 'alpine:3', podman: fakePodman({ ps: () => ok('ccc\n') }).podman }).sweep(), 'unknown', 'one left');
  assert.equal(await createPodmanSandbox({ image: 'alpine:3', podman: fakePodman({ ps: () => fail(125) }).podman }).sweep(), 'unknown', 'no listing');
  assert.throws(() => createPodmanSandbox({ image: 'alpine:3', instanceId: 'a,b' }), /identifiant/);
});

test('the freeze state is read in the container sub-cgroup the process sits in, not the outer libpod scope', async () => {
  const scope = '/user.slice/user-1000.slice/user@1000.service/user.slice/libpod-2d20e9cb.scope';
  assert.equal(freezeFile(`0::${scope}/container\n`), `/sys/fs/cgroup${scope}/container/cgroup.freeze`);
  assert.equal(freezeFile('12:pids:/x\n'), null, 'cgroup v1 only');
  assert.equal(freezeFile(''), null);

  const root = mkdtempSync(join(tmpdir(), 'mino-sbx-cgroup-'));
  mkdirSync(join(root, 'proc', '4242'), { recursive: true });
  writeFileSync(join(root, 'proc', '4242', 'cgroup'), `0::${scope}/container\n`);
  mkdirSync(join(root, 'cg', scope, 'container'), { recursive: true });
  writeFileSync(join(root, 'cg', scope, 'cgroup.freeze'), '0\n');
  const inner = join(root, 'cg', scope, 'container', 'cgroup.freeze');
  let pid = ok('4242\n');
  const podman: Podman = async args => args[0] === 'inspect' ? pid : ok();
  const sandbox = createPodmanSandbox({ image: 'alpine:3', podman, procRoot: join(root, 'proc'), cgroupRoot: join(root, 'cg') });
  writeFileSync(inner, '1\n');
  assert.equal(await sandbox.freezeState?.('mino-sbx-x'), 'frozen', 'the outer scope says 0; the container cgroup says 1');
  writeFileSync(inner, '0\n');
  assert.equal(await sandbox.freezeState?.('mino-sbx-x'), 'thawed');
  pid = ok('0\n');
  assert.equal(await sandbox.freezeState?.('mino-sbx-x'), 'unknown', 'a stopped container has no process');
});

function missionBox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mino-sbx-worker-')));
  const home = join(base, 'home');
  const project = join(home, 'projets', 'site');
  const dataDir = join(base, 'mino', 'data');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  writeFileSync(join(project, 'README.md'), 'site\n');
  execFileSync('git', ['add', '.'], { cwd: project });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: project });
  return { home, project, dataDir, minoRoot: join(base, 'mino') };
}

function fakeSandbox(status: SandboxStatus) {
  const execs: ExecInput[] = [];
  let sweeps = 0;
  const sandbox: SandboxRuntime = {
    status: async () => status,
    exec: async (run): Promise<ExecOutcome> => { execs.push(run); return { kind: 'exited', exitCode: 0, stdout: '', stderr: '' }; },
    sweep: async () => { sweeps += 1; return 'dead'; },
    close: async () => {},
  };
  return { sandbox, execs, sweeps: () => sweeps };
}

/** One mission with a check, run by the real worker over the fake App Server; the probe lists what reached Codex. */
async function runMission(sandbox: SandboxRuntime | null) {
  const box = missionBox();
  const probe = join(box.dataDir, 'rpc.log');
  process.env.MINO_TEST_RPC_PROBE = probe;
  const fixture = fileURLToPath(new URL('./fixtures/fake-agent-server.js', import.meta.url));
  const missions = openMissions({ path: join(box.dataDir, 'missions.sqlite'), minoRoot: box.minoRoot, dataDir: box.dataDir, home: box.home, admission: admissionIn(box.dataDir) });
  const engine = createAgentEngine({ command: process.execPath, args: [fixture, 'edit'], tmpDir: join(box.dataDir, 'agent-tmp'), clientVersion: 'test', interruptGraceMs: 300 });
  const logs: Record<string, unknown>[] = [];
  const worker = createAgentWorker({ missions, engine, sandbox, log: entry => logs.push(entry) });
  try {
    const project = missions.dispatch({ type: 'project.add', requestId: 'req-sbx-project-1', path: box.project, checkCommand: 'true' });
    assert.ok(project.ok, JSON.stringify(project));
    const mission = missions.dispatch({ type: 'mission.create', requestId: 'req-sbx-mission-1', projectId: project.ok ? project.id : '', goal: 'Ajoute une page contact.', model: null, effort: null });
    assert.ok(mission.ok, JSON.stringify(mission));
    worker.kick();
    for (let i = 0; i < 600; i += 1) {
      const attempt = missions.detail(mission.ok ? mission.id : '')?.attempts.at(-1);
      if (attempt && !['queued', 'running', 'verifying', 'stopping'].includes(attempt.state)) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await worker.idle();
    const attempt = missions.detail(mission.ok ? mission.id : '')?.attempts.at(-1);
    await worker.close();
    return { attempt, logs, codexExecs: existsSync(probe) ? readFileSync(probe, 'utf8').split('\n').filter(line => line === 'command/exec').length : 0 };
  } finally {
    await engine.close();
    missions.close();
    delete process.env.MINO_TEST_RPC_PROBE;
  }
}

test('with a ready sandbox, the worker runs the observation read-only and the check writable in Podman, never in Codex, and says so', async () => {
  const fake = fakeSandbox({ state: 'ready', image: 'alpine:3' });
  const { attempt, logs, codexExecs } = await runMission(fake.sandbox);
  assert.equal(attempt?.state, 'completed');
  assert.equal(codexExecs, 0, 'no command reached the Codex sandbox');
  const check = fake.execs.filter(run => run.argv[0] === 'true');
  assert.equal(check.length, 1);
  assert.equal(check[0]?.sandbox, 'workspace-write');
  const observations = fake.execs.filter(run => run.argv[0] === 'git');
  assert.ok(observations.length >= 3 && observations.every(run => run.sandbox === 'read-only'));
  assert.deepEqual(logs.filter(entry => entry.event === 'agents.exec_runner'), [{ event: 'agents.exec_runner', runner: 'podman', image: 'alpine:3', sweep: 'dead' }]);
  assert.equal(fake.sweeps(), 2, 'swept when chosen and when the worker closes');
});

test('without Podman the worker falls back to the Codex sandbox and logs why, once', async () => {
  const fake = fakeSandbox({ state: 'unavailable', reason: 'L’image alpine:3 est absente.' });
  const { attempt, logs, codexExecs } = await runMission(fake.sandbox);
  assert.equal(attempt?.state, 'completed');
  assert.equal(fake.execs.length, 0);
  assert.ok(codexExecs >= 4, `observations and check ran in Codex: ${codexExecs}`);
  assert.deepEqual(logs.filter(entry => entry.event === 'agents.exec_runner'), [{ event: 'agents.exec_runner', runner: 'codex-fallback', reason: 'L’image alpine:3 est absente.' }]);
  assert.equal(fake.sweeps(), 0);

  const unset = await runMission(null);
  assert.deepEqual(unset.logs.filter(entry => entry.event === 'agents.exec_runner'), [{ event: 'agents.exec_runner', runner: 'codex-fallback', reason: 'MINO_SANDBOX_IMAGE n’est pas défini.' }]);
});
