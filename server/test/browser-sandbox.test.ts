import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import type { ChildProcessByStdio } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import test from 'node:test';
import {
  browserFromEnv, browserPodmanArgs, createBrowserSandbox, domText, resolveSafeBrowserTarget, resolverRules, validateBrowserUrl,
  type BrowserOutcome, type Lookup,
} from '../src/browser-sandbox.js';
import { podmanClient, type Podman, type PodmanResult } from '../src/sandbox.js';
import { fakeChromium, type FakePage } from './fixtures/fake-chromium.js';

const ok = (stdout = ''): PodmanResult => ({ exitCode: 0, stdout, stderr: '' });
const fail = (exitCode: number | null, stderr = ''): PodmanResult => ({ exitCode, stdout: '', stderr });
const PUBLIC: Lookup = async () => [{ address: '93.184.215.14', family: 4 }];
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('IHDR-synthetique')]);

/**
 * A Podman that keeps its containers in a map; `rm` ends the client that runs the removed container.
 * With `page`, a container that opens a DevTools channel runs a fake Chromium that shows it.
 */
function fakePodman(overrides: { info?: PodmanResult; image?: PodmanResult; run?: (args: string[]) => PodmanResult | null; ps?: (args: string[]) => PodmanResult; killEndsRun?: boolean; page?: FakePage } = {}) {
  const calls: string[][] = [];
  const devtools: Parameters<typeof fakeChromium>[2] = [];
  const alive = new Map<string, (result: PodmanResult) => void>();
  const podman: Podman = async (args, options = {}) => {
    calls.push(args);
    const [verb] = args;
    if (verb === 'info') return overrides.info ?? ok('true\n');
    if (verb === 'image') return overrides.image ?? ok();
    if (verb === 'container') return fail(alive.has(args[2] ?? '') ? 0 : 1);
    if (verb === 'ps') return overrides.ps?.(args) ?? ok();
    if (verb === 'rm') {
      for (const name of args.slice(4)) { alive.get(name)?.({ exitCode: 137, stdout: '', stderr: '' }); alive.delete(name); }
      return ok();
    }
    if (verb === 'run') {
      const immediate = overrides.run?.(args);
      if (immediate) return immediate;
      const name = args[args.indexOf('--name') + 1] ?? '';
      return new Promise(resolve => {
        alive.set(name, resolve);
        if (overrides.killEndsRun !== false) options.kill?.addEventListener('abort', () => resolve(fail(null)), { once: true });
        if (overrides.page && options.channel) {
          options.channel(fakeChromium(overrides.page, () => { alive.delete(name); resolve(ok()); }, devtools));
        }
      });
    }
    throw new Error(`unexpected podman ${args.join(' ')}`);
  };
  return { podman, calls, alive, devtools, runs: () => calls.filter(call => call[0] === 'run') };
}

const browser = (fake: ReturnType<typeof fakePodman>, extra: { lookup?: Lookup; stopGraceMs?: number; maxScreenshotBytes?: number } = {}) =>
  createBrowserSandbox({ image: 'localhost/chromium:test', instanceId: 'unit', podman: fake.podman, ...extra, lookup: extra.lookup ?? PUBLIC, stopGraceMs: extra.stopGraceMs ?? 50 });
/** The promise's value, or `hung` when it has not settled after `ms`. */
const within = <T>(promise: Promise<T>, ms = 200) => Promise.race([promise, new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), ms).unref())]);
const kind = <T>(outcome: BrowserOutcome<T>) => outcome.kind;

