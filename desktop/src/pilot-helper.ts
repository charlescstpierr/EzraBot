/**
 * Starts helper/desktop-pilot.py, writes its commands and reads its framed output. Kept free of Electron so the tests
 * run it against a fake portal. docs/desktop.md#agir-sur-mon-bureau
 */
import { spawn } from 'node:child_process';
import { createFrameReader, helperEnvironment, isJpeg, KIND_EVENT, KIND_FRAME, type HelperCommand } from './share-helper';

/** Why the helper ended, as it reports it. Anything else is a protocol error. */
export const PILOT_END_REASONS = [
  'stopped', 'human', 'shortcut', 'cancelled', 'refused', 'no-control', 'portal-closed', 'portal-error', 'stream-ended', 'locked',
  'gnome-lost', 'invalid-source', 'no-frame', 'protocol', 'missing-dependency', 'not-gnome-wayland', 'missing-portal', 'no-monitor-source',
  'no-pointer-metadata', 'no-independent-stop',
] as const;
export type PilotEndReason = (typeof PILOT_END_REASONS)[number];

/** `done`: every event of the gesture left. `refused`: none left. `cut`: a stop came in the middle, what was pressed was released. */
export const GESTURE_OUTCOMES = ['done', 'refused', 'cut'] as const;
export type GestureOutcome = (typeof GESTURE_OUTCOMES)[number];
export const GESTURE_REASONS = ['sent', 'busy', 'no_frame', 'changed', 'human', 'shortcut', 'stopped'] as const;
export type GestureReason = (typeof GESTURE_REASONS)[number];

export type Point = { x: number; y: number };
/**
 * The image a gesture was decided from, by the name its `frame` gave. The gesture then leaves only if its place still looks
 * like this image: around its point, with `zone` when given. A gesture of the keyboard has no point: its place is `zone`, or
 * the whole screen. Otherwise it is refused as `changed`.
 */
export type Seen = { image: string; zone?: Point & { width: number; height: number } };
/** Coordinates are pixels of the last image, the space Mutter uses for a monitor stream. */
export type DesktopGesture = { seen?: Seen } & (
  | { kind: 'move'; x: number; y: number }
  | { kind: 'click'; x: number; y: number; button: 'left' | 'right'; count: 1 | 2 }
  | { kind: 'scroll'; x: number; y: number; dx: number; dy: number }
  | { kind: 'keys'; keys: string[] }
  | { kind: 'type'; text: string });

export type PilotStarted = { width: number; height: number; logicalWidth: number; logicalHeight: number; shortcut: boolean };

export type PilotHelperMessage =
  | { event: 'consenting' }
  | ({ event: 'started' } & PilotStarted)
  /** The place of this gesture still looks like the image it names. The gesture waits for `go`, for half a second at most. */
  | { event: 'ready'; id: number }
  | { event: 'done'; id: number; outcome: GestureOutcome; reason: GestureReason }
  | { event: 'frame'; id: number; image: string; width: number; height: number; pointer: Point | null; ageMs: number; jpeg: Buffer }
  /** The pause started: a hand no longer ends the session. `shortcut`: GNOME accepted the confirm shortcut. */
  | { event: 'held'; id: number; shortcut: boolean }
  /** The confirm shortcut was pressed. `at`: the time GNOME gave, in milliseconds. The signal may come long after the press. */
  | { event: 'confirm'; at: number }
  /** During a pause: whether the confirm shortcut can speak. After a press, it waits until GNOME says its keys are up. */
  | { event: 'keys'; up: boolean }
  /** After the answer: whether the pointer is on the shared screen, where it must rest. Said when it is not, then when it comes back. */
  | { event: 'pointer'; shared: boolean }
  /** The pause is over: the pointer rests and the watch for a hand is on again. */
  | { event: 'armed'; id: number }
  | { event: 'ended'; reason: PilotEndReason };

/** `go` lets the gesture that is `ready` leave. `drop` refuses it. */
export type PilotCommand = { op: 'frame' | 'hold' | 'resume' | 'go' | 'drop'; id: number } | { op: 'gesture'; id: number; gesture: DesktopGesture };

export type PilotHelper = {
  /** Writes one command. False once the helper's input is closed. */
  send(command: PilotCommand): boolean;
  /** Asks for a clean stop: a stop line, the end of input, then SIGTERM. The helper releases what it pressed and closes the portal session. */
  stop(): void;
  /** Ends it at once. The portal drops its D-Bus session, and with it the virtual devices. */
  kill(): void;
};

export type PilotHelperCallbacks = {
  onMessage(message: PilotHelperMessage): void;
  /** Called once. `protocol` is true when the output broke the protocol, the process is then killed. */
  onExit(outcome: { code: number | null; protocol: boolean }): void;
};

