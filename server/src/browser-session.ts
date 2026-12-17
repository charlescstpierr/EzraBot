import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CHROMIUM_FLAGS, browserPodmanArgs, domText, expect, readDom, removeContainer, resolveSafeBrowserTarget, resolverRules, validateBrowserUrl,
  type BrowserLiveness, type BrowserTarget, type Lookup,
} from './browser-sandbox.js';
import { BROWSER_KEYS, BROWSER_VIEWPORT as VIEWPORT } from './browser-session-protocol.js';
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
const PAUSE_TIMEOUT_MS = 10_000;
const UNCERTAIN_MAX = 16;
const APPROVAL_TIMEOUT_MS = 120_000;
/** Holds the whole step the agent asks for: the bridge bounds its selector and text below this, so the PC never shows a cut step. */
export const APPROVAL_DETAIL_UNITS = 800;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * `pausing_agent`: a controller asked for the session and the agent is blocked while its last action ends.
 * `control`: one controller holds the lease. `paused`: the container is frozen, which only an `observing` session can be.
 */
export type SessionMode = 'observing' | 'pausing_agent' | 'control' | 'paused' | 'closed';
export type SessionCode =
  | 'not_found' | 'exists' | 'closed' | 'observe_only' | 'busy' | 'limit' | 'bad_url' | 'other_host' | 'bad_input' | 'failed' | 'timeout'
  | 'takeover_pending' | 'human_control' | 'conflict' | 'pause_timeout' | 'pause_failed' | 'stale_lease' | 'stale_session' | 'clipboard_disabled' | 'denied';
export type SessionResult<T = void> = { ok: true; value: T } | { ok: false; code: SessionCode; message: string };

/** A web session is pinned to the host it opened, as Chromium's resolver rules are fixed at launch; a data session has no network. */
export type SessionTarget = { kind: 'web'; target: BrowserTarget } | { kind: 'data' };
export type Frame = { png: Buffer; width: number; height: number; at: number; seq: number };
export type HumanInput =
  | { kind: 'keyboard'; key: string; type: 'down' | 'up' | 'press' }
  | { kind: 'mouse'; x: number; y: number; type: 'down' | 'up' | 'move' | 'click' }
  | { kind: 'text'; text: string }
  | { kind: 'clipboard'; text: string };
export type PageInput = Exclude<HumanInput, { kind: 'clipboard' }>;
export type Lease = { leaseId: string; controllerId: string; generation: number; acquiredAt: string };
export type LeaseProof = { leaseId: string; generation: number };
/** An agent action whose effect on the page is not known. Nothing replays it. */
export type UncertainAction = { action: 'navigate' | 'click' | 'type'; at: number; generation: number; status: 'unknown' };
/** `true` once the agent confirms it stopped. `false`, a throw or `'unknown'` refuses control. */
export type ConfirmAgentPause = (input: { sessionId: string; controllerId: string }) => Promise<boolean | 'unknown'>;
export type TakeoverRequest = { controllerId: string; confirmAgentPause?: ConfirmAgentPause; pauseTimeoutMs?: number };
/** `release` needs the lease. `revoke` is the owner's override. `disconnect` frees the session only when this controller holds it. */
export type ReleaseRequest = { reason: 'release'; leaseId: string } | { reason: 'revoke' } | { reason: 'disconnect'; controllerId: string };
export type Released = { session: SessionInfo; snapshot: PageText | null; uncertain: UncertainAction[] };
export type ClickInput = { x: number; y: number } | { selector: string };
export type TypeInput = { text: string; selector?: string };
export type PageText = { url: string; text: string; truncated: boolean };
/** An agent step that changes the page and waits for the person on the PC. A session holds at most one. */
export type AgentApproval = { id: string; action: 'click' | 'type'; detail: string; requestedAt: number };
export type Shot = { png: Buffer; width: number; height: number };
/** The chat work whose Bot opened the session, set by the server from the turn, never from the model's arguments. */
export type SessionOrigin = { workId: string };
/** One PC conversation of one Bot in one data space: the only one whose Bot reaches a session it owns. */
export type SessionOwner = { spaceId: string; botId: string; threadId: string };
/** One agent step: the conversation that asks, with its work and attempt. The server builds it from the turn's claim, never from the model's arguments. */
export type AgentScope = SessionOwner & { workId: string; attemptId: string };
export type SessionInfo = {
  sessionId: string; instance: string; generation: number; containerName: string; mode: SessionMode; url: string; viewers: string[]; inFlightActions: number;
  lastActivityAt: number; frameSeq: number; approval: AgentApproval | null; origin: SessionOrigin | null; owner: SessionOwner | null;
};
/**
 * The steps one conversation's Bot may take on one session instance. Each step checks again that the id still names that
 * instance and that it still belongs to the conversation: a closed id opened again is another instance, which it never reaches.
 */
