import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { execFileSync, type ChildProcessByStdio } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ExecInput, ExecOutcome } from '../src/agent-engine.js';
import { createAgentEngine } from '../src/agent-engine.js';
import { createAgentWorker } from '../src/agent-worker.js';
import { openMissions } from '../src/missions.js';
import { createPodmanSandbox, freezeFile, podmanClient, podmanArgs, sandboxInstanceId, type Podman, type PodmanResult, type SandboxRuntime, type SandboxStatus } from '../src/sandbox.js';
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
    '--http-proxy=false', '--image-volume=ignore',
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
    const sandbox = createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman: fake.podman });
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
  const sandbox = createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman: fake.podman, stopGraceMs: 50 });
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
  const sandbox = createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman: fake.podman, stopGraceMs: 20 });
  const stop = new AbortController();
  const pending = sandbox.exec(input(workspace(), { signal: stop.signal }));
  while (fake.alive.size === 0) await new Promise(resolve => setTimeout(resolve, 5));
  stop.abort();
  const outcome = await pending;
  assert.equal(outcome.kind, 'unknown');
  assert.match(outcome.kind === 'unknown' ? outcome.message : '', /n’a pas confirmé la suppression du conteneur mino-sbx-/);
});

test('a stop is unknown, never cancelled, while the Podman client that starts the container survives SIGKILL', async () => {
  const calls: string[][] = [];
  const stubborn: Podman = async (args, options = {}) => {
    calls.push(args);
    if (args[0] === 'info') return ok('true\n');
    if (args[0] === 'container') return fail(1);
    if (args[0] !== 'run') return ok();
    options.kill?.addEventListener('abort', () => calls.push(['killed']), { once: true });
    return new Promise<PodmanResult>(() => {});
  };
  const sandbox = createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman: stubborn, stopGraceMs: 20 });
  const stop = new AbortController();
  const pending = sandbox.exec(input(workspace(), { signal: stop.signal }));
  while (!calls.some(call => call[0] === 'run')) await new Promise(resolve => setTimeout(resolve, 5));
  stop.abort();
  const outcome = await pending;
  assert.equal(outcome.kind, 'unknown', JSON.stringify(outcome));
  assert.match(outcome.kind === 'unknown' ? outcome.message : '', /client Podman/);
  assert.ok(calls.some(call => call[0] === 'killed'), 'the client was sent SIGKILL');
});

/** A child process stand-in: a `hanging` verb stays alive and its SIGKILL fails with EPERM; every other verb closes with its code. */
function fakeClient(args: string[], kills: string[], hanging: readonly string[] = ['run']): ChildProcessByStdio<null, Readable, Readable> {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 4242 as number | undefined, kill: (signal: string) => {
    kills.push(signal);
    queueMicrotask(() => child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' })));
    return false;
  } });
  const [verb] = args;
  if (verb === 'missing') { child.pid = undefined; queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn podman ENOENT'), { code: 'ENOENT' }))); }
  else if (!hanging.includes(verb ?? '')) {
    queueMicrotask(() => {
      if (verb === 'info') child.stdout.emit('data', Buffer.from('true\n'));
      child.emit('close', verb === 'container' ? 1 : 0);
    });
  }
  return child as unknown as ChildProcessByStdio<null, Readable, Readable>;
}

test('a stop is unknown, never cancelled, when SIGKILL of the Podman client fails (EPERM) and the client never closes', async () => {
  const kills: string[] = [];
  const runs: string[][] = [];
  const podman = podmanClient(args => { if (args[0] === 'run') runs.push(args); return fakeClient(args, kills); });
  const sandbox = createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman, stopGraceMs: 20 });
  const stop = new AbortController();
  const pending = sandbox.exec(input(workspace(), { signal: stop.signal }));
  while (runs.length === 0) await Promise.race([pending, new Promise(resolve => setTimeout(resolve, 5))]).then(done => assert.equal(done, undefined, `exec ended before run: ${JSON.stringify(done)}`));
  stop.abort();
  const outcome = await pending;
  assert.equal(outcome.kind, 'unknown', JSON.stringify(outcome));
  assert.deepEqual(kills, ['SIGKILL']);
  const spawnFailure = await podman(['missing']);
  assert.equal(spawnFailure.exitCode, null, 'a client that never started still settles');
  assert.match(spawnFailure.stderr, /ENOENT/);
});

