import { approvedGesture } from './fixtures/fake-session-driver.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readlinkSync } from 'node:fs';
import { after, test } from 'node:test';
import {
  BROWSER_SESSION_LABEL, createBrowserSessionRegistry, podmanSessionDriver, type Frame, type SessionDriver, type SessionPage,
} from '../src/browser-session.js';
import { containerFreezeState, runPodman } from '../src/sandbox.js';

const IMAGE = process.env.MINO_BROWSER_IMAGE?.trim() ?? '';
const podman = (...args: string[]) => spawnSync('podman', args, { encoding: 'utf8' });
const rootless = podman('info', '--format', '{{.Host.Security.Rootless}}');
const skip = !IMAGE ? 'MINO_BROWSER_IMAGE n’est pas défini : les sessions Chromium réelles ne sont pas vérifiées.'
  : rootless.status !== 0 ? 'Podman est absent ou ne répond pas.'
  : rootless.stdout.trim() !== 'true' ? 'Podman ne tourne pas en mode rootless.'
  : podman('image', 'exists', IMAGE).status !== 0 ? `L’image ${IMAGE} est absente.`
  : false;

const instanceId = `live-bss-${randomUUID()}`;
const labeled = () => podman('ps', '-a', '--filter', `label=${BROWSER_SESSION_LABEL}=${instanceId}`, '--format', '{{.Names}}').stdout.trim().split('\n').filter(Boolean);
const real = skip ? null : podmanSessionDriver({ image: IMAGE, instanceId, stopGraceMs: 2_000 });
/** The pages the driver opened, so a test can call one past the registry while its container is frozen. */
const pages: SessionPage[] = [];
const driver: SessionDriver | null = real && {
  ...real,
  async start(input) {
    const started = await real.start(input);
    if (started.ok) pages.push(started.value);
    return started;
  },
};
const registry = driver && createBrowserSessionRegistry({ driver, allowDataUrlsForTest: true });
after(async () => {
  if (!registry) return;
  await registry.closeAll();
  assert.deepEqual(labeled(), [], 'no session container of this run is left');
});

const PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<body style="margin:0;background:#fff">
<button id="go" style="width:400px;height:200px;border:0;background:#ccc" onclick="document.body.style.background='#0a0';document.getElementById('count').textContent='clics='+(++window.clicks)">go</button>
<input id="field" oninput="document.getElementById('echo').textContent='saisi='+this.value">
<p id="count">clics=0</p><p id="echo">saisi=</p>
<script>window.clicks = 0</script>
</body>`)}`;

const text = async (sessionId: string) => {
  const read = await registry!.snapshot(sessionId);
  assert.ok(read.ok, JSON.stringify(read));
  return read.ok ? read.value.text : '';
};
const pid = (name: string) => Number(podman('inspect', '--format', '{{.State.Pid}}', name).stdout.trim());
const namespaces = (processId: number) => ['mnt', 'pid', 'net', 'ipc', 'uts'].map(ns => readlinkSync(`/proc/${processId}/ns/${ns}`));
const settled = <T>(promise: Promise<T>, ms: number) => Promise.race([promise.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))]);
async function until(check: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) if (check()) return;
  assert.fail('the condition never held');
}

test('two sessions run in separate containers that share no namespace, profile, page or network', { skip }, async () => {
  const [a, b] = await Promise.all([registry!.open('iso-a', PAGE), registry!.open('iso-b', PAGE)]);
  assert.ok(a.ok && b.ok, JSON.stringify({ a, b }));
  if (!a.ok || !b.ok) return;
  assert.notEqual(a.value.containerName, b.value.containerName);
  const [nsA, nsB] = [namespaces(pid(a.value.containerName)), namespaces(pid(b.value.containerName))];
  const host = namespaces(process.pid);
  nsA.forEach((ns, i) => {
    assert.notEqual(ns, nsB[i], `the two sessions share ${ns}`);
    assert.notEqual(ns, host[i], `session A shares ${ns} with the host`);
  });

  const canary = `canari-${randomUUID()}`;
  assert.equal(podman('exec', a.value.containerName, 'sh', '-c', `echo ${canary} > /tmp/chromium/canary && cat /tmp/chromium/canary`).stdout.trim(), canary);
  const peek = podman('exec', b.value.containerName, 'sh', '-c', 'cat /tmp/chromium/canary 2>&1; ls /tmp/chromium');
  assert.ok(!peek.stdout.includes(canary), 'session B cannot read the profile of session A');
  assert.ok((await approvedGesture(registry!, 'iso-a', { action: 'type', intent: 'tester le geste', hint: { selector: '#field' }, text: canary })).ok);
  assert.match(await text('iso-a'), new RegExp(`saisi=${canary}`));
  assert.doesNotMatch(await text('iso-b'), new RegExp(canary), 'what A typed never shows in B');

  const inspected = podman('inspect', '--format', '{{.HostConfig.NetworkMode}} {{len .Mounts}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}}', a.value.containerName);
  assert.equal(inspected.stdout.trim(), `none 0 ${1024 * 1024 * 1024} 256`, 'no network for a data page, no host mount, memory and pids capped');
  assert.equal(podman('exec', a.value.containerName, 'sh', '-c', 'awk "NR>1" /proc/net/route | wc -l').stdout.trim(), '0');
  assert.ok((await registry!.close('iso-a')).ok);
  assert.ok((await registry!.close('iso-b')).ok);
  assert.deepEqual(labeled(), []);
});

