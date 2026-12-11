import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { closeSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { cdpPipe, type CdpPipe } from './cdp-pipe.js';
import { podmanAt, runPodman, sandboxInstanceId, type Podman, type PodmanChannel, type PodmanResult } from './sandbox.js';

export const BROWSER_LABEL = 'mino.browser';
const ADMIN_TIMEOUT_MS = 30_000;
const PAGE_TIMEOUT_MS = 30_000;
/** How long a stop waits for the Podman client to end before it removes the container again. */
const REMOVE_RETRY_MS = 250;
const SNAPSHOT_BYTES = 64 * 1024;
const SNAPSHOT_MAX_BYTES = 1024 * 1024;
/** The raw DOM Chromium hands back, kept whole up to this many UTF-16 units so a large script never pushes the visible text out. */
const DOM_CAPTURE_UNITS = 2 * 1024 * 1024;
/** One DevTools message: the captured DOM, JSON-escaped, fits with room to spare. */
const CDP_FRAME_BYTES = 16 * 1024 * 1024;
const SCREENSHOT_MAX_BYTES = 8 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WINDOW = { width: { min: 320, max: 3840, initial: 1280 }, height: { min: 240, max: 2160, initial: 800 } } as const;

const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) BLOCKED.addSubnet(network, prefix, 'ipv4');
// `::/96` holds `::` and `::1`. BlockList already checks an IPv4-mapped address against the IPv4 rules.
for (const [network, prefix] of [
  ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) BLOCKED.addSubnet(network, prefix, 'ipv6');

/** True for anything but a public unicast address, including text that is not an address. */
export function blockedAddress(address: string): boolean {
  const family = isIP(address);
  return family === 0 || BLOCKED.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

const blockedName = (host: string) =>
  !host.includes('.') || host.endsWith('.') || host === 'localhost' || host.endsWith('.localhost') || host === 'host.containers.internal' || host === 'host.docker.internal';

/** `host` has no brackets; `literal` is set when the URL names an IP address. */
export type BrowserUrl = { href: string; host: string; literal: string | null };
export type UrlCheck = { ok: true; url: BrowserUrl } | { ok: false; reason: string };

/** Only an http or https URL with no credentials whose host is a public name or a public unicast address. */
export function validateBrowserUrl(raw: string): UrlCheck {
  let url: URL;
  try { url = new URL(raw); } catch { return { ok: false, reason: 'Cette adresse n’est pas une URL valide.' }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: `Le navigateur ouvre seulement les adresses http et https, pas « ${url.protocol} ».` };
  if (url.username || url.password) return { ok: false, reason: 'Le navigateur refuse une adresse qui contient un identifiant ou un mot de passe.' };
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (!host) return { ok: false, reason: 'Cette adresse n’a pas d’hôte.' };
  const literal = isIP(host) ? host : null;
  if (literal ? blockedAddress(literal) : blockedName(host)) return { ok: false, reason: `L’hôte « ${host} » est local, privé ou réservé. Le navigateur ouvre seulement des adresses publiques.` };
  return { ok: true, url: { href: url.href, host, literal } };
}

export type Lookup = (host: string) => Promise<readonly { address: string; family: number }[]>;
const systemLookup: Lookup = host => dnsLookup(host, { all: true, verbatim: true });

declare const pinned: unique symbol;
/** A checked URL and the public address Chromium must use for its host. Only `resolveSafeBrowserTarget` builds one. */
export type BrowserTarget = Readonly<BrowserUrl & { address: string }> & { readonly [pinned]: true };
export type TargetCheck = { ok: true; target: BrowserTarget } | { ok: false; reason: string };

/** Fails closed when the name does not resolve or when any of its addresses is not public. */
export async function resolveSafeBrowserTarget(raw: string, lookup: Lookup = systemLookup): Promise<TargetCheck> {
  const check = validateBrowserUrl(raw);
  if (!check.ok) return check;
  const { url } = check;
  const pin = (address: string): TargetCheck => ({ ok: true, target: { ...url, address } as BrowserTarget });
  if (url.literal) return pin(url.literal);
  let answers: readonly { address: string }[];
  try { answers = await lookup(url.host); } catch { return { ok: false, reason: `Le nom « ${url.host} » ne se résout pas.` }; }
  const first = answers[0];
  if (!first) return { ok: false, reason: `Le nom « ${url.host} » ne se résout vers aucune adresse.` };
  const blocked = answers.find(answer => blockedAddress(answer.address));
  if (blocked) return { ok: false, reason: `Le nom « ${url.host} » se résout vers ${blocked.address}, une adresse locale, privée ou réservée.` };
  return pin(first.address);
}

/**
 * Chromium resolves the target's host to the checked address and nothing else: a redirect, a frame or a subresource
 * toward any other host, IP literals included, fails to resolve. Measured with Chromium 1254.
 */
export function resolverRules(target: Pick<BrowserTarget, 'host' | 'address'>): string {
  return `MAP ${target.host} ${isIP(target.address) === 6 ? `[${target.address}]` : target.address},MAP * ~NOTFOUND`;
}

export type BrowserSpec = {
  name: string;
  /** The label key that ties the container to `instanceId`; the one-shot browser's by default. */
  label?: string;
  instanceId: string;
  image: string;
  /** The executable and its first arguments, set as the entrypoint so the image's own entrypoint never runs. */
  command: readonly string[];
  args: readonly string[];
  /** `public`: user-mode network with no route to the host's loopback. */
  network: 'none' | 'public';
  /** A private host folder, mounted alone at /out. */
  out?: string;
  relabel?: boolean;
  /** Hands the client's descriptors 3 and 4 to Chromium for `--remote-debugging-pipe`. */
  channel?: boolean;
};

const BROWSER_ENV = ['HOME=/tmp', 'XDG_CONFIG_HOME=/tmp/.config', 'XDG_CACHE_HOME=/tmp/.cache'];

/** No host variable, proxy, image volume or capability, a read-only root with a noexec /tmp, and no mount but /out. */
export function browserPodmanArgs(spec: BrowserSpec): string[] {
  return [
    'run', '--rm', '--pull=never', '--name', spec.name, '--label', `${spec.label ?? BROWSER_LABEL}=${spec.instanceId}`,
    spec.network === 'none' ? '--network=none' : '--network=slirp4netns:allow_host_loopback=false',
    '--read-only', '--read-only-tmpfs=false', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m', '--shm-size=256m',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=1024m', '--userns=keep-id',
    '--http-proxy=false', '--image-volume=ignore',
    ...(spec.out ? ['-v', `${spec.out}:/out:rw${spec.relabel ? ',Z' : ''}`] : []),
    ...(spec.channel ? ['--preserve-fds=2'] : []),
    ...BROWSER_ENV.flatMap(pair => ['-e', pair]),
    '--entrypoint', JSON.stringify(spec.command), '--', spec.image, ...spec.args,
  ];
}

export const CHROMIUM_FLAGS = [
  '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-breakpad', '--no-proxy-server', '--user-data-dir=/tmp/chromium',
  // WebRTC opens UDP sockets outside the host resolver rules; with no proxy, this leaves it no UDP at all.
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
/** Elements whose content is never shown, removed like `hidden` ones even when nested. */
const INERT_ELEMENTS = new Set(['noscript', 'template']);
/** Elements whose content is raw text, dropped up to their closing tag. */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style']);

type Token = { kind: 'text'; text: string } | { kind: 'tag'; close: boolean; name: string; hidden: boolean };

const isSpace = (char: string | undefined) => char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f';
const isLetter = (char: string | undefined) => char !== undefined && /[a-z]/i.test(char);

/**
 * Splits HTML into text and tags as the HTML tokenizer does: a `>` or `<` inside a quoted attribute value stays in its tag,
 * comments and `<!...>` or `<?...>` markup give no text, and `script` and `style` content is skipped to its closing tag.
 * A tag, comment or quoted value left open hides the rest.
 */
function* htmlTokens(html: string): Generator<Token> {
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open < 0) { yield { kind: 'text', text: html.slice(at) }; return; }
    if (open > at) yield { kind: 'text', text: html.slice(at, open) };
    const next = html[open + 1];
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 2);
      if (end < 0) return;
      at = end + 3;
    } else if (next === '!' || next === '?' || (next === '/' && !isLetter(html[open + 2]))) {
      const end = html.indexOf('>', open + 1);
      if (end < 0) return;
      at = end + 1;
    } else if (isLetter(next) || (next === '/' && isLetter(html[open + 2]))) {
      const close = next === '/';
      let i = open + (close ? 2 : 1);
      const nameStart = i;
      while (i < html.length && !isSpace(html[i]) && html[i] !== '/' && html[i] !== '>') i += 1;
      const name = html.slice(nameStart, i).toLowerCase();
      let hidden = false;
      for (;;) {
        while (isSpace(html[i]) || html[i] === '/') i += 1;
        if (i >= html.length) return;
        if (html[i] === '>') break;
        const attrStart = i;
        i += 1;
        while (i < html.length && !isSpace(html[i]) && html[i] !== '/' && html[i] !== '>' && html[i] !== '=') i += 1;
        if (html.slice(attrStart, i).toLowerCase() === 'hidden') hidden = true;
        while (isSpace(html[i])) i += 1;
        if (html[i] !== '=') continue;
        i += 1;
        while (isSpace(html[i])) i += 1;
        const quote = html[i];
        if (quote === '"' || quote === '\'') {
          const end = html.indexOf(quote, i + 1);
          if (end < 0) return;
          i = end + 1;
        } else {
          while (i < html.length && !isSpace(html[i]) && html[i] !== '>') i += 1;
        }
      }
      at = i + 1;
      if (!close && RAW_TEXT_ELEMENTS.has(name)) {
        const end = new RegExp(`</${name}[\\s/>]`, 'gi');
        end.lastIndex = at;
        const found = end.exec(html);
        if (!found) return;
        const tagEnd = html.indexOf('>', found.index);
        if (tagEnd < 0) return;
        at = tagEnd + 1;
        continue;
      }
      yield { kind: 'tag', close, name, hidden };
    } else {
      yield { kind: 'text', text: '<' };
      at = open + 1;
      continue;
    }
    yield { kind: 'text', text: ' ' };
  }
}

