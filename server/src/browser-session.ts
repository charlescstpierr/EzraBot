import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CHROMIUM_FLAGS, browserPodmanArgs, domText, expect, readDom, removeContainer, resolveSafeBrowserTarget, resolverRules, validateBrowserUrl,
  type BrowserLiveness, type BrowserTarget, type Lookup,
} from './browser-sandbox.js';
import { cdpPipe, type CdpPipe } from './cdp-pipe.js';
import { containerFreezeState, runPodman, type Podman, type PodmanChannel, type PodmanResult } from './sandbox.js';

export const BROWSER_SESSION_LABEL = 'mino.browser-session';
const MAX_SESSIONS = 4;
const IDLE_MS = 5 * 60_000;
const ACTION_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 30_000;
const ADMIN_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 2_000;
const CDP_FRAME_BYTES = 16 * 1024 * 1024;
const FRAME_MAX_BYTES = 4 * 1024 * 1024;
const SCREENSHOT_MAX_BYTES = 8 * 1024 * 1024;
const SNAPSHOT_BYTES = 64 * 1024;
const SNAPSHOT_MAX_BYTES = 1024 * 1024;
const TEXT_MAX_UNITS = 10_000;
const SELECTOR_MAX_UNITS = 1_000;
const COORDINATE_MAX = 10_000;
const VIEWPORT = { width: 1280, height: 800 } as const;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** No `control` mode exists yet: until a lease (#38) adds one, no human input reaches a session. */
export type SessionMode = 'observing' | 'paused' | 'closed';
export type SessionCode =
  | 'not_found' | 'exists' | 'closed' | 'observe_only' | 'busy' | 'limit' | 'bad_url' | 'other_host' | 'bad_input' | 'failed' | 'timeout';
export type SessionResult<T = void> = { ok: true; value: T } | { ok: false; code: SessionCode; message: string };

/** A web session is pinned to the host it opened, as Chromium's resolver rules are fixed at launch; a data session has no network. */
export type SessionTarget = { kind: 'web'; target: BrowserTarget } | { kind: 'data' };
export type Frame = { png: Buffer; width: number; height: number; at: number; seq: number };
export type HumanInput =
  | { kind: 'keyboard'; key: string; type: 'down' | 'up' }
  | { kind: 'mouse'; x: number; y: number; type: 'down' | 'up' | 'move' }
  | { kind: 'clipboard'; text: string };
export type ClickInput = { x: number; y: number } | { selector: string };
export type TypeInput = { text: string; selector?: string };
export type PageText = { url: string; text: string; truncated: boolean };
export type Shot = { png: Buffer; width: number; height: number };
export type SessionInfo = {
  sessionId: string; generation: number; containerName: string; mode: SessionMode; url: string; viewers: string[]; inFlightActions: number;
  lastActivityAt: number; frameSeq: number;
};

type Done<T> = { ok: true; value: T } | { ok: false; code: 'failed' | 'timeout'; message: string };

/** One Chromium tab in one container, driven over its DevTools pipe. */
export type SessionPage = {
  navigate(href: string): Promise<Done<void>>;
  click(input: ClickInput): Promise<Done<void>>;
  type(input: TypeInput): Promise<Done<void>>;
  snapshot(maxBytes: number): Promise<Done<PageText>>;
  screenshot(): Promise<Done<Shot>>;
  /** True once Podman confirms the container is gone. */
  close(): Promise<boolean>;
};

export type SessionDriver = {
  start(input: { containerName: string; target: SessionTarget; onFrame(png: Buffer): void }): Promise<Done<SessionPage>>;
  /** True once the container's cgroup reads frozen; idempotent. */
  pause(containerName: string): Promise<boolean>;
  /** True once the container's cgroup reads thawed; idempotent. */
  unpause(containerName: string): Promise<boolean>;
  /** Removes this instance's session containers that no live page holds. */
  sweep(): Promise<BrowserLiveness>;
};

type Session = {
  readonly id: string;
  readonly containerName: string;
  readonly target: SessionTarget;
  readonly page: SessionPage;
  mode: SessionMode;
  generation: number;
  url: string;
  viewers: Map<string, ((frame: Frame) => void) | undefined>;
  inFlightActions: number;
  lastFrame: Frame | null;
  lastActivityAt: number;
  /** Every step that touches the container runs here, one after the other. */
  queue: Promise<unknown>;
};

export type BrowserSessionRegistryOptions = {
  driver: SessionDriver;
  maxSessions?: number;
  idleMs?: number;
  maxFrameBytes?: number;
  lookup?: Lookup;
  /** Lets tests open `data:` pages in a session with no network. Never set in production. */
  allowDataUrlsForTest?: boolean;
  now?: () => number;
};

const ok = <T>(value: T): SessionResult<T> => ({ ok: true, value });
const fail = (code: SessionCode, message: string): SessionResult<never> => ({ ok: false, code, message });
const CLOSED = fail('closed', 'La session de navigateur est fermée.');

/** Width and height from the IHDR chunk, or null for anything that is not a PNG. */
function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || !png.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return null;
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function clickProblem(input: ClickInput): string | null {
  if ('selector' in input) return input.selector.length > 0 && input.selector.length <= SELECTOR_MAX_UNITS ? null : 'Le sélecteur est vide ou trop long.';
  const inside = (value: number) => Number.isFinite(value) && value >= 0 && value <= COORDINATE_MAX;
  return inside(input.x) && inside(input.y) ? null : `Les coordonnées vont de 0 à ${COORDINATE_MAX}.`;
}

export type BrowserSessionRegistry = ReturnType<typeof createBrowserSessionRegistry>;

export function createBrowserSessionRegistry(options: BrowserSessionRegistryOptions) {
  const {
    driver, maxSessions = MAX_SESSIONS, idleMs = IDLE_MS, maxFrameBytes = FRAME_MAX_BYTES, lookup, allowDataUrlsForTest = false, now = Date.now,
  } = options;
  const sessions = new Map<string, Session>();
  const starting = new Map<string, Promise<unknown>>();
  const listeners = new Set<(sessionId: string) => void>();
  let shut = false;

  function changed(session: Session) {
    for (const listener of listeners) {
      try { listener(session.id); } catch {}
    }
  }

  const info = (session: Session): SessionInfo => ({
    sessionId: session.id, generation: session.generation, containerName: session.containerName, mode: session.mode, url: session.url, viewers: [...session.viewers.keys()],
    inFlightActions: session.inFlightActions, lastActivityAt: session.lastActivityAt, frameSeq: session.lastFrame?.seq ?? 0,
  });

  function live(sessionId: string): SessionResult<Session> {
    const session = sessions.get(sessionId);
    if (!session) return fail('not_found', `Aucune session de navigateur « ${sessionId} ».`);
    return session.mode === 'closed' ? CLOSED : ok(session);
  }

  function serial<T>(session: Session, step: () => Promise<T>): Promise<T> {
    const run = session.queue.then(step, step);
    session.queue = run.catch(() => {});
    return run;
  }

  function transition(session: Session, mode: SessionMode) {
    session.mode = mode;
    session.generation += 1;
    changed(session);
  }

  /** `close` may run while a driver call is awaited; re-read the mode so a late transition never reopens a closed session. */
  const closedMeanwhile = (session: Session) => session.mode === 'closed';

  const busy = (session: Session) => session.viewers.size > 0 || session.inFlightActions > 0
    ? fail('busy', 'La session a un spectateur ou une action en cours : elle ne se met pas en veille.')
    : null;

  /** Waits for the session's turn, wakes it if paused, then runs `step` in that same turn. */
  function inTurn<T>(session: Session, step: () => Promise<SessionResult<T>>): Promise<SessionResult<T>> {
    return serial(session, async () => {
      if (session.mode === 'closed') return CLOSED;
      if (session.mode === 'paused') {
        const thawed = await driver.unpause(session.containerName);
        if (closedMeanwhile(session)) return CLOSED;
        if (!thawed) return fail('failed', `Podman n’a pas réveillé le conteneur ${session.containerName}.`);
        transition(session, 'observing');
      }
      return step();
    });
  }

  /** Counts the action from the call on, so a suspend that arrives meanwhile is refused, then wakes the session in its turn. */
  async function act<T>(sessionId: string, run: (session: Session) => Promise<SessionResult<T>>): Promise<SessionResult<T>> {
    const found = live(sessionId);
    if (!found.ok) return found;
    const session = found.value;
    session.inFlightActions += 1;
    session.lastActivityAt = now();
    try {
      return await inTurn(session, () => run(session));
    } finally {
      session.inFlightActions -= 1;
      session.lastActivityAt = now();
    }
  }

  async function parseTarget(url: string): Promise<SessionResult<SessionTarget>> {
    if (/^data:/i.test(url)) return allowDataUrlsForTest ? ok({ kind: 'data' }) : fail('bad_url', 'Le navigateur ouvre seulement les adresses http et https, pas « data: ».');
    const checked = await resolveSafeBrowserTarget(url, lookup);
    return checked.ok ? ok({ kind: 'web', target: checked.target }) : fail('bad_url', checked.reason);
  }

  async function sameTarget(session: Session, url: string): Promise<SessionResult<string>> {
    const parsed = await parseTarget(url);
    if (!parsed.ok) return parsed;
    const next = parsed.value;
    if (next.kind === 'data' && session.target.kind === 'data') return ok(url);
    if (next.kind === 'web' && session.target.kind === 'web' && next.target.host === session.target.target.host) return ok(next.target.href);
    return fail('other_host', 'Une session de navigateur reste sur l’hôte qu’elle a ouvert.');
  }

  function frameOf(session: { lastFrame: Frame | null }, png: Buffer): Frame | null {
    const size = png.length <= maxFrameBytes ? pngSize(png) : null;
    return size ? { png, ...size, at: now(), seq: (session.lastFrame?.seq ?? 0) + 1 } : null;
  }

  /** A viewer whose callback throws is dropped, so one broken viewer never stops the frames or keeps a session awake. */
  function deliver(session: Session, viewer: string, frame: Frame) {
    try {
      session.viewers.get(viewer)?.(frame);
    } catch {
      session.viewers.delete(viewer);
      changed(session);
    }
  }

  async function open(sessionId: string, url: string): Promise<SessionResult<SessionInfo>> {
    if (!SESSION_ID.test(sessionId)) return fail('bad_input', 'L’identifiant de session contient de 1 à 64 lettres, chiffres, « _ » ou « - ».');
    const parsed = await parseTarget(url);
    if (!parsed.ok) return parsed;
    if (shut) return CLOSED;
    if (sessions.has(sessionId) || starting.has(sessionId)) return fail('exists', `La session « ${sessionId} » existe déjà.`);
    if (sessions.size + starting.size >= maxSessions) return fail('limit', `${maxSessions} sessions de navigateur sont déjà ouvertes. Aucune n’est évincée.`);
    const target = parsed.value;
    const containerName = `mino-bss-${randomUUID()}`;
    const early: { lastFrame: Frame | null } = { lastFrame: null };
    let session: Session | undefined;
    const onFrame = (png: Buffer) => {
      const holder = session ?? early;
      const frame = frameOf(holder, png);
      if (!frame) return;
      holder.lastFrame = frame;
      if (session) for (const viewer of session.viewers.keys()) deliver(session, viewer, frame);
    };
    const opening = (async (): Promise<SessionResult<SessionInfo>> => {
      const started = await driver.start({ containerName, target, onFrame });
      if (!started.ok) return started;
      const page = started.value;
      const href = target.kind === 'web' ? target.target.href : url;
      const navigated = await page.navigate(href);
      if (!navigated.ok || shut) {
        await page.close();
        return navigated.ok ? CLOSED : navigated;
      }
      session = {
        id: sessionId, containerName, target, page, mode: 'observing', generation: 1, url: href, viewers: new Map(), inFlightActions: 0,
        lastFrame: early.lastFrame, lastActivityAt: now(), queue: Promise.resolve(),
      };
      sessions.set(sessionId, session);
      return ok(info(session));
    })();
    starting.set(sessionId, opening);
    try {
      return await opening;
    } finally {
      starting.delete(sessionId);
    }
  }

  async function suspend(sessionId: string): Promise<SessionResult<SessionInfo>> {
    const found = live(sessionId);
    if (!found.ok) return found;
    const session = found.value;
    const early = busy(session);
    if (early) return early;
    return serial(session, async () => {
      if (session.mode === 'closed') return CLOSED;
      if (session.mode === 'paused') return ok(info(session));
      const late = busy(session);
      if (late) return late;
      const frozen = await driver.pause(session.containerName);
      if (closedMeanwhile(session)) return CLOSED;
      if (!frozen) {
        await driver.unpause(session.containerName);
        return fail('failed', `Podman n’a pas gelé le conteneur ${session.containerName}.`);
      }
      transition(session, 'paused');
      return ok(info(session));
    });
  }

  async function resume(sessionId: string): Promise<SessionResult<SessionInfo>> {
    const found = live(sessionId);
    if (!found.ok) return found;
    const session = found.value;
    return inTurn(session, async () => ok(info(session)));
  }

  async function close(sessionId: string): Promise<SessionResult> {
    const session = sessions.get(sessionId);
    if (!session) return fail('not_found', `Aucune session de navigateur « ${sessionId} ».`);
    if (session.mode !== 'closed') transition(session, 'closed');
    session.viewers.clear();
    return serial(session, async () => {
      if (sessions.get(sessionId) !== session) return ok(undefined);
      const gone = await session.page.close();
      sessions.delete(sessionId);
      return gone ? ok(undefined) : fail('failed', `Podman n’a pas confirmé la suppression du conteneur ${session.containerName}.`);
    });
  }

  return {
    open,
    suspend,
    resume,
    close,
    list(): SessionInfo[] {
      return [...sessions.values()].map(info);
    },
    /** Calls `listener` with the session id after each change of mode, address or viewers. Returns the unsubscribe call. */
    onChange(listener: (sessionId: string) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    info(sessionId: string): SessionInfo | null {
      const session = sessions.get(sessionId);
      return session ? info(session) : null;
    },
    frame(sessionId: string): Frame | null {
      return sessions.get(sessionId)?.lastFrame ?? null;
    },
    /** Human keyboard, mouse and clipboard input. With no control lease, the server refuses it before any driver call. */
    dispatchInput(sessionId: string, _input: HumanInput): SessionResult<never> {
      const found = live(sessionId);
      return found.ok ? fail('observe_only', 'La session est en observation : le serveur refuse le clavier, la souris et le presse-papiers.') : found;
    },
    /** Adds the viewer before anything else, so a suspend queued meanwhile is refused, then wakes a paused session. */
    async addViewer(sessionId: string, viewerId: string, onFrame?: (frame: Frame) => void): Promise<SessionResult<SessionInfo>> {
      const found = live(sessionId);
      if (!found.ok) return found;
      const session = found.value;
      session.viewers.set(viewerId, onFrame);
      session.lastActivityAt = now();
      changed(session);
      if (session.lastFrame) deliver(session, viewerId, session.lastFrame);
      return inTurn(session, async () => ok(info(session)));
    },
    removeViewer(sessionId: string, viewerId: string): boolean {
      const session = sessions.get(sessionId);
      if (!session?.viewers.delete(viewerId)) return false;
      session.lastActivityAt = now();
      changed(session);
      return true;
    },
    navigate(sessionId: string, url: string): Promise<SessionResult> {
      const found = live(sessionId);
      if (!found.ok) return Promise.resolve(found);
      return sameTarget(found.value, url).then(href => href.ok ? act(sessionId, async session => {
        const navigated = await session.page.navigate(href.value);
        if (navigated.ok) {
          session.url = href.value;
          changed(session);
        }
        return navigated;
      }) : href);
    },
    async click(sessionId: string, input: ClickInput): Promise<SessionResult> {
      const problem = clickProblem(input);
      return problem ? fail('bad_input', problem) : act(sessionId, session => session.page.click(input));
    },
    async type(sessionId: string, input: TypeInput): Promise<SessionResult> {
      if (input.text.length > TEXT_MAX_UNITS) return fail('bad_input', `Le texte compte au plus ${TEXT_MAX_UNITS} caractères.`);
      if (input.selector !== undefined) {
        const problem = clickProblem({ selector: input.selector });
        if (problem) return fail('bad_input', problem);
      }
      return act(sessionId, session => session.page.type(input));
    },
    async snapshot(sessionId: string, input: { maxBytes?: number } = {}): Promise<SessionResult<PageText>> {
      const maxBytes = input.maxBytes ?? SNAPSHOT_BYTES;
      if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > SNAPSHOT_MAX_BYTES) return fail('bad_input', `La taille d’un instantané va de 1 à ${SNAPSHOT_MAX_BYTES} octets.`);
      return act(sessionId, async session => {
        const read = await session.page.snapshot(maxBytes);
        if (!read.ok || session.target.kind === 'data') return read;
        const final = validateBrowserUrl(read.value.url);
        return final.ok && final.url.host === session.target.target.host ? read : fail('failed', 'La page a quitté l’hôte de la session. Mino ne rend pas ce contenu.');
      });
    },
    screenshot(sessionId: string): Promise<SessionResult<Shot>> {
      return act(sessionId, session => session.page.screenshot());
    },
    /** Suspends each session left with no viewer and no action for `idleMs`. */
    async suspendIdle(): Promise<string[]> {
      const idle = [...sessions.values()].filter(session => session.mode === 'observing' && !busy(session) && now() - session.lastActivityAt >= idleMs);
      const results = await Promise.all(idle.map(async session => ({ id: session.id, result: await suspend(session.id) })));
      return results.filter(({ result }) => result.ok).map(({ id }) => id);
    },
    sweep: () => driver.sweep(),
    /** Refuses new sessions, closes every one, then removes what an earlier run left. */
    async closeAll(): Promise<BrowserLiveness> {
      shut = true;
      await Promise.allSettled([...starting.values()]);
      await Promise.all([...sessions.keys()].map(close));
      return driver.sweep();
    },
  };
}

const Created = z.object({ targetId: z.string() });
const Attached = z.object({ sessionId: z.string() });
const Navigated = z.object({ frameId: z.string(), loaderId: z.string().optional(), errorText: z.string().optional() });
const ScreencastFrame = z.object({ data: z.string(), sessionId: z.number() });
const Captured = z.object({ data: z.string() });
const World = z.object({ executionContextId: z.number() });
const Located = z.object({ result: z.object({ value: z.object({ x: z.number(), y: z.number() }).nullable() }) });

const locateScript = (selector: string) => `(() => {
  const element = document.querySelector(${JSON.stringify(selector)});
  if (!element) return null;
  element.scrollIntoView({ block: 'center', inline: 'center' });
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
})()`;

export type PodmanSessionDriverOptions = {
  image: string;
  instanceId: string;
  command?: readonly string[];
  podman?: Podman;
  network?: 'none' | 'public';
  actionTimeoutMs?: number;
  startTimeoutMs?: number;
  adminTimeoutMs?: number;
  stopGraceMs?: number;
  procRoot?: string;
  cgroupRoot?: string;
};

async function within<T>(work: Promise<T>, ms: number): Promise<Done<T>> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(value => ({ ok: true as const, value })),
      new Promise<Done<T>>(resolve => { timer = setTimeout(() => resolve({ ok: false, code: 'timeout', message: `Chromium n’a pas répondu en ${ms} ms.` }), ms); }),
    ]);
  } catch (error) {
    return { ok: false, code: 'failed', message: `Le pilotage de Chromium a échoué : ${(error as Error).message}.` };
  } finally {
    clearTimeout(timer);
  }
}