const MAX_FRAME = 32 * 1024 * 1024;
const MAX_SIDE = 16384;

type Fields = Record<string, unknown>;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const count = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= max;
const sideOf = (value: unknown): value is number => count(value, MAX_SIDE) && value > 0;
const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T => values.includes(value as T);

const isImage = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{16}$/.test(value);

/** The image a gesture names, or null. The same rules hold in the server and in the helper. */
function parseSeen(value: unknown): Seen | null {
  if (!isRecord(value) || !isImage(value.image) || Object.keys(value).some(key => key !== 'image' && key !== 'zone')) return null;
  const { image, zone } = value;
  if (zone === undefined) return { image };
  if (!isRecord(zone) || Object.keys(zone).length !== 4) return null;
  const { x, y, width, height } = zone;
  return count(x, MAX_SIDE) && count(y, MAX_SIDE) && sideOf(width) && sideOf(height) ? { image, zone: { x, y, width, height } } : null;
}

const MAX_TEXT = 200;
const MAX_SCROLL = 20;
const NAMED_KEYS = new Set([
  'ctrl', 'alt', 'shift', 'super', 'enter', 'tab', 'escape', 'backspace', 'delete', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup',
  'pagedown', 'space', ...Array.from({ length: 12 }, (_, n) => `f${n + 1}`),
]);
// One printable character: no control character, no C1 control.
const PRINTABLE = /^[^\p{Cc}]$/u;
const TEXT = /^(?:[^\p{Cc}]|\n)+$/u;

const coordinate = (value: unknown): value is number => count(value, MAX_SIDE - 1);
const exactly = (record: Record<string, unknown>, keys: string[]) =>
  Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key));

const step = (d: unknown): d is number => Number.isSafeInteger(d) && Math.abs(d as number) <= MAX_SCROLL;
const key = (k: unknown): k is string => typeof k === 'string' && (NAMED_KEYS.has(k) || PRINTABLE.test(k));
/** One parser per kind. Each also requires exactly its own fields. */
const GESTURES: Record<DesktopGesture['kind'], { fields: string[]; parse(value: Fields): DesktopGesture | null }> = {
  move: { fields: ['x', 'y'], parse: ({ x, y }) => (coordinate(x) && coordinate(y) ? { kind: 'move', x, y } : null) },
  click: {
    fields: ['x', 'y', 'button', 'count'],
    parse: ({ x, y, button, count: times }) => {
      const valid = (button === 'left' && (times === 1 || times === 2)) || (button === 'right' && times === 1);
      return valid && coordinate(x) && coordinate(y) ? { kind: 'click', x, y, button, count: times } : null;
    },
  },
  scroll: {
    fields: ['x', 'y', 'dx', 'dy'],
    parse: ({ x, y, dx, dy }) => (coordinate(x) && coordinate(y) && step(dx) && step(dy) && (dx !== 0 || dy !== 0) ? { kind: 'scroll', x, y, dx, dy } : null),
  },
  keys: {
    fields: ['keys'],
    parse: ({ keys }) => (Array.isArray(keys) && keys.length >= 1 && keys.length <= 4 && keys.every(key) && new Set(keys).size === keys.length
      ? { kind: 'keys', keys } : null),
  },
  type: {
    fields: ['text'],
    parse: ({ text }) => (typeof text === 'string' && TEXT.test(text) && [...text].length <= MAX_TEXT ? { kind: 'type', text } : null),
  },
};

/** A gesture from the server, or null. The same rules hold in the server and in the helper. */
export function parseGesture(value: unknown): DesktopGesture | null {
  if (!isRecord(value) || typeof value.kind !== 'string' || !Object.hasOwn(GESTURES, value.kind)) return null;
  const parser = GESTURES[value.kind as DesktopGesture['kind']];
  const named = Object.hasOwn(value, 'seen');
  const gesture = exactly(value, ['kind', ...parser.fields, ...(named ? ['seen'] : [])]) ? parser.parse(value) : null;
  if (!gesture || !named) return gesture;
  const seen = parseSeen(value.seen);
  return seen && { ...gesture, seen };
}

type FrameHeader = Omit<Extract<PilotHelperMessage, { event: 'frame' }>, 'jpeg'>;
/** A message, or the header of a frame whose image comes next. */
type Parsed = PilotHelperMessage | FrameHeader;