export type AgentSession = {
  navigate(url: string): Promise<SessionResult>;
  click(input: ClickInput, signal?: AbortSignal): Promise<SessionResult>;
  type(input: TypeInput, signal?: AbortSignal): Promise<SessionResult>;
  snapshot(input?: { maxBytes?: number }): Promise<SessionResult<PageText>>;
  askApproval(request: { action: AgentApproval['action']; detail: string }, signal?: AbortSignal): Promise<SessionResult>;
};

type Done<T> = { ok: true; value: T } | { ok: false; code: 'failed' | 'timeout'; message: string };

/** One Chromium tab in one container, driven over its DevTools pipe. */
export type SessionPage = {
  navigate(href: string): Promise<Done<void>>;
  click(input: ClickInput): Promise<Done<void>>;
  type(input: TypeInput): Promise<Done<void>>;
  /** One human mouse or keyboard event under a control lease. */
  input(input: PageInput): Promise<Done<void>>;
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
  readonly instance: string;
  readonly containerName: string;
  readonly target: SessionTarget;
  readonly page: SessionPage;
  readonly origin: SessionOrigin | null;
  /** Set once: when a Bot opens the session, or when the person attaches a session opened from the PC. */
  owner: SessionOwner | null;
  mode: SessionMode;
  generation: number;
  url: string;
  viewers: Map<string, ((frame: Frame) => void) | undefined>;
  inFlightActions: number;
  /** The controller that asked for the session; its lease once the agent's pause is confirmed. Set only with `pausing_agent` or `control`. */
  claim: { controllerId: string; lease: Lease | null } | null;
  /** Counts claims, so an agent step that awaited outside the queue sees a takeover that began and ended meanwhile. */
  claims: number;
  uncertain: UncertainAction[];
  /** The agent step waiting for the PC, with the call that ends its wait. */
  approval: { view: AgentApproval; settle(result: SessionResult): void } | null;
  lastFrame: Frame | null;
  lastActivityAt: number;
  suspending: boolean;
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
  /** The agent loop's own pause check. Without it, the pause is confirmed once no agent action is in flight. */
  confirmAgentPause?: ConfirmAgentPause;
  pauseTimeoutMs?: number;
  now?: () => number;
};

const ok = <T>(value: T): SessionResult<T> => ({ ok: true, value });
const fail = (code: SessionCode, message: string): SessionResult<never> => ({ ok: false, code, message });
const CLOSED = fail('closed', 'La session de navigateur est fermée.');
/** The agent's turn ended: its waiting approval or step stops, and nothing reaches the page. */
const STOPPED = fail('denied', 'Le tour s’est arrêté. Rien n’a été fait.');
const SUSPENDING = fail('busy', 'La session se met en veille : le Bot ne demande pas l’accord du PC maintenant.');

function inputProblem(input: PageInput): string | null {
  if (input.kind === 'text') return input.text.length > 0 && input.text.length <= TEXT_MAX_UNITS ? null : `Le texte compte de 1 à ${TEXT_MAX_UNITS} caractères.`;
  if (input.kind === 'keyboard') return Object.hasOwn(BROWSER_KEYS, input.key) ? null : 'Touche refusée.';
  const inside = (value: number, max: number) => Number.isFinite(value) && value >= 0 && value < max;
  return inside(input.x, VIEWPORT.width) && inside(input.y, VIEWPORT.height) ? null : `Les coordonnées restent dans ${VIEWPORT.width}×${VIEWPORT.height}.`;
}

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

export type SessionChangeKind = 'session' | 'viewers';

export type BrowserSessionRegistry = ReturnType<typeof createBrowserSessionRegistry>;