test('only public http and https URLs without credentials pass, whatever the encoding of a local or private address', () => {
  const refused = [
    'http://127.0.0.1/', 'http://127.1/', 'http://0x7f000001/', 'http://2130706433/', 'http://0177.0.0.1/', 'http://0.0.0.0/',
    'http://localhost/', 'http://LOCALHOST./', 'http://foo.localhost/', 'http://host.containers.internal/', 'http://intranet/',
    'http://[::1]/', 'http://[::]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:169.254.169.254]/', 'http://[::ffff:10.0.0.1]/',
    'http://10.0.0.1/', 'http://172.16.0.1/', 'http://172.31.255.255/', 'http://192.168.1.1/', 'http://100.64.0.1/',
    'http://169.254.169.254/latest/meta-data/', 'http://[fe80::1]/', 'http://[fc00::1]/', 'http://[fd12:3456::1]/', 'http://[ff02::1]/',
    'http://224.0.0.1/', 'http://255.255.255.255/', 'http://[64:ff9b::7f00:1]/', 'http://[2002:7f00:1::]/',
    'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'chrome://settings', 'ftp://example.com/', 'pas une url',
    'https://u:p@example.com/', 'https://u@example.com/',
  ];
  for (const url of refused) assert.equal(validateBrowserUrl(url).ok, false, url);
  assert.deepEqual(validateBrowserUrl('https://Example.com:8443/a?b#c'), { ok: true, url: { href: 'https://example.com:8443/a?b#c', host: 'example.com', literal: null } });
  assert.deepEqual(validateBrowserUrl('http://93.184.215.14/'), { ok: true, url: { href: 'http://93.184.215.14/', host: '93.184.215.14', literal: '93.184.215.14' } });
  assert.equal(validateBrowserUrl('http://[2606:4700::1111]/').ok, true);
});

test('a name passes only when every address it resolves to is public, and pins the first one', async () => {
  const asked: string[] = [];
  const answers = (...addresses: string[]): Lookup => async host => { asked.push(host); return addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 })); };
  const pinned = await resolveSafeBrowserTarget('https://example.com/page', answers('93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c'));
  assert.deepEqual(pinned.ok ? { address: pinned.target.address, host: pinned.target.host } : pinned, { address: '93.184.215.14', host: 'example.com' });
  for (const lookup of [answers('10.0.0.5'), answers('93.184.215.14', '127.0.0.1'), answers('::ffff:169.254.169.254'), answers()]) {
    assert.equal((await resolveSafeBrowserTarget('https://rebind.example.com/', lookup)).ok, false);
  }
  const broken: Lookup = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); };
  assert.equal((await resolveSafeBrowserTarget('https://absent.example.com/', broken)).ok, false, 'a DNS failure fails closed');
  asked.length = 0;
  const literal = await resolveSafeBrowserTarget('http://[2606:4700::1111]/', answers('10.0.0.1'));
  assert.deepEqual(literal.ok ? literal.target.address : literal, '2606:4700::1111');
  assert.deepEqual(asked, [], 'an address literal is not looked up');
  assert.equal((await resolveSafeBrowserTarget('http://127.0.0.1/', answers('93.184.215.14'))).ok, false);
});

test('Chromium maps the checked host to its pinned address and every other host to nothing', () => {
  assert.equal(resolverRules({ host: 'example.com', address: '93.184.215.14' }), 'MAP example.com 93.184.215.14,MAP * ~NOTFOUND');
  assert.equal(resolverRules({ host: 'example.com', address: '2606:4700::1111' }), 'MAP example.com [2606:4700::1111],MAP * ~NOTFOUND');
});

test('browserPodmanArgs confines Chromium: no pull, no capability, read-only root, no host variable or proxy, its own label', () => {
  process.env.MINO_UNIT_HOST_SECRET = 'secret-hote';
  try {
    const args = browserPodmanArgs({ name: 'mino-brw-1', instanceId: 'inst', image: 'localhost/chromium:test', command: ['chromium'], args: ['--dump-dom', 'https://example.com/'], network: 'public', out: '/tmp/mino-brw-x' });
    assert.deepEqual(args, [
      'run', '--rm', '--pull=never', '--name', 'mino-brw-1', '--label', 'mino.browser=inst',
      '--network=slirp4netns:allow_host_loopback=false',
      '--read-only', '--read-only-tmpfs=false', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m', '--shm-size=256m',
      '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=1024m', '--userns=keep-id',
      '--http-proxy=false', '--image-volume=ignore',
      '-v', '/tmp/mino-brw-x:/out:rw',
      '-e', 'HOME=/tmp', '-e', 'XDG_CONFIG_HOME=/tmp/.config', '-e', 'XDG_CACHE_HOME=/tmp/.cache',
      '--entrypoint', '["chromium"]', '--', 'localhost/chromium:test', '--dump-dom', 'https://example.com/',
    ]);
    assert.ok(!args.some(arg => arg.includes('secret-hote') || arg === '--env-host' || arg.startsWith('--env-file')));
    const offline = browserPodmanArgs({ name: 'n', instanceId: 'inst', image: 'img', command: ['chromium'], args: [], network: 'none', relabel: true, out: '/o' });
    assert.ok(offline.includes('--network=none') && !offline.some(arg => arg.startsWith('--network=slirp')));
    assert.equal(offline[offline.indexOf('-v') + 1], '/o:/out:rw,Z');
    assert.ok(!browserPodmanArgs({ name: 'n', instanceId: 'i', image: 'img', command: ['c'], args: [], network: 'none' }).includes('-v'), 'no mount without an output folder');
  } finally {
    delete process.env.MINO_UNIT_HOST_SECRET;
  }
});

