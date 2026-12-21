import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CHROMIUM_FLAGS, browserPodmanArgs, domText, expect, readDom, removeContainer, resolveSafeBrowserTarget, resolverRules, validateBrowserUrl,
  type BrowserLiveness, type BrowserTarget, type Lookup,
} from './browser-sandbox.js';
import { BROWSER_KEYS, BROWSER_VIEWPORT as VIEWPORT } from './browser-session-protocol.js';
import { BROWSER_FRAME_MAX_BYTES as FRAME_MAX_BYTES } from './browser-session-transport.js';
import { cdpPipe, type CdpPipe } from './cdp-pipe.js';
import { DECISION_LIMITS } from './decision-model.js';
import { BLOCK_JOIN, FACT_LIMITS, NODE_JOIN, pageSignals, signalRefusal, type TargetFacts } from './page-signals.js';
import { containerFreezeState, runPodman, type Podman, type PodmanChannel, type PodmanResult } from './sandbox.js';

export const BROWSER_SESSION_LABEL = 'mino.browser-session';
const MAX_SESSIONS = 4;
const IDLE_MS = 5 * 60_000;
const ACTION_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 30_000;
const ADMIN_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 2_000;
const CDP_FRAME_BYTES = 16 * 1024 * 1024;
const SCREENSHOT_MAX_BYTES = 8 * 1024 * 1024;
const SNAPSHOT_BYTES = 64 * 1024;
const SNAPSHOT_MAX_BYTES = 1024 * 1024;
const TEXT_MAX_UNITS = 10_000;
export const INTENT_MAX_UNITS = 160;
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
  | 'takeover_pending' | 'human_control' | 'conflict' | 'pause_timeout' | 'pause_failed' | 'stale_lease' | 'stale_session' | 'clipboard_disabled' | 'denied'
  | 'bad_target' | 'stale_target';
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
export type UncertainAction = { action: 'navigate' | GestureRequest['action']; at: number; generation: number; status: 'unknown' };
/** `true` once the agent confirms it stopped. `false`, a throw or `'unknown'` refuses control. */
export type ConfirmAgentPause = (input: { sessionId: string; controllerId: string }) => Promise<boolean | 'unknown'>;
export type TakeoverRequest = { controllerId: string; confirmAgentPause?: ConfirmAgentPause; pauseTimeoutMs?: number };
/** `release` needs the lease. `revoke` is the owner's override. `disconnect` frees the session only when this controller holds it. */
export type ReleaseRequest = { reason: 'release'; leaseId: string } | { reason: 'revoke' } | { reason: 'disconnect'; controllerId: string };
export type Released = { session: SessionInfo; snapshot: PageText | null; uncertain: UncertainAction[] };
export type PageText = { url: string; text: string; truncated: boolean };
/**
 * Where the agent points. The driver resolves it to one node of the main document, or refuses: it is never a place to click blindly.
 * `expect`: the page address, and the place and name of the button or link a target list gave for this point. The inspection refuses
 * the node unless the page still has that address and the node under the point is still that element with that name.
 */
export type TargetHint =
  | { selector: string } | { x: number; y: number } | { x: number; y: number; expect: ExpectedTarget } | { focused: true };
/** A listed button or link: the page address it was read on, its place among the page's buttons and links, and its name. */
export type ExpectedTarget = { url: string; index: number; name: string };
/** `intent`: the Bot's short reason for a click or typing, such as « ouvrir le 25e article ». The page rules read it and the PC shows it. */
export type GestureRequest =
  | { action: 'click'; hint: TargetHint; intent: string } | { action: 'type'; hint: TargetHint; text: string; intent: string }
  | { action: 'scroll'; direction: 'up' | 'down' };
export type TargetBox = { x: number; y: number; width: number; height: number };
/** The node the person approves, as the PC shows it: role and name from Chromium's accessibility tree, its row and its zone. */
export type ApprovalTarget = { role: string; name: string; context: string; box: TargetBox };
/** The one node a hint named. `ref` belongs to the driver that bound it and means nothing to anyone else. */
export type PageTarget = ApprovalTarget & { ref: unknown };
/** `facts`: what the page shows around a click or typing target, for the local rules; `null` for a scroll. */
export type Inspected = { found: true; target: PageTarget; facts: TargetFacts | null } | { found: false; reason: string };
export type VisibleTarget = { role: 'button' | 'link'; name: string; x: number; y: number };
/**
 * One button or link of the whole page. `row`: the smallest text around it that tells it from the others of its name.
 * `zone`: the landmark of the page that holds it, such as the menu or the footer. `heading`: the heading or labelled section
 * before it. `href`: a link's address, so two links to one place count as one. `index`: its place among the page's buttons
 * and links in document order. `x, y`: its point, only when a click there would reach it now.
 */
export type ChoiceTarget = { role: VisibleTarget['role']; name: string; row: string; zone: string; heading: string; href: string | null; index: number }
  & ({ inView: true; x: number; y: number } | { inView: false });
/**
 * The buttons and links of the whole main document, read in one pass: those in view first, then the others in page order.
 * `url`: the address of the page they were read on, null when it is too long to bind a click to.
 */
export type TargetList = { url: string | null; targets: ChoiceTarget[]; truncated: boolean };
/** The target's point once in view. */
export type RevealedPoint = { x: number; y: number };
/**
 * `refused`: the page check could not pass, as when the page broke the reading of what surrounds the target.
 * `moved`: the view moved before the refusal.
 */
export type Revealed = ({ found: true } & RevealedPoint) | { found: false; reason: string; refused?: true; moved?: true };
/** Called once the target is found and before the view moves, with what surrounds the target. False stops the reveal there. */
export type RevealVet = (facts: TargetFacts) => boolean;
export type Scrolled = { from: number; to: number; max: number; targets: VisibleTarget[]; truncated: boolean };
/**
 * `sent: false`: the gesture stopped before anything reached the page. `changed`: the page or the element read differently
 * just after the act, in the same command. `href`: the page address just before the act.
 */
export type Gestured = { sent: true; scrolled?: Scrolled; changed?: true; href?: string } | { sent: false; reason: string };
/**
 * What a gesture that left did, as its own command saw it. `changed`: the act changed the page or the element at once.
 * `href`: the address before the act, null when the driver does not give it. A later change, such as a new page, shows only on the next read.
 */
export type Acted = { scrolled: Scrolled | null; changed: boolean; href: string | null };
/**
 * A step bound to one node, made after any wake. The person approves it at most once. `facts`: what the inspection read around a
 * click or typing target, which raised no local signal; `null` for a scroll. The bridge asks the decision model's second opinion on them.
 */
export type Proposal = { readonly proposalId: string; readonly facts: Readonly<TargetFacts> | null };
/** What `decideApproval` gives the waiting step when the person approves. It acts once, and never leaves the server. */
export type ApprovalToken = { readonly approvalId: string };
/** Called once, with no wait after it, just before the gesture leaves. `false` stops the gesture. */
export type FinalGuard = () => boolean;
/** An agent step that changes the page and waits for the person on the PC. A session holds at most one. */
export type AgentApproval = { id: string; action: GestureRequest['action']; detail: string; requestedAt: number; target: ApprovalTarget };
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
  /** The session instance every step is bound to. */
  readonly instance: string;
  navigate(url: string): Promise<SessionResult>;
  snapshot(input?: { maxBytes?: number }): Promise<SessionResult<PageText>>;
  /** Reads the buttons and links of the whole page, in the session's turn. Nothing reaches the page. */
  targets(): Promise<SessionResult<TargetList>>;
  /**
   * Brings one listed target to the middle of the view, in the session's turn, like `inspect` checks it, after the page check (#349)
   * passes for `intent`. It never clicks or types.
   */
  reveal(request: ExpectedTarget & { intent: string }, signal?: AbortSignal): Promise<SessionResult<RevealedPoint>>;
  /** Reads the page in its turn and binds the request to the one node it names. Nothing reaches the page. */
  inspect(request: GestureRequest, signal?: AbortSignal): Promise<SessionResult<Proposal>>;
  /** Shows the bound node on the PC and waits for the person. `ok` carries the only token that can act. */
  askApproval(proposal: Proposal, signal?: AbortSignal): Promise<SessionResult<ApprovalToken>>;
  /** Acts once on the approved node, if nothing changed since the proposal and `guard` still agrees. */
  perform(token: ApprovalToken, guard: FinalGuard, signal?: AbortSignal): Promise<SessionResult<Acted>>;
};

type Done<T> = { ok: true; value: T } | { ok: false; code: 'failed' | 'timeout'; message: string };

/** One Chromium tab in one container, driven over its DevTools pipe. */
export type SessionPage = {
  navigate(href: string): Promise<Done<void>>;
  /** Finds the one node `request` names in the main document, with its role and name, or says why none fits. Changes nothing. */
  inspect(request: GestureRequest): Promise<Done<Inspected>>;
  /**
   * Checks `target` again, calls `go` once after its last wait, and only if `go` agrees sends one command that checks
   * the node in the page and acts on it alone: never a click at a point or typing into whatever has the focus.
   */
  gesture(target: PageTarget, request: GestureRequest, go: FinalGuard): Promise<Done<Gestured>>;
  /** One human mouse or keyboard event under a control lease. */
  input(input: PageInput): Promise<Done<void>>;
  snapshot(maxBytes: number): Promise<Done<PageText>>;
  /** The buttons and links of the whole page that a click could accept, with their row, in one evaluation. Changes nothing. */
  targets(): Promise<Done<TargetList>>;
  /** Finds the listed target again, asks `vet`, then scrolls it to the middle of the view, or says why not. Changes only the scroll position. */
  reveal(request: ExpectedTarget, vet: RevealVet): Promise<Done<Revealed>>;
  screenshot(): Promise<Done<Shot>>;
  /** True once Podman confirms the container is gone. */
  close(): Promise<boolean>;
};

export type SessionDriver = {
  /** `onNavigated` runs each time the main frame gets a new document or moves within one. */
  start(input: { containerName: string; target: SessionTarget; onFrame(png: Buffer): void; onNavigated: () => void }): Promise<Done<SessionPage>>;
  /** True once the container's cgroup reads frozen; idempotent. */
  pause(containerName: string): Promise<boolean>;
  /** True once the container's cgroup reads thawed; idempotent. */
  unpause(containerName: string): Promise<boolean>;
  /** Removes this instance's session containers that no live page holds. */
  sweep(): Promise<BrowserLiveness>;
};