/**
 * The page's visible text: scripts, styles, comments and markup removed, each `template` and `noscript` element and each
 * element that carries a `hidden` attribute removed with all it contains, nested copies included, entities decoded,
 * spaces collapsed, cut at `maxBytes` of UTF-8. An element left open hides the rest.
 */
export function domText(html: string, maxBytes: number): { text: string; truncated: boolean } {
  let kept = '';
  let skip: { name: string; depth: number } | null = null;
  for (const token of htmlTokens(html)) {
    if (token.kind === 'text') { if (!skip) kept += token.text; continue; }
    const { close, name, hidden } = token;
    if (skip) {
      if (name === skip.name) skip.depth += close ? -1 : 1;
      if (skip.depth === 0) skip = null;
      continue;
    }
    if (close || VOID_ELEMENTS.has(name)) continue;
    if (INERT_ELEMENTS.has(name) || hidden) skip = { name, depth: 1 };
  }
  const text = kept
    .replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/gi, (_, entity: string) => decodeEntity(entity.toLowerCase()))
    .replace(/\s+/g, ' ')
    .trim();
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true };
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ' };
function decodeEntity(entity: string): string {
  if (!entity.startsWith('#')) return NAMED[entity] ?? '';
  const code = entity.startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
  return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : '�';
}

