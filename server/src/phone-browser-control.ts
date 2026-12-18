import { randomBytes, randomUUID } from 'node:crypto';
import type { BrowserSessionRegistry, Frame, Lease, PageInput, SessionCode, SessionInfo, SessionOwner } from './browser-session.js';
import { BROWSER_VIEWPORT, MAX_STREAM_VIEWERS } from './browser-session-protocol.js';
import { DeviceError } from './device-error.js';
import type { Devices } from './devices.js';
import {
  PhoneBrowserAcquireSchema, PhoneBrowserHeartbeatSchema, PhoneBrowserInputSchema, PhoneBrowserListSchema, PhoneBrowserReleaseSchema,
  type PhoneBrowserGesture, type PhoneBrowserReply,
} from './mobile-protocol.js';

/** A phone that stops asking for frames this long loses the control, and the Bot gets the session back. */
const CONTROL_TTL_MS = 10_000;
const ENDED_KEPT = 64;

/**
 * One phone's hold on one session instance. `lease` stays null while the Bot finishes its step; the lease never
 * leaves the server. `controllerId` is new for each hold, so a release by this hold never reaches a later lease.
 */
type Control = {
  readonly id: string;
  readonly deviceId: string;
  readonly registry: BrowserSessionRegistry;
  readonly sessionId: string;
  readonly instance: string;
  readonly owner: SessionOwner;
  readonly controllerId: string;
  readonly viewerId: string;
  lease: Lease | null;
  frame: Frame | null;
  lastSeq: number;
  timer: NodeJS.Timeout | undefined;
};

/** Why a hold ended, in the words the phone shows. */
const ENDED = {
  released: 'Vous avez rendu la main au Bot.',
  replaced: 'Ce téléphone a repris la main sur une autre demande.',
  right: 'Le PC a retiré à ce téléphone le droit de prendre la main.',
  thread: 'Ce fil est archivé ou son Bot a été supprimé.',
  session: 'La session de navigateur est fermée ou a changé.',
  pc: 'Le PC a repris la main ou l’a rendue au Bot.',
  expired: 'La connexion avec le téléphone s’est interrompue. La main est revenue au Bot.',
  failed: 'La prise de main n’a pas abouti. La main reste au Bot.',
  closed: 'La connexion téléphone s’est arrêtée.',
} as const;
type EndReason = keyof typeof ENDED;

const STATUS: Partial<Record<SessionCode, number>> = {
  not_found: 404, bad_input: 422, conflict: 409, busy: 409, closed: 409, takeover_pending: 409, human_control: 409, pause_timeout: 504,
  pause_failed: 409, stale_lease: 409, observe_only: 409, timeout: 504, failed: 502,
};
/** A `failed` message from the registry names the container. The phone gets this fixed text instead. */
const FAILED = 'Échec de l’opération sur la session de navigateur isolée.';

const ended = (reason: EndReason) => new DeviceError(409, 'control_ended', ENDED[reason]);
const refused = (result: { code: SessionCode; message: string }) =>
  new DeviceError(STATUS[result.code] ?? 409, result.code, result.code === 'failed' ? FAILED : result.message);

function host(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.host : '';
  } catch {
    return '';
  }
}

function pageInput(gesture: PhoneBrowserGesture): PageInput {
  switch (gesture.kind) {
    case 'tap': return { kind: 'mouse', type: 'click', x: gesture.x, y: gesture.y };
    case 'key': return { kind: 'keyboard', type: 'press', key: gesture.key };
    case 'text': return { kind: 'text', text: gesture.text };
  }
}

const frameOf = (frame: Frame) => ({ seq: frame.seq, width: frame.width, height: frame.height, png: frame.png.toString('base64') });

export type PhoneBrowserControlOptions = {
  devices: Devices;
  /** The « Navigateur des Bots » sessions this server runs now, if any. A new registry ends every hold on the previous one. */
  registry: () => BrowserSessionRegistry | undefined;
  /** True while `threadId` is an open conversation of the live Bot `botId`. */
  conversation: (botId: string, threadId: string) => boolean;
  onStoreChange: (listener: () => void) => () => void;
  ttlMs?: number;
};

/** The device the request authenticated. `authorize` checks it again and throws once it lost its access. */
type Caller = { deviceId: string; authorize: () => void };

