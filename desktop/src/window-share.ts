/**
 * The one owner of window sharing: idle → selecting → previewing → stopping → idle. Kept free of Electron so
 * the tests drive it with doubles. Nothing is kept on disk or sent to the server: images go from the helper to
 * the preview window and nowhere else, and a new start always asks GNOME again.
 */
import type { HelperCallbacks, HelperEndReason, HelperMessage, ShareHelper } from './share-helper';

export type ShareKind = 'idle' | 'selecting' | 'previewing' | 'stopping';

export type StopReason =
  | HelperEndReason
  | 'user' | 'preview-closed' | 'helper-exit' | 'protocol' | 'timeout' | 'idle' | 'suspend' | 'quit' | 'no-preview';

/** The isolated preview window. Its Arrêter button and its close box call `onStop`. */
export type SharePreview = {
  previewing(): void;
  frame(jpeg: Buffer): void;
  /** Destroys the window and the images it holds. */
  close(): void;
};

export type IdleState = 'active' | 'idle' | 'locked' | 'unknown';

export type WindowShareDeps = {
  /** Why sharing cannot start on this desktop, checked before any window or process opens. */
  unsupported(): StopReason | null;
  openPreview(onStop: (reason: 'user' | 'preview-closed') => void): SharePreview;
  spawnHelper(callbacks: HelperCallbacks): ShareHelper;
  idleState(): IdleState;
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

/** The helper must reach the GNOME dialog within this delay. The person's own choice has no limit. */
export const HELPER_START_MS = 10_000;
/** After a stop request, the helper has this long to close the portal session before SIGKILL. */
export const STOP_GRACE_MS = 1_000;
export const IDLE_CHECK_MS = 5_000;
/** Seconds without keyboard or mouse input before the sharing stops on its own. */
export const IDLE_LIMIT_S = 300;

/** Only GNOME on Wayland gives one window through the portal and its own stop button in the top bar. */
export function shareUnsupported(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): StopReason | null {
  const gnome = (env.XDG_CURRENT_DESKTOP ?? '').split(':').includes('GNOME');
  return platform === 'linux' && env.XDG_SESSION_TYPE === 'wayland' && gnome ? null : 'not-gnome-wayland';
}

const DEPENDENCIES = 'Réinstallez le paquet EzraBot : il demande python3-gi, gir1.2-gstreamer-1.0, gstreamer1.0-pipewire et gstreamer1.0-plugins-good.';
const ERROR = 'Le partage s’est arrêté à la suite d’une erreur. Aucune image n’a été gardée.';

/** What the person reads when sharing ends without their asking. Their own stop, in EzraBot or GNOME, says nothing. */
const ENDED_MESSAGES: Partial<Record<StopReason, string>> = {
  'refused': 'GNOME a refusé le partage.',
  'locked': 'Le partage s’est arrêté au verrouillage de l’écran.',
  'idle': 'Le partage s’est arrêté après cinq minutes sans activité.',
  'suspend': 'Le partage s’est arrêté à la mise en veille.',
  'stream-ended': 'La fenêtre partagée n’est plus disponible.',
  'invalid-source': 'GNOME n’a pas renvoyé une seule fenêtre. Le partage est refusé : rien n’a été affiché.',
  'missing-dependency': DEPENDENCIES,
  'not-gnome-wayland': 'Le partage de fenêtre demande une session GNOME sous Wayland.',
  'missing-portal': 'Le portail de capture d’écran de GNOME est absent ou trop ancien.',
  'no-window-source': 'Le portail de GNOME ne propose pas le partage d’une seule fenêtre.',
  'no-independent-stop': 'GNOME ne peut pas arrêter ce partage de son côté. Le partage est refusé.',
  'no-preview': 'La fenêtre d’aperçu ne peut pas s’ouvrir. Le partage est refusé.',
  'portal-error': ERROR,
  'helper-exit': ERROR,
  'protocol': ERROR,
  'timeout': 'Le portail de GNOME n’a pas répondu. Le partage est annulé.',
};

export function endedMessage(reason: StopReason): string | null {
  return ENDED_MESSAGES[reason] ?? null;
}

type Active = {
  helper: ShareHelper | null;
  preview: SharePreview;
  stopReason: StopReason | null;
  portalShown: boolean;
  timers: NodeJS.Timeout[];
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

function finish(owner: Owner, current: Active): void {
  if (owner.active !== current) return;
  for (const timer of current.timers) clearTimeout(timer);
  owner.active = null;
  set(owner, 'idle');
  report(owner, current.stopReason ?? 'helper-exit');
  for (const done of owner.idleWaiters.splice(0)) done();
}

function stopActive(owner: Owner, current: Active, reason: StopReason): void {
  if (owner.active !== current || current.stopReason !== null) return;
  current.stopReason = reason;
  for (const timer of current.timers) clearTimeout(timer);
  // The images leave with the window, before the helper has even ended.
  current.preview.close();
  set(owner, 'stopping');
  if (!current.helper) {
    finish(owner, current);
    return;
  }
  current.helper.stop();
  current.timers = [setTimeout(() => current.helper?.kill(), STOP_GRACE_MS)];
}

/** Each message is valid in one state only: anything out of order stops the sharing. */
function onMessage(owner: Owner, current: Active, message: HelperMessage): void {
  if (owner.active !== current || current.stopReason !== null) return;
  if (message.event === 'ended') {
    stopActive(owner, current, message.reason);
  } else if (message.event === 'selecting' && owner.kind === 'selecting' && !current.portalShown) {
    current.portalShown = true;
    clearTimeout(current.timers.shift());
  } else if (message.event === 'started' && owner.kind === 'selecting' && current.portalShown) {
    set(owner, 'previewing');
    current.preview.previewing();
  } else if (message.event === 'frame' && owner.kind === 'previewing') {
    current.preview.frame(message.jpeg);
  } else {
    stopActive(owner, current, 'protocol');
  }
}

function start(owner: Owner): void {
  const { deps } = owner;
  if (owner.active) return;
  const refusal = deps.unsupported();
  if (refusal) {
    report(owner, refusal);
    return;
  }
  // The preview, with its Arrêter button, exists before GNOME asks anything: without it, no sharing.
  let current: Active | null = null;
  const preview = deps.openPreview(reason => { if (current) stopActive(owner, current, reason); });
  const self: Active = { helper: null, preview, stopReason: null, portalShown: false, timers: [] };
  current = self;
  owner.active = self;
  set(owner, 'selecting');
  const idleCheck = setInterval(() => {
    const state = deps.idleState();
    if (state === 'idle' || state === 'locked') stopActive(owner, self, state);
  }, IDLE_CHECK_MS);
  self.timers = [setTimeout(() => stopActive(owner, self, 'timeout'), HELPER_START_MS), idleCheck];
  try {
    self.helper = deps.spawnHelper({
      onMessage: message => onMessage(owner, self, message),
      onExit: ({ protocol }) => {
        if (self.stopReason === null) stopActive(owner, self, protocol ? 'protocol' : 'helper-exit');
        finish(owner, self);
      },
    });
  } catch {
    stopActive(owner, self, 'helper-exit');
  }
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