test('status is ready only with rootless Podman and the image already present, and never pulls', async () => {
  const missing = fakePodman({ image: fail(1) });
  const status = await browser(missing).status();
  assert.equal(status.state, 'unavailable');
  assert.match(status.state === 'unavailable' ? status.reason : '', /podman pull localhost\/chromium:test/);
  assert.equal((await browser(fakePodman({ info: ok('false\n') })).status()).state, 'unavailable');
  assert.equal((await browser(fakePodman({ info: fail(127) })).status()).state, 'unavailable');
  assert.deepEqual(await browser(fakePodman()).status(), { state: 'ready', image: 'localhost/chromium:test' });
  const outcome = await browser(missing).snapshot({ url: 'https://example.com/' });
  assert.equal(kind(outcome), 'refused');
  assert.ok(!missing.calls.some(call => call[0] === 'pull' || call[0] === 'run' || call.some(arg => arg.startsWith('--pull=') && arg !== '--pull=never')));
});

/** A child process stand-in: a `hanging` verb stays alive and its SIGKILL fails with EPERM; every other verb closes. */
function fakeClient(args: string[], kills: string[], hanging: readonly string[]): ChildProcessByStdio<null, Readable, Readable> {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdio: [null, null, null, new PassThrough(), new PassThrough()], pid: 4242, kill: (signal: string) => {
    kills.push(signal);
    queueMicrotask(() => child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' })));
    return false;
  } });
  const [verb] = args;
  if (!hanging.includes(verb ?? '')) {
    queueMicrotask(() => {
      if (verb === 'info') child.stdout.emit('data', Buffer.from('true\n'));
      child.emit('close', verb === 'container' ? 1 : 0);
    });
  }
  return child as unknown as ChildProcessByStdio<null, Readable, Readable>;
}

test('status settles within its time limit even when SIGKILL of a hung Podman client fails with EPERM', async () => {
  const kills: string[] = [];
  const podman = podmanClient(args => fakeClient(args, kills, ['info']), 20);
  const sandbox = createBrowserSandbox({ image: 'img', instanceId: 'unit', podman, adminTimeoutMs: 50 });
  const started = Date.now();
  const status = await Promise.race([sandbox.status(), new Promise(resolve => setTimeout(() => resolve('hung'), 2_000))]);
  assert.deepEqual(status, { state: 'unavailable', reason: 'Podman est introuvable ou ne répond pas.' });
  assert.ok(Date.now() - started < 1_000, `status took ${Date.now() - started} ms`);
  assert.deepEqual(kills, ['SIGKILL']);
  assert.equal(await sandbox.sweep(), 'unknown');
});

test('a page past its time limit is unknown, never timeout, when the Podman client that runs it does not end', async () => {
  const kills: string[] = [];
  const podman = podmanClient(args => fakeClient(args, kills, ['run']));
  const sandbox = createBrowserSandbox({ image: 'img', instanceId: 'unit', podman, lookup: PUBLIC, stopGraceMs: 20 });
  const outcome = await sandbox.snapshot({ url: 'https://example.com/', timeoutMs: 20 });
  assert.equal(outcome.kind, 'unknown', JSON.stringify(outcome));
  assert.deepEqual(kills, ['SIGKILL']);
});