test('a helper command past its time limit settles even when SIGKILL fails (EPERM) and the client never closes', async () => {
  const kills: string[] = [];
  const podman = podmanClient(args => fakeClient(args, kills, ['info']), 20);
  const sandbox = createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman, adminTimeoutMs: 50 });
  const started = Date.now();
  const status = await Promise.race([sandbox.status(), new Promise(resolve => setTimeout(() => resolve('hung'), 2_000))]);
  assert.deepEqual(status, { state: 'unavailable', reason: 'Podman est introuvable ou ne répond pas.' });
  assert.ok(Date.now() - started < 1_000, `status took ${Date.now() - started} ms`);
  assert.deepEqual(kills, ['SIGKILL']);
  assert.equal(await sandbox.sweep(), 'unknown');
});

test('a command past its time limit exits 124 once its container is removed', async () => {
  const fake = fakePodman();
  const sandbox = createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman: fake.podman, stopGraceMs: 50 });
  const outcome = await sandbox.exec(input(workspace(), { timeoutMs: 30 }));
  assert.equal(outcome.kind, 'exited');
  assert.equal(outcome.kind === 'exited' ? outcome.exitCode : null, 124);
  assert.match(outcome.kind === 'exited' ? outcome.stderr : '', /dépassé 30 ms/);
  assert.equal(fake.alive.size, 0);
});

test('an aborted signal or a missing folder never starts a container', async () => {
  const fake = fakePodman();
  const sandbox = createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman: fake.podman });
  const stopped = new AbortController();
  stopped.abort();
  assert.deepEqual(await sandbox.exec(input(workspace(), { signal: stopped.signal })), { kind: 'cancelled', beforeStart: true });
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
    ['info', '--format', '{{.Host.Security.Rootless}}'],
    ['ps', '-a', '-q', '--filter', 'label=mino.sandbox=inst-1'],
    ['rm', '-f', '-t', '0', 'aaa', 'bbb'],
    ['ps', '-a', '-q', '--filter', 'label=mino.sandbox=inst-1'],
  ]);
  assert.equal(await createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman: fakePodman({ ps: () => ok('ccc\n') }).podman }).sweep(), 'unknown', 'one left');
  assert.equal(await createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman: fakePodman({ ps: () => fail(125) }).podman }).sweep(), 'unknown', 'no listing');
  assert.throws(() => createPodmanSandbox({ image: 'alpine:3', instanceId: 'a,b' }), /identifiant/);
  const rootful = fakePodman({ info: ok('false\n') });
  assert.equal(await createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman: rootful.podman }).sweep(), 'unknown');
  assert.deepEqual(rootful.verbs(), ['info --format'], 'no sweep outside rootless Podman');
  const imageless = fakePodman({ image: fail(1) });
  assert.equal(await createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman: imageless.podman }).sweep(), 'dead', 'a missing image does not stop the sweep');
});

/** One Podman host shared by several installations: `ps` filters on the label, `rm` removes and ends the client. */
function sharedHost() {
  const containers = new Map<string, { label: string; end: (result: PodmanResult) => void }>();
  const podman: Podman = async (args, options = {}) => {
    const [verb] = args;
    if (verb === 'info') return ok('true\n');
    if (verb === 'image') return ok();
    if (verb === 'container') return fail(containers.has(args[2] ?? '') ? 0 : 1);
    if (verb === 'ps') {
      const label = args[args.indexOf('--filter') + 1]?.replace('label=mino.sandbox=', '');
      return ok([...containers].filter(([, c]) => c.label === label).map(([name]) => `${name}\n`).join(''));
    }
    if (verb === 'rm') {
      for (const name of args.slice(4)) { containers.get(name)?.end({ exitCode: 137, stdout: '', stderr: '' }); containers.delete(name); }
      return ok();
    }
    if (verb === 'run') {
      const name = args[args.indexOf('--name') + 1] ?? '';
      const label = args[args.indexOf('--label') + 1]?.replace('mino.sandbox=', '') ?? '';
      return new Promise(resolve => {
        containers.set(name, { label, end: resolve });
        options.kill?.addEventListener('abort', () => resolve(fail(null)), { once: true });
      });
    }
    throw new Error(`unexpected podman ${args.join(' ')}`);
  };
  return { podman, containers };
}

