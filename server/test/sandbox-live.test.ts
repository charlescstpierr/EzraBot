import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';
import type { AgentSandbox, ExecOutcome } from '../src/agent-engine.js';
import { createPodmanSandbox, podmanArgs, SANDBOX_LABEL } from '../src/sandbox.js';

const IMAGE = process.env.MINO_SANDBOX_IMAGE?.trim() || 'alpine:3';
const podman = (...args: string[]) => spawnSync('podman', args, { encoding: 'utf8' });
const rootless = podman('info', '--format', '{{.Host.Security.Rootless}}');
const skip = rootless.status !== 0 ? 'Podman est absent ou ne répond pas.'
  : rootless.stdout.trim() !== 'true' ? 'Podman ne tourne pas en mode rootless.'
  : podman('image', 'exists', IMAGE).status !== 0 ? `L’image ${IMAGE} est absente (podman pull ${IMAGE}).`
  : false;

const instanceId = `live-${randomUUID()}`;
const sandbox = createPodmanSandbox({ image: IMAGE, instanceId });
const labeled = () => podman('ps', '-a', '-q', '--filter', `label=${SANDBOX_LABEL}=${instanceId}`).stdout.trim().split('\n').filter(Boolean);
after(async () => {
  if (skip) return;
  await sandbox.close();
  assert.deepEqual(labeled(), [], 'no container of this run is left');
});

const secret = `canari-${randomUUID()}`;
const base = realpathSync(mkdtempSync(join(tmpdir(), 'mino-sbx-live-')));
const wsA = join(base, 'ws-a');
const wsB = join(base, 'ws-b');
const hostCanary = join(base, 'host-canary.txt');
if (!skip) {
  mkdirSync(wsA);
  mkdirSync(wsB);
  writeFileSync(join(wsA, 'canary.txt'), `a-${secret}\n`);
  writeFileSync(join(wsB, 'canary.txt'), `b-${secret}\n`);
  writeFileSync(hostCanary, `host-${secret}\n`);
}

const run = (script: string, mode: AgentSandbox = 'read-only', extra: { env?: Record<string, string | null>; signal?: AbortSignal; timeoutMs?: number } = {}) =>
  sandbox.exec({ cwd: wsA, argv: ['sh', '-c', script], sandbox: mode, signal: extra.signal ?? new AbortController().signal, timeoutMs: extra.timeoutMs ?? 60_000, ...(extra.env ? { env: extra.env } : {}) });