const owns = (info: SessionInfo, owner: SessionOwner) =>
  info.owner !== null && info.owner.spaceId === owner.spaceId && info.owner.botId === owner.botId && info.owner.threadId === owner.threadId;

/**
 * Every hold in progress. Each request, and each step after an await, checks again the device, its right, the
 * thread, the session instance and the lease. A hold that fails any check ends at once: its viewer and its claim go,
 * and the Bot gets the session back.
 */
class Holds {
  readonly controls = new Map<string, Control>();
  private readonly endedHolds = new Map<string, { deviceId: string; reason: EndReason }>();
  private readonly watched = new Map<BrowserSessionRegistry, () => void>();
  private unwatch: (() => void) | null = null;
  private readonly sweep = () => {
    for (const control of [...this.controls.values()]) {
      const reason = this.problem(control);
      if (reason) this.drop(control, reason);
    }
  };

  constructor(readonly options: PhoneBrowserControlOptions, private readonly ttlMs: number) {}

  /** Why `control` may no longer act, or null while it still may. */
  private problem(control: Control): EndReason | null {
    if (!this.options.devices.browserControl(control.deviceId)) return 'right';
    if (this.options.registry() !== control.registry) return 'session';
    if (!this.options.conversation(control.owner.botId, control.owner.threadId)) return 'thread';
    const info = control.registry.info(control.sessionId);
    if (!info || info.mode === 'closed' || info.instance !== control.instance || !owns(info, control.owner)) return 'session';
    if (!control.lease) return null;
    return info.mode === 'control' && info.generation === control.lease.generation ? null : 'pc';
  }

  /** Records a new hold and listens to every change that can end it. */
  add(control: Control) {
    this.controls.set(control.id, control);
    this.unwatch ??= (() => {
      const offDevices = this.options.devices.onChange(this.sweep);
      const offStore = this.options.onStoreChange(this.sweep);
      return () => { offDevices(); offStore(); };
    })();
    if (!this.watched.has(control.registry)) this.watched.set(control.registry, control.registry.onChange(this.sweep));
  }

  live(control: Control) {
    return this.controls.get(control.id) === control;
  }

  /** Ends the hold: its viewer goes, and its claim too if it still has one. Idempotent. */
  drop(control: Control, reason: EndReason) {
    if (!this.live(control)) return;
    this.controls.delete(control.id);
    clearTimeout(control.timer);
    this.endedHolds.set(control.id, { deviceId: control.deviceId, reason });
    if (this.endedHolds.size > ENDED_KEPT) this.endedHolds.delete(this.endedHolds.keys().next().value!);
    control.registry.removeViewer(control.sessionId, control.viewerId);
    void control.registry.releaseTakeover(control.sessionId, { reason: 'disconnect', controllerId: control.controllerId }).catch(() => {});
    if (![...this.controls.values()].some(other => other.registry === control.registry)) {
      this.watched.get(control.registry)?.();
      this.watched.delete(control.registry);
    }
    if (this.controls.size === 0) {
      this.unwatch?.();
      this.unwatch = null;
    }
  }

  arm(control: Control) {
    clearTimeout(control.timer);
    control.timer = setTimeout(() => this.drop(control, 'expired'), this.ttlMs);
    control.timer.unref();
  }

  /** The caller's hold, checked again. An ended hold answers why it ended, to its own device only. */
  held(caller: Caller, id: string): Control {
    const control = this.controls.get(id);
    if (!control || control.deviceId !== caller.deviceId) {
      const past = this.endedHolds.get(id);
      throw ended(past && past.deviceId === caller.deviceId ? past.reason : 'session');
    }
    this.stillHeld(caller, control);
    return control;
  }

  /** After any await: the device, its right and the hold must all still stand. */
  stillHeld(caller: Caller, control: Control) {
    try {
      caller.authorize();
    } catch (error) {
      this.drop(control, 'right');
      throw error;
    }
    if (!this.live(control)) throw ended(this.endedHolds.get(control.id)?.reason ?? 'session');
    const reason = this.problem(control);
    if (reason) {
      this.drop(control, reason);
      throw ended(reason);
    }
  }
}

const NO_RIGHT = 'Ce téléphone n’a pas le droit de prendre la main sur le navigateur. Autorisez-le depuis la page Téléphones du PC.';

