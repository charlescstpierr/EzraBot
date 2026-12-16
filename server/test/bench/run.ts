import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, openSync, closeSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { arch, cpus, loadavg, release, totalmem, type } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserSessionRegistry, SessionDriver, SessionPage } from '../../src/browser-session.js';
import { percentile, SCHEMA, type Footer, type Header, type Injection, type Scenario, type Trial } from './trace.js';

type Product = typeof import('../../src/browser-session.js');
type Op = Injection['op'];

/** The product under test: the compiled `browser-session.js` of one checkout's `server/dist`, so main and the branch run under the same bench. */
export async function loadProduct(dist: string): Promise<{ product: Product; digest: string; root: string }> {
  const files = ['src/browser-session.js', 'src/browser-sandbox.js'].map(file => join(dist, file));
  const hash = createHash('sha256');
  for (const file of files) hash.update(readFileSync(file));
  const product = await import(pathToFileURL(files[0]!).href) as Product;
  return { product, digest: hash.digest('hex'), root: resolve(dist, '..', '..') };
}

/** Time spent behind the driver: Podman and the DevTools pipe. Only counters, no argument and no result. */
type Probe = { calls: number; ns: bigint };

const now = () => process.hrtime.bigint();

/** Wraps every call that leaves the process. With no probe, the driver is returned as is. */
function probeDriver(driver: SessionDriver, probe: Probe | null): SessionDriver {
  if (!probe) return driver;
  const timed = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    const started = now();
    try {
      return await call(...args);
    } finally {
      probe.calls += 1;
      probe.ns += now() - started;
    }
  };
  return {
    start: async input => {
      const started = await timed(driver.start)(input);
      if (!started.ok) return started;
      const page = started.value;
      const wrapped: SessionPage = {
        navigate: timed(page.navigate), click: timed(page.click), type: timed(page.type), input: timed(page.input),
        snapshot: timed(page.snapshot), screenshot: timed(page.screenshot), close: timed(page.close),
      };
      return { ok: true, value: wrapped };
    },
    pause: timed(driver.pause), unpause: timed(driver.unpause), sweep: timed(driver.sweep),
  };
}

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const FAILED = { ok: false as const, code: 'failed' as const, message: 'panne injectée' };

/**
 * Known faults at the driver boundary. Each injection fires on every `every`-th call of its operation: `delay` waits `ms`
 * before the real call, so a delay past the trial's limit gives a timeout; `error` answers `failed` and never reaches Chromium.
 */
function faultDriver(driver: SessionDriver, inject: readonly Injection[]): SessionDriver {
  if (inject.length === 0) return driver;
  const calls = new Map<Op, number>();
  const faulted = <A extends unknown[], R>(op: Op, call: (...args: A) => Promise<R>, failed: () => R) => async (...args: A): Promise<R> => {
    const n = (calls.get(op) ?? 0) + 1;
    calls.set(op, n);
    for (const fault of inject) {
      if (fault.op !== op || n % fault.every !== 0) continue;
      if (fault.kind === 'error') return failed();
      await sleep(fault.ms);
    }
    return call(...args);
  };
  const failure = () => FAILED;
  const no = () => false;
  return {
    start: faulted('start', async input => {
      const started = await driver.start(input);
      if (!started.ok) return started;
      const page = started.value;
      const wrapped: SessionPage = {
        navigate: faulted('navigate', page.navigate, failure), click: faulted('click', page.click, failure), type: faulted('type', page.type, failure),
        input: faulted('input', page.input, failure), snapshot: faulted('snapshot', page.snapshot, failure),
        screenshot: faulted('screenshot', page.screenshot, failure), close: faulted('close', page.close, no),
      };
      return { ok: true, value: wrapped };
    }, failure),
    pause: faulted('pause', driver.pause, no), unpause: faulted('unpause', driver.unpause, no), sweep: faulted('sweep', driver.sweep, () => 'unknown' as const),
  };
}

/** A driver with no container that answers at once, or after `snapshotMs`: the floor and the known delay of the calibration. */
function nullDriver(snapshotMs = 0, clicks = { count: 0 }): SessionDriver {
  const done = async (): Promise<{ ok: true; value: undefined }> => ({ ok: true, value: undefined });
  const click = async () => { clicks.count += 1; return done(); };
  return {
    start: async () => ({
      ok: true,
      value: {
        navigate: done, click, type: done,
        input: async input => (input.kind === 'mouse' && input.type === 'click' ? click() : done()),
        snapshot: async () => {
          if (snapshotMs > 0) await sleep(snapshotMs);
          return { ok: true, value: { url: 'about:blank', text: `clics=${clicks.count}`, truncated: false } };
        },
        screenshot: async () => ({ ok: false, code: 'failed', message: 'aucune capture dans le banc' }),
        close: async () => true,
      },
    }),
    pause: async () => true, unpause: async () => true, sweep: async () => 'dead',
  };
}