test('the agent clicks, types, navigates, reads and captures while a viewer watches the frames change', { skip }, async () => {
  const opened = await registry!.open('act', PAGE);
  assert.ok(opened.ok, JSON.stringify(opened));
  const frames: Frame[] = [];
  assert.ok((await registry!.addViewer('act', 'viewer-1', frame => frames.push(frame))).ok);
  await until(() => registry!.frame('act') !== null);
  const before = registry!.frame('act')!;
  assert.deepEqual([before.width, before.height], [1280, 800]);

  assert.ok((await approvedGesture(registry!, 'act', { action: 'click', intent: 'tester le geste', hint: { selector: '#go' } })).ok);
  await until(() => (registry!.frame('act')?.seq ?? 0) > before.seq && !registry!.frame('act')!.png.equals(before.png));
  assert.ok(frames.some(frame => frame.seq > before.seq), 'the viewer received the new frame');
  assert.match(await text('act'), /clics=1/);
  assert.ok((await approvedGesture(registry!, 'act', { action: 'click', intent: 'tester le geste', hint: { x: 200, y: 100 } })).ok, 'a click by coordinates hits the button too');
  assert.match(await text('act'), /clics=2/);

  assert.ok((await approvedGesture(registry!, 'act', { action: 'type', intent: 'tester le geste', hint: { selector: '#field' }, text: 'bonjour' })).ok);
  assert.match(await text('act'), /saisi=bonjour/);
  const shot = await registry!.screenshot('act');
  assert.ok(shot.ok && shot.value.width === 1280 && shot.value.png.subarray(1, 4).toString() === 'PNG', JSON.stringify(shot.ok || shot));

  assert.ok((await registry!.navigate('act', PAGE)).ok);
  assert.match(await text('act'), /clics=0 saisi=/, 'the navigation reloaded the page');
  assert.equal((await registry!.dispatchInput('act', { kind: 'mouse', x: 200, y: 100, type: 'down' })).ok, false);
  assert.match(await text('act'), /clics=0/, 'refused human input never reached the page');
  assert.ok(registry!.removeViewer('act', 'viewer-1'));
  assert.ok((await registry!.close('act')).ok);
});

test('suspend freezes the container and blocks DevTools, a viewer prevents it, and resume finds the same page', { skip }, async () => {
  const opened = await registry!.open('sleep', PAGE);
  assert.ok(opened.ok, JSON.stringify(opened));
  if (!opened.ok) return;
  const name = opened.value.containerName;
  const page = pages.at(-1)!;
  assert.ok((await approvedGesture(registry!, 'sleep', { action: 'click', intent: 'tester le geste', hint: { selector: '#go' } })).ok);
  assert.ok((await approvedGesture(registry!, 'sleep', { action: 'type', intent: 'tester le geste', hint: { selector: '#field' }, text: 'avant-veille' })).ok);
  const awake = await text('sleep');

  assert.ok((await registry!.addViewer('sleep', 'watcher')).ok);
  const refused = await registry!.suspend('sleep');
  assert.equal(refused.ok ? 'ok' : refused.code, 'busy');
  registry!.removeViewer('sleep', 'watcher');

  const suspended = await registry!.suspend('sleep');
  assert.ok(suspended.ok && suspended.value.mode === 'paused', JSON.stringify(suspended));
  assert.equal(podman('inspect', '--format', '{{.State.Status}}', name).stdout.trim(), 'paused');
  assert.equal(await containerFreezeState(args => runPodman(args), name, BROWSER_SESSION_LABEL, instanceId), 'frozen');
  const frozenRead = page.snapshot(64 * 1024);
  assert.equal(await settled(frozenRead, 1_500), false, 'a DevTools call to a frozen Chromium gets no answer');

  const resumed = await registry!.resume('sleep');
  assert.ok(resumed.ok && resumed.value.mode === 'observing', JSON.stringify(resumed));
  assert.equal(await containerFreezeState(args => runPodman(args), name, BROWSER_SESSION_LABEL, instanceId), 'thawed');
  const late = await frozenRead;
  assert.ok(late.ok && late.value.text === awake, 'the call held during the freeze completes once thawed, on the same page');
  assert.equal(await text('sleep'), awake, 'the page kept its clicks and its typed text');

  assert.ok((await registry!.suspend('sleep')).ok);
  assert.ok((await approvedGesture(registry!, 'sleep', { action: 'click', intent: 'tester le geste', hint: { selector: '#go' } })).ok, 'an action wakes a paused session');
  assert.equal(registry!.info('sleep')?.mode, 'observing');
  assert.match(await text('sleep'), /clics=2/);
  assert.ok((await registry!.suspend('sleep')).ok);
  assert.ok((await registry!.close('sleep')).ok, 'a paused session closes too');
});

test('a web session stays pinned to its host and closeAll leaves no container', { skip }, async () => {
  const web = await registry!.open('web', 'https://example.com/');
  assert.ok(web.ok, JSON.stringify(web));
  assert.match(await text('web'), /Example Domain/);
  const away = await registry!.navigate('web', 'https://www.iana.org/');
  assert.equal(away.ok ? 'ok' : away.code, 'other_host');
  const local = await registry!.navigate('web', 'http://169.254.169.254/latest/meta-data/');
  assert.equal(local.ok ? 'ok' : local.code, 'bad_url');
  assert.ok((await registry!.open('extra', PAGE)).ok);
  assert.ok(labeled().length >= 2);
  assert.equal(await registry!.closeAll(), 'dead');
  assert.deepEqual(labeled(), []);
  const late = await registry!.open('late', PAGE);
  assert.equal(late.ok ? 'ok' : late.code, 'closed');
});
