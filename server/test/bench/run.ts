import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, openSync, closeSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { arch, cpus, loadavg, release, totalmem, type } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserSessionRegistry, SessionDriver, SessionPage, SessionResult } from '../../src/browser-session.js';
import { noReveal, noTargets } from '../fixtures/fake-session-driver.js';
import { Plan, nearestRankPercentile, SCHEMA, type Footer, type Header, type Injection, type Scenario, type Trial } from './trace.js';

type Product = typeof import('../../src/browser-session.js');
type Op = Injection['op'];

export async function loadProduct(dist: string): Promise<{ product: Product; digest: string; root: string }> {
  const files = ['src/browser-session.js', 'src/browser-sandbox.js'].map(file => join(dist, file));
  const hash = createHash('sha256');
  for (const file of files) hash.update(readFileSync(file));
  const product = await import(pathToFileURL(files[0]!).href) as Product;
  return { product, digest: hash.digest('hex'), root: resolve(dist, '..', '..') };
}

type BoundaryCounters = { boundaryCalls: number; boundaryNs: bigint };

const now = () => process.hrtime.bigint();

type LegacyClick = (input: { selector: string }) => Promise<SessionResult>;
function legacyPage(page: SessionPage): page is SessionPage & { click: LegacyClick } {
  return typeof page.gesture !== 'function' && 'click' in page && typeof page.click === 'function';
}

function probeDriver(driver: SessionDriver, probe: BoundaryCounters | null): SessionDriver {
  if (!probe) return driver;
  const timed = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    const started = now();
    try {
      return await call(...args);
    } finally {
      probe.boundaryCalls += 1;
      probe.boundaryNs += now() - started;
    }
  };
  return {
    start: async input => {
      const started = await timed(driver.start)(input);
      if (!started.ok) return started;
      const page = started.value;
      const wrapped: SessionPage = {
        ...page,
        navigate: timed(page.navigate), input: timed(page.input),
        ...(legacyPage(page) ? { click: timed(page.click) } : { inspect: timed(page.inspect), gesture: timed(page.gesture) }),
        snapshot: timed(page.snapshot), screenshot: timed(page.screenshot), close: timed(page.close),
      };
      return { ok: true, value: wrapped };
    },
    pause: timed(driver.pause), unpause: timed(driver.unpause), sweep: timed(driver.sweep),
  };
}

async function sleep(ms: number): Promise<void> {
  const target = now() + BigInt(ms) * 1_000_000n;
  for (let left = ms; left > 0; left = Math.ceil(Number(target - now()) / 1e6)) {
    await new Promise<void>(done => setTimeout(done, left));
  }
}
const failure = (code: 'failed' | 'timeout') => ({ ok: false as const, code, message: 'panne injectée' });

function trialDriver(driver: SessionDriver, inject: readonly Injection[], state: { measuring: boolean; readTimeout: boolean }): SessionDriver {
  const calls = new Map<Op, number>();
  const faulted = <A extends unknown[], R>(op: Op, call: (...args: A) => Promise<R>, failed: (code: 'failed' | 'timeout') => R) => async (...args: A): Promise<R> => {
    if (!state.measuring) return call(...args);
    const n = (calls.get(op) ?? 0) + 1;
    calls.set(op, n);
    for (const fault of inject) {
      if (fault.op !== op || n % fault.every !== 0) continue;
      if (fault.kind !== 'delay') return failed(fault.kind === 'timeout' ? 'timeout' : 'failed');
      await sleep(fault.ms);
    }
    return call(...args);
  };
  return {
    ...driver,
    start: async input => {
      const started = await driver.start(input);
      if (!started.ok) return started;
      const page = started.value;
      const read = faulted('snapshot', page.snapshot, failure);
      return { ok: true, value: {
        ...page,
        ...(!inject.length ? {} : legacyPage(page)
          ? { click: faulted('click', page.click, failure) }
          : { gesture: faulted('click', page.gesture, failure) }),
        input: inject.length ? faulted('input', page.input, failure) : page.input,
        snapshot: async maxBytes => {
          const result = await read(maxBytes);
          state.readTimeout = !result.ok && result.code === 'timeout';
          return result;
        },
      } };
    },
  };
}