test('timeout and cancelled come only after Podman confirms the container is gone', async () => {
  const timed = fakePodman();
  assert.equal(kind(await browser(timed).snapshot({ url: 'https://example.com/', timeoutMs: 20 })), 'timeout');
  assert.equal(timed.alive.size, 0);
  const stopped = fakePodman();
  const stop = new AbortController();
  const pending = browser(stopped).snapshot({ url: 'https://example.com/', signal: stop.signal });
  while (stopped.runs().length === 0) await new Promise(resolve => setTimeout(resolve, 5));
  stop.abort();
  assert.equal(kind(await pending), 'cancelled');
  assert.ok(stopped.calls.some(call => call.join(' ').startsWith('rm -f -t 0 mino-brw-')));
  const stuck = fakePodman({ killEndsRun: false });
  const kept = await createBrowserSandbox({ image: 'img', instanceId: 'unit', lookup: PUBLIC, stopGraceMs: 20, podman: async (args, options) => {
    if (args[0] === 'rm') return ok();
    return stuck.podman(args, options);
  } }).snapshot({ url: 'https://example.com/', timeoutMs: 20 });
  assert.equal(kept.kind, 'unknown', 'a container Podman did not remove is never reported gone');
});

test('a container Podman creates only after the first removal is removed too, even when SIGKILL of its client ends nothing', async () => {
  // Under load, `podman run` may create the container after the first `rm`. The container then holds the DevTools pipes,
  // so killing the client does not close it: only a later removal can end the run.
  const late = fakePodman({ killEndsRun: false });
  let create = () => {};
  const podman: Podman = async (args, options) => {
    if (args[0] === 'run') return new Promise(resolve => { create = () => { create = () => {}; resolve(late.podman(args, options)); }; });
    const result = await late.podman(args, options);
    if (args[0] === 'rm') create();
    return result;
  };
  const sandbox = createBrowserSandbox({ image: 'img', instanceId: 'unit', lookup: PUBLIC, stopGraceMs: 200, podman });
  assert.equal(kind(await sandbox.snapshot({ url: 'https://example.com/', timeoutMs: 20 })), 'timeout');
  assert.equal(late.alive.size, 0);
  assert.ok(late.calls.filter(call => call[0] === 'rm').length >= 2);
});

test('a DNS lookup that never answers ends at the time limit, on cancellation and on close, and never reaches Podman', async () => {
  const never: Lookup = () => new Promise(() => {});
  const fake = fakePodman();
  const url = 'https://example.com/';
  assert.equal(await within(browser(fake, { lookup: never }).snapshot({ url, timeoutMs: 20 }).then(kind)), 'timeout');
  const stop = new AbortController();
  const cancelled = browser(fake, { lookup: never }).snapshot({ url, signal: stop.signal });
  setTimeout(() => stop.abort(), 20);
  assert.equal(await within(cancelled.then(kind)), 'cancelled');
  const sandbox = browser(fake, { lookup: never });
  const open = sandbox.screenshot({ url, outPath: join(mkdtempSync(join(tmpdir(), 'mino-brw-unit-')), 'capture.png') });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await within(sandbox.close()), undefined, 'close settles');
  assert.equal(await within(open.then(kind)), 'cancelled');
  assert.equal(fake.runs().length, 0);
});

test('a refused URL or name never reaches Podman', async () => {
  const fake = fakePodman();
  const internal: Lookup = async () => [{ address: '192.168.1.10', family: 4 }];
  for (const url of ['file:///etc/passwd', 'http://169.254.169.254/', 'http://[::ffff:127.0.0.1]/', 'https://interne.example.com/']) {
    const outcome = await browser(fake, { lookup: internal }).snapshot({ url });
    assert.equal(outcome.kind, 'refused', url);
  }
  assert.equal(fake.runs().length, 0);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(kind(await browser(fake).snapshot({ url: 'https://example.com/', signal: aborted.signal })), 'cancelled');
  assert.equal(fake.runs().length, 0);
});