function scope(holds: Holds, botId: string, threadId: string): { registry: BrowserSessionRegistry; owner: SessionOwner } {
  const registry = holds.options.registry();
  if (!registry) throw new DeviceError(503, 'browser_unavailable', 'Le navigateur des Bots n’est pas configuré sur ce PC.');
  if (!holds.options.conversation(botId, threadId)) {
    throw new DeviceError(404, 'not_found', 'Ce fil n’existe pas, est archivé ou son Bot a été supprimé.');
  }
  return { registry, owner: { spaceId: holds.options.devices.spaceId, botId, threadId } };
}

function list(holds: Holds, caller: Caller, input: unknown): PhoneBrowserReply {
  const parsed = PhoneBrowserListSchema.safeParse(input);
  if (!parsed.success) throw new DeviceError(422, 'bad_input', 'Donnez le Bot et le fil affichés.');
  const { registry, owner } = scope(holds, parsed.data.botId, parsed.data.threadId);
  const mine = (info: SessionInfo) => [...holds.controls.values()]
    .some(control => control.deviceId === caller.deviceId && control.sessionId === info.sessionId && control.instance === info.instance);
  const sessions = registry.list().filter(info => info.mode !== 'closed' && owns(info, owner)).slice(0, 16).map(info => ({
    sessionId: info.sessionId, instance: info.instance, host: host(info.url), mode: info.mode as Exclude<SessionInfo['mode'], 'closed'>,
    mine: mine(info),
  }));
  return { ok: true, state: 'list', sessions };
}

const controlReply = (control: Control, after: number): PhoneBrowserReply => ({
  ok: true, state: 'control', controlId: control.id, sessionId: control.sessionId,
  viewport: { width: BROWSER_VIEWPORT.width, height: BROWSER_VIEWPORT.height },
  frame: control.frame && control.frame.seq > after ? frameOf(control.frame) : null,
});

/** The session the phone names, if it is still open in this thread with this instance and room for one more viewer. */
function target(holds: Holds, input: unknown) {
  const parsed = PhoneBrowserAcquireSchema.safeParse(input);
  if (!parsed.success) throw new DeviceError(422, 'bad_input', 'Donnez le Bot, le fil, la session et son instance.');
  const { registry, owner } = scope(holds, parsed.data.botId, parsed.data.threadId);
  const { sessionId, instance } = parsed.data;
  const info = registry.info(sessionId);
  if (!info || info.mode === 'closed' || !owns(info, owner)) throw new DeviceError(404, 'not_found', 'Cette session n’est plus ouverte dans ce fil.');
  if (info.instance !== instance) {
    throw new DeviceError(409, 'stale_session', 'Cette session a été fermée puis rouverte. Actualisez avant de prendre la main.');
  }
  if (info.viewers.length >= MAX_STREAM_VIEWERS) {
    throw new DeviceError(429, 'viewers', `${MAX_STREAM_VIEWERS} spectateurs regardent déjà cette session.`);
  }
  return { registry, owner, sessionId, instance };
}

/**
 * Adds a viewer for the frames, which also wakes a paused session, then asks the registry for the lease. The phone's
 * departure, a lost right, a closed thread or a PC override while the Bot finishes its step ends the request, and any
 * lease granted meanwhile goes back at once.
 */
async function acquire(holds: Holds, caller: Caller, input: unknown, signal: AbortSignal): Promise<PhoneBrowserReply> {
  const { registry, owner, sessionId, instance } = target(holds, input);
  for (const other of [...holds.controls.values()]) if (other.deviceId === caller.deviceId) holds.drop(other, 'replaced');
  const control: Control = {
    id: randomBytes(32).toString('hex'), deviceId: caller.deviceId, registry, sessionId, instance, owner,
    controllerId: `phone-${randomUUID()}`, viewerId: `phone-${randomUUID()}`, lease: null, frame: null, lastSeq: 0, timer: undefined,
  };
  holds.add(control);
  const left = () => holds.drop(control, 'expired');
  signal.addEventListener('abort', left, { once: true });
  try {
    const viewing = await registry.addViewer(sessionId, control.viewerId, frame => { control.frame = frame; });
    if (!viewing.ok) {
      holds.drop(control, 'failed');
      throw refused(viewing);
    }
    holds.stillHeld(caller, control);
    const taken = await registry.requestTakeover(sessionId, { controllerId: control.controllerId });
    if (!holds.live(control)) {
      if (taken.ok) void registry.releaseTakeover(sessionId, { reason: 'release', leaseId: taken.value.leaseId }).catch(() => {});
      holds.stillHeld(caller, control);
    }
    if (!taken.ok) {
      holds.drop(control, 'failed');
      throw refused(taken);
    }
    control.lease = taken.value;
    holds.stillHeld(caller, control);
    holds.arm(control);
    return controlReply(control, 0);
  } finally {
    signal.removeEventListener('abort', left);
  }
}