function fakeDriver(snapshotMs = 0): SessionDriver {
  let clicks = 0;
  const done = async (): Promise<{ ok: true; value: undefined }> => ({ ok: true, value: undefined });
  const click = async () => { clicks += 1; return done(); };
  return {
    start: async () => ({
      ok: true,
      value: {
        navigate: done, click,
        inspect: async () => ({ ok: true, value: { found: true, target: {
          role: 'button', name: 'go', context: '', box: { x: 0, y: 0, width: 400, height: 200 }, ref: {},
        }, facts: { visibleText: 'go', accessibleName: 'go', ariaLabel: '', role: 'button', href: '', pageHost: '', nearby: [] } } }),
        gesture: async (_target, _request, go) => {
          if (!go()) return { ok: true, value: { sent: false, reason: 'refus' } };
          clicks++;
          return { ok: true, value: { sent: true } };
        },
        input: async input => (input.kind === 'mouse' && input.type === 'click' ? click() : done()),
        snapshot: async () => {
          if (snapshotMs > 0) await sleep(snapshotMs);
          return { ok: true, value: { url: 'about:blank', text: `clics=${clicks}`, truncated: false } };
        },
        targets: noTargets,
        reveal: noReveal,
        screenshot: async () => ({ ok: false, code: 'failed', message: 'aucune capture dans le banc' }),
        close: async () => true,
      },
    }),
    pause: async () => true, unpause: async () => true, sweep: async () => 'dead',
  };
}

const PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<body style="margin:0;background:#fff">
<button id="go" style="position:absolute;left:0;top:0;width:400px;height:200px;border:0;background:#ccc" onclick="document.getElementById('count').textContent='clics='+(++window.clicks)">go</button>
<p id="count" style="position:absolute;top:400px">clics=0</p>
<script>window.clicks = 0</script>
</body>`)}`;
const SESSION = 'bench';

type Step = { outcome: 'ok' | 'error' | 'driver-timeout'; clicked: boolean };
const failed: Step = { outcome: 'error', clicked: false };
function report(result: SessionResult<unknown>, clicked = false): Step {
  return { outcome: result.ok ? 'ok' : result.code === 'timeout' ? 'driver-timeout' : 'error', clicked };
}

const SCENARIO_STEPS: Record<Scenario, (registry: BrowserSessionRegistry) => Promise<Step>> = {
  'chromium.snapshot': async registry => {
    const read = await registry.snapshot(SESSION);
    return read.ok && !/clics=\d+/.test(read.value.text) ? failed : report(read);
  },
  'chromium.click': async registry => {
    const hint = { selector: '#go' };
    if (typeof registry.inspect !== 'function') {
      const prior = registry as BrowserSessionRegistry & { click: (id: string, hint: { selector: string }) => Promise<SessionResult> };
      const clicked = await prior.click(SESSION, hint);
      return report(clicked, clicked.ok);
    }
    const proposal = await registry.inspect(SESSION, { action: 'click', intent: 'tester le geste', hint });
    if (!proposal.ok) return report(proposal);
    const pending = registry.askApproval(SESSION, proposal.value);
    const shown = registry.info(SESSION)?.approval;
    if (shown) registry.decideApproval(SESSION, shown.id, true);
    const answer = await pending;
    if (!answer.ok) return report(answer);
    const clicked = await registry.perform(SESSION, answer.value, () => true);
    return report(clicked, clicked.ok);
  },
  'takeover.cycle': async registry => {
    const lease = await registry.requestTakeover(SESSION, { controllerId: 'bench' });
    if (!lease.ok) return report(lease);
    const proof = { leaseId: lease.value.leaseId, generation: lease.value.generation };
    const clicked = await registry.dispatchInput(SESSION, { kind: 'mouse', x: 200, y: 100, type: 'click' }, proof);
    const released = await registry.releaseTakeover(SESSION, { reason: 'release', leaseId: proof.leaseId });
    if (!released.ok) await registry.releaseTakeover(SESSION, { reason: 'revoke' });
    if (!clicked.ok) return report(clicked);
    if (!released.ok) return report(released, true);
    return { outcome: /clics=\d+/.test(released.value.snapshot?.text ?? '') ? 'ok' : 'error', clicked: true };
  },
};

