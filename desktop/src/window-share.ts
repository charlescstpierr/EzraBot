/**
 * The one owner of window sharing: idle → selecting → previewing → stopping → idle. Kept free of Electron so
 * the tests drive it with doubles. Nothing is kept on disk or sent to the server: images go from the helper to
 * the preview window and nowhere else, and a new start always asks GNOME again.
 */
import type { HelperCallbacks, HelperEndReason, HelperMessage, ShareHelper } from './share-helper';

export type ShareKind = 'idle' | 'selecting' | 'previewing' | 'stopping';

export type PreviewStop = 'user' | 'preview-closed' | 'preview-failed';

export type StopReason =
  | HelperEndReason | PreviewStop
  | 'helper-exit' | 'protocol' | 'timeout' | 'no-frame' | 'suspend' | 'quit' | 'no-preview';

export type PreviewEvents = {
  /** The page is loaded and its Arrêter button listens. Only then does the helper start. */
  ready(): void;
  /** An image was decoded and drawn. */
  painted(): void;
  stop(reason: PreviewStop): void;
};

export type SharePreview = {
  chosen(): void;
  frame(jpeg: Buffer): void;
  /** Destroys the window and the images it holds. */
  close(): void;
};

export type WindowShareDeps = {
  /** Why sharing cannot start on this desktop, checked before any window or process opens. */
  unsupported(): StopReason | null;
  openPreview(events: PreviewEvents): SharePreview;
  spawnHelper(callbacks: HelperCallbacks): ShareHelper;
  onChange(kind: ShareKind): void;
  onEnded(reason: StopReason): void;
  log(event: Record<string, unknown>): void;
};

export type WindowShare = {
  kind(): ShareKind;
  start(): void;
  stop(reason: StopReason): void;
  /** Stops any sharing and resolves once the helper is gone. */
  dispose(): Promise<void>;
};

export const PREVIEW_READY_MS = 5_000;
/** The helper must reach the GNOME dialog within this delay. The person's own choice has no limit. */
export const HELPER_START_MS = 10_000;
/** After GNOME answers, the first image must be drawn within this delay. Later images may never come: a still window sends none. */
export const FIRST_FRAME_MS = 5_000;
/** After a stop request, the helper has this long to close the portal session before SIGKILL. */
export const STOP_GRACE_MS = 1_000;

/** Only GNOME on Wayland gives one window through the portal and its own stop button in the top bar. */
export function shareUnsupported(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): StopReason | null {
  const gnome = (env.XDG_CURRENT_DESKTOP ?? '').split(':').includes('GNOME');
  return platform === 'linux' && env.XDG_SESSION_TYPE === 'wayland' && gnome ? null : 'not-gnome-wayland';
}

const DEPENDENCIES =
  'Réinstallez le paquet EzraBot : il demande python3-gi, python3-pil, gir1.2-gstreamer-1.0, gstreamer1.0-pipewire et gstreamer1.0-plugins-base.';
const ERROR = 'Le partage s’est arrêté à la suite d’une erreur. Aucune image n’a été gardée.';

/** What the person reads when sharing ends without their asking. Their own stop, in EzraBot or GNOME, says nothing. */
const ENDED_MESSAGES: Partial<Record<StopReason, string>> = {
  'refused': 'GNOME a refusé le partage.',
  'locked': 'Le partage s’est arrêté au verrouillage de l’écran.',
  'idle': 'Le partage s’est arrêté après cinq minutes sans activité.',
  'suspend': 'Le partage s’est arrêté à la mise en veille.',
  'stream-ended': 'La fenêtre partagée n’est plus disponible.',
  'invalid-source': 'GNOME n’a pas renvoyé une seule fenêtre. Le partage est refusé : rien n’a été affiché.',
  'no-frame': 'La fenêtre choisie n’a envoyé aucune image. Le partage est arrêté.',
  'gnome-lost': 'GNOME Shell ne répond plus. Le partage est arrêté.',
  'missing-dependency': DEPENDENCIES,
  'not-gnome-wayland': 'Le partage de fenêtre demande une session GNOME sous Wayland.',
  'missing-portal': 'Le portail de capture d’écran de GNOME est absent ou trop ancien.',
  'no-window-source': 'Le portail de GNOME ne propose pas le partage d’une seule fenêtre.',
  'no-independent-stop': 'GNOME ne peut pas arrêter ce partage de son côté. Le partage est refusé.',
  'no-idle-monitor': 'GNOME ne signale pas l’inactivité. Le partage est refusé.',
  'no-preview': 'La fenêtre d’aperçu ne peut pas s’ouvrir. Le partage est refusé.',
  'preview-failed': 'La fenêtre d’aperçu ne répond plus. Le partage est arrêté.',
  'portal-error': ERROR,
  'helper-exit': ERROR,
  'protocol': ERROR,
  'timeout': 'Le portail de GNOME n’a pas répondu. Le partage est annulé.',
};

export function endedMessage(reason: StopReason): string | null {
  return ENDED_MESSAGES[reason] ?? null;
}