/** Each session is its own rootless container with no mount, its own `/tmp` profile, and DevTools only over descriptors 3 and 4. */
export function podmanSessionDriver(options: PodmanSessionDriverOptions): SessionDriver {
  const {
    image, instanceId, command = ['chromium'], podman = runPodman, network = 'public', actionTimeoutMs = ACTION_TIMEOUT_MS, startTimeoutMs = START_TIMEOUT_MS,
    adminTimeoutMs = ADMIN_TIMEOUT_MS, stopGraceMs = 5_000, procRoot, cgroupRoot,
  } = options;
  if (!/^[A-Za-z0-9_.-]+$/.test(instanceId)) throw new Error('L’identifiant du navigateur ne peut contenir que des lettres, chiffres, « _ », « . » ou « - ».');
  const admin = (args: string[]) => podman(args, { timeoutMs: adminTimeoutMs });
  /** Containers this process started and has not tried to remove yet: a sweep never touches them. */
  const active = new Set<string>();
  const freeze = (name: string) => containerFreezeState(admin, name, BROWSER_SESSION_LABEL, instanceId, procRoot, cgroupRoot);

  function pageOver(cdp: CdpPipe, tab: string, frameId: string, remove: () => Promise<boolean>): SessionPage {
    const send = (method: string, params: Record<string, unknown> = {}) => cdp.send(method, params, tab);
    const evaluate = async (expression: string) => {
      const { executionContextId } = expect(World, await send('Page.createIsolatedWorld', { frameId, worldName: 'mino-session' }));
      return send('Runtime.evaluate', { expression, contextId: executionContextId, returnByValue: true });
    };
    const press = async (input: ClickInput) => {
      let point = input;
      if ('selector' in point) {
        const { value } = expect(Located, await evaluate(locateScript(point.selector))).result;
        if (!value) throw new Error(`aucun élément ne correspond à « ${point.selector} »`);
        point = value;
      }
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', clickCount: 1 });
    };
    const guarded = <T>(work: () => Promise<T>) => within(work(), actionTimeoutMs);
    return {
      navigate: href => guarded(async () => {
        const loaded = cdp.next('Page.loadEventFired', tab);
        loaded.catch(() => {});
        const navigated = expect(Navigated, await send('Page.navigate', { url: href }));
        if (navigated.errorText) throw new Error(`la page ne s’ouvre pas (${navigated.errorText})`);
        if (navigated.loaderId) await loaded;
      }),
      click: input => guarded(() => press(input)),
      type: input => guarded(async () => {
        if (input.selector !== undefined) await press({ selector: input.selector });
        await send('Input.insertText', { text: input.text });
      }),
      snapshot: maxBytes => guarded(async () => {
        const read = await readDom(cdp, tab, frameId);
        const { text, truncated } = domText(read.html, maxBytes);
        return { url: read.url, text, truncated: truncated || read.truncated };
      }),
      screenshot: () => guarded(async () => {
        const png = Buffer.from(expect(Captured, await send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
        const size = png.length <= SCREENSHOT_MAX_BYTES ? pngSize(png) : null;
        if (!size) throw new Error(`la capture n’est pas une image PNG de ${SCREENSHOT_MAX_BYTES} octets au plus`);
        return { png, ...size };
      }),
      async close() {
        await within(cdp.send('Browser.close'), CLOSE_GRACE_MS);
        return remove();
      },
    };
  }

  async function sweep(): Promise<BrowserLiveness> {
    const orphans = async (): Promise<string[] | null> => {
      const listed = await admin(['ps', '-a', '--filter', `label=${BROWSER_SESSION_LABEL}=${instanceId}`, '--format', '{{.ID}} {{.Names}}']);
      if (listed.exitCode !== 0) return null;
      return listed.stdout.split('\n').map(line => line.trim().split(/\s+/)).filter(([id, name]) => id && !active.has(name ?? '')).map(([id]) => id ?? '');
    };
    const before = await orphans();
    if (!before) return 'unknown';
    if (before.length > 0) await admin(['rm', '-f', '-t', '0', ...before]);
    return (await orphans())?.length === 0 ? 'dead' : 'unknown';
  }

  return {
    async start({ containerName, target, onFrame }) {
      const kill = new AbortController();
      let channel: (io: PodmanChannel) => void = () => {};
      const opened = new Promise<PodmanChannel>(resolve => { channel = resolve; });
      const rules = target.kind === 'web' ? resolverRules(target.target) : 'MAP * ~NOTFOUND';
      active.add(containerName);
      const running: Promise<PodmanResult> = podman(browserPodmanArgs({
        name: containerName, label: BROWSER_SESSION_LABEL, instanceId, image, command, channel: true,
        network: target.kind === 'web' && network === 'public' ? 'public' : 'none',
        args: [...CHROMIUM_FLAGS, `--host-resolver-rules=${rules}`, '--hide-scrollbars', `--window-size=${VIEWPORT.width},${VIEWPORT.height}`, '--remote-debugging-pipe'],
      }), { kill: kill.signal, channel: io => channel(io) });
      const remove = async () => {
        try {
          return await removeContainer(admin, containerName, running, kill, stopGraceMs);
        } finally {
          active.delete(containerName);
        }
      };
      const setup = async (): Promise<SessionPage> => {
        const cdp = cdpPipe(await opened, CDP_FRAME_BYTES);
        const { targetId } = expect(Created, await cdp.send('Target.createTarget', { url: 'about:blank' }));
        const { sessionId: tab } = expect(Attached, await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
        await cdp.send('Page.enable', {}, tab);
        await cdp.send('Emulation.setDeviceMetricsOverride', { ...VIEWPORT, deviceScaleFactor: 1, mobile: false }, tab);
        cdp.on('Page.screencastFrame', tab, params => {
          const frame = ScreencastFrame.safeParse(params);
          if (!frame.success) return;
          cdp.send('Page.screencastFrameAck', { sessionId: frame.data.sessionId }, tab).catch(() => {});
          onFrame(Buffer.from(frame.data.data, 'base64'));
        });
        await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 }, tab);
        return pageOver(cdp, tab, targetId, remove);
      };
      const exited = running.then((result): Done<never> => ({
        ok: false, code: 'failed', message: `Chromium s’est arrêté au démarrage (code ${result.exitCode}). ${result.stderr.trim().slice(-2000)}`.trim(),
      }));
      const ready = await Promise.race([within(setup(), startTimeoutMs), exited]);
      if (!ready.ok) await remove();
      return ready;
    },
    async pause(containerName) {
      await admin(['pause', containerName]);
      return (await freeze(containerName)) === 'frozen';
    },
    async unpause(containerName) {
      await admin(['unpause', containerName]);
      return (await freeze(containerName)) === 'thawed';
    },
    sweep,
  };
}