export type BrowserStatus = { state: 'ready'; image: string } | { state: 'unavailable'; reason: string };
/** `dead`: after the removal, Podman listed no container of this instance but those this process still runs. */
export type BrowserLiveness = 'dead' | 'unknown';
/**
 * `refused`: nothing ran. `failed`: Chromium ran and gave no usable result. `timeout` and `cancelled` only once Podman
 * confirms the container is gone; otherwise `unknown`.
 */
export type BrowserOutcome<T> =
  | { kind: 'done'; value: T }
  | { kind: 'refused'; message: string }
  | { kind: 'failed'; message: string }
  | { kind: 'timeout' }
  | { kind: 'cancelled' }
  | { kind: 'unknown'; message: string };

type PageInput = { url: string; timeoutMs?: number; signal?: AbortSignal; offline?: boolean };
export type SnapshotInput = PageInput & { maxBytes?: number };
export type ScreenshotInput = PageInput & { outPath: string; width?: number; height?: number };
/** `url` is the address of the document read, after any redirect; `requestedUrl` is there only when it differs. */
export type Snapshot = { url: string; requestedUrl?: string; text: string; truncated: boolean };
export type Screenshot = { path: string; bytes: number; width: number; height: number };

export type BrowserRuntime = {
  /** Never pulls: an absent image or a Podman that is not rootless leaves the browser unavailable. */
  status(): Promise<BrowserStatus>;
  snapshot(input: SnapshotInput): Promise<BrowserOutcome<Snapshot>>;
  screenshot(input: ScreenshotInput): Promise<BrowserOutcome<Screenshot>>;
  /** Removes every container that carries this instance's browser label, orphans of an earlier run included, but never one a call of this process still runs. */
  sweep(): Promise<BrowserLiveness>;
  /** Stops the calls in flight, then sweeps. */
  close(): Promise<void>;
};