test('two installations on one host never sweep each other; a restart of the same installation sweeps its own orphans', async () => {
  const [dataA, dataB] = [workspace(), workspace()];
  assert.equal(sandboxInstanceId(dataA), sandboxInstanceId(dataA), 'stable across restarts');
  assert.notEqual(sandboxInstanceId(dataA), sandboxInstanceId(dataB));
  assert.match(sandboxInstanceId(dataA), /^mino-[0-9a-f]{16}$/);

  const host = sharedHost();
  const a = createPodmanSandbox({ image: 'alpine:3', instanceId: sandboxInstanceId(dataA), podman: host.podman });
  const b = createPodmanSandbox({ image: 'alpine:3', instanceId: sandboxInstanceId(dataB), podman: host.podman });
  const runningB = b.exec(input(workspace()));
  const runningA = a.exec(input(workspace()));
  while (host.containers.size < 2) await new Promise(resolve => setTimeout(resolve, 5));
  const [nameB] = [...host.containers].find(([, c]) => c.label === sandboxInstanceId(dataB)) ?? [];

  const restartedA = createPodmanSandbox({ image: 'alpine:3', instanceId: sandboxInstanceId(dataA), podman: host.podman });
  assert.equal(await restartedA.sweep(), 'dead');
  assert.deepEqual(await runningA, { kind: 'exited', exitCode: 137, stdout: '', stderr: '' }, 'the orphan of A is removed');
  assert.deepEqual([...host.containers.keys()], [nameB], 'the container of B is untouched');
  await b.sweep();
  await runningB;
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
  let pid = ok('4242 unit\n');
  const inspects: string[][] = [];
  const podman: Podman = async args => { if (args[0] !== 'inspect') return ok(); inspects.push(args); return pid; };
  const sandbox = createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman, procRoot: join(root, 'proc'), cgroupRoot: join(root, 'cg') });
  writeFileSync(inner, '1\n');
  assert.equal(await sandbox.freezeState?.('mino-sbx-x'), 'frozen', 'the outer scope says 0; the container cgroup says 1');
  writeFileSync(inner, '0\n');
  assert.equal(await sandbox.freezeState?.('mino-sbx-x'), 'thawed');
  assert.ok(inspects.every(args => args.join(' ').includes('index .Config.Labels "mino.sandbox"')), 'the label is read with the pid');
  pid = ok('4242 other-install\n');
  assert.equal(await sandbox.freezeState?.('mino-sbx-x'), 'unknown', 'a container of another installation is not read');
  pid = ok('4242 \n');
  assert.equal(await sandbox.freezeState?.('mino-sbx-x'), 'unknown', 'an unlabeled container is not read');
  pid = ok('0 unit\n');
  assert.equal(await sandbox.freezeState?.('mino-sbx-x'), 'unknown', 'a stopped container has no process');

  assert.equal(freezeFile('0::/../../../etc\n', '/sys/fs/cgroup'), null, 'a path out of the cgroup root is refused');
  writeFileSync(join(root, 'proc', '4242', 'cgroup'), '0::/../outside\n');
  mkdirSync(join(root, 'outside'));
  writeFileSync(join(root, 'outside', 'cgroup.freeze'), '1\n');
  pid = ok('4242 unit\n');
  assert.equal(await sandbox.freezeState?.('mino-sbx-x'), 'unknown', 'no file outside the cgroup root is read');
});

/** `linked`: the project is a linked git worktree, whose `.git` is a file pointing outside the folder. */
function missionBox(linked = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mino-sbx-worker-')));
  const home = join(base, 'home');
  const main = join(home, 'projets', 'site');
  const dataDir = join(base, 'mino', 'data');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(main, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: main });
  writeFileSync(join(main, 'README.md'), 'site\n');
  execFileSync('git', ['add', '.'], { cwd: main });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: main });
  const project = linked ? join(home, 'projets', 'site-travail') : main;
  if (linked) execFileSync('git', ['worktree', 'add', '-q', project], { cwd: main });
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
async function runMission(sandbox: SandboxRuntime | null, linked = false) {
  const box = missionBox(linked);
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
  assert.deepEqual(logs.filter(entry => entry.event === 'agents.exec_runner'), [{ event: 'agents.exec_runner', runner: 'podman', image: 'alpine:3' }]);
  assert.equal(fake.sweeps(), 2, 'swept at startup and when the worker closes');
});

