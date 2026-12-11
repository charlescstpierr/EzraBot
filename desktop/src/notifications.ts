import { app, Notification } from 'electron';

export type Notice = { key: string; title: string; body: string };
export type NoticeState = { windowFocused: boolean; notificationsEnabled: boolean; now: number };

const APPROVAL_DEDUPE_MS = 15_000;
const CHANNEL_DEDUPE_MS = 60_000;
const BACKEND_DEDUPE_MS = 30_000;

const text = (value: unknown, max: number): string | null => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;

/** What a server or desktop event says to the person, with how long the same notice stays quiet. */
function describe(event: Record<string, unknown>): { notice: Notice; quietMs: number } | null {
  switch (event.event) {
    case 'approval-needed': {
      const tool = text(event.code ?? event.tool, 80);
      return {
        quietMs: APPROVAL_DEDUPE_MS,
        notice: {
          key: `approval:${tool ?? ''}`,
          title: 'EzraBot — Approbation requise',
          body: tool ? `L’outil « ${tool} » attend votre accord sur cet ordinateur.` : 'Une action attend votre accord sur cet ordinateur.',
        },
      };
    }
    case 'channel': {
      const kind = text(event.kind, 40);
      if (event.state !== 'error' || !kind) return null;
      // The reason can quote a token or an address: it stays in the log, not on the lock screen.
      return {
        quietMs: CHANNEL_DEDUPE_MS,
        notice: { key: `channel:${kind}`, title: 'EzraBot — Erreur de canal', body: `Le canal ${kind} ne fonctionne plus. Ouvrez EzraBot pour voir le détail.` },
      };
    }
    case 'backend-restarting':
      return { quietMs: BACKEND_DEDUPE_MS, notice: { key: 'backend-restarting', title: 'EzraBot — Redémarrage du serveur', body: 'Le serveur local redémarre automatiquement.' } };
    case 'backend-failed':
      return { quietMs: BACKEND_DEDUPE_MS, notice: { key: 'backend-failed', title: 'EzraBot — Serveur arrêté', body: 'Ouvrez EzraBot pour relancer le serveur local.' } };
    default:
      return null;
  }
}

/**
 * The notice to show for `event`, or null: notifications off, the window in front, an event that says
 * nothing to the person, or the same notice shown recently. `dedupe` remembers when each key was shown.
 */
export function notificationForEvent(event: Record<string, unknown>, state: NoticeState, dedupe: Map<string, number>): Notice | null {
  if (!state.notificationsEnabled || state.windowFocused) return null;
  const described = describe(event);
  if (!described) return null;
  const last = dedupe.get(described.notice.key);
  if (last !== undefined && state.now - last < described.quietMs) return null;
  dedupe.set(described.notice.key, state.now);
  return described.notice;
}

/** Shown notifications stay referenced until closed, so their click handler survives garbage collection. */
const live = new Set<Notification>();

/** Shows `notice` through the desktop's notification service. A click calls `onClick`. */
export function showDesktopNotification(notice: Notice, onClick: () => void): void {
  // Under Ozone headless there is no notification service to talk to.
  if (!app.isReady() || app.commandLine.getSwitchValue('ozone-platform') === 'headless') return;
  try {
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title: notice.title, body: notice.body, silent: false });
    live.add(notification);
    notification.on('click', () => {
      live.delete(notification);
      onClick();
    });
    notification.on('close', () => live.delete(notification));
    notification.show();
  } catch {
    // A notice is a courtesy: the window and the log still say what happened.
  }
}