test('a snapshot returns the visible text of the DOM, without scripts or styles, cut at its byte limit', async () => {
  const dom = '<html><head><style>body{color:red}</style><script>alert("x")</script></head><body><p>Bonjour &amp; bienvenue</p><!-- note --><p>À&#233;&#x1F600;</p></body></html>';
  const fake = fakePodman({ page: { html: dom } });
  const outcome = await browser(fake).snapshot({ url: 'https://example.com/' });
  assert.deepEqual(outcome, { kind: 'done', value: { url: 'https://example.com/', text: 'Bonjour & bienvenue Àé😀', truncated: false } });
  const args = fake.runs()[0] ?? [];
  assert.ok(args.includes('--headless') && args.includes('--no-sandbox') && args.includes('--disable-gpu') && args.includes('--disable-dev-shm-usage') && args.includes('--disable-background-networking'));
  assert.ok(args.includes('--host-resolver-rules=MAP example.com 93.184.215.14,MAP * ~NOTFOUND'));
  assert.ok(args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'), 'WebRTC gets no UDP outside a proxy');
  assert.ok(args.includes('--preserve-fds=2'), 'the DevTools pipe reaches the container');
  assert.equal(args.at(-1), '--remote-debugging-pipe', 'the page is opened over DevTools, never from the command line');
  const methods = fake.devtools.map(message => message.method);
  assert.deepEqual(methods, ['Target.createTarget', 'Target.attachToTarget', 'Page.enable', 'Page.navigate', 'Page.createIsolatedWorld', 'Runtime.evaluate', 'Browser.close']);
  const evaluate = fake.devtools.find(message => message.method === 'Runtime.evaluate');
  assert.equal(evaluate?.params?.contextId, 7, 'the DOM and the address are read in an isolated world');
  const cut = await browser(fakePodman({ page: { html: `<p>${'é'.repeat(100)}</p>` } })).snapshot({ url: 'https://example.com/', maxBytes: 11 });
  assert.deepEqual(cut.kind === 'done' ? cut.value : cut, { url: 'https://example.com/', text: 'ééééé', truncated: true });
  assert.equal(kind(await browser(fakePodman()).snapshot({ url: 'https://example.com/', maxBytes: 0 })), 'refused');
  const failed = await browser(fakePodman({ run: () => fail(1, 'net::ERR_NAME_NOT_RESOLVED') })).snapshot({ url: 'https://example.com/' });
  assert.equal(failed.kind, 'failed');
});

test('a snapshot names the address its text was read at: a same-host redirect is reported, any other ending gives no text', async () => {
  const read = (page: FakePage, url = 'https://example.com/a') => browser(fakePodman({ page })).snapshot({ url });
  assert.deepEqual(await read({ url: 'https://example.com/b', html: '<p>Page B</p>' }), {
    kind: 'done', value: { url: 'https://example.com/b', requestedUrl: 'https://example.com/a', text: 'Page B', truncated: false },
  });
  assert.deepEqual(await read({ url: 'https://example.com/a', html: '<p>Page A</p>' }), { kind: 'done', value: { url: 'https://example.com/a', text: 'Page A', truncated: false } });
  for (const url of ['https://ailleurs.example.org/', 'chrome-error://chromewebdata/', 'about:blank', 'http://169.254.169.254/', 'https://u:p@example.com/b']) {
    const outcome = await read({ url, html: '<p>Contenu d’ailleurs</p>' });
    assert.equal(outcome.kind, 'failed', url);
    assert.ok(!JSON.stringify(outcome).includes('Contenu d’ailleurs'), url);
  }
  const unreachable = await read({ html: '<p>erreur</p>', errorText: 'net::ERR_NAME_NOT_RESOLVED' });
  assert.deepEqual(unreachable, { kind: 'failed', message: 'Chromium n’a pas pu ouvrir la page (net::ERR_NAME_NOT_RESOLVED).' });
});

test('domText drops an unclosed script and markup at the end of a cut DOM', () => {
  assert.deepEqual(domText('<p>texte</p><script>var secret = 1;', 100), { text: 'texte', truncated: false });
  assert.deepEqual(domText('<p>a&lt;b&gt;c&quot;&#0;</p><div', 100), { text: 'a<b>c"\uFFFD', truncated: false });
});

test('domText drops every element with a hidden attribute and all it contains', () => {
  const dom = '<div hidden>secret<div>dedans</div>encore</div><span hidden="hidden">caché</span><section HIDDEN=""><p>aussi</p></section>'
    + '<p>visible</p><input hidden value="v"><p data-hidden="1" title="pas hidden ici">montré</p><div hidden><p>ouvert';
  assert.deepEqual(domText(dom, 1_000), { text: 'visible montré', truncated: false });
});

test('domText drops nested template and noscript elements with all they contain', () => {
  const drop = (dom: string) => domText(dom, 1_000).text;
  assert.equal(drop('<template hidden><template>inner</template>Hidden draft</template><p>Hello</p>'), 'Hello');
  assert.equal(drop('<template><template>a</template>b</template><p>ok</p>'), 'ok');
  assert.equal(drop('<noscript><noscript>a</noscript>b</noscript><p>ok</p>'), 'ok');
  assert.equal(drop('<TEMPLATE><div>x</div></TEMPLATE>avant<template><p>ouvert'), 'avant');
});

test('domText reads a quoted attribute value as part of its tag, even with chevrons inside', () => {
  const drop = (dom: string) => domText(dom, 1_000).text;
  assert.equal(drop('<p>Example</p><noscript><p title="Compare > and <noscript>">Enable JavaScript</p></noscript><p>Hello</p>'), 'Example Hello');
  assert.equal(drop('<div title="a > <div hidden>">Shown</div>'), 'Shown');
  assert.equal(drop('<p title=\'x > <template>\'>un</p><p data-x="<!--">deux</p><p>-->trois</p>'), 'un deux -->trois');
  assert.equal(drop('<p title="<script>">texte</p>'), 'texte');
  assert.equal(drop('<template hidden><template>inner</template>Hidden draft</template><p>Hello</p>'), 'Hello');
  assert.equal(drop('<noscript><noscript>inner</noscript>fallback</noscript><p>ok</p>'), 'ok');
  assert.equal(drop('<div title="ouvert>caché'), '');
});

test('a snapshot reads the visible text after a large script, and says truncated when the page cut its raw DOM', async () => {
  const snap = (page: FakePage) => browser(fakePodman({ page })).snapshot({ url: 'https://example.com/' });
  const script = `<html><body><script>${'x'.repeat(225 * 1024)}</script><p>Hello</p></body></html>`;
  assert.deepEqual(await snap({ html: script }), { kind: 'done', value: { url: 'https://example.com/', text: 'Hello', truncated: false } });
  assert.deepEqual(await snap({ html: script, truncated: true }), { kind: 'done', value: { url: 'https://example.com/', text: 'Hello', truncated: true } });
});

/** A Podman whose Chromium writes `bytes` into the mounted output folder. */
const writes = (bytes: Buffer) => fakePodman({ run: args => {
  const mount = args[args.indexOf('-v') + 1] ?? '';
  writeFileSync(join(mount.split(':')[0] ?? '', 'shot.png'), bytes);
  return ok();
} });

test('a screenshot is kept only when Chromium wrote a real PNG, into a private folder that is removed afterwards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-brw-unit-'));
  const fake = writes(PNG);
  const outPath = join(dir, 'capture.png');
  const outcome = await browser(fake).screenshot({ url: 'https://example.com/', outPath, width: 800, height: 600 });
  assert.deepEqual(outcome, { kind: 'done', value: { path: outPath, bytes: PNG.length, width: 800, height: 600 } });
  assert.deepEqual(readFileSync(outPath), PNG);
  const args = fake.runs()[0] ?? [];
  const mount = args[args.indexOf('-v') + 1] ?? '';
  assert.match(mount, /\/mino-brw-[^/:]+:\/out:rw$/);
  assert.equal(args.filter(arg => arg === '-v').length, 1, 'the output folder is the only mount');
  assert.ok(args.includes('--screenshot=/out/shot.png') && args.includes('--window-size=800,600'));
  assert.equal(existsSync(mount.split(':')[0] ?? ''), false, 'the private output folder is gone');

  const fakePng = join(dir, 'faux.png');
  assert.equal(kind(await browser(writes(Buffer.from('<html>pas une image</html>'))).screenshot({ url: 'https://example.com/', outPath: fakePng })), 'failed');
  assert.equal(existsSync(fakePng), false);
  assert.equal(kind(await browser(fakePodman({ run: () => ok() })).screenshot({ url: 'https://example.com/', outPath: join(dir, 'rien.png') })), 'failed');
  assert.equal(kind(await browser(writes(PNG)).screenshot({ url: 'https://example.com/', outPath })), 'failed', 'an existing file is never overwritten');
  assert.equal(kind(await browser(fakePodman()).screenshot({ url: 'https://example.com/', outPath: 'relatif.png' })), 'refused');
  assert.equal(kind(await browser(fakePodman()).screenshot({ url: 'https://example.com/', outPath: join(dir, 'x.png'), width: 10 })), 'refused');
});

