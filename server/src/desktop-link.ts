// docs/desktop.md#arrêt-et-reprise-de-la-main
import { randomUUID } from 'node:crypto';
import { createDesktopModeRegistry, serveDesktopModeIpc, type DesktopModeRegistry } from './desktop-mode.js';
import { serveDesktopStops, type DesktopStops } from './desktop-stop.js';
import { STOP_EFFECTS, type StopKind } from './driver-lease.js';
import type { Store } from './store.js';
import type { Worker } from './worker.js';

/** The private channel to the desktop app: the desktop mode and the person's stops share it. */
export type DesktopLink = {
  send(message: object): boolean;
  on(event: 'message', listener: (message: unknown) => void): void;
};

/**
 * Serves the desktop mode and the person's stops on the private channel. The Chromium driver renews its lease there,
 * and only while a gesture holds it. A stop that ends the turn cancels the works of the mode's conversation, once its
 * lease is already revoked. The worker comes later than the tools that need the stops, so it is read when a stop comes.
 */
export function serveDesktopLink(link: DesktopLink, deps: {
  store: Store;
  worker: () => Pick<Worker, 'activeWorkIds' | 'sync'>;
  log: (entry: Record<string, unknown>) => void;
  onDisconnect(listener: () => void): void;
}): { desktopMode: DesktopModeRegistry; desktopStops: DesktopStops } {
  const { store, log } = deps;
  const desktopMode = createDesktopModeRegistry({
    spaceId: store.spaceId,
    conversation: (botId, threadId) => store.liveConversation(botId, threadId),
    onEnd: (generation, reason) => link.send({ type: 'desktop:mode:ended', generation, reason }),
  });
  serveDesktopModeIpc(link, desktopMode);
  store.onChange(() => desktopMode.sweep());
  deps.onDisconnect(() => desktopMode.end('link'));
  const endTurn = (kind: StopKind, ref: string | null) => {
    const ticket = STOP_EFFECTS[kind].turn && ref ? desktopMode.ticket(ref, { renew: false }) : null;
    if (ticket?.state !== 'live') return;
    const worker = deps.worker();
    const works = store.liveWorks(ticket.botId, ticket.threadId);
    for (const workId of works) store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId }, { activeWorkIds: worker.activeWorkIds, entry: 'pc' });
    worker.sync();
    log({ event: 'desktop-stop', kind, cancelled: works.length });
  };
  return { desktopMode, desktopStops: serveDesktopStops(link, { onStop: endTurn }) };
}