// Node's timer can fire early relative to hrtime, so recheck the monotonic deadline.
async function raceLimit(work: Promise<Step>, deadline: bigint): Promise<Step | null> {
  let timer: NodeJS.Timeout | undefined;
  const expire = (done: (value: null) => void) => {
    const left = Number(deadline - now()) / 1e6;
    if (left <= 0) done(null);
    else timer = setTimeout(() => expire(done), Math.ceil(left));
  };
  try {
    return await Promise.race([work, new Promise<null>(expire)]);
  } finally {
    clearTimeout(timer);
  }
}

const DRAIN_MS = 30_000;

async function drainTrial(result: Promise<Step>): Promise<Step> {
  const late = await raceLimit(result, now() + BigInt(DRAIN_MS) * 1_000_000n);
  if (late === null) throw new Error(`une opération n’a pas fini en ${DRAIN_MS} ms : la trace reste incomplète`);
  return late;
}

const MEDIA = /\.(png|jpe?g|webp|gif|bmp|webm|mp4|mkv|avi|mov|wav|ogg|opus|mp3|flac)$/i;
const MAGIC = [[0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8, 0xff], [0x1a, 0x45, 0xdf, 0xa3], [0x52, 0x49, 0x46, 0x46], [0x4f, 0x67, 0x67, 0x53]];

export function fileModificationTimes(roots: readonly string[], depth = 6): Map<string, number> {
  const files = new Map<string, number>();
  const walk = (dir: string, left: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && left > 0) walk(path, left - 1);
      else if (entry.isFile()) {
        try {
          files.set(path, statSync(path).mtimeMs);
        } catch {}
      }
    }
  };
  for (const root of roots) walk(root, depth);
  return files;
}

function isMedia(path: string): boolean {
  if (MEDIA.test(path)) return true;
  const head = Buffer.alloc(4);
  try {
    const fd = openSync(path, 'r');
    try {
      readSync(fd, head, 0, 4, 0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  return MAGIC.some(magic => magic.every((byte, at) => head[at] === byte));
}

export function mediaWrites(before: Map<string, number>, roots: readonly string[]): number {
  return [...fileModificationTimes(roots)].filter(([path, time]) => before.get(path) !== time && isMedia(path)).length;
}

const run = (command: string, args: string[]) => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60_000 });
  return result.status === 0 ? result.stdout.trim() : null;
};

function machineInfo(image: string | null): Pick<Header, 'machine' | 'versions'> {
  const words = (value: string) => value.replace(/[^A-Za-z0-9 ()._+,-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 96) || 'inconnu';
  const imageId = image ? run('podman', ['image', 'inspect', '--format', '{{.Id}}', image]) : null;
  const chromium = image ? run('podman', ['run', '--rm', '--network', 'none', image, 'chromium', '--version'])?.match(/\d+(\.\d+)+/)?.[0] ?? null : null;
  const podman = image ? run('podman', ['version', '--format', '{{.Client.Version}}']) : null;
  return {
    machine: {
      os: words(type()), release: words(release()), arch: words(arch()), cpuModel: words(cpus()[0]?.model ?? ''), cpus: cpus().length,
      memGiB: Math.round(totalmem() / 2 ** 30), load1: Math.round(loadavg()[0]! * 100) / 100,
    },
    versions: { node: words(process.version), podman: podman ? words(podman) : null, chromium, image: imageId && /^[0-9a-f]{64}$/.test(imageId) ? imageId : null },
  };
}

function productCommit(root: string): { sha: string | null; dirty: boolean } {
  const sha = run('git', ['-C', root, 'rev-parse', 'HEAD']);
  const dirty = run('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no']);
  return { sha: sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null, dirty: dirty === null || dirty.length > 0 };
}