/** The synthetic page: one button that counts its clicks. No network, no personal data. */
const PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<body style="margin:0;background:#fff">
<button id="go" style="position:absolute;left:0;top:0;width:400px;height:200px;border:0;background:#ccc" onclick="document.getElementById('count').textContent='clics='+(++window.clicks)">go</button>
<p id="count" style="position:absolute;top:400px">clics=0</p>
<script>window.clicks = 0</script>
</body>`)}`;
const SESSION = 'bench';

type Step = { result: Promise<boolean>; clicks: boolean };

/** One operation per scenario. `result` is true when the product reports success. */
const SCENARIO_STEPS: Record<Scenario, (registry: BrowserSessionRegistry) => Step> = {
  'chromium.snapshot': registry => ({ result: registry.snapshot(SESSION).then(result => result.ok), clicks: false }),
  'chromium.click': registry => ({ result: registry.click(SESSION, { selector: '#go' }).then(result => result.ok), clicks: true }),
  'takeover.cycle': registry => ({
    clicks: true,
    result: (async () => {
      const lease = await registry.requestTakeover(SESSION, { controllerId: 'bench' });
      if (!lease.ok) return false;
      const proof = { leaseId: lease.value.leaseId, generation: lease.value.generation };
      const clicked = await registry.dispatchInput(SESSION, { kind: 'mouse', x: 200, y: 100, type: 'click' }, proof);
      const released = await registry.releaseTakeover(SESSION, { reason: 'release', leaseId: proof.leaseId });
      if (!released.ok) await registry.releaseTakeover(SESSION, { reason: 'revoke' });
      return clicked.ok && released.ok;
    })(),
  }),
};

/**
 * `work`'s answer, false if it throws, or `late` once `ms` pass on the monotonic clock. Node can fire a timer up to a
 * millisecond early against `hrtime`, so an early timer waits for the rest: a timeout never lasts less than its limit.
 */
async function raceLimit<L>(work: Promise<boolean>, ms: number, late: L): Promise<boolean | L> {
  const deadline = now() + BigInt(ms) * 1_000_000n;
  let timer: NodeJS.Timeout | undefined;
  const expire = (done: (value: L) => void) => {
    const left = Number(deadline - now()) / 1e6;
    if (left <= 0) done(late);
    else timer = setTimeout(() => expire(done), Math.ceil(left));
  };
  try {
    return await Promise.race([work.catch(() => false), new Promise<L>(expire)]);
  } finally {
    clearTimeout(timer);
  }
}

/** An operation the bench stopped waiting for still has to finish before the next trial, so trials never overlap. */
const SETTLE_MS = 30_000;

async function settle(result: Promise<boolean>): Promise<boolean> {
  const late = await raceLimit(result, SETTLE_MS, null);
  if (late === null) throw new Error(`une opération n’a pas fini en ${SETTLE_MS} ms : la trace reste incomplète`);
  return late;
}

const MEDIA = /\.(png|jpe?g|webp|gif|bmp|webm|mp4|mkv|avi|mov|wav|ogg|opus|mp3|flac)$/i;
const MAGIC = [[0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8, 0xff], [0x1a, 0x45, 0xdf, 0xa3], [0x52, 0x49, 0x46, 0x46], [0x4f, 0x67, 0x67, 0x53]];

/** Files under `roots` with their modification time, so a later scan finds what the run wrote. */
export function scanFiles(roots: readonly string[], depth = 6): Map<string, number> {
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

/** New or changed files under `roots` since `before` that are images, video or sound, by name or by their first bytes. */
export function mediaWrites(before: Map<string, number>, roots: readonly string[]): number {
  return [...scanFiles(roots)].filter(([path, time]) => before.get(path) !== time && isMedia(path)).length;
}

const run = (command: string, args: string[]) => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60_000 });
  return result.status === 0 ? result.stdout.trim() : null;
};

/** Machine and versions, with no host name, account, path or address. */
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

/** The checkout of the product: its commit and whether tracked files differ from it. */
function productCommit(root: string): { sha: string | null; dirty: boolean } {
  const sha = run('git', ['-C', root, 'rev-parse', 'HEAD']);
  const dirty = run('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no']);
  return { sha: sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null, dirty: dirty === null || dirty.length > 0 };
}

/** GNOME selection replays once #270 adds its portal module to the desktop app. Lease expiry under load waits for lot A. */
function unavailable(root: string): Header['unavailable'] {
  const desktop = join(root, 'desktop', 'src');
  const portal = existsSync(desktop) && readdirSync(desktop).some(file => /portal/i.test(file));
  return [
    ...(portal ? [] : [{ feature: 'gnome.selection' as const, reason: 'portal-absent' as const }]),
    { feature: 'lease.expiry' as const, reason: 'not-built-yet' as const },
  ];
}

/**
 * The round trip with a known answer: the floor of the registry over a driver that answers at once, then the same call
 * over a driver that waits `knownDelayMs`. `errorNs` bounds how far a measured delay strays from floor plus the known delay.
 */
