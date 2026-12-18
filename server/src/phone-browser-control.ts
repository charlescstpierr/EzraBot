import { randomBytes, randomUUID } from 'node:crypto';
import type { BrowserSessionRegistry, Frame, Lease, PageInput, SessionCode, SessionInfo, SessionOwner } from './browser-session.js';
import { BROWSER_VIEWPORT, MAX_STREAM_VIEWERS } from './browser-session-protocol.js';
import type { AccessKeys, KeyBinding } from './access-keys.js';
import { DeviceError } from './device-error.js';
import type { Devices } from './devices.js';
import {
  PhoneBrowserAcquireSchema, PhoneBrowserHeartbeatSchema, PhoneBrowserInputSchema, PhoneBrowserListSchema, PhoneBrowserReleaseSchema,
  type PhoneBrowserGesture, type PhoneBrowserReply,
} from './mobile-protocol.js';

const HEARTBEAT_TTL_MS = 10_000;
/** The longest takeover one access key confirmation gives, heartbeats or not. */
export const KEY_HOLD_MS = 5 * 60_000;
const ENDED_KEPT = 64;

/**
 * Why this phone holds the session: the right the PC gave it, or one confirmation with its access key, for this
 * session only and until `until`.
 */
type Authority = { readonly kind: 'permanent' } | { readonly kind: 'key'; readonly credentialId: string; readonly until: number };

type Control = {
  readonly id: string;
  readonly deviceId: string;
  readonly authority: Authority;
  readonly registry: BrowserSessionRegistry;
  readonly sessionId: string;
  readonly instance: string;
  readonly owner: SessionOwner;
  readonly controllerId: string;
  readonly viewerId: string;
  lease: Lease | null;
  frame: Frame | null;
  lastSeq: number;
  expiresAt: number | null;
  timer: NodeJS.Timeout | undefined;
  limit: NodeJS.Timeout | undefined;
};

const ENDED = {
  released: 'Vous avez rendu la main au Bot.',
  replaced: 'Ce téléphone a repris la main sur une autre demande.',
  right: 'Le PC a retiré à ce téléphone le droit de prendre la main.',
  key: 'La clé d’accès de ce téléphone a été retirée. La main est revenue au Bot.',
  limit: 'La prise de main confirmée par la clé d’accès a duré 5 minutes. La main est revenue au Bot.',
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
const FAILED_PUBLIC_MESSAGE = 'Échec de l’opération sur la session de navigateur isolée.';

const ended = (reason: EndReason) => new DeviceError(409, 'control_ended', ENDED[reason]);
const refused = (result: { code: SessionCode; message: string }) =>
  new DeviceError(STATUS[result.code] ?? 409, result.code, result.code === 'failed' ? FAILED_PUBLIC_MESSAGE : result.message);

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
  /** The passkey ceremonies of the phone web client, when this server has them. */
  accessKeys?: AccessKeys;
  onStoreChange: (listener: () => void) => () => void;
  ttlMs?: number;
  now?: () => number;
};

type Caller = { deviceId: string; assertAuthorized: () => void };

const owns = (info: SessionInfo, owner: SessionOwner) =>
  info.owner !== null && info.owner.spaceId === owner.spaceId && info.owner.botId === owner.botId && info.owner.threadId === owner.threadId;

class Holds {
  readonly controls = new Map<string, Control>();
  private readonly endedHolds = new Map<string, { deviceId: string; reason: EndReason }>();
  private readonly watched = new Map<BrowserSessionRegistry, () => void>();
  private unwatch: (() => void) | null = null;
  private readonly sweep = () => {
    for (const control of [...this.controls.values()]) {
      const reason = this.endReason(control);
      if (reason) this.drop(control, reason);
    }
  };

  constructor(readonly options: PhoneBrowserControlOptions, private readonly ttlMs: number) {}

  private endReason(control: Control): EndReason | null {
    if (control.expiresAt !== null && this.now() >= control.expiresAt) return 'expired';
    const reason = this.authorityLost(control.deviceId, control.authority);
    if (reason) return reason;
    if (this.options.registry() !== control.registry) return 'session';
    if (!this.options.conversation(control.owner.botId, control.owner.threadId)) return 'thread';
    const info = control.registry.info(control.sessionId);
    if (!info || info.mode === 'closed' || info.instance !== control.instance || !owns(info, control.owner)) return 'session';
    if (!control.lease) return null;
    return info.mode === 'control' && info.generation === control.lease.generation ? null : 'pc';
  }

  authorityLost(deviceId: string, authority: Authority): EndReason | null {
    if (authority.kind === 'permanent') return this.options.devices.mayControlBrowser(deviceId) ? null : 'right';
    if (this.now() >= authority.until) return 'limit';
    const origin = this.options.accessKeys?.origin;
    return origin && this.options.devices.validKey(deviceId, origin)?.credentialId === authority.credentialId ? null : 'key';
  }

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