function unavailable(root: string): Header['unavailable'] {
  const portal = existsSync(join(root, 'desktop', 'src', 'window-share.ts'));
  return [
    { feature: 'gnome.selection', reason: portal ? 'not-built-yet' : 'portal-absent' },
    { feature: 'lease.expiry' as const, reason: 'not-built-yet' as const },
  ];
}

async function calibrate(product: Product, knownDelayMs = 20, samples = 30): Promise<Omit<Header['calibration'], 'roundTripNs'>> {
  let resolutionNs = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < 10_000; i++) {
    const a = now();
    let b = now();
    while (b === a) b = now();
    resolutionNs = Math.min(resolutionNs, Number(b - a));
  }
  const probe: BoundaryCounters = { boundaryCalls: 0, boundaryNs: 0n };
  const mark = probeDriver(fakeDriver(), probe);
  const marks: number[] = [];
  for (let i = 0; i < 1_000; i++) {
    const started = now();
    await mark.pause('calibration');
    marks.push(Number(now() - started));
  }
  const timeOver = async (driver: SessionDriver) => {
    const registry = product.createBrowserSessionRegistry({ driver, allowDataUrlsForTest: true });
    const opened = await registry.open(SESSION, PAGE);
    if (!opened.ok) throw new Error(`calibration : ${opened.message}`);
    const durations: number[] = [];
    for (let i = 0; i < samples + 5; i++) {
      const started = now();
      const read = await registry.snapshot(SESSION);
      if (!read.ok) throw new Error(`calibration : ${read.message}`);
      if (i >= 5) durations.push(Number(now() - started));
    }
    await registry.closeAll();
    return durations;
  };
  const floor = await timeOver(fakeDriver());
  const floorP50Ns = nearestRankPercentile(floor, 0.5);
  const delayed = await timeOver(fakeDriver(knownDelayMs));
  const delayErrorP95Ns = nearestRankPercentile(delayed.map(value => Math.abs(value - floorP50Ns - knownDelayMs * 1e6)), 0.95);
  return { resolutionNs, markNs: nearestRankPercentile(marks, 0.95), floorP50Ns, floorP95Ns: nearestRankPercentile(floor, 0.95), knownDelayMs, delayErrorP95Ns };
}

export type RunOptions = {
  product: Product;
  digest: string;
  root: string;
  out: string;
  role: Header['role'];
  probe: Header['probe'];
  driver: 'chromium' | 'fake';
  image: string | null;
  scenarios: readonly Scenario[];
  warmup: number;
  trials: number;
  timeoutMs: number;
  inject: readonly Injection[];
  mediaWatchDirs: readonly string[];
};