test('without Podman the worker falls back to the Codex sandbox and logs why, once', async () => {
  const fake = fakeSandbox({ state: 'unavailable', reason: 'L’image alpine:3 est absente.' });
  const { attempt, logs, codexExecs } = await runMission(fake.sandbox);
  assert.equal(attempt?.state, 'completed');
  assert.equal(fake.execs.length, 0);
  assert.ok(codexExecs >= 4, `observations and check ran in Codex: ${codexExecs}`);
  assert.deepEqual(logs.filter(entry => entry.event === 'agents.exec_runner'), [{ event: 'agents.exec_runner', runner: 'codex-fallback', reason: 'L’image alpine:3 est absente.' }]);
  assert.equal(fake.sweeps(), 2, 'a missing image still sweeps the orphans, at startup and at close');

  const unset = await runMission(null);
  assert.deepEqual(unset.logs.filter(entry => entry.event === 'agents.exec_runner'), [{ event: 'agents.exec_runner', runner: 'codex-fallback', reason: 'MINO_SANDBOX_IMAGE n’est pas défini.' }]);
});

test('the worker sweeps at startup and at close even when no mission ever runs', async () => {
  for (const status of [{ state: 'ready', image: 'alpine:3' }, { state: 'unavailable', reason: 'L’image alpine:3 est absente.' }] as const) {
    const box = missionBox();
    const missions = openMissions({ path: join(box.dataDir, 'missions.sqlite'), minoRoot: box.minoRoot, dataDir: box.dataDir, home: box.home, admission: admissionIn(box.dataDir) });
    const engine = createAgentEngine({ command: process.execPath, args: [fileURLToPath(new URL('./fixtures/fake-agent-server.js', import.meta.url)), 'edit'], tmpDir: join(box.dataDir, 'agent-tmp'), clientVersion: 'test' });
    const fake = fakeSandbox(status);
    const logs: Record<string, unknown>[] = [];
    try {
      const worker = createAgentWorker({ missions, engine, sandbox: fake.sandbox, log: entry => logs.push(entry) });
      worker.kick();
      await worker.idle();
      await worker.close();
      assert.equal(fake.sweeps(), 2, status.state);
      assert.equal(fake.execs.length, 0);
      assert.deepEqual(logs.map(entry => entry.event), ['agents.sandbox_swept', 'agents.sandbox_closed']);
    } finally {
      await engine.close();
      missions.close();
    }
  }
});

test('in a linked git worktree the observation runs in Codex, says why, and sees the change; the check stays in Podman', async () => {
  const fake = fakeSandbox({ state: 'ready', image: 'alpine:3' });
  const { attempt, logs, codexExecs } = await runMission(fake.sandbox, true);
  assert.equal(attempt?.state, 'completed');
  assert.deepEqual(fake.execs.map(run => run.argv[0]), ['true'], 'only the check reached Podman');
  assert.ok(codexExecs >= 3, `the git observations ran in Codex: ${codexExecs}`);
  assert.equal(attempt?.observed?.error, null);
  assert.ok(attempt?.observed?.status.includes('?? result.txt'), JSON.stringify(attempt?.observed));
  const linked = logs.filter(entry => entry.event === 'agents.exec_runner' && entry.reason === 'linked-git-worktree');
  assert.equal(linked.length, 1, 'said once');
  assert.equal(linked[0]?.runner, 'codex-fallback');
});

test('cancelling a command during the Podman readiness check starts no container', async () => {
  const fake = fakePodman();
  const sandbox = createPodmanSandbox({ image: 'alpine:3', instanceId: 'unit', podman: fake.podman });
  const stop = new AbortController();
  const result = sandbox.exec(input(workspace(), { signal: stop.signal }));
  stop.abort();
  assert.equal((await result).kind, 'cancelled');
  assert.equal(fake.calls.some(call => call[0] === 'run'), false);
});

test('an already cancelled command does not open an executor connection', async () => {
  const dir = workspace();
  const probe = join(dir, 'rpc.log');
  const fixture = fileURLToPath(new URL('./fixtures/fake-agent-server.js', import.meta.url));
  process.env.MINO_TEST_RPC_PROBE = probe;
  const engine = createAgentEngine({ command: process.execPath, args: [fixture, 'edit'], tmpDir: join(dir, 'tmp'), clientVersion: 'test' });
  try {
    const result = await engine.exec(input(dir, { signal: AbortSignal.abort() }));
    assert.equal(existsSync(probe), false);
    assert.deepEqual(result, { kind: 'cancelled', beforeStart: true });
  } finally {
    await engine.close();
    delete process.env.MINO_TEST_RPC_PROBE;
  }
});
