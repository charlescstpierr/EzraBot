import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BROWSER_LABEL, createBrowserSandbox, type BrowserOutcome, type Lookup, type Snapshot } from '../src/browser-sandbox.js';
import { SANDBOX_LABEL } from '../src/sandbox.js';

const IMAGE = 'alpine:3';
const CHROMIUM_IMAGE = process.env.MINO_BROWSER_IMAGE?.trim() ?? '';
const podman = (...args: string[]) => spawnSync('podman', args, { encoding: 'utf8' });
const rootless = podman('info', '--format', '{{.Host.Security.Rootless}}');
const skip = rootless.status !== 0 ? 'Podman est absent ou ne répond pas.'
  : rootless.stdout.trim() !== 'true' ? 'Podman ne tourne pas en mode rootless.'
  : podman('image', 'exists', IMAGE).status !== 0 ? `L’image ${IMAGE} est absente (podman pull ${IMAGE}).`
  : false;
const noSlirp = skip || (spawnSync('slirp4netns', ['--version']).status === 0 ? false : 'slirp4netns est absent.');
const noChromium = skip || (!CHROMIUM_IMAGE ? 'MINO_BROWSER_IMAGE n’est pas défini : la page réelle dans Chromium n’est pas vérifiée.'
  : podman('image', 'exists', CHROMIUM_IMAGE).status !== 0 ? `L’image ${CHROMIUM_IMAGE} est absente.` : false);

const instanceId = `live-brw-${randomUUID()}`;
const PUBLIC: Lookup = async () => [{ address: '93.184.215.14', family: 4 }];
/** Alpine stands in for Chromium: `sh -c` receives Chromium's arguments as `$@` and prints what it observes as a page. */
const probe = (script: string) => createBrowserSandbox({ image: IMAGE, instanceId, command: ['sh', '-c', script, 'sh'], lookup: PUBLIC, stopGraceMs: 2_000 });
const opened: ReturnType<typeof probe>[] = [];
const browser = (script: string) => { const runtime = probe(script); opened.push(runtime); return runtime; };
const labeled = (label: string, id: string) => podman('ps', '-a', '-q', '--filter', `label=${label}=${id}`).stdout.trim().split('\n').filter(Boolean);
const neighbours: string[] = [];
after(() => {
  if (skip) return;
  return (async () => {
    for (const runtime of opened) await runtime.close();
    assert.deepEqual(labeled(BROWSER_LABEL, instanceId), [], 'no browser container of this run is left');
    if (neighbours.length) podman('rm', '-f', '-t', '0', ...neighbours);
  })();
});
const text = (outcome: BrowserOutcome<Snapshot>) => {
  assert.equal(outcome.kind, 'done', JSON.stringify(outcome));
  return outcome.kind === 'done' ? outcome.value.text : '';
};
/** Runs `script` in the browser container and returns what it printed: the output leaves as a PNG-tagged file through /out. */
async function observe(script: string, input: { offline?: boolean } = {}): Promise<string> {
  const outPath = join(mkdtempSync(join(tmpdir(), 'mino-brw-live-')), 'probe.png');
  const outcome = await browser(`{ printf '\\211PNG\\r\\n\\032\\n'; ${script}; } > /out/shot.png`).screenshot({ url: 'https://example.com/', outPath, timeoutMs: 60_000, ...input });
  assert.equal(outcome.kind, 'done', JSON.stringify(outcome));
  return readFileSync(outPath).subarray(8).toString('utf8');
}

test('the browser reports ready only with rootless Podman and the image present, and never pulls', { skip }, async () => {
  assert.deepEqual(await probe('true').status(), { state: 'ready', image: IMAGE });
  const absent = `localhost/mino-absent-${randomUUID()}:nope`;
  assert.equal((await createBrowserSandbox({ image: absent, instanceId }).status()).state, 'unavailable');
  assert.equal(podman('image', 'exists', absent).status, 1, 'nothing was pulled');
});