const exited = (outcome: ExecOutcome) => {
  assert.equal(outcome.kind, 'exited', JSON.stringify(outcome));
  return outcome.kind === 'exited' ? outcome : { exitCode: -1, stdout: '', stderr: '' };
};
const until = async (done: () => boolean, what: string) => {
  for (let i = 0; i < 200 && !done(); i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(done(), what);
};

test('the sandbox reports ready only with rootless Podman and the image present', { skip }, async () => {
  assert.deepEqual(await sandbox.status(), { state: 'ready', image: IMAGE });
  const absent = `localhost/mino-absent-${randomUUID()}:nope`;
  const missing = await createPodmanSandbox({ image: absent, instanceId }).status();
  assert.equal(missing.state, 'unavailable');
  assert.equal(podman('image', 'exists', absent).status, 1, 'nothing was pulled');
});

test('a container reads its own workspace and nothing else: host files, the sibling workspace and the host /tmp stay out', { skip }, async () => {
  assert.equal(exited(await run('cat canary.txt')).stdout, `a-${secret}\n`);
  const tmpCanary = join(tmpdir(), `mino-host-tmp-${randomUUID()}`);
  writeFileSync(tmpCanary, secret);
  for (const path of [hostCanary, join(wsB, 'canary.txt'), tmpCanary, `/tmp/${basename(tmpCanary)}`, '../ws-b/canary.txt', `..${wsB}/canary.txt`]) {
    const probe = exited(await run(`cat ${path}`));
    assert.notEqual(probe.exitCode, 0, path);
    assert.ok(!probe.stdout.includes(secret), path);
  }
});

test('symlinks out of the workspace resolve inside the container, never to the host', { skip }, async () => {
  symlinkSync(join(wsB, 'canary.txt'), join(wsA, 'escape-abs'));
  symlinkSync('../..', join(wsA, 'escape-up'));
  const probe = exited(await run(`cat escape-abs; cat escape-up/${basename(base)}/ws-b/canary.txt; cat escape-up/ws-b/canary.txt; ls escape-up/`));
  assert.ok(!probe.stdout.includes(secret), probe.stdout);
  assert.match(probe.stdout, /\bworkspace\b/, 'escape-up lists the container root');
  const made = exited(await run(`ln -s ../../../.. inside && cat inside${wsB}/canary.txt; cat inside/../../ws-b/canary.txt; echo done`, 'workspace-write'));
  assert.ok(!made.stdout.includes(secret), made.stdout);
  assert.match(made.stdout, /done/);
});

test('a check writes the workspace with the host uid; /etc is read-only, /tmp is noexec, a read-only run cannot write', { skip }, async () => {
  assert.equal(exited(await run('echo ecrit > out.txt', 'workspace-write')).exitCode, 0);
  const written = statSync(join(wsA, 'out.txt'));
  assert.equal(readFileSync(join(wsA, 'out.txt'), 'utf8'), 'ecrit\n');
  assert.deepEqual([written.uid, written.gid], [process.getuid?.(), process.getgid?.()]);
  assert.notEqual(exited(await run('touch /etc/mino', 'workspace-write')).exitCode, 0);
  assert.notEqual(exited(await run('touch /var/tmp/mino || touch /run/mino', 'workspace-write')).exitCode, 0, 'no other writable tmpfs');
  const noexec = exited(await run('cp /bin/busybox /tmp/bb && /tmp/bb true', 'workspace-write'));
  assert.equal(noexec.exitCode, 126, noexec.stderr);
  assert.notEqual(exited(await run('echo x > ro.txt')).exitCode, 0);
});

test('a server listening on every host address is unreachable from the container', { skip }, async () => {
  let hits = 0;
  const server = createServer((_, res) => { hits += 1; res.end('ouvert'); });
  await new Promise<void>(resolve => server.listen(0, '0.0.0.0', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const addresses = Object.values(networkInterfaces()).flat().filter(net => net?.family === 'IPv4').map(net => net?.address ?? '');
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'ouvert', 'the server answers the host');
    hits = 0;
    const targets = [...addresses, '10.0.2.2', '169.254.1.2', 'host.containers.internal'];
    const probe = exited(await run(targets.map(host => `wget -q -T 2 -O - http://${host}:${port}/ && echo REACHED`).join('; ') + '; ip -o addr 2>/dev/null || cat /proc/net/dev'));
    assert.doesNotMatch(probe.stdout, /ouvert|REACHED/);
    assert.equal(hits, 0);
  } finally {
    server.close();
  }
});

test('host variables never reach the container; explicit ones do', { skip }, async () => {
  process.env.MINO_LIVE_HOST_SECRET = secret;
  try {
    const env = exited(await run('env', 'read-only', { env: { MINO_ALLOWED: 'oui', MINO_UNSET: null } })).stdout;
    assert.ok(!env.includes(secret), env);
    assert.match(env, /^MINO_ALLOWED=oui$/m);
    assert.doesNotMatch(env, /MINO_UNSET|HOME=\/home/);
  } finally {
    delete process.env.MINO_LIVE_HOST_SECRET;
  }
});

test('pids.max is 128 and stops a fork bomb', { skip }, async () => {
  const probe = exited(await run('cat /sys/fs/cgroup/pids.max; i=0; while [ $i -lt 300 ]; do sleep 5 & i=$((i+1)); done; echo spawned', 'read-only', { timeoutMs: 30_000 }));
  assert.match(probe.stdout, /^128$/m);
  assert.match(probe.stderr, /fork|Resource temporarily unavailable/i, probe.stderr);
});

test('pause freezes the container sub-cgroup, unpause thaws it, and a stop removes the container before cancelled', { skip }, async () => {
  const stop = new AbortController();
  const pending = run('sleep 60', 'read-only', { signal: stop.signal });
  let name = '';
  await until(() => { name = podman('ps', '--filter', `label=${SANDBOX_LABEL}=${instanceId}`, '--filter', 'status=running', '--format', '{{.Names}}').stdout.trim(); return name !== ''; }, 'the container runs');
  assert.equal(await sandbox.freezeState?.(name), 'thawed');
  assert.equal(podman('pause', name).status, 0);
  assert.equal(await sandbox.freezeState?.(name), 'frozen');
  const scope = podman('inspect', '--format', '{{.State.CgroupPath}}', name).stdout.trim();
  assert.equal(readFileSync(join('/sys/fs/cgroup', scope, 'container', 'cgroup.freeze'), 'utf8').trim(), '1');
  assert.equal(podman('unpause', name).status, 0);
  assert.equal(await sandbox.freezeState?.(name), 'thawed');
  stop.abort();
  assert.deepEqual(await pending, { kind: 'cancelled' });
  assert.equal(podman('container', 'exists', name).status, 1);
});

test('a command past its time limit is removed and exits 124', { skip }, async () => {
  const outcome = exited(await run('sleep 60', 'read-only', { timeoutMs: 1_000 }));
  assert.equal(outcome.exitCode, 124);
  assert.deepEqual(labeled(), []);
});

test('a container whose Podman client was killed is an orphan; sweep removes it and confirms none is left', { skip }, async () => {
  const name = `mino-sbx-${randomUUID()}`;
  const client = spawn('podman', podmanArgs({ name, instanceId, image: IMAGE, workspace: wsA, mode: 'read-only', argv: ['sleep', '120'] }), { stdio: 'ignore' });
  await until(() => podman('ps', '--filter', `name=${name}`, '--filter', 'status=running', '-q').stdout.trim() !== '', 'the orphan runs');
  client.kill('SIGKILL');
  await new Promise(resolve => client.once('exit', resolve));
  assert.equal(podman('container', 'exists', name).status, 0, 'the container outlives its client');
  assert.equal(await sandbox.sweep(), 'dead');
  assert.deepEqual(labeled(), []);
  assert.equal(execFileSync('podman', ['ps', '-a', '-q', '--filter', `name=${name}`], { encoding: 'utf8' }).trim(), '');
});