function heartbeat(holds: Holds, caller: Caller, input: unknown): PhoneBrowserReply {
  const parsed = PhoneBrowserHeartbeatSchema.safeParse(input);
  if (!parsed.success) throw new DeviceError(422, 'bad_input', 'Contrôle invalide.');
  const control = holds.held(caller, parsed.data.controlId);
  if (!control.lease) throw new DeviceError(409, 'takeover_pending', 'Le Bot termine son action.');
  holds.arm(control);
  return controlReply(control, parsed.data.after);
}

const LOST: readonly SessionCode[] = ['stale_lease', 'observe_only', 'closed', 'not_found'];

/** One gesture, at most once: a number the hold already saw is refused, and nothing retries it. */
async function send(holds: Holds, caller: Caller, input: unknown): Promise<PhoneBrowserReply> {
  const parsed = PhoneBrowserInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new DeviceError(422, 'bad_input', 'Geste invalide : un toucher dans la page, une touche permise ou un texte de 1 à 2 000 caractères.');
  }
  const control = holds.held(caller, parsed.data.controlId);
  if (parsed.data.seq <= control.lastSeq) {
    throw new DeviceError(409, 'stale_input', 'Ce geste est déjà parti ou il est dépassé. Rien n’a été renvoyé.');
  }
  control.lastSeq = parsed.data.seq;
  const lease = control.lease;
  if (!lease) throw new DeviceError(409, 'takeover_pending', 'Le Bot termine son action.');
  holds.arm(control);
  const proof = { leaseId: lease.leaseId, generation: lease.generation };
  const sent = await control.registry.dispatchInput(control.sessionId, pageInput(parsed.data.gesture), proof);
  holds.stillHeld(caller, control);
  if (!sent.ok) {
    if (LOST.includes(sent.code)) {
      holds.drop(control, 'pc');
      throw ended('pc');
    }
    throw refused(sent);
  }
  return { ok: true, state: 'sent', seq: parsed.data.seq };
}

/** Gives the session back to the Bot. A hold that already ended, or that belongs to another device, changes nothing. */
function release(holds: Holds, caller: Caller, input: unknown): PhoneBrowserReply {
  const parsed = PhoneBrowserReleaseSchema.safeParse(input);
  if (!parsed.success) throw new DeviceError(422, 'bad_input', 'Contrôle invalide.');
  const control = holds.controls.get(parsed.data.controlId);
  if (control?.deviceId === caller.deviceId) holds.drop(control, 'released');
  return { ok: true, state: 'released' };
}

/**
 * The phone side of « Navigateur des Bots ». It reaches only live sessions of the thread the phone names, in this
 * space, and only for a device the PC authorized.
 */
export function createPhoneBrowserControl(options: PhoneBrowserControlOptions) {
  const holds = new Holds(options, options.ttlMs ?? CONTROL_TTL_MS);
  return {
    /** Serves `POST /m/browser-sessions/*` for an authenticated device. Returns null for an unknown route. */
    async handle(path: string, input: unknown, caller: Caller, signal: AbortSignal): Promise<PhoneBrowserReply | null> {
      // A release only ends this device's own hold, so a phone that lost the right can still give the session back.
      if (path === '/m/browser-sessions/release') return release(holds, caller, input);
      if (!options.devices.browserControl(caller.deviceId)) throw new DeviceError(403, 'browser_control_refused', NO_RIGHT);
      if (path === '/m/browser-sessions/list') return list(holds, caller, input);
      if (path === '/m/browser-sessions/acquire') return acquire(holds, caller, input, signal);
      if (path === '/m/browser-sessions/heartbeat') return heartbeat(holds, caller, input);
      if (path === '/m/browser-sessions/input') return send(holds, caller, input);
      return null;
    },
    /** Ends every hold, as when the phone server stops. */
    closeAll() {
      for (const control of [...holds.controls.values()]) holds.drop(control, 'closed');
    },
    /** Holds in progress, for tests and logs: no id, no lease. */
    count: () => holds.controls.size,
  };
}