type Stamp = { instance: string; generation: number; claims: number; freezeAttempts: number; navigations: number };
type Bound = { session: Session; stamp: Stamp; request: GestureRequest; target: PageTarget };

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
  freezeAttempts: number;
  navigations: number;
  uncertain: UncertainAction[];
  /** The agent step waiting for the PC, with the call that ends its wait. */
  approval: { view: AgentApproval; bound: Bound; settle(result: SessionResult<ApprovalToken>): void } | null;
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
const STALE = fail('stale_target', 'La page, la session ou la cible a changé depuis la demande au PC. Rien n’a été fait.');
const SPENT = fail('stale_target', 'Cette demande a déjà servi ou ne vient pas de cette session. Rien n’a été fait.');
const MOVED = fail('denied', 'Le tour, le fil ou l’outil a changé avant le geste. Rien n’a été fait.');
const NAME_UNITS = 120;
/** The text around an ordinary target that the PC card shows, cut by the page as `clip` cuts. */
const CONTEXT_UNITS = 160;
const ROLE_WORDS: Readonly<Record<string, string>> = {
  button: 'le bouton', link: 'le lien', checkbox: 'la case', radio: 'le bouton radio', textbox: 'le champ', searchbox: 'le champ de recherche',
  combobox: 'le champ', switch: 'l’interrupteur', menuitem: 'l’élément de menu', tab: 'l’onglet', document: 'la page',
};
const clip = (text: string, units: number) => (text.length > units ? `${text.slice(0, units - 1)}…` : text);
const targetWords = (target: ApprovalTarget) => {
  const role = ROLE_WORDS[target.role] ?? `l’élément ${target.role}`;
  return `${role} « ${target.name || 'sans nom'} »`;
};
const describe = (request: GestureRequest, target: ApprovalTarget) => {
  if (request.action === 'scroll') return `Faire défiler ${targetWords(target)} vers le ${request.direction === 'down' ? 'bas' : 'haut'}`;
  const step = request.action === 'click' ? `Cliquer sur ${targetWords(target)}` : `Saisir « ${request.text} » dans ${targetWords(target)}`;
  return `${step}. But du Bot : « ${request.intent} »`;
};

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

function hintProblem(hint: TargetHint): string | null {
  if ('focused' in hint) return null;
  if ('selector' in hint) return hint.selector.length > 0 && hint.selector.length <= SELECTOR_MAX_UNITS ? null : 'Le sélecteur est vide ou trop long.';
  const inside = (value: number) => Number.isFinite(value) && value >= 0 && value <= COORDINATE_MAX;
  if (!inside(hint.x) || !inside(hint.y)) return `Les coordonnées vont de 0 à ${COORDINATE_MAX}.`;
  return 'expect' in hint && !expected(hint.expect) ? 'La cible attendue est invalide.' : null;
}

const expected = ({ url, index, name }: ExpectedTarget) =>
  url.length > 0 && url.length <= URL_MAX && name.length <= NAME_MAX && Number.isInteger(index) && index >= 0;