async function calibrate(product: Product, knownDelayMs = 20, samples = 30): Promise<Header['calibration']> {
  let resolutionNs = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < 10_000; i++) {
    const a = now();
    let b = now();
    while (b === a) b = now();
    resolutionNs = Math.min(resolutionNs, Number(b - a));
  }
  const probe: Probe = { calls: 0, ns: 0n };
  const mark = probeDriver(nullDriver(), probe);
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
  const floor = await timeOver(nullDriver());
  const floorP50Ns = percentile(floor, 0.5);
  const delayed = await timeOver(nullDriver(knownDelayMs));
  const errorNs = percentile(delayed.map(value => Math.abs(value - floorP50Ns - knownDelayMs * 1e6)), 0.95);
  return { resolutionNs, markNs: percentile(marks, 0.95), floorP50Ns, floorP95Ns: percentile(floor, 0.95), knownDelayMs, errorNs };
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
  /** Folders checked for new image, video or sound files after the run. */
  watch: readonly string[];
  /** Test only: the fake driver's clicks, so its page can show them. */
  fakeClicks?: { count: number };
};

/** Runs one plan and writes its trace line by line: a run that stops early leaves a trace with no footer, which `parseTrace` refuses. */
export async function runPlan(options: RunOptions): Promise<void> {
  const { product, out, driver: kind, image, scenarios, warmup, trials, timeoutMs, inject } = options;
  if (existsSync(out)) throw new Error('le fichier de trace existe déjà : une trace ne se complète jamais');
  if (kind === 'chromium' && !image) throw new Error('MINO_BROWSER_IMAGE manque pour le pilote chromium');
  const runId = randomUUID();
  const write = (record: Header | Trial | Footer) => appendFileSync(out, `${JSON.stringify(record)}\n`, { flag: 'a' });
  const watched = [...options.watch, dirname(resolve(out))];
  const before = scanFiles(watched);
  const instanceId = `bench-${runId}`;
  const header: Header = {
    type: 'header', schema: SCHEMA, run: runId, clock: randomUUID(), pid: process.pid, role: options.role, probe: options.probe, driver: kind,
    product: { ...productCommit(options.root), digest: options.digest }, ...machineInfo(kind === 'chromium' ? image : null),
    plan: { scenarios: [...scenarios], warmup, trials, timeoutMs, inject: [...inject] },
    calibration: await calibrate(product),
    unavailable: unavailable(options.root),
  };
  write(header);

  const base = kind === 'chromium'
    ? product.podmanSessionDriver({ image: image!, instanceId, network: 'none', stopGraceMs: 2_000 })
    : nullDriver(0, options.fakeClicks ?? { count: 0 });
  const probe: Probe | null = options.probe === 'on' ? { calls: 0, ns: 0n } : null;
  const registry = product.createBrowserSessionRegistry({ driver: probeDriver(faultDriver(base, inject), probe), allowDataUrlsForTest: true, idleMs: 3_600_000 });
  const tally = { trials: 0, ok: 0, errors: 0, timeouts: 0 };
  let expected = 0;
  let observed = -1;
  try {
    const opened = await registry.open(SESSION, PAGE);
    if (!opened.ok) throw new Error(`la session ne s’ouvre pas : ${opened.message}`);
    for (const scenario of scenarios) {
      for (const [phase, total] of [['warmup', warmup], ['measure', trials]] as const) {
        for (let index = 0; index < total; index++) {
          if (probe) Object.assign(probe, { calls: 0, ns: 0n });
          const started = now();
          const step = SCENARIO_STEPS[scenario](registry);
          const first = await raceLimit(step.result, timeoutMs, 'timeout' as const);
          const ns = Number(now() - started);
          const boundary = probe ? { boundaryCalls: probe.calls, boundaryNs: Number(probe.ns) } : {};
          const outcome = first === 'timeout' ? 'timeout' : first ? 'ok' : 'error';
          const succeeded = first === 'timeout' ? await settle(step.result) : first;
          if (step.clicks && succeeded) expected += 1;
          tally.trials += 1;
          tally[outcome === 'ok' ? 'ok' : outcome === 'error' ? 'errors' : 'timeouts'] += 1;
          write({ type: 'trial', run: runId, scenario, phase, index, outcome, ns, ...boundary });
        }
      }
    }
    const page = await registry.snapshot(SESSION);
    observed = page.ok ? Number(/clics=(\d+)/.exec(page.value.text)?.[1] ?? -1) : -1;
  } finally {
    await registry.closeAll();
  }
  const containersLeft = kind === 'chromium'
    ? (run('podman', ['ps', '-a', '--filter', `label=${product.BROWSER_SESSION_LABEL}=${instanceId}`, '--format', '{{.Names}}']) ?? 'inconnu').split('\n').filter(Boolean).length
    : 0;
  write({
    type: 'footer', run: runId, ...tally, mediaWrites: mediaWrites(before, watched), containersLeft,
    effects: { expected, observed: Math.max(observed, 0) },
  });
  if (observed < 0) throw new Error('le compteur de la page est illisible : l’effet n’est pas constaté');
}
