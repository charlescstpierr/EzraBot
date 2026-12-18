import { z } from 'zod';
import {
  BrowserSessionSchema, DeviceSessionSchema, PhoneBrowserReplySchema,
  type MobileBot, type PhoneBrowserFrame, type PhoneBrowserGesture, type PhoneBrowserReply, type PhoneBrowserSession,
} from './generated/mobile-protocol';
import { RemoteError, type Storage, type Transport } from './controller';

export type Size = { width: number; height: number };
export type Rect = Size & { x: number; y: number };
export type ThreadScope = { botId: string; threadId: string };
export function browserThreads(bots: Pick<MobileBot, 'id' | 'name' | 'threads'>[]) {
  return bots.flatMap(bot => (bot.threads ?? [])
    .filter(thread => !thread.archivedAt && thread.botId === bot.id)
    .map(thread => ({ botId: bot.id, threadId: thread.id, label: thread.isDefault ? bot.name : `${bot.name} · ${thread.title}` })));
}

type Reply<S extends PhoneBrowserReply['state']> = Extract<PhoneBrowserReply, { state: S }>;

export function containRect(box: Size, image: Size): Rect {
  if (box.width <= 0 || box.height <= 0 || image.width <= 0 || image.height <= 0) return { x: 0, y: 0, width: 0, height: 0 };
  const scale = Math.min(box.width / image.width, box.height / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  return { x: (box.width - width) / 2, y: (box.height - height) / 2, width, height };
}

export function touchToViewport(point: { x: number; y: number }, box: Size, frame: Size, viewport: Size): { x: number; y: number } | null {
  const drawn = containRect(box, frame);
  if (drawn.width === 0) return null;
  const u = (point.x - drawn.x) / drawn.width;
  const v = (point.y - drawn.y) / drawn.height;
  if (!(u >= 0 && u < 1 && v >= 0 && v < 1)) return null;
  const at = (fraction: number, size: number) => Math.min(size - 1, Math.round(fraction * size * 10) / 10);
  return { x: at(u, viewport.width), y: at(v, viewport.height) };
}

/**
 * Where a press landed, in the pressed view. Native passes `locationX/Y`. React Native Web passes the DOM click instead,
 * whose `offsetX/Y` count from the same view. Anything else gives null, and nothing is sent.
 */
export function pressPoint(event: { locationX?: unknown; locationY?: unknown; offsetX?: unknown; offsetY?: unknown }): { x: number; y: number } | null {
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  if (finite(event.locationX) && finite(event.locationY)) return { x: event.locationX, y: event.locationY };
  if (finite(event.offsetX) && finite(event.offsetY)) return { x: event.offsetX, y: event.offsetY };
  return null;
}

export const PHONE_KEYS: readonly { key: string; label: string; spoken: string }[] = [
  { key: 'Enter', label: 'Entrée', spoken: 'Touche Entrée' },
  { key: 'Backspace', label: '⌫', spoken: 'Effacer le caractère précédent' },
  { key: 'Tab', label: 'Tab', spoken: 'Champ suivant' },
  { key: 'Escape', label: 'Échap', spoken: 'Touche Échap' },
  { key: 'ArrowUp', label: '↑', spoken: 'Flèche haut' },
  { key: 'ArrowDown', label: '↓', spoken: 'Flèche bas' },
  { key: 'PageUp', label: 'Page ↑', spoken: 'Page précédente' },
  { key: 'PageDown', label: 'Page ↓', spoken: 'Page suivante' },
];

const HOLD_ENDING_CODES = new Set([
  'control_ended', 'browser_control_refused', 'browser_unavailable', 'device_unauthorized', 'space_mismatch', 'pairing_pending', 'not_found',
  'access_key_required', 'access_key_refused', 'access_key_stale', 'access_key_late', 'access_key_cancelled',
]);
export const endsControl = (error: unknown) => !(error instanceof RemoteError) || HOLD_ENDING_CODES.has(error.code) || error.status === 401;

const SavedSchema = z.object({ session: z.union([DeviceSessionSchema, BrowserSessionSchema]) });

export function createBrowserControlClient(storage: Pick<Storage, 'readSecret'>, transport: Transport) {
  async function post<S extends PhoneBrowserReply['state']>(route: string, body: unknown, state: S, signal?: AbortSignal): Promise<Reply<S>> {
    const raw = await storage.readSecret();
    if (!raw) throw new RemoteError(401, 'device_unauthorized', 'Associe d’abord ce téléphone à ton ordinateur.');
    const value = PhoneBrowserReplySchema.parse(await transport(SavedSchema.parse(JSON.parse(raw)).session, `/m/browser-sessions/${route}`, JSON.stringify(body), signal));
    if (value.state !== state) throw new RemoteError(502, 'unexpected_reply', 'Le PC a donné une réponse inattendue.');
    return value as Reply<S>;
  }
  return {
    list: (scope: ThreadScope, signal?: AbortSignal) => post('list', scope, 'list', signal),
    acquire: (scope: ThreadScope, session: Pick<PhoneBrowserSession, 'sessionId' | 'instance'>, signal?: AbortSignal) =>
      post('acquire', { ...scope, sessionId: session.sessionId, instance: session.instance }, 'control', signal),
    confirmOptions: (scope: ThreadScope, session: Pick<PhoneBrowserSession, 'sessionId' | 'instance'>, signal?: AbortSignal) =>
      post('confirm-options', { ...scope, sessionId: session.sessionId, instance: session.instance }, 'confirm_options', signal),
    confirm: (ceremonyId: string, response: unknown, signal?: AbortSignal) => post('confirm', { ceremonyId, response }, 'control', signal),
    heartbeat: (controlId: string, after: number, signal?: AbortSignal) => post('heartbeat', { controlId, after }, 'control', signal),
    input: (controlId: string, seq: number, gesture: PhoneBrowserGesture, signal?: AbortSignal) => post('input', { controlId, seq, gesture }, 'sent', signal),
    release: (controlId: string) => post('release', { controlId }, 'released'),
  };
}
export type BrowserControlClient = ReturnType<typeof createBrowserControlClient>;
export type { PhoneBrowserFrame, PhoneBrowserSession };

export function sessionStatus(session: PhoneBrowserSession): string {
  if (session.mine) return 'Vous avez la main';
  if (session.mode === 'control') return 'Une autre personne a la main';
  if (session.mode === 'pausing_agent') return 'Prise de main en cours';
  if (session.mode === 'paused') return 'En veille';
  return 'Le Bot a la main';
}

const HEARTBEAT_MS = 1_000;
const CONNECTION_LOST = 'Connexion perdue. Le PC libère la main après 10 secondes sans nouvelles.';
const message = (error: unknown) => error instanceof RemoteError ? error.message : CONNECTION_LOST;

export type ControlView =
  | { kind: 'acquiring'; status: string }
  | { kind: 'control'; status: string; viewport: Size; frame: PhoneBrowserFrame | null; gestureInFlight: boolean }
  | { kind: 'ended'; status: string; frame: null };

export type Acquire = (signal: AbortSignal) => Promise<Reply<'control'>>;

export function startControl(options: {
  client: BrowserControlClient; scope: ThreadScope; session: Pick<PhoneBrowserSession, 'sessionId' | 'instance'>;
  onChange(view: ControlView): void; heartbeatMs?: number; heartbeatTimeoutMs?: number;
  /** How the phone gets the control: the PC right by default, or a confirmation with its access key. */
  acquire?: Acquire;
}) {
  const { client, scope, session, onChange, heartbeatMs = HEARTBEAT_MS } = options;
  const acquire: Acquire = options.acquire ?? (signal => client.acquire(scope, session, signal));
  const abort = new AbortController();
  let view: ControlView = { kind: 'acquiring', status: 'Le Bot termine son action. La main vous revient dans un instant.' };
  let controlId: string | null = null;
  let silent = false;
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const frame = () => (view.kind === 'acquiring' ? null : view.frame);
  const over = () => view.kind === 'ended';
  const show = (next: ControlView) => {
    view = next;
    if (!silent) onChange(view);
  };

  function end(status: string) {
    if (over()) return;
    const held = controlId;
    controlId = null;
    clearTimeout(timer);
    abort.abort();
    if (held) void client.release(held).catch(() => {});
    show({ kind: 'ended', status, frame: null });
  }

  async function beat(held: string) {
    timer = setTimeout(() => end(CONNECTION_LOST), options.heartbeatTimeoutMs ?? 9_000);
    try {
      const reply = await client.heartbeat(held, frame()?.seq ?? 0, abort.signal);
      if (controlId !== held || view.kind !== 'control') return;
      clearTimeout(timer);
      if (reply.frame) show({ ...view, frame: reply.frame });
      timer = setTimeout(() => void beat(held), heartbeatMs);
    } catch (error) {
      if (controlId === held) end(message(error));
    }
  }

  void (async () => {
    try {
      const reply = await acquire(abort.signal);
      if (over()) {
        void client.release(reply.controlId).catch(() => {});
        return;
      }
      controlId = reply.controlId;
      show({ kind: 'control', status: 'Vous avez la main. Touchez la page pour cliquer. Le Bot attend.', viewport: reply.viewport, frame: reply.frame, gestureInFlight: false });
      timer = setTimeout(() => void beat(reply.controlId), heartbeatMs);
    } catch (error) {
      end(message(error));
    }
  })();

  return {
    async send(gesture: PhoneBrowserGesture, done: string): Promise<boolean> {
      const held = controlId;
      if (!held || view.kind !== 'control' || view.gestureInFlight) return false;
      seq += 1;
      show({ ...view, gestureInFlight: true });
      try {
        await client.input(held, seq, gesture, abort.signal);
        if (controlId === held && view.kind === 'control') show({ ...view, gestureInFlight: false, status: done });
        return controlId === held;
      } catch (error) {
        if (controlId !== held) return false;
        if (endsControl(error)) end(message(error));
        else if (view.kind === 'control') show({ ...view, gestureInFlight: false, status: `${message(error)} Rien n’a été renvoyé.` });
        return false;
      }
    },
    end,
    stop() {
      silent = true;
      end('');
    },
  };
}