export type BrowserSandboxOptions = {
  image: string;
  /** Stable across restarts and distinct per installation, like the sandbox's. */
  instanceId: string;
  /** The Chromium executable inside the image. */
  command?: readonly string[];
  relabel?: boolean;
  podman?: Podman;
  /** The Podman binary when `podman` is absent: a name in `PATH` or an absolute path. `podman` by default. */
  podmanBin?: string;
  lookup?: Lookup;
  stopGraceMs?: number;
  adminTimeoutMs?: number;
  maxScreenshotBytes?: number;
};

/** An offline call checks the URL but resolves nothing, so it has no address to pin. */
type Destination = BrowserUrl | BrowserTarget;
type Launch = { args: string[]; network: BrowserSpec['network']; out?: string; channel?: (io: PodmanChannel) => void; signal: AbortSignal; deadline: number };
type Ran = { kind: 'exited'; result: PodmanResult } | Exclude<BrowserOutcome<never>, { kind: 'done' }>;
type Stopped = { kind: 'cancelled' } | { kind: 'timeout' };

/** One Chromium run: its arguments, the DevTools channel it opens if any, and how its result reads once it exited 0. */
type Plan<T> = { args: string[]; channel?: (io: PodmanChannel) => void; finish(result: PodmanResult): BrowserOutcome<T> | Promise<BrowserOutcome<T>> };

/** `url` is `location.href` read in the same evaluation as the DOM, so the text and its address always belong together. */
type PageRead = { ok: true; url: string; html: string; truncated: boolean } | { ok: false; message: string };

/** Runs in an isolated world: the page's own scripts cannot replace what it calls. */
const READ_PAGE = `(() => {
  const doctype = document.doctype ? new XMLSerializer().serializeToString(document.doctype) : '';
  const html = doctype + (document.documentElement ? document.documentElement.outerHTML : '');
  return { url: location.href, html: html.slice(0, ${DOM_CAPTURE_UNITS}), truncated: html.length > ${DOM_CAPTURE_UNITS} };
})()`;

const Created = z.object({ targetId: z.string() });
const Attached = z.object({ sessionId: z.string() });
const Navigated = z.object({ frameId: z.string(), errorText: z.string().optional() });
const World = z.object({ executionContextId: z.number() });
const Evaluated = z.object({ result: z.object({ value: z.object({ url: z.string(), html: z.string(), truncated: z.boolean() }) }) });

export function expect<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('réponse DevTools inattendue');
  return parsed.data;
}

/** The address and DOM of the frame's document, read together from an isolated world. */
export async function readDom(cdp: CdpPipe, sessionId: string, frameId: string): Promise<{ url: string; html: string; truncated: boolean }> {
  const { executionContextId } = expect(World, await cdp.send('Page.createIsolatedWorld', { frameId, worldName: 'mino-lecture' }, sessionId));
  const { result } = expect(Evaluated, await cdp.send('Runtime.evaluate', { expression: READ_PAGE, contextId: executionContextId, returnByValue: true }, sessionId));
  return result.value;
}