function requestProblem(request: GestureRequest): string | null {
  if (request.action === 'scroll') return request.direction === 'up' || request.direction === 'down' ? null : 'Le sens est « up » ou « down ».';
  const intent = request.intent.trim();
  const badIntent = intent.length === 0 || intent.length > INTENT_MAX_UNITS || intent !== request.intent || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(intent);
  if (badIntent) return `L’intention compte de 1 à ${INTENT_MAX_UNITS} caractères, sans espace au bord ni caractère de contrôle.`;
  const long = request.action === 'type' && (request.text.length === 0 || request.text.length > TEXT_MAX_UNITS);
  if (long) return `Le texte compte de 1 à ${TEXT_MAX_UNITS} caractères.`;
  return hintProblem(request.hint);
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
  const proposals = new WeakMap<Proposal, Bound>();
  const tokens = new WeakMap<ApprovalToken, Bound>();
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

  const stampOf = (session: Session): Stamp => ({
    instance: session.instance, generation: session.generation, claims: session.claims,
    freezeAttempts: session.freezeAttempts, navigations: session.navigations,
  });

  function staleness({ session, stamp }: Bound): SessionResult<never> | null {
    if (sessions.get(session.id) !== session || closedMeanwhile(session)) return CLOSED;
    const same = session.instance === stamp.instance && session.mode === 'observing' && session.generation === stamp.generation
      && session.claims === stamp.claims && session.freezeAttempts === stamp.freezeAttempts && session.navigations === stamp.navigations;
    return same ? null : agentBlocked(session) ?? STALE;
  }

  function navigated(session: Session, url = session.url) {
    session.navigations += 1;
    const moved = url !== session.url;
    session.url = url;
    const cancelled = detachApproval(session, fail('stale_target', 'La page a changé pendant la demande au PC. Rien n’a été fait.'));
    if (moved || cancelled) changed(session);
  }

  function noteUncertain(session: Session, action: UncertainAction['action']) {
    session.uncertain = [...session.uncertain, { action, at: now(), generation: session.generation, status: 'unknown' as const }].slice(-UNCERTAIN_MAX);
  }

  /** The caller publishes the settled state, either alone or with a mode change. */
  function detachApproval(session: Session, result: SessionResult<ApprovalToken>) {
    const pending = session.approval;
    if (!pending) return false;
    session.approval = null;
    pending.settle(result);
    return true;
  }

  function settleApproval(session: Session, result: SessionResult<ApprovalToken>) {
    if (detachApproval(session, result)) changed(session);
  }

  function inspect(session: Session, request: GestureRequest, signal?: AbortSignal): Promise<SessionResult<Proposal>> {
    const problem = requestProblem(request);
    if (problem) return Promise.resolve(fail('bad_input', problem));
    const blocked = approvalBlocked(session);
    if (blocked) return Promise.resolve(blocked);
    return act(session, async live => {
      const stamp = stampOf(live);
      const read = await live.page.inspect(request);
      if (!read.ok) return read;
      if (!read.value.found) return fail('bad_target', `${read.value.reason} Rien n’a été demandé au PC.`);
      const { target, facts } = read.value;
      if (request.action !== 'scroll') {
        // A check never grants anything: with no signal, the step still waits for the person on the PC.
        if (!facts) return fail('bad_target', 'Mino n’a pas pu lire ce qui entoure la cible. Rien n’a été demandé au PC.');
        const signals = pageSignals(facts, request.intent);
        if (signals.length) return fail('bad_target', signalRefusal(signals));
      }
      const proposal: Proposal = Object.freeze({ proposalId: randomUUID(), facts: request.action === 'scroll' ? null : facts });
      const shown = { ...target, name: clip(target.name, NAME_UNITS) };
      proposals.set(proposal, { session: live, stamp, request, target: shown });
      return ok(proposal);
    }, undefined, signal);
  }

  async function ask(session: Session, proposal: Proposal, signal?: AbortSignal, timeoutMs = APPROVAL_TIMEOUT_MS): Promise<SessionResult<ApprovalToken>> {
    const bound = proposals.get(proposal);
    if (!bound || bound.session !== session) return SPENT;
    proposals.delete(proposal);
    const blocked = approvalBlocked(session);
    if (blocked) return blocked;
    if (signal?.aborted) return STOPPED;
    const stale = staleness(bound);
    if (stale) return stale;
    const { role, name, context, box } = bound.target;
    const detail = describe(bound.request, bound.target);
    if (detail.length > APPROVAL_DETAIL_UNITS) return fail('bad_input', `La demande au PC compte au plus ${APPROVAL_DETAIL_UNITS} caractères.`);
    const view: AgentApproval = { id: randomUUID(), action: bound.request.action, detail, requestedAt: now(), target: { role, name, context, box } };
    let timer: NodeJS.Timeout | undefined;
    let onAbort = () => {};
    const answered = new Promise<SessionResult<ApprovalToken>>(resolve => {
      session.approval = { view, bound, settle: resolve };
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

  /**
   * The person's answer on the PC. Only the approval still shown is answered; an old id gets `not_found`. An approval hands
   * the waiting step a token of its own, never sent back over HTTP.
   */
  function decideApproval(sessionId: string, approvalId: string, approve: boolean): SessionResult<SessionInfo> {
    const found = live(sessionId);
    if (!found.ok) return found;
    const session = found.value;
    const pending = session.approval;
    if (pending?.view.id !== approvalId) return fail('not_found', 'Cette demande du Bot n’attend plus de réponse.');
    let answer: SessionResult<ApprovalToken> = fail('denied', 'La personne a refusé cette action sur le PC. Rien n’a été fait.');
    if (approve) {
      const token: ApprovalToken = Object.freeze({ approvalId });
      tokens.set(token, pending.bound);
      answer = ok(token);
    }
    settleApproval(session, answer);
    return ok(info(session));
  }

  async function perform(session: Session, token: ApprovalToken, guard: FinalGuard, signal?: AbortSignal): Promise<SessionResult<Acted>> {
    const bound = tokens.get(token);
    tokens.delete(token);
    if (!bound || bound.session !== session) return SPENT;
    if (signal?.aborted) return STOPPED;
    const early = staleness(bound);
    if (early) return early;
    session.inFlightActions += 1;
    session.lastActivityAt = now();
    try {
      return await serial(session, async (): Promise<SessionResult<Acted>> => {
        const late = staleness(bound);
        if (late) return late;
        if (signal?.aborted) return STOPPED;
        const stop: { why: SessionResult<never> | null; asked: boolean } = { why: null, asked: false };
        const go = () => {
          if (stop.asked) return false;
          stop.asked = true;
          if (signal?.aborted) stop.why = STOPPED;
          else stop.why = staleness(bound) ?? (guard() ? null : MOVED);
          return stop.why === null;
        };
        const done = await session.page.gesture(bound.target, bound.request, go);
        if (!done.ok) {
          // The command may have reached the page: no answer, or no answer that reads, leaves it uncertain.
          if (stop.asked && stop.why === null) noteUncertain(session, bound.request.action);
          return done;
        }
        const { value } = done;
        if (value.sent) {
          return ok({ scrolled: value.scrolled ?? null, changed: value.changed === true || value.scrolled !== undefined, href: value.href ?? null });
        }
        return stop.why ?? fail('stale_target', `${bound.request.action === 'scroll' ? 'La page' : 'La cible'} ${value.reason}. Rien n’a été fait.`);
      });
    } finally {
      session.inFlightActions -= 1;
      session.lastActivityAt = now();
    }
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
        if (action && !result.ok && result.code === 'timeout') noteUncertain(session, action);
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
    const onNavigated = () => { if (session) navigated(session); };
    const onFrame = (png: Buffer) => {
      const holder = session ?? early;
      const frame = frameOf(holder, png);
      if (!frame) return;
      holder.lastFrame = frame;
      if (session) for (const viewer of session.viewers.keys()) deliver(session, viewer, frame);
    };
    const opening = (async (): Promise<SessionResult<SessionInfo>> => {
      const started = await driver.start({ containerName, target, onFrame, onNavigated });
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
        mode: 'observing', generation: 1, url: href, viewers: new Map(), inFlightActions: 0, claim: null, claims: 0,
        freezeAttempts: 0, navigations: 0, uncertain: [],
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
      session.freezeAttempts += 1;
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
      const moved = await live.page.navigate(href.value);
      if (moved.ok) navigated(live, href.value);
      return moved;
    }, 'navigate');
  }

  const targets = (session: Session) => act(session, live => live.page.targets());

  /**
   * Refused like `inspect` before and in its turn, so the view never moves while the PC shows a card, a person has the page,
   * or the session goes to sleep. A step that times out may have scrolled: it is recorded as uncertain.
   */
  function reveal(session: Session, request: ExpectedTarget & { intent: string }, signal?: AbortSignal): Promise<SessionResult<RevealedPoint>> {
    const { intent, ...target } = request;
    if (!expected(target) || !intent || intent.length > INTENT_MAX_UNITS) return Promise.resolve(fail('bad_input', 'La cible à montrer est invalide.'));
    const blocked = approvalBlocked(session);
    if (blocked) return Promise.resolve(blocked);
    return act(session, async live => {
      const late = approvalBlocked(live);
      if (late) return late;
      // The last word before the view moves: still no card on the PC, the turn still runs, and the page check passes.
      const vetted: { refusal: SessionResult<never> | null } = { refusal: null };
      const vet: RevealVet = facts => {
        const signals = pageSignals(facts, intent);
        vetted.refusal = approvalBlocked(live) ?? (signal?.aborted ? STOPPED : null) ?? (signals.length ? fail('bad_target', signalRefusal(signals)) : null);
        return vetted.refusal === null;
      };
      const shown = await live.page.reveal(target, vet);
      if (!shown.ok) return shown;
      if (vetted.refusal) return vetted.refusal;
      if (shown.value.found) return ok({ x: shown.value.x, y: shown.value.y });
      // A refusal after the view moved reached the page: it counts as a refused gesture, as a page check does.
      return fail(shown.value.refused || shown.value.moved ? 'bad_target' : 'stale_target', `${shown.value.reason} Rien n’a été demandé au PC.`);
    }, 'scroll', signal);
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
      instance: bound.instance,
      navigate: url => step(session => navigate(session, url)),
      snapshot: input => step(session => snapshot(session, input)),
      targets: () => step(targets),
      reveal: (request, signal) => step(session => reveal(session, request, signal)),
      inspect: (request, signal) => step(session => inspect(session, request, signal)),
      askApproval: (proposal, signal) => step(session => ask(session, proposal, signal)),
      perform: (token, guard, signal) => step(session => perform(session, token, guard, signal)),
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
    /** Tells the listeners that a session view changed outside the registry, such as its gesture receipt. An unknown id is ignored. */
    touch(sessionId: string): void {
      const session = sessions.get(sessionId);
      if (session) changed(session);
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
    inspect: (sessionId: string, request: GestureRequest, signal?: AbortSignal) => byId(sessionId, session => inspect(session, request, signal)),
    askApproval: (sessionId: string, proposal: Proposal, signal?: AbortSignal, timeoutMs?: number) =>
      byId(sessionId, session => ask(session, proposal, signal, timeoutMs)),
    decideApproval,
    perform: (sessionId: string, token: ApprovalToken, guard: FinalGuard, signal?: AbortSignal) =>
      byId(sessionId, session => perform(session, token, guard, signal)),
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
const FrameNavigated = z.object({ frame: z.object({ parentId: z.string().optional() }) });
const WithinDocument = z.object({ frameId: z.string() });
const Resolved = z.object({
  result: z.union([
    z.object({ type: z.literal('string'), value: z.string() }),
    z.object({ type: z.literal('object'), subtype: z.literal('node'), objectId: z.string() }),
  ]),
});
const Described = z.object({ node: z.object({ backendNodeId: z.number() }) });
const AxValue = z.object({ value: z.unknown() }).optional();
const AxNodes = z.object({ nodes: z.array(z.object({ ignored: z.boolean(), backendDOMNodeId: z.number().optional(), role: AxValue, name: AxValue })) });
const Box = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const FactText = z.string().max(FACT_LIMITS.text);
const PageFacts = z.object({
  visibleText: FactText, ariaLabel: FactText, href: z.string().max(FACT_LIMITS.href), pageHost: z.string().max(FACT_LIMITS.host),
  nearby: z.array(z.object({ text: z.string().max(FACT_LIMITS.piece), hidden: z.boolean(), block: z.number().int().nonnegative() }))
    .max(FACT_LIMITS.nearby + FACT_LIMITS.whole),
});
/** How far above a target its row may be: the containers a chosen target's row is read from, smallest first. */
const ROW_DEPTH = 6;
const FactsRead = z.object({ result: z.object({ value: PageFacts }) });
/** The roles Chromium gives the elements a click may bind to. */
const CLICK_ROLES: readonly string[] = ['button', 'link', 'checkbox', 'radio', 'DisclosureTriangle', 'switch'];
const UNSUPPORTED_ROLE = 'Chromium ne donne pas le rôle de cet élément : il n’est pas pris en charge.';
/** The in-page code threw: a page can break it, for example with a form control named like a form method. */
const Threw = z.object({ exceptionDetails: z.object({}) });
const NodeObject = z.object({ object: z.object({ objectId: z.string() }) });
const Sent = z.union([
  z.object({ sent: z.literal(true), changed: z.literal(true).optional(), href: z.string().optional() }),
  z.object({ sent: z.literal(false), reason: z.string() }),
]);
const GestureReply = z.object({ result: z.object({ value: Sent }) });
const VISIBLE_MAX = 20;
const NAME_MAX = 80;
const Position = z.number().int().nonnegative();
const Shown = z.object({ role: z.enum(['button', 'link']), name: z.string().max(NAME_MAX), x: Position, y: Position });
const ScrollSent = z.union([
  z.object({
    sent: z.literal(true),
    scrolled: z.object({ from: Position, to: Position, max: Position, targets: z.array(Shown).max(VISIBLE_MAX), truncated: z.boolean() }),
  }),
  z.object({ sent: z.literal(false), reason: z.string() }),
]);
const ScrollReply = z.object({ result: z.object({ value: ScrollSent }) });
const CHOICE_MAX = DECISION_LIMITS.maxChoices;
const ROW_MAX = 200;
const ZONE_LABEL_MAX = 40;
const HEADING_MAX = 80;
/** The longest card text: a zone with its label, a heading and a row, joined by ' · '. */
const CARD_UNITS = ZONE_LABEL_MAX + 20 + HEADING_MAX + ROW_MAX + 2 * ' · '.length;
/** `depth`: how far above a chosen target its row sits, 0 for none. `context`: the text the PC card shows, which the print binds. */
const Printed = z.object({
  result: z.object({
    value: z.object({ print: z.string(), depth: z.number().int().min(0).max(ROW_DEPTH), context: z.string().max(CARD_UNITS), box: Box, facts: PageFacts }),
  }),
});
/** A longer link address is left out: such a link is never taken for another one. */
const HREF_MAX = 2_048;
/** The longest page address a choice is bound to. */
const URL_MAX = 8_192;
const Listing = Shown.pick({ role: true, name: true }).extend({
  row: z.string().max(ROW_MAX), zone: z.string().max(ZONE_LABEL_MAX + 20), heading: z.string().max(HEADING_MAX),
  href: z.string().max(HREF_MAX).nullable(), index: Position,
});
const Listed = z.object({
  result: z.object({
    value: z.object({
      url: z.string().min(1).max(URL_MAX).nullable(),
      targets: z.array(z.discriminatedUnion('inView', [
        Listing.extend({ inView: z.literal(true), x: Position, y: Position }),
        Listing.extend({ inView: z.literal(false) }),
      ])).max(CHOICE_MAX),
      truncated: z.boolean(),
    }),
  }),
});
const RevealReply = z.object({
  result: z.object({
    value: z.union([
      z.object({ found: z.literal(true), x: Position, y: Position }),
      z.object({ found: z.literal(false), reason: z.string(), moved: z.literal(true) }),
      z.object({ found: z.literal(false), reason: z.string() }),
    ]),
  }),
});
const PagePrinted = z.object({
  result: z.object({ value: z.union([z.object({ reason: z.string() }), z.object({ print: z.string(), name: z.string(), context: z.string(), box: Box })]) }),
});

const PAGE_CHECKS = String.raw`
const SCROLL_SHARE = 0.75;
const scroller = () => document.scrollingElement ?? document.documentElement;
const position = () => ({ y: Math.round(scroller().scrollTop), max: Math.max(0, Math.round(scroller().scrollHeight - scroller().clientHeight)) });
const step = () => Math.floor(innerHeight * SCROLL_SHARE);
const stuck = direction => {
  const { y, max } = position();
  if (max < 1) return 'ne défile pas';
  for (const root of [document.documentElement, document.body]) {
    if (!root) continue;
    const { overflowY, scrollSnapType } = getComputedStyle(root);
    if (overflowY === 'hidden' || overflowY === 'clip') return 'bloque le défilement vertical';
    if (scrollSnapType !== 'none' && !scrollSnapType.startsWith('x')) return 'impose des points d’arrêt qui peuvent modifier le pas';
  }
  return direction === 'down' ? (y >= max ? 'est déjà en bas' : null) : (y <= 0 ? 'est déjà en haut' : null);
};
const pagePrint = () => JSON.stringify([location.href, document.title, position(), step()]);`;

const TARGET_CHECKS = String.raw`
${PAGE_CHECKS}
const BUTTONS_AND_LINKS = 'button, a[href], input[type=button], input[type=submit], input[type=reset], summary';
const CLICKABLE = BUTTONS_AND_LINKS + ', input[type=checkbox], input[type=radio]';
const TEXT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email']);
const isField = el => el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && TEXT_TYPES.has(el.type));
const shownName = el => (el.getAttribute('aria-label') || (el instanceof HTMLInputElement ? el.value : el.innerText) || el.title || '')
  .replace(/[\s\u0000-\u001f]+/g, ' ').trim().slice(0, ${NAME_MAX});
const inMainDocument = el => el instanceof HTMLElement && el.isConnected && el.getRootNode() === document;
const inactive = (el, action) => el.matches(':disabled') || el.closest('[inert], [aria-disabled=true]') || (action === 'type' && el.readOnly);
const masked = el => {
  const box = el.getBoundingClientRect();
  return box.width < 1 || box.height < 1 || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
};
/** What problem() checks of a click target wherever it is on the page: everything but the view and the point. */
const listable = el => inMainDocument(el) && el.matches(CLICKABLE) && !inactive(el, 'click') && !masked(el);
/** The ARIA roles a click binds to, as an element may claim them; Chromium hides an element under aria-hidden. */
const CLICK_ROLES = new Set(${JSON.stringify(CLICK_ROLES.filter(role => role === role.toLowerCase()))});
const claimedRole = el => (el.getAttribute('role') ?? '').trim().split(/\s+/)[0];
/** A listed button or link the inspection can bind: no role it would refuse, and not hidden from Chromium's accessibility tree. */
const choosable = el => listable(el) && (!claimedRole(el) || CLICK_ROLES.has(claimedRole(el))) && !el.closest('[aria-hidden=true i]');
/**
 * The boxes a click may aim at. A link the page cuts on two lines has a box per line, and the middle of its whole box can fall between
 * them, on its container. Such an element is aimed at by the boxes of what it holds, its lines of text and its blocks, cut to its own
 * box: a box of its own can be a mere strip of padding or border, and a child placed outside it, as an unseen tooltip, is not the
 * element a layer covers.
 */
const boxesOf = el => {
  const whole = el.getBoundingClientRect();
  if (el.getClientRects().length < 2) return [whole];
  const range = document.createRange();
  range.selectNodeContents(el);
  const held = [];
  for (const box of range.getClientRects()) {
    const left = Math.max(box.left, whole.left);
    const top = Math.max(box.top, whole.top);
    const width = Math.min(box.right, whole.right) - left;
    const height = Math.min(box.bottom, whole.bottom) - top;
    if (width >= 1 && height >= 1) held.push({ left, top, width, height });
  }
  return held.length ? held : [whole];
};
/**
 * The point a click aims at: the middle of the first box in the view where a click reaches the element, rounded before the check as
 * the click and the binding take it. 'reached' is false when no box in the view is reached; null when none is in the view.
 */
const aim = el => {
  let shown = null;
  for (const box of boxesOf(el)) {
    const x = Math.round(box.left + box.width / 2);
    const y = Math.round(box.top + box.height / 2);
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
    const hit = document.elementFromPoint(x, y);
    if (hit && el.contains(hit)) return { x, y, reached: true };
    shown ??= { x, y, reached: false };
  }
  return shown;
};
const problem = (el, action, hint) => {
  if (!inMainDocument(el)) return 'n’est pas dans le document principal';
  if (action === 'click' && !el.matches(CLICKABLE)) return 'n’est ni un bouton, ni un lien, ni une case pris en charge';
  if (action === 'type' && !isField(el)) return 'n’est pas un champ de texte simple';
  if (action === 'type' && /password|cc-|one-time-code/i.test(el.autocomplete)) return 'est un champ sensible : la personne le remplit elle-même';
  if (inactive(el, action)) return 'est inactif';
  if ('focused' in hint && document.activeElement !== el) return 'a perdu le focus';
  if ('x' in hint && !el.contains(document.elementFromPoint(hint.x, hint.y))) return 'n’est plus sous le point indiqué';
  if (masked(el)) return 'est masqué';
  const point = aim(el);
  if (!point) return 'est hors de la vue : faites d’abord défiler la page';
  return point.reached ? null : 'est couvert par un autre élément';
};
/** The point of aim; off the view when there is none. */
const aimed = el => { const point = aim(el); return point ? [point.x, point.y] : [-1, -1]; };
const ROW = 'tr, li, [role=row], [role=listitem], fieldset, dialog, [role=dialog], article, form, section';
const textOf = node => (node?.innerText ?? '').replace(/\s+/g, ' ').trim();
const context = el => textOf(el.closest(ROW) ?? el.parentElement);
/** The text of the container 'depth' steps above the target, where the decision model read a chosen target's row; null for 0. */
const rowAbove = (el, depth) => {
  let node = el;
  for (let step = 0; step < depth && node; step += 1) node = node.parentElement;
  return depth ? textOf(node) : null;
};
const zone = el => { const box = el.getBoundingClientRect(); return [box.left, box.top, box.width, box.height].map(Math.round); };
const labelText = el => {
  if (el instanceof HTMLInputElement) return ['button', 'submit', 'reset'].includes(el.type) ? el.value : '';
  return el instanceof HTMLTextAreaElement ? '' : el.innerText;
};
const formIds = globalThis.minoForms ??= new WeakMap();
const submission = el => {
  const form = el.form;
  if (!form) return null;
  if (!formIds.has(form)) formIds.set(form, crypto.getRandomValues(new Uint32Array(4)).join('-'));
  // A control named "action" shadows form.action, even in an isolated world.
  const fields = ['action', 'method', 'target', 'enctype', 'noValidate'];
  const properties = fields.map(key => Reflect.get(HTMLFormElement.prototype, key, form));
  const overrides = fields.map(key => el.getAttribute('form' + key));
  const attributes = fields.map(key => Element.prototype.getAttribute.call(form, key));
  return [formIds.get(form), properties, attributes, overrides, el.formAction, document.baseURI];
};
const attribute = (el, name) => el.getAttribute(name) ?? '';
const labels = el => {
  const named = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id));
  return [...(el.labels ?? []), ...named].map(label => label && [label.innerText, label.textContent, label.getAttribute('aria-label')]);
};
/**
 * Everything the gesture checks again: the whole text of the target's own row, as for any click, and 'card', the text the PC card
 * shows around it, which for a chosen target also holds its zone, its heading and the row above that told it apart.
 */
const print = (el, card) => JSON.stringify([
  location.href, el.tagName, attribute(el, 'type'), el.id, attribute(el, 'name'), attribute(el, 'aria-label'), attribute(el, 'href'),
  el.href, el.target, el.autocomplete, submission(el), attribute(el, 'aria-labelledby'), attribute(el, 'role'),
  labels(el), el.title, el.placeholder, labelText(el), el instanceof HTMLInputElement ? el.checked : null, context(el), card, zone(el),
]);`;

const resolveScript = (action: 'click' | 'type', hint: TargetHint) => `(() => {
${TARGET_CHECKS}
const action = ${JSON.stringify(action)};
const hint = ${JSON.stringify(hint)};
let el;
if ('selector' in hint) {
  let all;
  try { all = document.querySelectorAll(hint.selector); } catch { return 'Ce sélecteur CSS n’est pas valide.'; }
  if (all.length === 0) return 'Aucun élément ne correspond à ce sélecteur.';
  if (all.length > 1) return 'Ce sélecteur désigne ' + all.length + ' éléments : la cible est ambiguë.';
  el = all[0];
} else if ('focused' in hint) {
  el = document.activeElement;
  if (!el || el === document.body) return 'Aucun champ n’a le curseur : donnez un sélecteur.';
} else {
  el = hint.x < innerWidth && hint.y < innerHeight ? document.elementFromPoint(hint.x, hint.y) : null;
  if (!el) return 'Aucun élément visible sous ce point.';
}
if (action === 'click' && !el.matches(CLICKABLE)) el = el.closest(CLICKABLE) ?? el;
if (hint.expect) {
  if (location.href !== hint.expect.url) return 'La page a changé pendant le choix de la cible.';
  const listed = document.querySelectorAll(BUTTONS_AND_LINKS)[hint.expect.index];
  if (listed !== el || shownName(el) !== hint.expect.name) return 'L’élément a changé pendant le choix de la cible.';
}
const why = problem(el, action, hint);
return why ? 'L’élément ' + why + '.' : el;
})()`;

/**
 * Bounded facts for the local page rules: the target's own text and labels, and text in its container or within a radius around it.
 * Each piece says if a person can see it. The snapshot the Bot reads keeps text hidden by CSS, so hidden text counts here too.
 */
const TARGET_FACTS = String.raw`
const FACT_TEXT = ${FACT_LIMITS.text};
const FACT_PIECES = ${FACT_LIMITS.nearby};
const WHOLE_PIECES = ${FACT_LIMITS.whole};
const PIECE = ${FACT_LIMITS.piece};
const PIECE_STEP = ${FACT_LIMITS.piece - FACT_LIMITS.overlap};
const FACT_NODES = 600;
const FACT_WALK = 5000;
const FACT_RADIUS = 160;
const RING_MS = 6;
const SCOPE_TEXT = 3000;
const SKIPPED = 'script, style, noscript, template, [hidden]';
const NODE_JOIN = '${NODE_JOIN}';
const BLOCK_JOIN = '${BLOCK_JOIN}';
const squash = text => (text ?? '').replace(/[\s\u0000-\u001f]+/g, ' ').trim();
/** Text nodes only, without script, style, noscript or template text: the Bot's snapshot leaves them out too. */
const texts = root => document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
  acceptNode: node => (node.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : node.matches(SKIPPED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP),
});
const cut = (text, max) => squash(text).slice(0, max);
let pixel = null;
/** Any other colour syntax (oklch(), lab(), color()…), painted on one pixel and read back in sRGB. An invalid colour gives null. */
const painted = value => {
  if (!CSS.supports('color', value)) return null;
  pixel ??= Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
  pixel.clearRect(0, 0, 1, 1);
  pixel.fillStyle = value;
  pixel.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = pixel.getImageData(0, 0, 1, 1).data;
  return [red, green, blue, alpha / 255];
};
const paintedOnce = new Map();
const rgba = value => {
  const parts = /^rgba?\(([^)]+)\)$/.exec(value)?.[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  if (parts) return parts.length >= 3 ? [parts[0], parts[1], parts[2], parts[3] ?? 1] : null;
  if (!paintedOnce.has(value)) paintedOnce.set(value, painted(value));
  return paintedOnce.get(value);
};
/** Each element's answer is kept, so the text nodes of one container read its ancestors' styles once. */
const memo = (read, root) => {
  const kept = new Map();
  const get = el => {
    if (!(el instanceof Element)) return root;
    if (!kept.has(el)) kept.set(el, read(el, get));
    return kept.get(el);
  };
  return get;
};
/** An element whose background is clipped to its text (background-clip: text) paints it through the glyphs, not behind them. */
const clipsText = style => style.backgroundClip.includes('text');
/** True when the element paints the ground behind its text: an image, a gradient or a colour over 0.5 alpha, not clipped to text. */
const paintsGround = memo(el => {
  const style = getComputedStyle(el);
  return !clipsText(style) && (style.backgroundImage !== 'none' || (rgba(style.backgroundColor)?.[3] ?? 0) > 0.5);
}, false);
const backdrop = memo((el, up) => {
  if (!paintsGround(el)) return up(el.parentElement);
  const style = getComputedStyle(el);
  return style.backgroundImage === 'none' ? rgba(style.backgroundColor) : null;
}, [255, 255, 255, 1]);
/**
 * Chromium writes each opacity() of filter as a number: opacity(40%) reads opacity(0.4). The address of a url() filter is no
 * opacity() function, and each amount counts between 0 and 1, as Chromium paints it.
 */
const opacityOf = memo((el, up) => {
  const style = getComputedStyle(el);
  let fade = Number(style.opacity);
  for (const [, amount] of style.filter.replace(/url\("(?:[^"\\]|\\.)*"\)/g, '').matchAll(/opacity\(([^)]*)\)/g)) {
    const value = Number(amount || 1);
    if (Number.isFinite(value)) fade *= Math.min(1, Math.max(0, value));
  }
  return fade * up(el.parentElement);
}, 1);
/**
 * What background-clip: text paints through the glyphs: null for an image or a gradient, transparent when nothing does. A ground
 * painted between the text and that background covers it.
 */
const throughText = memo((el, up) => {
  const style = getComputedStyle(el);
  if (!clipsText(style)) return paintsGround(el) ? [0, 0, 0, 0] : up(el.parentElement);
  if (style.backgroundImage !== 'none') return null;
  const colour = rgba(style.backgroundColor);
  return colour && colour[3] < 0.1 ? up(el.parentElement) : colour;
}, [0, 0, 0, 0]);
/**
 * The colour the glyphs paint: -webkit-text-fill-color, which Chromium gives as color when it is unset. A transparent fill still
 * shows what background-clip: text paints through it, or a stroke of 1 px or more.
 */
const glyphOf = (el, style) => {
  const fill = rgba(style.webkitTextFillColor);
  if (!fill || fill[3] >= 0.1) return fill;
  const through = throughText(el);
  if (!through || through[3] >= 0.1) return through;
  const stroke = rgba(style.webkitTextStrokeColor);
  return parseFloat(style.webkitTextStrokeWidth) >= 1 && stroke && stroke[3] >= 0.1 ? stroke : fill;
};
/** The blend modes of Compositing Level 1, and Chromium's plus-lighter, on channels from 0 to 1: b is behind, s is the source. */
const lum = c => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
const clipColour = c => {
  const l = lum(c);
  const low = Math.min(...c);
  const high = Math.max(...c);
  if (low < 0) c = c.map(v => l + (v - l) * l / (l - low));
  if (high > 1) c = c.map(v => l + (v - l) * (1 - l) / (high - l));
  return c;
};
const setLum = (c, l) => {
  const shift = l - lum(c);
  return clipColour(c.map(v => v + shift));
};
const sat = c => Math.max(...c) - Math.min(...c);
const setSat = (c, s) => {
  const [low, mid, high] = [0, 1, 2].sort((a, b) => c[a] - c[b]);
  const out = [0, 0, 0];
  if (c[high] > c[low]) {
    out[mid] = (c[mid] - c[low]) * s / (c[high] - c[low]);
    out[high] = s;
  }
  return out;
};
const SEPARABLE = {
  multiply: (b, s) => b * s,
  screen: (b, s) => b + s - b * s,
  overlay: (b, s) => SEPARABLE['hard-light'](s, b),
  darken: Math.min,
  lighten: Math.max,
  'color-dodge': (b, s) => (b === 0 ? 0 : s === 1 ? 1 : Math.min(1, b / (1 - s))),
  'color-burn': (b, s) => (b === 1 ? 1 : s === 0 ? 0 : 1 - Math.min(1, (1 - b) / s)),
  'hard-light': (b, s) => (s <= 0.5 ? b * 2 * s : SEPARABLE.screen(b, 2 * s - 1)),
  'soft-light': (b, s) => (s <= 0.5 ? b - (1 - 2 * s) * b * (1 - b) : b + (2 * s - 1) * ((b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b)) - b)),
  difference: (b, s) => Math.abs(b - s),
  exclusion: (b, s) => b + s - 2 * b * s,
  'plus-lighter': (b, s) => Math.min(1, b + s),
};
const WHOLE = {
  hue: (b, s) => setLum(setSat(s, sat(b)), lum(b)),
  saturation: (b, s) => setLum(setSat(b, sat(s)), lum(b)),
  color: (b, s) => setLum(s, lum(b)),
  luminosity: (b, s) => setLum(b, lum(s)),
};
/** The source colour blended over the colour behind it. Its alpha stays. An unknown mode gives null. */
const mix = (mode, behind, source) => {
  const b = behind.slice(0, 3).map(v => v / 255);
  const s = source.slice(0, 3).map(v => v / 255);
  const out = Object.hasOwn(WHOLE, mode) ? WHOLE[mode](b, s) : Object.hasOwn(SEPARABLE, mode) ? b.map((v, at) => SEPARABLE[mode](v, s[at])) : null;
  return out && [...out.map(v => v * 255), source[3]];
};
const blends = memo((el, up) => getComputedStyle(el).mixBlendMode !== 'normal' || up(el.parentElement), false);
const NOT_NONE = value => value !== 'none';
/** The properties whose will-change makes a stacking context in Chromium. */
const WILL_STACK = new Set(['position', 'opacity', 'mix-blend-mode', 'isolation', 'transform', 'translate', 'rotate', 'scale', 'perspective',
  'transform-style', 'filter', 'backdrop-filter', 'clip-path', 'mask', 'mask-image', 'mask-box-image-source', 'box-reflect', 'contain',
  'view-transition-name']);
/**
 * [property, test of its computed value]: each way an element makes a stacking context, kept when Chromium's pixels show that it
 * isolates a blend. Not there because they do not isolate: container-type, contain: size, offset-path, will-change: z-index.
 */
const STACKING = [
  ['position', value => value === 'fixed' || value === 'sticky'],
  ['opacity', value => Number(value) < 1],
  ['mix-blend-mode', value => value !== 'normal'],
  ['isolation', value => value === 'isolate'],
  ...['transform', 'translate', 'rotate', 'scale', 'perspective', 'filter', 'backdrop-filter', 'clip-path', 'mask-image', '-webkit-mask-image',
    '-webkit-mask-box-image-source', '-webkit-box-reflect', 'view-transition-name'].map(name => [name, NOT_NONE]),
  ['transform-style', value => value === 'preserve-3d'],
  ['contain', value => /layout|paint|strict|content/.test(value)],
  ['content-visibility', value => value === 'auto'],
  ['will-change', value => value.split(', ').some(name => WILL_STACK.has(name.replace(/^-webkit-/, '')))],
];
/**
 * True when the element makes a stacking context: the root, a z-index (or will-change: z-index) on a positioned element or on a
 * flex or grid item, or a STACKING row. A display: contents parent makes no box: the item's container is the first box above it.
 */
const stacks = el => {
  const style = getComputedStyle(el);
  if (el === document.documentElement) return true;
  let box = el.parentElement;
  while (box && getComputedStyle(box).display === 'contents') box = box.parentElement;
  const zIndexed = style.zIndex !== 'auto' || style.willChange.split(', ').includes('z-index');
  if (zIndexed && (style.position !== 'static' || (box && /flex|grid/.test(getComputedStyle(box).display)))) return true;
  // An unknown property reads '': it makes no stacking context.
  return STACKING.some(([name, test]) => {
    const value = style.getPropertyValue(name);
    return value !== '' && test(value);
  });
};
/**
 * True when a stacking context that paints no ground stands between the element and the ground under it. A blend only meets what
 * its stacking context painted: here it meets transparency and changes nothing. The root element is one: the browser's base
 * colour under a page with no ground is no backdrop.
 */
const isolated = memo((el, up) => !paintsGround(el) && (stacks(el) || up(el.parentElement)), false);
/**
 * [glyph, ground]: the colour the glyphs show and the colour right behind them, after each mix-blend-mode from the text's element
 * up. Each is [red, green, blue, alpha], or null when unknown (an image or a gradient). A blending element blends what it painted
 * with the ground behind it: below the element that paints the ground, only the glyphs; from that element up, the ground too.
 */
const inkAndGround = memo(el => {
  let glyph = glyphOf(el, getComputedStyle(el));
  let ground = backdrop(el);
  let above = false;
  for (let at = el; glyph && at && blends(at); at = at.parentElement) {
    const parent = at.parentElement;
    above ||= paintsGround(at);
    const mode = getComputedStyle(at).mixBlendMode;
    if (mode === 'normal' || isolated(parent)) continue;
    const behind = backdrop(parent);
    glyph = behind && mix(mode, behind, glyph);
    if (above) ground = behind && ground && mix(mode, behind, ground);
  }
  return [glyph, ground];
}, null);
const clipped = memo((el, up) => {
  const style = getComputedStyle(el);
  if (style.clip !== 'auto' || style.clipPath.startsWith('inset')) return true;
  if (style.overflow !== 'visible') {
    const box = el.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) return true;
  }
  return up(el.parentElement);
}, false);
const hiddenText = (node, el) => {
  if (!el.checkVisibility({ visibilityProperty: true })) return true;
  const [ink, ground] = inkAndGround(el);
  if (parseFloat(getComputedStyle(el).fontSize) < 4 || (ink && ink[3] < 0.1) || opacityOf(el) < 0.1) return true;
  const range = document.createRange();
  range.selectNodeContents(node);
  const box = range.getBoundingClientRect();
  if (box.width < 2 || box.height < 2) return true;
  const page = document.documentElement;
  const left = box.left + scrollX;
  const top = box.top + scrollY;
  if (left + box.width <= 0 || top + box.height <= 0 || left >= page.scrollWidth || top >= page.scrollHeight) return true;
  if (clipped(el)) return true;
  return Boolean(ink && ground && Math.abs(ink[0] - ground[0]) + Math.abs(ink[1] - ground[1]) + Math.abs(ink[2] - ground[2]) <= 30);
};
const blockOf = memo((el, up) => {
  const shown = getComputedStyle(el).display;
  return shown === 'inline' || shown === 'contents' ? up(el.parentElement) ?? el : el;
}, null);
/** True when the element holds at most SCOPE_TEXT characters. It stops counting there, so a large container costs no more than a small one. */
const small = memo(el => {
  let total = 0;
  const walker = texts(el);
  for (let node = walker.nextNode(); node && total <= SCOPE_TEXT; node = walker.nextNode()) total += node.data.length;
  return total <= SCOPE_TEXT;
}, false);
const scopeOf = el => {
  let scope = el;
  for (let node = el.parentElement, depth = 0; node && node !== document.body && depth < 6 && small(node); node = node.parentElement, depth += 1) scope = node;
  return scope;
};
const ringOf = el => {
  const box = el.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  // Each hit test can cost about 1 ms on a large page. The ring tries 12 points, nearest first, and stops after RING_MS.
  const points = [];
  for (let turn = 0; turn < 8; turn += 1) points.push([x + FACT_RADIUS / 2 * Math.cos(turn * Math.PI / 4), y + FACT_RADIUS / 2 * Math.sin(turn * Math.PI / 4)]);
  points.push([x, y - FACT_RADIUS], [x, y + FACT_RADIUS], [x - FACT_RADIUS, y], [x + FACT_RADIUS, y]);
  const found = new Set();
  const until = performance.now() + RING_MS;
  for (const [px, py] of points) {
    if (performance.now() > until) break;
    if (px < 0 || py < 0 || px >= innerWidth || py >= innerHeight) continue;
    for (const hit of document.elementsFromPoint(px, py).slice(0, 8)) {
      if (hit !== document.body && hit !== document.documentElement && small(hit)) found.add(hit);
    }
  }
  return found;
};
/** The visible text of a container, block after block in document order: the nodes of one block joined by NODE_JOIN, the blocks by BLOCK_JOIN. */
const joined = runs => runs.map(([block, text], at) => (at === 0 ? '' : runs[at - 1][0] === block ? NODE_JOIN : BLOCK_JOIN) + text).join('');
const nearbyOf = el => {
  // The form comes last: a form that wraps the whole page must not spend the budget of the text around the target.
  const roots = [scopeOf(el), ...ringOf(el), ...(el.form ? [el.form] : [])];
  // Each block is read alone. Each outermost small root is also read whole, as the Bot's snapshot reads it: a phrase can run across
  // flex items, table cells or paragraphs. A control named "contains" shadows form.contains, so the method comes from Node.
  const whole = new Set(roots.filter(root => small(root) && !roots.some(other => other !== root && small(other) && Node.prototype.contains.call(other, root))));
  const hiddenOf = new Map();
  const blocks = new Map();
  /** Each block where it is first met, and each whole reading after its root. The index numbers the blocks. */
  const parts = [];
  let walked = 0;
  for (const root of roots) {
    const runs = whole.delete(root) ? [] : null;
    const walker = texts(root);
    for (let node = walker.nextNode(); node && hiddenOf.size < FACT_NODES && walked < FACT_WALK; node = walker.nextNode()) {
      walked += 1;
      const parent = node.parentElement;
      if (!parent || !squash(node.data)) continue;
      const block = blockOf(parent);
      // Only the driver's BLOCK_JOIN cuts a role header from its order: the page's own reads as a join between two nodes.
      const data = node.data.replaceAll(BLOCK_JOIN, NODE_JOIN);
      if (!hiddenOf.has(node)) {
        const hidden = hiddenText(node, parent);
        hiddenOf.set(node, hidden);
        let entry = blocks.get(block);
        if (!entry) {
          entry = { shown: [], all: [], hidden: false };
          blocks.set(block, entry);
          parts.push(entry);
        }
        if (!hidden) entry.shown.push(data);
        entry.all.push(data);
        entry.hidden ||= hidden;
      }
      if (runs && !hiddenOf.get(node)) runs.push([block, data]);
    }
    if (runs && new Set(runs.map(([block]) => block)).size > 1) parts.push({ runs });
  }
  // Two budgets: the whole readings repeat text the blocks already hold, so they come after them and never push a block out.
  const pieces = [];
  const wholes = [];
  const add = (into, cap, text, hidden, block) => {
    const clean = squash(text);
    for (let start = 0; start < clean.length && into.length < cap; start += PIECE_STEP) {
      into.push({ text: clean.slice(start, start + PIECE), hidden, block });
      if (start + PIECE >= clean.length) break;
    }
  };
  parts.forEach((part, block) => {
    if (part.runs) return add(wholes, WHOLE_PIECES, joined(part.runs), false, block);
    if (part.shown.length) add(pieces, FACT_PIECES, part.shown.join(NODE_JOIN), false, block);
    if (part.hidden) add(pieces, FACT_PIECES, part.all.join(NODE_JOIN), true, block);
  });
  return [...pieces, ...wholes];
};
const fieldText = el => [...(el.labels ?? [])].map(label => label.innerText).join(' ') || el.placeholder || '';
const facts = el => ({
  visibleText: cut(isField(el) ? fieldText(el) : labelText(el), FACT_TEXT),
  ariaLabel: cut(el.getAttribute('aria-label'), FACT_TEXT),
  href: el.matches('a[href]') ? el.href.slice(0, ${FACT_LIMITS.href}) : '',
  pageHost: location.hostname.slice(0, ${FACT_LIMITS.host}),
  nearby: nearbyOf(el),
});`;

/** What tells a listed target apart for the decision model: its row, its landmark and the heading before it. */
const CHOICE_WORDS = String.raw`
const ROW_DEPTH = ${ROW_DEPTH};
const HEADING_TRIES = 20;
/** How many of the peers each node holds, itself included: one walk up from each peer, so a page with many peers stays linear. */
const heldCounts = peers => {
  const held = new Map();
  for (const peer of peers) for (let node = peer; node; node = node.parentElement) held.set(node, (held.get(node) ?? 0) + 1);
  return held;
};
/** The containers of a target up to ROW_DEPTH, smallest first. None holds another of its peers, or, with no peer, another button or link. */
const containers = (el, peers, held) => {
  const found = [];
  for (let node = el.parentElement; node && node !== document.body && found.length < ROW_DEPTH; node = node.parentElement) {
    if (peers.length > 1 ? held.get(node) > 1 : node.querySelectorAll(BUTTONS_AND_LINKS).length > 1) break;
    found.push(node);
  }
  return found;
};
/**
 * For the targets of one name, the row of each: the smallest text around it that no other of them has around it, else the largest,
 * else null. With its text, the row keeps its depth: how many steps above the target its container sits.
 */
const rowsOf = (peers, name) => {
  const held = heldCounts(peers);
  const chains = peers.map(el => {
    const seen = new Set();
    return containers(el, peers, held).map((node, at) => ({ text: textOf(node), depth: at + 1 })).filter(({ text }) => {
      if (text === name || seen.has(text)) return false;
      seen.add(text);
      return true;
    });
  });
  const count = new Map();
  for (const { text } of chains.flat()) count.set(text, (count.get(text) ?? 0) + 1);
  return new Map(peers.map((el, at) => [el, chains[at].find(({ text }) => count.get(text) === 1) ?? chains[at].at(-1) ?? null]));
};
const LANDMARKS = [
  ['nav, [role=navigation]', 'menu'], ['main, [role=main]', 'contenu'], ['header, [role=banner]', 'en-tête'], ['footer, [role=contentinfo]', 'pied de page'],
];
/** The nearest landmark that holds the target, and its words with its label. A header or footer inside a section is none. */
const landmarkOf = el => {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const kind = LANDMARKS.find(([selector]) => node.matches(selector));
    if (!kind || (node.matches('header:not([role]), footer:not([role])') && node.parentElement?.closest('article, aside, main, nav, section'))) continue;
    const label = (node.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim().slice(0, ${ZONE_LABEL_MAX});
    return { node, words: label ? kind[1] + ' « ' + label + ' »' : kind[1] };
  }
  return { node: null, words: '' };
};
const HEADINGS = 'h1, h2, h3, h4, h5, h6, [role=heading]';
const REGIONS = 'section, aside, article, form, [role=region], [role=group]';
const regionLabel = node => {
  const named = (node.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.innerText ?? '').join(' ');
  return (node.getAttribute('aria-label') || named).replace(/\s+/g, ' ').trim();
};
/** The nearest shown heading before the target inside its landmark, unless a labelled section that holds the target starts after it. */
const headingOf = (el, landmark, headings) => {
  let low = 0;
  let high = headings.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (headings[mid].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) low = mid + 1;
    else high = mid;
  }
  let heading = null;
  for (let at = low - 1; at >= Math.max(0, low - HEADING_TRIES) && !heading; at -= 1) {
    const node = headings[at];
    if (landmark && !landmark.contains(node)) break;
    if (!node.contains(el) && node.checkVisibility() && textOf(node)) heading = node;
  }
  for (let region = el.parentElement?.closest(REGIONS); region && !(heading && region.contains(heading)); region = region.parentElement?.closest(REGIONS)) {
    const label = regionLabel(region);
    if (label) return label.slice(0, ${HEADING_MAX});
  }
  return heading ? textOf(heading).slice(0, ${HEADING_MAX}) : '';
};
/**
 * The text the PC card shows around a target: the text of its row cut to ${CONTEXT_UNITS}. For a chosen one, first what the decision model
 * read past its name, as 'choiceLabel' joins it: its zone, its heading, then the row 'depth' steps above, or with no such row its own.
 */
const cardText = (el, depth, chosen) => {
  const around = context(el);
  const plain = around.length > ${CONTEXT_UNITS} ? around.slice(0, ${CONTEXT_UNITS - 1}) + '…' : around;
  if (!chosen) return plain;
  const name = shownName(el);
  const landmark = landmarkOf(el);
  const heading = headingOf(el, landmark.node, [...document.querySelectorAll(HEADINGS)]);
  const parts = [landmark.words, heading, depth ? rowAbove(el, depth).slice(0, ${ROW_MAX}) : plain];
  return parts.filter(words => words && words !== name).join(' · ') || plain;
};`;

/**
 * For a chosen target, the PC card shows what the decision model read of it: its zone, heading and the row that told it apart from
 * the others of its name. The print binds that text with the whole row of the target, so the gesture refuses the click if either changes.
 */
const PRINT_TARGET = `function (action, hint) {
${TARGET_CHECKS}
${TARGET_FACTS}
${CHOICE_WORDS}
if (problem(this, action, hint)) return null;
const chosenRow = () => {
  const name = shownName(this);
  const peers = [...document.querySelectorAll(BUTTONS_AND_LINKS)].filter(el => el === this || (shownName(el) === name && choosable(el)));
  return rowsOf(peers, name).get(this);
};
const row = hint.expect ? chosenRow() : null;
const depth = row?.text ? row.depth : 0;
const card = cardText(this, depth, Boolean(hint.expect));
return { print: print(this, card), depth, context: card, box: zone(this), facts: facts(this) };
}`;

const GESTURE = `function (expected, action, text, hint, depth) {
${TARGET_CHECKS}
${CHOICE_WORDS}
const changed = () => problem(this, action, hint)
  ?? (print(this, cardText(this, depth, Boolean(hint.expect))) === expected ? null : 'a changé depuis la demande au PC');
const why = changed();
if (why) return { sent: false, reason: why };
const href = location.href;
const seen = () => [location.href, document.body ? document.body.innerText : '', this.isConnected, this.checked, this.value,
  this.getAttribute('aria-pressed'), this.getAttribute('aria-expanded'), this.getAttribute('aria-checked'), this.getAttribute('aria-selected')].join('\u0001');
const sent = before => before === seen() ? { sent: true, href } : { sent: true, changed: true, href };
if (action === 'click') {
  const before = seen();
  this.click();
  return sent(before);
}
this.focus({ preventScroll: true });
if (document.activeElement !== this) return { sent: false, reason: 'a envoyé le focus ailleurs : la saisie ne part pas' };
const afterFocus = changed();
if (afterFocus) return { sent: false, reason: afterFocus };
if (this.maxLength >= 0 && this.value.length + text.length > this.maxLength) return { sent: false, reason: 'ne peut pas recevoir tout le texte' };
if (this.selectionStart !== null) this.setSelectionRange(this.value.length, this.value.length);
const before = seen();
if (document.execCommand('insertText', false, text)) return sent(before);
return { sent: false, reason: 'refuse la saisie contrôlée : prenez la main pour la faire' };
}`;

const VISIBLE_TARGETS = String.raw`
const visible = revealed => {
  const fresh = [];
  const seen = [];
  for (const el of document.querySelectorAll(BUTTONS_AND_LINKS)) {
    if (fresh.length > ${VISIBLE_MAX}) break;
    const [x, y] = aimed(el);
    const list = revealed(y) ? fresh : seen;
    if (list.length > ${VISIBLE_MAX} || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || problem(el, 'click', { x, y })) continue;
    list.push({ role: el.matches('a[href]') ? 'link' : 'button', name: shownName(el), x, y });
  }
  const targets = fresh.concat(seen);
  return { targets: targets.slice(0, ${VISIBLE_MAX}), truncated: targets.length > ${VISIBLE_MAX} };
};`;

const PRINT_PAGE = `function (direction) {
${PAGE_CHECKS}
if (this !== document) return { reason: 'La page n’est pas le document principal.' };
const why = stuck(direction);
if (why) return { reason: 'La page ' + why + ' : rien ne défile vers le ' + (direction === 'down' ? 'bas' : 'haut') + '.' };
const { y, max } = position();
const moves = direction === 'down' ? Math.min(step(), max - y) : Math.min(step(), y);
return {
  print: pagePrint(), name: document.title,
  context: 'Position ' + y + ' px sur ' + max + ' px ; le pas fait ' + moves + ' px.',
  box: [0, 0, innerWidth, innerHeight],
};
}`;

const SCROLL = `function (expected, direction) {
${TARGET_CHECKS}
${VISIBLE_TARGETS}
if (this !== document) return { sent: false, reason: 'n’est plus le document principal' };
if (pagePrint() !== expected) return { sent: false, reason: 'a changé depuis la demande au PC' };
const why = stuck(direction);
if (why) return { sent: false, reason: why };
const from = position().y;
scroller().scrollTo({ top: direction === 'down' ? from + step() : Math.max(0, from - step()), behavior: 'instant' });
const { y: to, max } = position();
if (to === from) return { sent: false, reason: 'n’a pas bougé' };
return { sent: true, scrolled: { from, to, max, ...visible(y => (to > from ? y >= innerHeight - (to - from) : y < from - to)) } };
}`;

/**
 * The buttons and links of the whole page that a click could accept: those a click reaches now, with their point, then the others,
 * each group in page order, with their place among BUTTONS_AND_LINKS. Then the address of the page they were read on.
 */
const CHOICES = `(() => {
${TARGET_CHECKS}
${CHOICE_WORDS}
const all = document.querySelectorAll(BUTTONS_AND_LINKS);
const reached = [];
const others = [];
const peers = new Map();
for (let index = 0; index < all.length; index += 1) {
  const el = all[index];
  if (!choosable(el)) continue;
  const name = shownName(el);
  if (!peers.has(name)) peers.set(name, []);
  peers.get(name).push(el);
  const [x, y] = aimed(el);
  if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight && !problem(el, 'click', { x, y })) reached.push({ el, name, index, inView: true, x, y });
  else others.push({ el, name, index, inView: false });
}
const headings = [...document.querySelectorAll(HEADINGS)];
const rows = new Map();
const targets = reached.concat(others).slice(0, ${CHOICE_MAX}).map(({ el, name, ...place }) => {
  if (!rows.has(name)) rows.set(name, rowsOf(peers.get(name), name));
  const link = el.matches('a[href]');
  const landmark = landmarkOf(el);
  return {
    role: link ? 'link' : 'button', name, row: rows.get(name).get(el)?.text.slice(0, ${ROW_MAX}) ?? '',
    zone: landmark.words, heading: headingOf(el, landmark.node, headings),
    href: link && el.href.length <= ${HREF_MAX} ? el.href : null, ...place,
  };
});
return { url: location.href.length <= ${URL_MAX} ? location.href : null, targets, truncated: reached.length + others.length > ${CHOICE_MAX} };
})()`;

/** Finds a listed target again by its place on the page the list was read on, or says why not. */
const findScript = (request: ExpectedTarget) => `(() => {
${TARGET_CHECKS}
const request = ${JSON.stringify(request)};
if (location.href !== request.url) return 'La page a changé pendant le choix de la cible.';
const el = document.querySelectorAll(BUTTONS_AND_LINKS)[request.index];
return el && choosable(el) && shownName(el) === request.name ? el : 'L’élément a changé pendant le choix de la cible.';
})()`;

/** What surrounds a target, for the page check (#349) before the view moves. Off the view, the points around it find nothing. */
const READ_FACTS = `function () {
${TARGET_CHECKS}
${TARGET_FACTS}
return facts(this);
}`;

/**
 * Brings the target to the middle of the view. Only the document scrolls, vertically, unless the target sits off the view across,
 * or out of sight inside a zone that scrolls: then `scrollIntoView` moves those too. Refused unless a click at its new point of aim
 * reaches the target, as `problem` checks it; such a refusal says if the view or a zone moved before it. Nothing else on the page
 * moves: no click, no focus, no typing.
 */
const REVEAL = String.raw`function (request) {
${TARGET_CHECKS}
const hiddenInside = el => {
  const box = el.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  for (let node = el.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(node);
    if (overflowX === 'visible' && overflowY === 'visible') continue;
    const area = node.getBoundingClientRect();
    if (x < area.left || x >= area.right || y < area.top || y >= area.bottom) return true;
  }
  return false;
};
const same = location.href === request.url && choosable(this) && shownName(this) === request.name;
if (!same) return { found: false, reason: 'L’élément a changé pendant le choix de la cible.' };
/**
 * Where the view, each container of the target and the target itself stand: a refusal says if any of them moved. The target's box
 * catches a zone 'parentElement' never reaches, as one in a shadow root that holds a slotted target.
 */
const spots = () => {
  const all = [scrollX, scrollY, ...zone(this)];
  for (let node = this.parentElement; node; node = node.parentElement) all.push(node.scrollLeft, node.scrollTop);
  return all.join();
};
const start = spots();
const refuse = reason => (spots() === start ? { found: false, reason } : { found: false, reason, moved: true });
const before = this.getBoundingClientRect();
const across = before.left + before.width / 2;
if (across >= 0 && across < innerWidth && !hiddenInside(this)) {
  scroller().scrollTo({ top: scroller().scrollTop + before.top + before.height / 2 - innerHeight / 2, behavior: 'instant' });
} else {
  this.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
}
const [x, y] = aimed(this);
if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return refuse('L’élément reste hors de la vue après le défilement.');
// As for any click: a click at the point of aim must reach the target, not a bar or a layer over it.
const why = problem(this, 'click', {});
return why ? refuse('L’élément ' + why + ' après la mise en vue.') : { found: true, x, y };
}`;

/** `depth`: where a chosen target's row sits above the node, which the gesture reads again with the rest of the card; 0 for none. */
type NodeRef = { request: GestureRequest; backendNodeId: number; contextId: number; print: string; depth: number; role: string; name: string };

type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

async function roleAndName(send: Send, backendNodeId: number) {
  const [node] = expect(AxNodes, await send('Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: false })).nodes;
  if (!node || node.ignored || node.backendDOMNodeId !== backendNodeId) return { role: '', name: '' };
  const name = typeof node?.name?.value === 'string' ? node.name.value.replace(/\s+/g, ' ').trim() : '';
  return { role: typeof node?.role?.value === 'string' ? node.role.value : '', name };
}

async function bindPage(
  send: Send, contextId: number, refs: WeakMap<object, NodeRef>, request: Extract<GestureRequest, { action: 'scroll' }>,
): Promise<Inspected> {
  const { result } = expect(Resolved, await send('Runtime.evaluate', { expression: 'document', contextId }));
  if (result.type === 'string') return { found: false, reason: 'La page n’a pas de document principal.' };
  const { backendNodeId } = expect(Described, await send('DOM.describeNode', { objectId: result.objectId })).node;
  const read = expect(PagePrinted, await send('Runtime.callFunctionOn', {
    objectId: result.objectId, functionDeclaration: PRINT_PAGE, returnByValue: true, arguments: [{ value: request.direction }],
  })).result.value;
  if ('reason' in read) return { found: false, reason: read.reason };
  const { print, context, box: [x, y, width, height] } = read;
  const name = read.name.replace(/\s+/g, ' ').trim();
  const ref = {};
  refs.set(ref, { request, backendNodeId, contextId, print, depth: 0, role: 'document', name });
  return { found: true, target: { role: 'document', name, context, box: { x, y, width, height }, ref }, facts: null };
}

async function bindNode(send: Send, frameId: string, refs: WeakMap<object, NodeRef>, request: GestureRequest): Promise<Inspected> {
  const { executionContextId: contextId } = expect(World, await send('Page.createIsolatedWorld', { frameId, worldName: 'mino-geste' }));
  if (request.action === 'scroll') return bindPage(send, contextId, refs, request);
  const { result } = expect(Resolved, await send('Runtime.evaluate', { expression: resolveScript(request.action, request.hint), contextId }));
  if (result.type === 'string') return { found: false, reason: result.value };
  const { backendNodeId } = expect(Described, await send('DOM.describeNode', { objectId: result.objectId })).node;
  const printed = await send('Runtime.callFunctionOn', {
    objectId: result.objectId, functionDeclaration: PRINT_TARGET, returnByValue: true,
    arguments: [{ value: request.action }, { value: request.hint }],
  });
  if (Threw.safeParse(printed).success) return { found: false, reason: 'La vérification de la page a échoué.' };
  const checked = Printed.safeParse(printed);
  if (!checked.success) return { found: false, reason: 'La cible a changé pendant la vérification.' };
  const { print, depth, context, box: [x, y, width, height], facts } = checked.data.result.value;
  const { role, name } = await roleAndName(send, backendNodeId);
  const allowed: readonly string[] = request.action === 'type' ? ['textbox', 'searchbox', 'combobox'] : CLICK_ROLES;
  if (!allowed.includes(role)) return { found: false, reason: UNSUPPORTED_ROLE };
  const ref = {};
  refs.set(ref, { request, backendNodeId, contextId, print, depth, role, name });
  const target = { role, name, context, box: { x, y, width, height }, ref };
  return { found: true, target, facts: { ...facts, role, accessibleName: name.slice(0, FACT_LIMITS.text) } };
}

async function listTargets(send: Send, frameId: string): Promise<TargetList> {
  const { executionContextId: contextId } = expect(World, await send('Page.createIsolatedWorld', { frameId, worldName: 'mino-geste' }));
  return expect(Listed, await send('Runtime.evaluate', { expression: CHOICES, contextId, returnByValue: true })).result.value;
}

/** Finds the target, checks the role Chromium gives it, lets `vet` read what surrounds it, and only then moves the view. */
async function revealTarget(send: Send, frameId: string, request: ExpectedTarget, vet: RevealVet): Promise<Revealed> {
  const { executionContextId: contextId } = expect(World, await send('Page.createIsolatedWorld', { frameId, worldName: 'mino-geste' }));
  const { result } = expect(Resolved, await send('Runtime.evaluate', { expression: findScript(request), contextId }));
  if (result.type === 'string') return { found: false, reason: result.value };
  const { objectId } = result;
  const { backendNodeId } = expect(Described, await send('DOM.describeNode', { objectId })).node;
  const { role, name } = await roleAndName(send, backendNodeId);
  if (!CLICK_ROLES.includes(role)) return { found: false, reason: UNSUPPORTED_ROLE };
  const read = await send('Runtime.callFunctionOn', { objectId, functionDeclaration: READ_FACTS, returnByValue: true });
  if (Threw.safeParse(read).success) return { found: false, reason: 'La vérification de la page a échoué.', refused: true };
  const facts = FactsRead.safeParse(read);
  if (!facts.success) return { found: false, reason: 'L’élément a changé pendant le choix de la cible.' };
  if (!vet({ ...facts.data.result.value, role, accessibleName: name.slice(0, FACT_LIMITS.text) })) return { found: false, reason: 'n’est plus autorisée' };
  const shown = await send('Runtime.callFunctionOn', { objectId, functionDeclaration: REVEAL, returnByValue: true, arguments: [{ value: request }] });
  return expect(RevealReply, shown).result.value;
}

async function actOnNode(send: Send, refs: WeakMap<object, NodeRef>, target: PageTarget, request: GestureRequest, go: FinalGuard): Promise<Gestured> {
  const ref = typeof target.ref === 'object' && target.ref !== null ? refs.get(target.ref) : undefined;
  if (!ref || ref.request !== request) return { sent: false, reason: 'ne correspond plus à la demande' };
  const found = await send('DOM.resolveNode', { backendNodeId: ref.backendNodeId, executionContextId: ref.contextId });
  const node = NodeObject.safeParse(found).data;
  if (!node) return { sent: false, reason: 'n’est plus dans ce document' };
  if (request.action === 'scroll') {
    if (!go()) return { sent: false, reason: 'n’est plus autorisée' };
    const sent = send('Runtime.callFunctionOn', {
      objectId: node.object.objectId, functionDeclaration: SCROLL, returnByValue: true, arguments: [{ value: ref.print }, { value: request.direction }],
    });
    return expect(ScrollReply, await sent).result.value;
  }
  const seen = await roleAndName(send, ref.backendNodeId);
  if (seen.role !== ref.role || seen.name !== ref.name) return { sent: false, reason: 'a changé de rôle ou de nom depuis la demande au PC' };
  if (!go()) return { sent: false, reason: 'n’est plus autorisée' };
  const sent = send('Runtime.callFunctionOn', {
    objectId: node.object.objectId, functionDeclaration: GESTURE, returnByValue: true,
    arguments: [
      { value: ref.print }, { value: request.action }, { value: request.action === 'type' ? request.text : '' }, { value: request.hint }, { value: ref.depth },
    ],
  });
  const reply = expect(GestureReply, await sent).result.value;
  if (!reply.sent) return reply;
  return { sent: true, ...(reply.changed ? { changed: true as const } : {}), ...(reply.href === undefined ? {} : { href: reply.href }) };
}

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
async function within<T>(work: (signal: AbortSignal, expired: () => boolean) => Promise<T>, ms: number): Promise<Done<T>> {
  let timer: NodeJS.Timeout | undefined;
  const stop = new AbortController();
  const deadline = performance.now() + ms;
  const expired = () => stop.signal.aborted || performance.now() >= deadline;
  const timeout = { ok: false, code: 'timeout', message: `Chromium n’a pas répondu en ${ms} ms.` } as const;
  try {
    return await Promise.race([
      work(stop.signal, expired).then(value => expired() ? timeout : { ok: true as const, value }),
      new Promise<Done<T>>(resolve => {
        timer = setTimeout(() => {
          stop.abort();
          resolve(timeout);
        }, ms);
      }),
    ]);
  } catch (error) {
    if (expired()) return timeout;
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
    const refs = new WeakMap<object, NodeRef>();
    /** Each DevTools call checks the timeout first: a step that ran late never sends the next event, such as `mouseReleased`. */
    const guarded = <T>(work: (send: Send, expired: () => boolean) => Promise<T>) => within((_signal, expired) => work((method, params = {}) => {
      if (expired()) throw new Error('Délai de commande dépassé.');
      return cdp.send(method, params, tab);
    }, expired), actionTimeoutMs);
    return {
      navigate: href => guarded(async send => {
        const loaded = cdp.next('Page.loadEventFired', tab);
        loaded.catch(() => {});
        const navigated = expect(Navigated, await send('Page.navigate', { url: href }));
        if (navigated.errorText) throw new Error(`la page ne s’ouvre pas (${navigated.errorText})`);
        if (navigated.loaderId) await loaded;
      }),
      inspect: request => guarded(send => bindNode(send, frameId, refs, request)),
      targets: () => guarded(send => listTargets(send, frameId)),
      reveal: (request, vet) => guarded(send => revealTarget(send, frameId, request, vet)),
      gesture: (target, request, go) => guarded((send, expired) => actOnNode(send, refs, target, request, () => !expired() && go())),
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
    async start({ containerName, target, onFrame, onNavigated }) {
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
        cdp.on('Page.frameNavigated', tab, params => { if (FrameNavigated.safeParse(params).data?.frame.parentId === undefined) onNavigated(); });
        cdp.on('Page.navigatedWithinDocument', tab, params => { if (WithinDocument.safeParse(params).data?.frameId === targetId) onNavigated(); });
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