test('a screenshot over the size cap fails and leaves no file at its path, so a retry there succeeds', async () => {
  const outPath = join(mkdtempSync(join(tmpdir(), 'mino-brw-unit-')), 'capture.png');
  const large = Buffer.concat([PNG, Buffer.alloc(4096 - PNG.length)]);
  const url = 'https://example.com/';
  assert.equal(kind(await browser(writes(large), { maxScreenshotBytes: 1024 }).screenshot({ url, outPath })), 'failed');
  assert.equal(existsSync(outPath), false);
  assert.deepEqual(await browser(writes(large), { maxScreenshotBytes: 8192 }).screenshot({ url, outPath }), { kind: 'done', value: { path: outPath, bytes: 4096, width: 1280, height: 800 } });
  assert.deepEqual(readFileSync(outPath), large);
});

test('sweep removes only the containers of this installation’s browser label and confirms none is left', async () => {
  let listed = 'aaa mino-brw-a\nbbb mino-brw-b\n';
  const fake = fakePodman({ ps: () => { const out = listed; listed = ''; return ok(out); } });
  assert.equal(await browser(fake).sweep(), 'dead');
  const lists = fake.calls.filter(call => call[0] === 'ps');
  assert.ok(lists.every(call => call.join(' ') === 'ps -a --filter label=mino.browser=unit --format {{.ID}} {{.Names}}'), 'never mino.sandbox, never another instance');
  assert.deepEqual(fake.calls.filter(call => call[0] === 'rm'), [['rm', '-f', '-t', '0', 'aaa', 'bbb']]);
  assert.equal(await browser(fakePodman({ ps: () => ok('reste mino-brw-r\n') })).sweep(), 'unknown');
  assert.equal(await browser(fakePodman({ ps: () => fail(125) })).sweep(), 'unknown');
});