type Step = 'preview' | 'helper' | 'dialog' | 'stream' | 'live';

type Active = {
  step: Step;
  helper: ShareHelper | null;
  preview: SharePreview | null;
  stopReason: StopReason | null;
  timer?: NodeJS.Timeout;
};

/** The whole sharing state. `active` is null exactly when `kind` is idle. */
type Owner = { deps: WindowShareDeps; kind: ShareKind; active: Active | null; idleWaiters: (() => void)[] };

function set(owner: Owner, next: ShareKind): void {
  owner.kind = next;
  owner.deps.log({ event: 'share-state', kind: next });
  owner.deps.onChange(next);
}

function report(owner: Owner, reason: StopReason): void {
  owner.deps.log({ event: 'share-ended', reason });
  owner.deps.onEnded(reason);
}

function live(owner: Owner, current: Active): boolean {
  return owner.active === current && current.stopReason === null;
}

function advance(owner: Owner, current: Active, step: Step): void {
  current.step = step;
  owner.deps.log({ event: 'share-step', step });
}

function arm(owner: Owner, current: Active, ms: number, reason: StopReason): void {
  clearTimeout(current.timer);
  current.timer = setTimeout(() => stopActive(owner, current, reason), ms);
}

function finish(owner: Owner, current: Active): void {
  if (owner.active !== current) return;
  clearTimeout(current.timer);
  owner.active = null;
  set(owner, 'idle');
  report(owner, current.stopReason ?? 'helper-exit');
  for (const done of owner.idleWaiters.splice(0)) done();
}

function stopActive(owner: Owner, current: Active, reason: StopReason): void {
  if (!live(owner, current)) return;
  current.stopReason = reason;
  clearTimeout(current.timer);
  // The images leave with the window, before the helper has even ended.
  current.preview?.close();
  set(owner, 'stopping');
  if (!current.helper) {
    finish(owner, current);
    return;
  }
  current.helper.stop();
  current.timer = setTimeout(() => current.helper?.kill(), STOP_GRACE_MS);
}

function onMessage(owner: Owner, current: Active, message: HelperMessage): void {
  if (!live(owner, current)) return;
  if (message.event === 'ended') {
    stopActive(owner, current, message.reason);
  } else if (message.event === 'selecting' && current.step === 'helper') {
    advance(owner, current, 'dialog');
    clearTimeout(current.timer);
  } else if (message.event === 'started' && current.step === 'dialog') {
    advance(owner, current, 'stream');
    arm(owner, current, FIRST_FRAME_MS, 'no-frame');
    current.preview?.chosen();
  } else if (current.step === 'stream' || current.step === 'live') {
    if (message.event === 'frame') current.preview?.frame(message.jpeg);
    else if (message.event === 'empty') current.preview?.chosen();
    else stopActive(owner, current, 'protocol');
  } else {
    stopActive(owner, current, 'protocol');
  }
}

function spawnHelper(owner: Owner, current: Active): void {
  if (!live(owner, current) || current.step !== 'preview') return;
  advance(owner, current, 'helper');
  arm(owner, current, HELPER_START_MS, 'timeout');
  try {
    current.helper = owner.deps.spawnHelper({
      onMessage: message => onMessage(owner, current, message),
      onExit: ({ protocol }) => {
        stopActive(owner, current, protocol ? 'protocol' : 'helper-exit');
        finish(owner, current);
      },
    });
  } catch {
    stopActive(owner, current, 'helper-exit');
  }
}

function painted(owner: Owner, current: Active): void {
  if (!live(owner, current) || current.step !== 'stream') return;
  advance(owner, current, 'live');
  clearTimeout(current.timer);
  set(owner, 'previewing');
}

function start(owner: Owner): void {
  const { deps } = owner;
  if (owner.active) return;
  const refusal = deps.unsupported();
  if (refusal) {
    report(owner, refusal);
    return;
  }
  const current: Active = { step: 'preview', helper: null, preview: null, stopReason: null };
  owner.active = current;
  set(owner, 'selecting');
  arm(owner, current, PREVIEW_READY_MS, 'no-preview');
  try {
    current.preview = deps.openPreview({
      ready: () => spawnHelper(owner, current),
      painted: () => painted(owner, current),
      stop: reason => stopActive(owner, current, reason),
    });
  } catch {
    stopActive(owner, current, 'no-preview');
  }
  if (current.stopReason !== null) current.preview?.close();
}

export function createWindowShare(deps: WindowShareDeps): WindowShare {
  const owner: Owner = { deps, kind: 'idle', active: null, idleWaiters: [] };
  return {
    kind: () => owner.kind,
    start: () => start(owner),
    stop: reason => { if (owner.active) stopActive(owner, owner.active, reason); },
    dispose() {
      if (!owner.active) return Promise.resolve();
      const done = new Promise<void>(resolve => owner.idleWaiters.push(resolve));
      stopActive(owner, owner.active, 'quit');
      return done;
    },
  };
}