test('the container has no capability, a read-only root, a noexec /tmp, no host variable and no network when offline', { skip }, async () => {
  process.env.MINO_LIVE_BROWSER_SECRET = `canari-${randomUUID()}`;
  try {
    const seen = await observe([
      'echo "caps=$(grep CapEff /proc/self/status | tr -d "\\t ")"',
      'touch /etc/mino 2>/dev/null && echo root=writable || echo root=readonly',
      'cp /bin/busybox /tmp/bb && /tmp/bb true 2>/dev/null && echo tmp=exec || echo tmp=noexec',
      'env | grep -c MINO_LIVE_BROWSER_SECRET | sed "s/^/secret=/"',
      'echo "routes=$(awk "NR>1" /proc/net/route | wc -l)"',
      'echo "args=$*"',
    ].join('; '), { offline: true });
    assert.match(seen, /caps=CapEff:0{16}/);
    assert.match(seen, /root=readonly/);
    assert.match(seen, /tmp=noexec/);
    assert.match(seen, /secret=0/);
    assert.match(seen, /routes=0/, 'offline means no network at all');
    assert.match(seen, /args=--headless --no-sandbox .*--host-resolver-rules=MAP \* ~NOTFOUND .*--screenshot=\/out\/shot\.png https:\/\/example\.com\//);
  } finally {
    delete process.env.MINO_LIVE_BROWSER_SECRET;
  }
});

test('online, the container has a route out but none to a service on the host loopback', { skip: noSlirp }, async () => {
  const server = createServer((_, res) => res.end('hote-joint'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const seen = await observe([
      'echo "routes=$(awk "NR>1" /proc/net/route | wc -l)"',
      `wget -q -T 3 -O- http://10.0.2.2:${port}/ 2>/dev/null || echo loopback=closed`,
      'echo "rules=$(echo "$*" | grep -o "MAP example.com [0-9.]*")"',
    ].join('; '));
    assert.match(seen, /routes=[1-9]/);
    assert.match(seen, /loopback=closed/);
    assert.ok(!seen.includes('hote-joint'));
    assert.match(seen, /rules=MAP example\.com 93\.184\.215\.14/);
  } finally {
    server.close();
  }
});

test('a screenshot leaves the container only through its private /out folder and must be a PNG', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-brw-live-'));
  const writer = browser(`printf '\\211PNG\\r\\n\\032\\nlive' > /out/shot.png`);
  const outPath = join(dir, 'capture.png');
  const outcome = await writer.screenshot({ url: 'https://example.com/', outPath, offline: true, timeoutMs: 60_000 });
  assert.equal(outcome.kind, 'done', JSON.stringify(outcome));
  assert.deepEqual(readFileSync(outPath), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('live')]));
  const html = browser(`echo '<html></html>' > /out/shot.png`);
  assert.equal((await html.screenshot({ url: 'https://example.com/', outPath: join(dir, 'faux.png'), offline: true, timeoutMs: 60_000 })).kind, 'failed');
});

test('a page past its time limit or cancelled ends only once its container is gone', { skip }, async () => {
  const slow = browser('sleep 300');
  assert.equal((await slow.snapshot({ url: 'https://example.com/', offline: true, timeoutMs: 1_500 })).kind, 'timeout');
  assert.deepEqual(labeled(BROWSER_LABEL, instanceId), []);
  const stop = new AbortController();
  const pending = slow.snapshot({ url: 'https://example.com/', offline: true, signal: stop.signal, timeoutMs: 60_000 });
  for (let i = 0; i < 200 && labeled(BROWSER_LABEL, instanceId).length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  stop.abort();
  assert.equal((await pending).kind, 'cancelled');
  assert.deepEqual(labeled(BROWSER_LABEL, instanceId), []);
});

test('sweep removes this installation’s browser containers and leaves the sandbox and other installations alone', { skip }, async () => {
  const other = `live-brw-${randomUUID()}`;
  const start = (label: string) => {
    const started = podman('run', '-d', '--label', label, IMAGE, 'sleep', '300');
    assert.equal(started.status, 0, started.stderr);
    const id = started.stdout.trim();
    neighbours.push(id);
    return id;
  };
  start(`${BROWSER_LABEL}=${instanceId}`);
  const sandboxed = start(`${SANDBOX_LABEL}=${instanceId}`);
  const foreign = start(`${BROWSER_LABEL}=${other}`);
  assert.equal(await probe('true').sweep(), 'dead');
  assert.deepEqual(labeled(BROWSER_LABEL, instanceId), []);
  assert.deepEqual(labeled(SANDBOX_LABEL, instanceId).map(id => id.slice(0, 12)), [sandboxed.slice(0, 12)]);
  assert.deepEqual(labeled(BROWSER_LABEL, other).map(id => id.slice(0, 12)), [foreign.slice(0, 12)]);
});

test('Chromium in the configured image reads and captures a public page', { skip: noChromium }, async () => {
  const chromium = createBrowserSandbox({ image: CHROMIUM_IMAGE, instanceId });
  opened.push(chromium);
  assert.match(text(await chromium.snapshot({ url: 'https://example.com/', timeoutMs: 60_000 })), /Example Domain/);
  const redirected = await chromium.snapshot({ url: 'https://en.wikipedia.org/wiki/Special:Random', timeoutMs: 60_000 });
  assert.equal(redirected.kind, 'done', JSON.stringify(redirected));
  if (redirected.kind === 'done') {
    assert.equal(redirected.value.requestedUrl, 'https://en.wikipedia.org/wiki/Special:Random', 'a same-host redirect keeps the address asked');
    assert.match(redirected.value.url, /^https:\/\/en\.wikipedia\.org\/wiki\/(?!Special:Random)/, 'and names the article actually read');
  }
  assert.equal((await chromium.snapshot({ url: 'http://wikipedia.org/', timeoutMs: 60_000 })).kind, 'failed', 'a redirect to another host never resolves');
  const outPath = join(mkdtempSync(join(tmpdir(), 'mino-brw-live-')), 'example.png');
  const shot = await chromium.screenshot({ url: 'https://example.com/', outPath, width: 800, height: 600, timeoutMs: 60_000 });
  assert.equal(shot.kind, 'done', JSON.stringify(shot));
  assert.equal(readFileSync(outPath).readUInt32BE(16), 800, 'the PNG is as wide as the window');
});