export function createBrowserSessionRegistry(options: BrowserSessionRegistryOptions) {
  const {
    driver, maxSessions = MAX_SESSIONS, idleMs = IDLE_MS, maxFrameBytes = FRAME_MAX_BYTES, lookup, allowDataUrlsForTest = false, now = Date.now,
    confirmAgentPause: defaultConfirm, pauseTimeoutMs: defaultPauseTimeoutMs = PAUSE_TIMEOUT_MS,
  } = options;
  const sessions = new Map<string, Session>();
  const starting = new Map<string, Promise<unknown>>();
  const listeners = new Set<(sessionId: string, kind: SessionChangeKind) => void>();
  let shut = false;

  function changed(session: Session, kind: SessionChangeKind = 'session') {
    for (const listener of listeners) {
      try { listener(session.id, kind); } catch {}
    }
  }

  const info = (session: Session): SessionInfo => ({
    sessionId: session.id, instance: session.instance, generation: session.generation, containerName: session.containerName, mode: session.mode, url: session.url, viewers: [...session.viewers.keys()],
    inFlightActions: session.inFlightActions, lastActivityAt: session.lastActivityAt, frameSeq: session.lastFrame?.seq ?? 0, approval: session.approval?.view ?? null,
    origin: session.origin, owner: session.owner,
  });

  const missing = (sessionId: string) => fail('not_found', `Aucune session de navigateur « ${sessionId} ».`);

  function live(sessionId: string): SessionResult<Session> {
    const session = sessions.get(sessionId);
    if (!session) return missing(sessionId);
    return session.mode === 'closed' ? CLOSED : ok(session);
  }

  const owns = (owner: SessionOwner | null, scope: SessionOwner) =>
    owner !== null && owner.spaceId === scope.spaceId && owner.botId === scope.botId && owner.threadId === scope.threadId;

  /**
   * The session `sessionId` names now, as `scope` may reach it, and only if it is still `bound` when given. A session of
   * another conversation, or of none, answers like a missing one, so a guessed id learns nothing.
   */
  function reach(sessionId: string, scope: SessionOwner, bound?: Session): SessionResult<Session> {
    const session = sessions.get(sessionId);
    if (!session || (bound && session !== bound) || !owns(session.owner, scope)) return missing(sessionId);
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
  const frozenMeanwhile = (session: Session) => session.mode === 'paused';

  const busy = (session: Session) => session.viewers.size > 0 || session.inFlightActions > 0 || session.claim || session.approval
    ? fail('busy', 'La session a un spectateur, une action en cours, une demande d’approbation ou un contrôleur : elle ne se met pas en veille.')
    : null;

  /** The agent never acts while a controller asks for or holds the session. */
  const agentBlocked = (session: Session) => session.mode === 'pausing_agent'
    ? fail('takeover_pending', 'Une personne prend la main : le Bot attend.')
    : session.mode === 'control' ? fail('human_control', 'Une personne a la main : le Bot attend qu’elle la rende.') : null;

  function approvalBlocked(session: Session) {
    if (closedMeanwhile(session)) return CLOSED;
    const blocked = agentBlocked(session);
    if (blocked) return blocked;
    if (session.approval) return fail('busy', 'Une autre action du Bot attend déjà la réponse du PC.');
    return session.suspending && session.mode !== 'paused' ? SUSPENDING : null;
  }

  /** Drops the claim and its lease in the same step as the mode, so the two never disagree. */
  function dropClaim(session: Session, mode: 'observing' | 'closed') {
    session.claim = null;
    transition(session, mode);
  }

  /** The caller publishes the settled state, either alone or with a mode change. */
  function detachApproval(session: Session, result: SessionResult) {
    const pending = session.approval;
    if (!pending) return false;
    session.approval = null;
    pending.settle(result);
    return true;
  }

  function settleApproval(session: Session, result: SessionResult) {
    if (detachApproval(session, result)) changed(session);
  }

  /**
   * Shows the agent's next page-changing step on the PC and waits for the person's answer, the turn's end, or the timeout.
   * `ok` means only that the person approved: the step itself still goes through `click` or `type`, which refuse it under a takeover.
   */
  async function ask(session: Session, request: { action: AgentApproval['action']; detail: string }, signal?: AbortSignal, timeoutMs = APPROVAL_TIMEOUT_MS): Promise<SessionResult> {
    const blocked = approvalBlocked(session);
    if (blocked) return blocked;
    if (request.detail.length === 0 || request.detail.length > APPROVAL_DETAIL_UNITS) return fail('bad_input', `La demande au PC compte de 1 à ${APPROVAL_DETAIL_UNITS} caractères.`);
    if (signal?.aborted) return STOPPED;
    if (session.mode === 'paused') {
      const woke = await wake(session);
      if (!woke.ok) return woke;
      if (signal?.aborted) return STOPPED;
      const late = approvalBlocked(session) ?? (frozenMeanwhile(session) ? SUSPENDING : null);
      if (late) return late;
    }
    const view: AgentApproval = { id: randomUUID(), action: request.action, detail: request.detail, requestedAt: now() };
    let timer: NodeJS.Timeout | undefined;
    let onAbort = () => {};
    const answered = new Promise<SessionResult>(resolve => {
      session.approval = { view, settle: resolve };
      timer = setTimeout(() => settleApproval(session, fail('timeout', `Personne n’a répondu sur le PC en ${Math.round(timeoutMs / 1000)} s. Rien n’a été fait.`)), timeoutMs);
      onAbort = () => settleApproval(session, STOPPED);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    session.lastActivityAt = now();
    changed(session);
    try {
      return await answered;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      session.lastActivityAt = now();
    }
  }

  /** The person's answer on the PC. Only the approval still shown is answered; an old id gets `not_found`. */
  function decideApproval(sessionId: string, approvalId: string, approve: boolean): SessionResult<SessionInfo> {
    const found = live(sessionId);
    if (!found.ok) return found;
    const session = found.value;
    if (session.approval?.view.id !== approvalId) return fail('not_found', 'Cette demande du Bot n’attend plus de réponse.');
    settleApproval(session, approve ? ok(undefined) : fail('denied', 'La personne a refusé cette action sur le PC. Rien n’a été fait.'));
    return ok(info(session));
  }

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

  /**
   * Counts the action from the call on, so a suspend that arrives meanwhile is refused, then wakes the session in its turn.
   * A takeover that lands while the action waits its turn refuses it there. A mutating action that times out is recorded as uncertain.
   */
  async function act<T>(session: Session, run: (session: Session) => Promise<SessionResult<T>>, action?: UncertainAction['action'], signal?: AbortSignal): Promise<SessionResult<T>> {
    if (signal?.aborted) return STOPPED;
    if (closedMeanwhile(session)) return CLOSED;
    const blocked = agentBlocked(session);
    if (blocked) return blocked;
    session.inFlightActions += 1;
    session.lastActivityAt = now();
    try {
      return await inTurn(session, async () => {
        const late = agentBlocked(session);
        if (late) return late;
        // The turn may end while the step waits its turn or wakes the container: a late step never reaches the page.
        if (signal?.aborted) return STOPPED;
        const result = await run(session);
        if (action && !result.ok && result.code === 'timeout') {
          session.uncertain = [...session.uncertain, { action, at: now(), generation: session.generation, status: 'unknown' as const }].slice(-UNCERTAIN_MAX);
        }
        return result;
      });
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
      changed(session, 'viewers');
    }
  }

  /** `scope`: the conversation whose Bot opens the session, which then owns it. Without it, the person opened it from the PC. */
  async function open(sessionId: string, url: string, scope?: AgentScope): Promise<SessionResult<SessionInfo>> {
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
        id: sessionId, instance: randomUUID(), containerName, target, page, origin: scope ? { workId: scope.workId } : null,
        owner: scope ? { spaceId: scope.spaceId, botId: scope.botId, threadId: scope.threadId } : null,
        mode: 'observing', generation: 1, url: href, viewers: new Map(), inFlightActions: 0, claim: null, claims: 0, uncertain: [],
        approval: null, lastFrame: early.lastFrame, lastActivityAt: now(), suspending: false, queue: Promise.resolve(),
      };
      sessions.set(sessionId, session);
      changed(session);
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
    const result = await serial(session, async () => {
      if (session.mode === 'closed') return CLOSED;
      if (session.mode === 'paused') return ok(info(session));
      const late = busy(session);
      if (late) return late;
      session.suspending = true;
      try {
        const frozen = await driver.pause(session.containerName);
        if (closedMeanwhile(session)) return CLOSED;
        if (frozen && !session.claim) {
          transition(session, 'paused');
          return ok(info(session));
        }
        const claimed = session.claim !== null;
        const thawed = await driver.unpause(session.containerName);
        if (closedMeanwhile(session)) return CLOSED;
        if (thawed) {
          return claimed
            ? fail('busy', 'Une prise de main a interrompu la mise en veille.')
            : fail('failed', `Podman n’a pas gelé le conteneur ${session.containerName}.`);
        }
        if (!frozen) return { closing: close(session.id) };
        session.claim = null;
        transition(session, 'paused');
        return fail('failed', `Podman n’a pas réveillé le conteneur ${session.containerName}.`);
      } finally {
        session.suspending = false;
      }
    });
    if (!('closing' in result)) return result;
    // close() queued removal behind this suspend, so only await it after leaving the queue.
    const removed = await result.closing;
    if (!removed.ok) return removed;
    return fail('failed', `Podman n’a confirmé ni le gel ni le réveil du conteneur ${session.containerName}. La session est fermée.`);
  }

  async function resume(sessionId: string): Promise<SessionResult<SessionInfo>> {
    const found = live(sessionId);
    if (!found.ok) return found;
    return wake(found.value);
  }

  async function wake(session: Session): Promise<SessionResult<SessionInfo>> {
    return inTurn(session, async () => ok(info(session)));
  }

  async function close(sessionId: string): Promise<SessionResult> {
    const session = sessions.get(sessionId);
    if (!session) return fail('not_found', `Aucune session de navigateur « ${sessionId} ».`);
    detachApproval(session, CLOSED);
    if (session.mode !== 'closed') dropClaim(session, 'closed');
    session.viewers.clear();
    return serial(session, async () => {
      if (sessions.get(sessionId) !== session) return ok(undefined);
      const gone = await session.page.close();
      sessions.delete(sessionId);
      return gone ? ok(undefined) : fail('failed', `Podman n’a pas confirmé la suppression du conteneur ${session.containerName}.`);
    });
  }

  async function readPage(session: Session, maxBytes: number): Promise<SessionResult<PageText>> {
    const read = await session.page.snapshot(maxBytes);
    if (!read.ok || session.target.kind === 'data') return read;
    const final = validateBrowserUrl(read.value.url);
    return final.ok && final.url.host === session.target.target.host ? read : fail('failed', 'La page a quitté l’hôte de la session. Mino ne rend pas ce contenu.');
  }

  async function agentPaused(session: Session, controllerId: string, confirm: ConfirmAgentPause | undefined, ms: number) {
    let timer: NodeJS.Timeout | undefined;
    const verdict = (async () => {
      await serial(session, async () => {});
      return confirm ? await confirm({ sessionId: session.id, controllerId }) : true;
    })().catch(() => false as const);
    try {
      return await Promise.race([verdict, new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), ms); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Blocks the agent at once, waits for its action in flight and its pause confirmation, then grants one lease.
   * The claim is checked and set before any wait, so of two concurrent controllers one wins and the other gets `conflict`.
   */
  async function requestTakeover(sessionId: string, request: TakeoverRequest): Promise<SessionResult<Lease>> {
    const { controllerId, confirmAgentPause = defaultConfirm, pauseTimeoutMs = defaultPauseTimeoutMs } = request;
    if (!SESSION_ID.test(controllerId)) return fail('bad_input', 'L’identifiant du contrôleur contient de 1 à 64 lettres, chiffres, « _ » ou « - ».');
    let found = live(sessionId);
    if (found.ok && found.value.mode === 'paused') {
      const woke = await resume(sessionId);
      if (!woke.ok) return woke;
      found = live(sessionId);
    }
    if (!found.ok) return found;
    const session = found.value;
    if (session.claim) return fail('conflict', 'Une autre personne a déjà la main ou la demande.');
    if (session.mode !== 'observing') return fail('busy', 'La session ne peut pas passer la main maintenant.');
    const claim: NonNullable<Session['claim']> = { controllerId, lease: null };
    session.claim = claim;
    session.claims += 1;
    session.lastActivityAt = now();
    detachApproval(session, fail('human_control', 'Une personne a pris la main avant la réponse du PC : le Bot ne fait pas cette action.'));
    transition(session, 'pausing_agent');

    const verdict = await agentPaused(session, controllerId, confirmAgentPause, pauseTimeoutMs);
    if (closedMeanwhile(session)) return CLOSED;
    if (session.claim !== claim) {
      return frozenMeanwhile(session)
        ? fail('failed', `Podman n’a pas réveillé le conteneur ${session.containerName} : la main reste au Bot.`)
        : fail('conflict', 'La demande de prise de main a été annulée.');
    }
    if (verdict !== true) {
      dropClaim(session, 'observing');
      return verdict === 'timeout'
        ? fail('pause_timeout', `Le Bot n’a pas confirmé sa pause en ${pauseTimeoutMs} ms : la main reste au Bot.`)
        : fail('pause_failed', 'Le Bot n’a pas confirmé sa pause : la main reste au Bot.');
    }
    const lease: Lease = { leaseId: randomUUID(), controllerId, generation: session.generation + 1, acquiredAt: new Date(now()).toISOString() };
    claim.lease = lease;
    transition(session, 'control');
    return ok(lease);
  }

  /** Ends the claim at once, then reads the page as the person left it. An uncertain agent action stays recorded and is never replayed. */
  async function releaseTakeover(sessionId: string, request: ReleaseRequest): Promise<SessionResult<Released>> {
    const found = live(sessionId);
    if (!found.ok) return found;
    const session = found.value;
    const claim = session.claim;
    const quiet = () => ok({ session: info(session), snapshot: null, uncertain: [...session.uncertain] });
    if (request.reason === 'release' && claim?.lease?.leaseId !== request.leaseId) return fail('stale_lease', 'Ce bail de contrôle n’est plus valide.');
    if (!claim || (request.reason === 'disconnect' && claim.controllerId !== request.controllerId)) return quiet();
    dropClaim(session, 'observing');
    session.lastActivityAt = now();
    const read = await serial(session, async () => (closedMeanwhile(session) || frozenMeanwhile(session) ? null : await readPage(session, SNAPSHOT_BYTES)));
    if (closedMeanwhile(session)) return CLOSED;
    return ok({ session: info(session), snapshot: read?.ok ? read.value : null, uncertain: [...session.uncertain] });
  }

  /**
   * Human input reaches the page only in `control`, with the current lease and generation, and is checked again in its turn on the queue,
   * so a release or revoke that lands meanwhile stops it.
   */
  async function dispatchInput(sessionId: string, input: HumanInput, control?: LeaseProof): Promise<SessionResult> {
    const found = live(sessionId);
    if (!found.ok) return found;
    const session = found.value;
    const lease = session.claim?.lease;
    if (session.mode !== 'control' || !lease) return fail('observe_only', 'La session est en observation : le serveur refuse le clavier, la souris et le presse-papiers.');
    const holds = () => session.mode === 'control' && session.claim?.lease === lease && control?.leaseId === lease.leaseId && control.generation === lease.generation;
    if (!holds()) return fail('stale_lease', 'Ce bail de contrôle n’est plus valide.');
    if (input.kind === 'clipboard') return fail('clipboard_disabled', 'Le presse-papiers de l’hôte reste fermé à la session.');
    const problem = inputProblem(input);
    if (problem) return fail('bad_input', problem);
    session.lastActivityAt = now();
    return serial(session, async () => holds() ? session.page.input(input) : fail('stale_lease', 'Ce bail de contrôle n’est plus valide.'));
  }

  function byId<T>(sessionId: string, step: (session: Session) => Promise<SessionResult<T>>): Promise<SessionResult<T>> {
    const found = live(sessionId);
    return found.ok ? step(found.value) : Promise.resolve(found);
  }

  /** Refuses before the DNS lookup when a person has the session, and after it when a takeover began meanwhile. */
  async function navigate(session: Session, url: string): Promise<SessionResult> {
    const blocked = agentBlocked(session);
    if (blocked) return blocked;
    const claims = session.claims;
    const href = await sameTarget(session, url);
    if (!href.ok) return href;
    if (session.claims !== claims) return fail('human_control', 'Une personne a pris la main pendant la résolution de l’adresse : le Bot ne navigue pas.');
    return act(session, async live => {
      const navigated = await live.page.navigate(href.value);
      if (navigated.ok) {
        live.url = href.value;
        changed(live);
      }
      return navigated;
    }, 'navigate');
  }

  function click(session: Session, input: ClickInput, signal?: AbortSignal): Promise<SessionResult> {
    const problem = clickProblem(input);
    return problem ? Promise.resolve(fail('bad_input', problem)) : act(session, live => live.page.click(input), 'click', signal);
  }

  function type(session: Session, input: TypeInput, signal?: AbortSignal): Promise<SessionResult> {
    if (input.text.length > TEXT_MAX_UNITS) return Promise.resolve(fail('bad_input', `Le texte compte au plus ${TEXT_MAX_UNITS} caractères.`));
    const problem = input.selector === undefined ? null : clickProblem({ selector: input.selector });
    return problem ? Promise.resolve(fail('bad_input', problem)) : act(session, live => live.page.type(input), 'type', signal);
  }

  function snapshot(session: Session, input: { maxBytes?: number } = {}): Promise<SessionResult<PageText>> {
    const maxBytes = input.maxBytes ?? SNAPSHOT_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > SNAPSHOT_MAX_BYTES) return Promise.resolve(fail('bad_input', `La taille d’un instantané va de 1 à ${SNAPSHOT_MAX_BYTES} octets.`));
    return act(session, live => readPage(live, maxBytes));
  }

  /** The Bot of `scope`'s conversation on the session `sessionId` names now. Another conversation's session, or one no conversation owns, looks missing. */
  function agent(sessionId: string, scope: AgentScope): SessionResult<AgentSession> {
    const found = reach(sessionId, scope);
    if (!found.ok) return found;
    const bound = found.value;
    const step = <T>(run: (session: Session) => Promise<SessionResult<T>>): Promise<SessionResult<T>> => {
      const current = reach(sessionId, scope, bound);
      return current.ok ? run(current.value) : Promise.resolve(current);
    };
    return ok({
      navigate: url => step(session => navigate(session, url)),
      click: (input, signal) => step(session => click(session, input, signal)),
      type: (input, signal) => step(session => type(session, input, signal)),
      snapshot: input => step(session => snapshot(session, input)),
      askApproval: (request, signal) => step(session => ask(session, request, signal)),
    });
  }

  /**
   * The person on the PC gives a session opened there to one conversation: its Bot may then read it and ask to act on it,
   * and no other Bot may. A session a Bot opened, or one already given, keeps its conversation. `instance` is the one the
   * person saw: an id closed and opened again since then is another session, which this refuses.
   */
  function attach(sessionId: string, instance: string, owner: SessionOwner): SessionResult<SessionInfo> {
    const found = live(sessionId);
    if (!found.ok) return found;
    const session = found.value;
    if (session.instance !== instance) return fail('stale_session', 'Cette session a été fermée puis rouverte depuis votre affichage. Rien n’a été confié.');
    if (session.owner) return fail('conflict', 'Cette session appartient déjà à un fil.');
    session.owner = { spaceId: owner.spaceId, botId: owner.botId, threadId: owner.threadId };
    session.lastActivityAt = now();
    changed(session);
    return ok(info(session));
  }

  return {
    open,
    suspend,
    resume,
    close,
    list(): SessionInfo[] {
      return [...sessions.values()].map(info);
    },
    /** Calls `listener` with the session id and change kind after each session or viewer update. Returns the unsubscribe call. */
    onChange(listener: (sessionId: string, kind: SessionChangeKind) => void): () => void {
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
    requestTakeover,
    releaseTakeover,
    dispatchInput,
    askApproval: (sessionId: string, request: { action: AgentApproval['action']; detail: string }, signal?: AbortSignal, timeoutMs?: number) =>
      byId(sessionId, session => ask(session, request, signal, timeoutMs)),
    decideApproval,
    /** Adds the viewer before anything else, so a suspend queued meanwhile is refused, then wakes a paused session. */
    async addViewer(sessionId: string, viewerId: string, onFrame?: (frame: Frame) => void): Promise<SessionResult<SessionInfo>> {
      const found = live(sessionId);
      if (!found.ok) return found;
      const session = found.value;
      session.viewers.set(viewerId, onFrame);
      session.lastActivityAt = now();
      changed(session, 'viewers');
      if (session.lastFrame) deliver(session, viewerId, session.lastFrame);
      return inTurn(session, async () => ok(info(session)));
    },
    removeViewer(sessionId: string, viewerId: string): boolean {
      const session = sessions.get(sessionId);
      if (!session?.viewers.delete(viewerId)) return false;
      session.lastActivityAt = now();
      changed(session, 'viewers');
      return true;
    },
    navigate: (sessionId: string, url: string) => byId(sessionId, session => navigate(session, url)),
    click: (sessionId: string, input: ClickInput, signal?: AbortSignal) => byId(sessionId, session => click(session, input, signal)),
    type: (sessionId: string, input: TypeInput, signal?: AbortSignal) => byId(sessionId, session => type(session, input, signal)),
    snapshot: (sessionId: string, input: { maxBytes?: number } = {}) => byId(sessionId, session => snapshot(session, input)),
    screenshot: (sessionId: string): Promise<SessionResult<Shot>> => byId(sessionId, session => act(session, live => live.page.screenshot())),
    agent,
    attach,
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

/** `work` gets a signal that aborts at the timeout, so a multi-step action stops before its next DevTools call. */
async function within<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<Done<T>> {
  let timer: NodeJS.Timeout | undefined;
  const stop = new AbortController();
  try {
    return await Promise.race([
      work(stop.signal).then(value => ({ ok: true as const, value })),
      new Promise<Done<T>>(resolve => {
        timer = setTimeout(() => {
          stop.abort();
          resolve({ ok: false, code: 'timeout', message: `Chromium n’a pas répondu en ${ms} ms.` });
        }, ms);
      }),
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
    type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    const press = async (send: Send, input: ClickInput) => {
      let point = input;
      if ('selector' in point) {
        const { executionContextId } = expect(World, await send('Page.createIsolatedWorld', { frameId, worldName: 'mino-session' }));
        const located = await send('Runtime.evaluate', { expression: locateScript(point.selector), contextId: executionContextId, returnByValue: true });
        const { value } = expect(Located, located).result;
        if (!value) throw new Error(`aucun élément ne correspond à « ${point.selector} »`);
        point = value;
      }
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', clickCount: 1 });
    };
    /** Each DevTools call checks the timeout first: a step that ran late never sends the next event, such as `mouseReleased`. */
    const guarded = <T>(work: (send: Send) => Promise<T>) => within(signal => work((method, params = {}) => {
      signal.throwIfAborted();
      return cdp.send(method, params, tab);
    }), actionTimeoutMs);
    return {
      navigate: href => guarded(async send => {
        const loaded = cdp.next('Page.loadEventFired', tab);
        loaded.catch(() => {});
        const navigated = expect(Navigated, await send('Page.navigate', { url: href }));
        if (navigated.errorText) throw new Error(`la page ne s’ouvre pas (${navigated.errorText})`);
        if (navigated.loaderId) await loaded;
      }),
      click: input => guarded(send => press(send, input)),
      input: input => guarded(async send => {
        if (input.kind === 'text') return void await send('Input.insertText', { text: input.text });
        if (input.kind === 'keyboard') {
          const code = BROWSER_KEYS[input.key];
          if (code === undefined) throw new Error('touche refusée');
          const event = { key: input.key, code: input.key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
          const down = input.key === 'Enter' ? { type: 'keyDown', ...event, text: '\r' } : { type: 'rawKeyDown', ...event };
          const steps = input.type === 'down' ? [down] : input.type === 'up' ? [{ type: 'keyUp', ...event }] : [down, { type: 'keyUp', ...event }];
          for (const step of steps) await send('Input.dispatchKeyEvent', step);
          return;
        }
        const point = { x: input.x, y: input.y };
        if (input.type === 'move') return void await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
        const types = input.type === 'down' ? ['mousePressed'] : input.type === 'up' ? ['mouseReleased'] : ['mousePressed', 'mouseReleased'];
        for (const type of types) await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
      }),
      type: input => guarded(async send => {
        if (input.selector !== undefined) await press(send, { selector: input.selector });
        await send('Input.insertText', { text: input.text });
      }),
      snapshot: maxBytes => guarded(async () => {
        const read = await readDom(cdp, tab, frameId);
        const { text, truncated } = domText(read.html, maxBytes);
        return { url: read.url, text, truncated: truncated || read.truncated };
      }),
      screenshot: () => guarded(async send => {
        const png = Buffer.from(expect(Captured, await send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
        const size = png.length <= SCREENSHOT_MAX_BYTES ? pngSize(png) : null;
        if (!size) throw new Error(`la capture n’est pas une image PNG de ${SCREENSHOT_MAX_BYTES} octets au plus`);
        return { png, ...size };
      }),
      async close() {
        await within(() => cdp.send('Browser.close'), CLOSE_GRACE_MS);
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
      const ready = await Promise.race([within(setup, startTimeoutMs), exited]);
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