export async function runPlan(options: RunOptions): Promise<void> {
  const { product, out, driver: kind, image, scenarios, warmup, trials, timeoutMs, inject } = options;
  if (existsSync(out)) throw new Error('le fichier de trace existe déjà : une trace ne se complète jamais');
  if (kind === 'chromium' && !image) throw new Error('MINO_BROWSER_IMAGE manque pour le pilote chromium');
  const plan = Plan.parse({ scenarios, warmup, trials, timeoutMs, inject });
  const runId = randomUUID();
  const write = (record: Header | Trial | Footer) => appendFileSync(out, `${JSON.stringify(record)}\n`, { flag: record.type === 'header' ? 'wx' : 'a', mode: 0o600 });
  const watched = [...options.mediaWatchDirs, dirname(resolve(out))];
  const before = fileModificationTimes(watched);
  const instanceId = `bench-${runId}`;
  const header = {
    run: runId, clockId: randomUUID(), pid: process.pid, role: options.role, probe: options.probe, driver: kind,
    product: { ...productCommit(options.root), digest: options.digest }, ...machineInfo(kind === 'chromium' ? image : null),
    plan,
    unavailable: unavailable(options.root),
  };
  const calibration = await calibrate(product);

  const base = kind === 'chromium'
    ? product.podmanSessionDriver({ image: image!, instanceId, network: 'none', stopGraceMs: 2_000 })
    : fakeDriver();
  const probe: BoundaryCounters | null = options.probe === 'on' ? { boundaryCalls: 0, boundaryNs: 0n } : null;
  const state = { measuring: false, readTimeout: false };
  const registry = product.createBrowserSessionRegistry({ driver: probeDriver(trialDriver(base, inject, state), probe), allowDataUrlsForTest: true, idleMs: 3_600_000 });
  const tally = { trials: 0, ok: 0, errors: 0, timeouts: 0 };
  let expected = 0;
  let observed = -1;
  try {
    const opened = await registry.open(SESSION, PAGE);
    if (!opened.ok) throw new Error(`la session ne s’ouvre pas : ${opened.message}`);
    const roundTripNs: number[] = [];
    for (let i = 0; i < 10; i++) {
      const started = now();
      const read = await registry.snapshot(SESSION);
      roundTripNs.push(Number(now() - started));
      if (!read.ok || !/clics=0\b/.test(read.value.text)) throw new Error('étalonnage sans compteur à zéro');
    }
    write({ ...header, clickPath: typeof registry.inspect === 'function' ? 'approval' : 'direct', type: 'header', schema: SCHEMA, calibration: { ...calibration, roundTripNs } });
    state.measuring = true;
    for (const scenario of scenarios) {
      for (const [phase, total] of [['warmup', warmup], ['measure', trials]] as const) {
        for (let index = 0; index < total; index++) {
          if (probe) Object.assign(probe, { boundaryCalls: 0, boundaryNs: 0n });
          state.readTimeout = false;
          const started = now();
          const deadline = started + BigInt(timeoutMs) * 1_000_000n;
          const step = SCENARIO_STEPS[scenario](registry);
          const first = await raceLimit(step, deadline);
          const end = now();
          const ns = Number(end - started);
          const boundary = probe ? { boundaryCalls: probe.boundaryCalls, boundaryNs: Number(probe.boundaryNs) } : {};
          const outcome = !first || end >= deadline ? 'timeout' : state.readTimeout ? 'driver-timeout' : first.outcome;
          const { clicked } = first ?? await drainTrial(step);
          if (clicked) expected += 1;
          tally.trials += 1;
          tally[outcome === 'ok' ? 'ok' : outcome === 'error' ? 'errors' : 'timeouts'] += 1;
          write({ type: 'trial', run: runId, scenario, phase, index, outcome, ns, clicked, ...boundary });
        }
      }
    }
    state.measuring = false;
    const page = await registry.snapshot(SESSION);
    observed = page.ok ? Number(/clics=(\d+)/.exec(page.value.text)?.[1] ?? -1) : -1;
  } finally {
    await registry.closeAll();
  }
  if (observed < 0) throw new Error('le compteur de la page est illisible : l’effet n’est pas constaté');
  const containersLeft = kind === 'chromium'
    ? (run('podman', ['ps', '-a', '--filter', `label=${product.BROWSER_SESSION_LABEL}=${instanceId}`, '--format', '{{.Names}}']) ?? 'inconnu').split('\n').filter(Boolean).length
    : 0;
  write({
    type: 'footer', run: runId, ...tally, mediaWrites: mediaWrites(before, watched), containersLeft,
    effects: { expected, observed },
  });
}