/** One parser per event. Each also requires exactly its own fields. */
const EVENTS: Record<PilotHelperMessage['event'], { fields: string[]; parse(value: Fields): Parsed | null }> = {
  consenting: { fields: [], parse: () => ({ event: 'consenting' }) },
  started: {
    fields: ['width', 'height', 'logicalWidth', 'logicalHeight', 'shortcut'],
    parse: ({ width, height, logicalWidth, logicalHeight, shortcut }) =>
      (sideOf(width) && sideOf(height) && sideOf(logicalWidth) && sideOf(logicalHeight) && typeof shortcut === 'boolean'
        ? { event: 'started', width, height, logicalWidth, logicalHeight, shortcut } : null),
  },
  ready: { fields: ['id'], parse: ({ id }) => (count(id) ? { event: 'ready', id } : null) },
  done: {
    fields: ['id', 'outcome', 'reason'],
    parse: ({ id, outcome, reason }) =>
      (count(id) && oneOf(GESTURE_OUTCOMES, outcome) && oneOf(GESTURE_REASONS, reason) ? { event: 'done', id, outcome, reason } : null),
  },
  frame: {
    fields: ['id', 'image', 'width', 'height', 'pointer', 'ageMs'],
    parse: ({ id, image, width, height, pointer, ageMs }) => {
      if (!count(id) || !isImage(image) || !count(ageMs) || !count(width, MAX_SIDE) || !count(height, MAX_SIDE)) return null;
      if (pointer === null) return { event: 'frame', id, image, width, height, pointer: null, ageMs };
      const point = Array.isArray(pointer) && pointer.length === 2 && pointer.every(side => Number.isSafeInteger(side)) ? pointer as number[] : null;
      return point ? { event: 'frame', id, image, width, height, pointer: { x: point[0]!, y: point[1]! }, ageMs } : null;
    },
  },
  held: { fields: ['id', 'shortcut'], parse: ({ id, shortcut }) => (count(id) && typeof shortcut === 'boolean' ? { event: 'held', id, shortcut } : null) },
  confirm: { fields: ['at'], parse: ({ at }) => (count(at) ? { event: 'confirm', at } : null) },
  keys: { fields: ['up'], parse: ({ up }) => (typeof up === 'boolean' ? { event: 'keys', up } : null) },
  pointer: { fields: ['shared'], parse: ({ shared }) => (typeof shared === 'boolean' ? { event: 'pointer', shared } : null) },
  armed: { fields: ['id'], parse: ({ id }) => (count(id) ? { event: 'armed', id } : null) },
  ended: { fields: ['reason'], parse: ({ reason }) => (oneOf(PILOT_END_REASONS, reason) ? { event: 'ended', reason } : null) },
};

function parseEvent(payload: Buffer): Parsed | null {
  let value: unknown;
  try {
    value = JSON.parse(payload.toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.event !== 'string' || !Object.hasOwn(EVENTS, value.event)) return null;
  const parser = EVENTS[value.event as PilotHelperMessage['event']];
  const keys = Object.keys(value);
  return keys.length === parser.fields.length + 1 && parser.fields.every(key => keys.includes(key)) ? parser.parse(value) : null;
}

const isHeader = (parsed: Parsed): parsed is FrameHeader => parsed.event === 'frame' && !('jpeg' in parsed);

/** Splits the helper's output into messages. An image must follow its `frame` header at once. False once malformed, for good. */
export function createPilotReader(onMessage: (message: PilotHelperMessage) => void): (chunk: Buffer) => boolean {
  let header: FrameHeader | null = null;
  return createFrameReader<Parsed>((kind, payload) => {
    if (header) {
      if (kind !== KIND_FRAME || payload.length > MAX_FRAME || !isJpeg(payload)) return null;
      const frame = { ...header, jpeg: payload };
      header = null;
      return frame;
    }
    if (kind !== KIND_EVENT) return null;
    const parsed = parseEvent(payload);
    if (parsed && isHeader(parsed)) header = parsed;
    return parsed;
  }, message => { if (!isHeader(message)) onMessage(message); });
}

export function spawnPilotHelper(command: HelperCommand, env: NodeJS.ProcessEnv, callbacks: PilotHelperCallbacks): PilotHelper {
  const child = spawn(command.file, command.args, { env: helperEnvironment(env), stdio: ['pipe', 'pipe', 'ignore'] });
  let protocol = false;
  let exited = false;
  const read = createPilotReader(message => callbacks.onMessage(message));
  child.stdout.on('data', (chunk: Buffer) => {
    if (read(chunk) || protocol) return;
    protocol = true;
    child.kill('SIGKILL');
  });
  // EPIPE when the helper is already gone: its exit says the rest.
  child.stdin.on('error', () => undefined);
  const finish = (code: number | null) => {
    if (exited) return;
    exited = true;
    callbacks.onExit({ code, protocol });
  };
  const alive = () => child.exitCode === null && child.signalCode === null;
  child.once('error', () => finish(null));
  child.once('close', code => finish(code));
  return {
    send(message) {
      if (!child.stdin.writable) return false;
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    },
    stop() {
      if (child.stdin.writable) child.stdin.end('{"op":"stop"}\n');
      if (alive()) child.kill('SIGTERM');
    },
    kill() {
      if (alive()) child.kill('SIGKILL');
    },
  };
}