test('a sweep that overlaps a page never removes the container that page runs, only orphans', async () => {
  const removed = () => fake.calls.filter(call => call[0] === 'rm').flatMap(call => call.slice(4));
  const row = (args: string[], id: string, name: string) => args.includes('--format') ? `${id} ${name}` : id;
  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const fake: ReturnType<typeof fakePodman> = fakePodman({ page: { html: '<p>vivant</p>', hold }, ps: args => ok([
    ...[...fake.alive.keys()].map(name => row(args, name, name)),
    ...(removed().includes('ancien') ? [] : [row(args, 'ancien', 'mino-brw-ancien')]),
  ].join('\n')) });
  const sandbox = browser(fake);
  const pending = sandbox.snapshot({ url: 'https://example.com/' });
  while (fake.alive.size === 0) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(await sandbox.sweep(), 'dead', 'no orphan is left');
  assert.deepEqual(removed(), ['ancien'], 'only the orphan of an earlier run was removed');
  assert.equal(fake.alive.size, 1, 'the page’s container is still alive');
  release();
  assert.deepEqual(await pending, { kind: 'done', value: { url: 'https://example.com/', text: 'vivant', truncated: false } });
});

test('close stops the pages in flight, sweeps, and refuses later calls', async () => {
  const fake = fakePodman();
  const sandbox = browser(fake);
  const pending = sandbox.snapshot({ url: 'https://example.com/' });
  while (fake.runs().length === 0) await new Promise(resolve => setTimeout(resolve, 5));
  await sandbox.close();
  assert.equal(kind(await pending), 'cancelled');
  assert.equal(fake.alive.size, 0);
  assert.ok(fake.calls.some(call => call[0] === 'ps'), 'close swept');
  assert.equal(kind(await sandbox.snapshot({ url: 'https://example.com/' })), 'refused');
});

test('the browser exists only when MINO_BROWSER_IMAGE names an image', () => {
  assert.equal(browserFromEnv({}), null);
  assert.equal(browserFromEnv({ MINO_BROWSER_IMAGE: '  ' }), null);
  assert.notEqual(browserFromEnv({ MINO_BROWSER_IMAGE: 'localhost/chromium:test', MINO_DATA_DIR: mkdtempSync(join(tmpdir(), 'mino-brw-data-')) }), null);
});