/** Opens `href` in a new tab, waits for its load event, then reads its address and its DOM together. Always asks Chromium to close. */
async function readPage(io: PodmanChannel, href: string): Promise<PageRead> {
  const cdp = cdpPipe(io, CDP_FRAME_BYTES);
  try {
    const { targetId } = expect(Created, await cdp.send('Target.createTarget', { url: 'about:blank' }));
    const { sessionId } = expect(Attached, await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
    await cdp.send('Page.enable', {}, sessionId);
    const loaded = cdp.next('Page.loadEventFired', sessionId);
    loaded.catch(() => {});
    const navigated = expect(Navigated, await cdp.send('Page.navigate', { url: href }, sessionId));
    if (navigated.errorText) return { ok: false, message: `Chromium n’a pas pu ouvrir la page (${navigated.errorText}).` };
    await loaded;
    return { ok: true, ...await readDom(cdp, sessionId, navigated.frameId) };
  } catch (error) {
    return { ok: false, message: `Le pilotage de Chromium a échoué : ${(error as Error).message}.` };
  } finally {
    cdp.send('Browser.close').catch(() => {});
  }
}

/**
 * The visible text with the address it was read at. A page that ended anywhere but an http or https address on the
 * requested host, an error page included, is a failure: its text is never given under the requested address.
 */
function pageSnapshot(read: PageRead, target: Destination, maxBytes: number): BrowserOutcome<Snapshot> {
  if (!read.ok) return { kind: 'failed', message: read.message };
  const final = validateBrowserUrl(read.url);
  if (!final.ok || final.url.host !== target.host) {
    return { kind: 'failed', message: `La page a quitté l’adresse demandée pour « ${Array.from(read.url).slice(0, 200).join('')} ». Mino ne rend pas ce contenu.` };
  }
  const { text, truncated } = domText(read.html, maxBytes);
  return { kind: 'done', value: { url: final.url.href, ...(final.url.href === target.href ? {} : { requestedUrl: target.href }), text, truncated: truncated || read.truncated } };
}

export function createBrowserSandbox(options: BrowserSandboxOptions): BrowserRuntime {
  const {
    image, instanceId, command = ['chromium'], relabel = false, podman = options.podmanBin ? podmanAt(options.podmanBin) : runPodman, lookup = systemLookup, stopGraceMs = 5_000, adminTimeoutMs = ADMIN_TIMEOUT_MS,
    maxScreenshotBytes = SCREENSHOT_MAX_BYTES,
  } = options;
  if (!/^[A-Za-z0-9_.-]+$/.test(instanceId)) throw new Error('L’identifiant du navigateur ne peut contenir que des lettres, chiffres, « _ », « . » ou « - ».');
  const admin = (args: string[]) => podman(args, { timeoutMs: adminTimeoutMs });
  const inFlight = new Set<{ stop: AbortController; done: Promise<unknown> }>();
  /** Names of the containers this process started and has not yet confirmed gone: a sweep never touches them. */
  const active = new Set<string>();
  let ready: BrowserStatus | null = null;
  let closed = false;

  async function rootlessProblem(): Promise<string | null> {
    const info = await admin(['info', '--format', '{{.Host.Security.Rootless}}']);
    if (info.exitCode !== 0) return 'Podman est introuvable ou ne répond pas.';
    return info.stdout.trim() === 'true' ? null : 'Podman ne tourne pas en mode rootless.';
  }

  async function status(): Promise<BrowserStatus> {
    if (ready) return ready;
    const problem = await rootlessProblem();
    if (problem) return { state: 'unavailable', reason: problem };
    if ((await admin(['image', 'exists', image])).exitCode !== 0) {
      return { state: 'unavailable', reason: `L’image ${image} est absente. Mino ne la télécharge pas : lancez « podman pull ${image} ».` };
    }
    ready = { state: 'ready', image };
    return ready;
  }

  async function sweep(): Promise<BrowserLiveness> {
    if (await rootlessProblem()) return 'unknown';
    const orphans = async (): Promise<string[] | null> => {
      const listed = await admin(['ps', '-a', '--filter', `label=${BROWSER_LABEL}=${instanceId}`, '--format', '{{.ID}} {{.Names}}']);
      if (listed.exitCode !== 0) return null;
      return listed.stdout.split('\n').map(line => line.trim().split(/\s+/)).filter(([id, name]) => id && !active.has(name ?? '')).map(([id]) => id ?? '');
    };
    const before = await orphans();
    if (!before) return 'unknown';
    if (before.length > 0) await admin(['rm', '-f', '-t', '0', ...before]);
    const after = await orphans();
    return after?.length === 0 ? 'dead' : 'unknown';
  }

  async function launch({ args, network, out, channel, signal, deadline }: Launch): Promise<Ran> {
    const name = `mino-brw-${randomUUID()}`;
    const kill = new AbortController();
    active.add(name);
    try {
      const running = podman(browserPodmanArgs({ name, instanceId, image, command, args, network, ...(out ? { out } : {}), relabel, channel: channel !== undefined }), {
        kill: kill.signal, ...(channel ? { channel } : {}),
      });
      const ending = await bounded(running, signal, deadline);
      if ('value' in ending) {
        const result = ending.value;
        if (result.exitCode === 125) return { kind: 'refused', message: `Podman n’a pas lancé le navigateur. ${result.stderr.trim()}`.trim() };
        if (result.exitCode !== null) return { kind: 'exited', result };
      }
      if (!(await removeContainer(admin, name, running, kill, stopGraceMs))) {
        return { kind: 'unknown', message: `Podman n’a pas confirmé la suppression du conteneur ${name}, ou le client Podman qui le lance ne s’est pas arrêté. Le navigateur a pu continuer.` };
      }
      if (!('value' in ending)) return ending;
      return { kind: 'failed', message: `Le client Podman s’est arrêté sans code de sortie. ${ending.value.stderr.trim()}`.trim() };
    } finally {
      active.delete(name);
    }
  }

  /**
   * Checks the URL, then the runtime, then runs one Chromium in its own container. Each call is tracked so `close` can stop it,
   * and its time limit counts from the start, DNS lookup included.
   */
  async function page<T>(input: PageInput, plan: (target: Destination) => Plan<T>, out?: string): Promise<BrowserOutcome<T>> {
    if (closed) return { kind: 'refused', message: 'Le navigateur isolé est fermé.' };
    const stop = new AbortController();
    const forward = () => stop.abort();
    input.signal?.addEventListener('abort', forward, { once: true });
    if (input.signal?.aborted) stop.abort();
    const deadline = Date.now() + (input.timeoutMs ?? PAGE_TIMEOUT_MS);
    const done = (async (): Promise<BrowserOutcome<T>> => {
      const checking: Promise<UrlCheck | TargetCheck> = input.offline ? Promise.resolve(validateBrowserUrl(input.url)) : resolveSafeBrowserTarget(input.url, lookup);
      const resolved = await bounded(checking, stop.signal, deadline);
      if (!('value' in resolved)) return resolved;
      const checked = resolved.value;
      if (!checked.ok) return { kind: 'refused', message: checked.reason };
      const state = await bounded(status(), stop.signal, deadline);
      if (!('value' in state)) return state;
      if (state.value.state !== 'ready') return { kind: 'refused', message: state.value.reason };
      const run = plan('target' in checked ? checked.target : checked.url);
      const ran = await launch({
        args: run.args, network: input.offline ? 'none' : 'public', signal: stop.signal, deadline, ...(out ? { out } : {}), ...(run.channel ? { channel: run.channel } : {}),
      });
      if (ran.kind !== 'exited') return ran;
      if (ran.result.exitCode !== 0) return { kind: 'failed', message: `Chromium s’est arrêté avec le code ${ran.result.exitCode}. ${ran.result.stderr.trim().slice(-2000)}`.trim() };
      return run.finish(ran.result);
    })();
    const entry = { stop, done };
    inFlight.add(entry);
    try {
      return await done;
    } finally {
      inFlight.delete(entry);
      input.signal?.removeEventListener('abort', forward);
    }
  }

  const chromium = (target: Destination, action: string[]) =>
    [...CHROMIUM_FLAGS, `--host-resolver-rules=${'address' in target ? resolverRules(target) : 'MAP * ~NOTFOUND'}`, ...action];

  return {
    status,
    sweep,
    async snapshot(input) {
      const maxBytes = input.maxBytes ?? SNAPSHOT_BYTES;
      if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > SNAPSHOT_MAX_BYTES) {
        return { kind: 'refused', message: `La taille d’un instantané va de 1 à ${SNAPSHOT_MAX_BYTES} octets.` };
      }
      return page(input, target => {
        let read: Promise<PageRead> = Promise.resolve({ ok: false, message: 'Chromium n’a pas ouvert son canal DevTools.' });
        return {
          args: chromium(target, ['--remote-debugging-pipe']),
          channel: io => { read = readPage(io, target.href); },
          finish: async () => pageSnapshot(await read, target, maxBytes),
        };
      });
    },
    async screenshot(input) {
      const width = input.width ?? WINDOW.width.initial;
      const height = input.height ?? WINDOW.height.initial;
      if (!Number.isInteger(width) || width < WINDOW.width.min || width > WINDOW.width.max || !Number.isInteger(height) || height < WINDOW.height.min || height > WINDOW.height.max) {
        return { kind: 'refused', message: `La fenêtre va de ${WINDOW.width.min}×${WINDOW.height.min} à ${WINDOW.width.max}×${WINDOW.height.max} pixels.` };
      }
      if (!isAbsolute(input.outPath)) return { kind: 'refused', message: 'Le chemin de la capture doit être absolu.' };
      const dir = mkdtempSync(join(tmpdir(), 'mino-brw-'));
      try {
        const out = realpathSync(dir);
        if (/[:,\n]/.test(out)) return { kind: 'refused', message: 'Podman ne peut pas monter un dossier dont le chemin contient « : », « , » ou un saut de ligne.' };
        const shot = join(out, 'shot.png');
        return await page(input, target => ({ args: [...chromium(target, ['--hide-scrollbars', `--window-size=${width},${height}`, '--screenshot=/out/shot.png']), target.href], finish: (): BrowserOutcome<Screenshot> => {
          let bytes: number;
          try { bytes = statSync(shot).size; } catch { return { kind: 'failed', message: 'Chromium n’a écrit aucune capture.' }; }
          if (bytes > maxScreenshotBytes) return { kind: 'failed', message: `La capture dépasse ${maxScreenshotBytes} octets.` };
          const png = readFileSync(shot);
          if (png.length < PNG_MAGIC.length || !png.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return { kind: 'failed', message: 'Le fichier écrit par Chromium n’est pas une image PNG.' };
          return save(input.outPath, png) ?? { kind: 'done', value: { path: input.outPath, bytes: png.length, width, height } };
        } }), out);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    async close() {
      closed = true;
      for (const { stop } of inFlight) stop.abort();
      await Promise.allSettled([...inFlight].map(entry => entry.done));
      await sweep();
    },
  };
}

/** The browser when `MINO_BROWSER_IMAGE` names an image, labelled per data folder like the sandbox; null otherwise. `MINO_PODMAN_BIN` names another binary. */
export function browserFromEnv(env: NodeJS.ProcessEnv): BrowserRuntime | null {
  const image = env.MINO_BROWSER_IMAGE?.trim();
  if (!image) return null;
  const dataDir = env.MINO_DATA_DIR ?? fileURLToPath(new URL('../../data', import.meta.url));
  const podmanBin = env.MINO_PODMAN_BIN?.trim();
  return createBrowserSandbox({ image, instanceId: sandboxInstanceId(dataDir), ...(podmanBin ? { podmanBin } : {}) });
}

/** Creates `path` and writes `png` into it, never over an existing file; a failed write removes the file it created. */
function save(path: string, png: Buffer): BrowserOutcome<never> | null {
  const failed = (error: unknown): BrowserOutcome<never> => ({ kind: 'failed', message: `La capture n’a pas pu être enregistrée : ${(error as Error).message}` });
  let fd: number;
  try { fd = openSync(path, 'wx', 0o600); } catch (error) { return failed(error); }
  try {
    writeFileSync(fd, png);
    return null;
  } catch (error) {
    rmSync(path, { force: true });
    return failed(error);
  } finally {
    closeSync(fd);
  }
}

/**
 * True only when Podman says the container does not exist, after the client that started it has ended. The removal repeats
 * until the client ends, for at most `stopGraceMs`: a slow `podman run` can create the container after a removal, and that
 * container then holds the DevTools pipes, so the client never closes and SIGKILL alone does not help.
 */
export async function removeContainer(
  admin: (args: string[]) => Promise<PodmanResult>, name: string, running: Promise<PodmanResult>, kill: AbortController, stopGraceMs: number,
): Promise<boolean> {
  const removeUntilEnded = async () => {
    const until = Date.now() + stopGraceMs;
    do {
      await admin(['rm', '-f', '-t', '0', name]);
      if (await settles(running, Math.min(REMOVE_RETRY_MS, Math.max(0, until - Date.now())))) return true;
    } while (Date.now() < until);
    return false;
  };
  if (!(await removeUntilEnded())) {
    kill.abort();
    if (!(await removeUntilEnded())) return false;
  }
  await admin(['rm', '-f', '-t', '0', name]);
  return (await admin(['container', 'exists', name])).exitCode === 1;
}

/** Settles with the promise, or first with `cancelled` or `timeout`. The promise itself runs on: a DNS lookup cannot be stopped. */
function bounded<T>(promise: Promise<T>, signal: AbortSignal, deadline: number): Promise<{ value: T } | Stopped> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort = () => {};
  return Promise.race([
    promise.then(value => ({ value })),
    new Promise<Stopped>(resolve => {
      onAbort = () => resolve({ kind: 'cancelled' });
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.max(0, deadline - Date.now()));
    }),
  ]).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  });
}

function settles(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); }),
  ]).finally(() => clearTimeout(timer));
}