  drop(control: Control, reason: EndReason) {
    if (!this.live(control)) return;
    this.controls.delete(control.id);
    clearTimeout(control.timer);
    clearTimeout(control.limit);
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

  now() {
    return this.options.now?.() ?? performance.now();
  }

  arm(control: Control) {
    control.expiresAt = this.now() + this.ttlMs;
    clearTimeout(control.timer);
    control.timer = setTimeout(() => this.drop(control, 'expired'), this.ttlMs);
    control.timer.unref();
  }

  held(caller: Caller, id: string): Control {
    const control = this.controls.get(id);
    if (!control || control.deviceId !== caller.deviceId) {
      const past = this.endedHolds.get(id);
      throw ended(past && past.deviceId === caller.deviceId ? past.reason : 'session');
    }
    this.stillHeld(caller, control);
    return control;
  }

  stillHeld(caller: Caller, control: Control) {
    try {
      caller.assertAuthorized();
    } catch (error) {
      this.drop(control, control.authority.kind === 'key' ? 'key' : 'right');
      throw error;
    }
    if (!this.live(control)) throw ended(this.endedHolds.get(control.id)?.reason ?? 'session');
    const reason = this.endReason(control);
    if (reason) {
      this.drop(control, reason);
      throw ended(reason);
    }
  }
}

const NO_RIGHT = 'Ce téléphone n’a pas le droit de prendre la main sur le navigateur. Autorisez-le depuis la page Téléphones du PC, ou validez sa clé d’accès.';

function scope(holds: Holds, botId: string, threadId: string): { registry: BrowserSessionRegistry; owner: SessionOwner } {
  const registry = holds.options.registry();
  if (!registry) throw new DeviceError(503, 'browser_unavailable', 'Le navigateur des Bots n’est pas configuré sur ce PC.');
  if (!holds.options.conversation(botId, threadId)) {
    throw new DeviceError(404, 'not_found', 'Ce fil n’existe pas, est archivé ou son Bot a été supprimé.');
  }
  return { registry, owner: { spaceId: holds.options.devices.spaceId, botId, threadId } };
}

function list(holds: Holds, caller: Caller, input: unknown, authority: 'permanent' | 'key'): PhoneBrowserReply {
  const parsed = PhoneBrowserListSchema.safeParse(input);
  if (!parsed.success) throw new DeviceError(422, 'bad_input', 'Donnez le Bot et le fil affichés.');
  const { registry, owner } = scope(holds, parsed.data.botId, parsed.data.threadId);
  const mine = (info: SessionInfo) => [...holds.controls.values()]
    .some(control => control.deviceId === caller.deviceId && control.sessionId === info.sessionId && control.instance === info.instance);
  const sessions = registry.list().filter(info => info.mode !== 'closed' && owns(info, owner)).slice(0, 16).map(info => ({
    sessionId: info.sessionId, instance: info.instance, host: host(info.url), mode: info.mode as Exclude<SessionInfo['mode'], 'closed'>,
    mine: mine(info),
  }));
  return { ok: true, state: 'list', authority, sessions };
}

const controlReply = (control: Control, after: number): PhoneBrowserReply => ({
  ok: true, state: 'control', controlId: control.id, sessionId: control.sessionId,
  viewport: { width: BROWSER_VIEWPORT.width, height: BROWSER_VIEWPORT.height },
  frame: control.frame && control.frame.seq > after ? frameOf(control.frame) : null,
});

type Target = { registry: BrowserSessionRegistry; owner: SessionOwner; sessionId: string; instance: string };

function parseBinding(input: unknown): KeyBinding {
  const parsed = PhoneBrowserAcquireSchema.safeParse(input);
  if (!parsed.success) throw new DeviceError(422, 'bad_input', 'Donnez le Bot, le fil, la session et son instance.');
  return parsed.data;
}

function openSessionWithRoom(holds: Holds, binding: KeyBinding): Target {
  const { registry, owner } = scope(holds, binding.botId, binding.threadId);
  const { sessionId, instance } = binding;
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

async function acquire(holds: Holds, caller: Caller, target: Target, authority: Authority, signal: AbortSignal): Promise<PhoneBrowserReply> {
  if (signal.aborted) throw ended('expired');
  const { registry, owner, sessionId, instance } = target;
  for (const other of [...holds.controls.values()]) if (other.deviceId === caller.deviceId) holds.drop(other, 'replaced');
  const control: Control = {
    id: randomBytes(32).toString('hex'), deviceId: caller.deviceId, authority, registry, sessionId, instance, owner,
    controllerId: `phone-${randomUUID()}`, viewerId: `phone-${randomUUID()}`,
    lease: null, frame: null, lastSeq: 0, expiresAt: null, timer: undefined, limit: undefined,
  };
  holds.add(control);
  if (authority.kind === 'key') {
    control.limit = setTimeout(() => holds.drop(control, 'limit'), Math.max(0, authority.until - holds.now()));
    control.limit.unref();
  }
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
  } catch (error) {
    holds.drop(control, 'failed');
    throw error;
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

function keys(holds: Holds): AccessKeys {
  const accessKeys = holds.options.accessKeys;
  if (!accessKeys) throw new DeviceError(503, 'access_key_unavailable', 'Les clés d’accès ne sont pas disponibles sur cette connexion.');
  return accessKeys;
}

/** A challenge for one takeover of one live session of the thread, for the validated access key of this phone. */
async function confirmOptions(holds: Holds, caller: Caller, input: unknown): Promise<PhoneBrowserReply> {
  const binding = parseBinding(input);
  openSessionWithRoom(holds, binding);
  const options = await keys(holds).confirmOptions(caller.deviceId, binding);
  caller.assertAuthorized();
  return { ok: true, state: 'confirm_options', ...options };
}

/**
 * A verified confirmation leads straight to the takeover it named, through the same path as the PC's right. It gives
 * no lasting right and no token: the hold ends at release, on a lost connection, with the key, or after `KEY_HOLD_MS`.
 */
async function confirm(holds: Holds, caller: Caller, input: unknown, signal: AbortSignal): Promise<PhoneBrowserReply> {
  const proof = await keys(holds).confirm(caller.deviceId, input, caller.assertAuthorized);
  const authority: Authority = { kind: 'key', credentialId: proof.credentialId, until: holds.now() + KEY_HOLD_MS };
  const lost = holds.authorityLost(caller.deviceId, authority);
  if (lost) throw ended(lost);
  return acquire(holds, caller, openSessionWithRoom(holds, proof.binding), authority, signal);
}

function release(holds: Holds, caller: Caller, input: unknown): PhoneBrowserReply {
  const parsed = PhoneBrowserReleaseSchema.safeParse(input);
  if (!parsed.success) throw new DeviceError(422, 'bad_input', 'Contrôle invalide.');
  const control = holds.controls.get(parsed.data.controlId);
  if (control?.deviceId === caller.deviceId) holds.drop(control, 'released');
  return { ok: true, state: 'released' };
}

/** True when the device holds a validated access key for the configured public origin. */
function hasValidKey(options: PhoneBrowserControlOptions, deviceId: string): boolean {
  const origin = options.accessKeys?.origin;
  return origin ? options.devices.validKey(deviceId, origin) !== null : false;
}

/**
 * The phone side of « Navigateur des Bots ». It reaches only live sessions of the thread the phone names, in this
 * space, and only for a device the PC authorized.
 */
export function createPhoneBrowserControl(options: PhoneBrowserControlOptions) {
  const holds = new Holds(options, options.ttlMs ?? HEARTBEAT_TTL_MS);
  return {
    /** Serves `POST /m/browser-sessions/*` for an authenticated device. Returns null for an unknown route. */
    async handle(path: string, input: unknown, caller: Caller, signal: AbortSignal): Promise<PhoneBrowserReply | null> {
      if (path === '/m/browser-sessions/release') return release(holds, caller, input);
      const permanent = options.devices.mayControlBrowser(caller.deviceId);
      const keyed = hasValidKey(options, caller.deviceId);
      if (path === '/m/browser-sessions/confirm-options') {
        if (!keyed) throw new DeviceError(403, 'access_key_required', 'Ce téléphone n’a pas de clé d’accès validée.');
        return confirmOptions(holds, caller, input);
      }
      if (path === '/m/browser-sessions/confirm') return confirm(holds, caller, input, signal);
      if (!permanent && !keyed) throw new DeviceError(403, 'browser_control_refused', NO_RIGHT);
      if (path === '/m/browser-sessions/list') return list(holds, caller, input, permanent ? 'permanent' : 'key');
      if (path === '/m/browser-sessions/acquire') {
        if (!permanent) throw new DeviceError(403, 'access_key_required', 'Confirmez cette prise de main avec la clé d’accès de ce téléphone.');
        return acquire(holds, caller, openSessionWithRoom(holds, parseBinding(input)), { kind: 'permanent' }, signal);
      }
      if (path === '/m/browser-sessions/heartbeat') return heartbeat(holds, caller, input);
      if (path === '/m/browser-sessions/input') return send(holds, caller, input);
      return null;
    },
    closeAll() {
      for (const control of [...holds.controls.values()]) holds.drop(control, 'closed');
    },
  };
}
