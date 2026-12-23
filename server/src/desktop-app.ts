// docs/desktop.md#arrêt-et-reprise-de-la-main
import { randomUUID } from 'node:crypto';
import { createDesktopModeRegistry, serveDesktopModeIpc, type DesktopModeChannel, type DesktopModeRegistry } from './desktop-mode.js';
import { createDesktopPilotGateway, type DesktopPilotGateway } from './desktop-pilot.js';
import { serveDesktopStops, type DesktopStops } from './desktop-stop.js';
import { createDesktopTools, type DesktopTools } from './desktop-tools.js';
import { STOP_EFFECTS, type StopCause, type StopKind } from './driver-lease.js';
import type { Claim, Store } from './store.js';
import type { Worker } from './worker.js';

/** Whether a claim is a running turn that answers a request of the desktop mode open now: another mode, even on the same thread, is not it. */
export const desktopTurns = (store: Pick<Store, 'desktopTurn' | 'holds'>, mode: Pick<DesktopModeRegistry, 'live'>) => (claim: Claim): boolean => {
  const sentBy = store.desktopTurn(claim);
  return sentBy !== null && store.holds(claim.attemptId) && sentBy === mode.live();
};

export type DesktopApp = { mode: DesktopModeRegistry; pilot: DesktopPilotGateway; tools: DesktopTools; stops: DesktopStops };

/**
 * The desktop mode, the desktop pilot and the person's stops live only beside the desktop app, on the private channel of
 * the process that started this server, and end with that channel. Only the Bot's desktop tools command the pilot.
 * The Chromium driver renews its lease there, and only while a gesture holds it. A stop that ends the turn cancels the
 * works of the mode's conversation, once its lease is already revoked. The worker comes later than the tools that need
 * the stops, so it is read when a stop comes.
 */
export function serveDesktopApp(store: Store, log: (event: Record<string, unknown>) => void, worker: () => Pick<Worker, 'activeWorkIds' | 'sync'>): DesktopApp {
  const send = (message: object) => process.connected && process.send!(message);
  const on = (event: 'message', listener: (message: unknown) => void) => { process.on(event, listener); };
  const modeChannel: DesktopModeChannel = { send, on };
  const mode = createDesktopModeRegistry({
    spaceId: store.spaceId,
    conversation: (botId, threadId) => store.liveConversation(botId, threadId),
    onEnd: (generation, reason) => modeChannel.send({ type: 'desktop:mode:ended', generation, reason }),
  });
  serveDesktopModeIpc(modeChannel, mode);
  store.onChange(() => mode.sweep());
  // A new revision lets the PC chat read the desktop gestures again, and show one with no reliable answer (#444).
  const turnOpen = desktopTurns(store, mode);
  const pilot = createDesktopPilotGateway({
    store, log, turnOpen, onReceipt: () => store.touch(),
    channel: { send, on: listener => { process.on('message', listener); }, off: listener => { process.off('message', listener); } },
  });
  process.once('disconnect', () => {
    mode.end('link');
    pilot.close();
  });
  const endTurn = (kind: StopKind, ref: string | null, cause?: StopCause) => {
    const ticket = STOP_EFFECTS[kind].turn && ref ? mode.ticket(ref, { renew: false }) : null;
    if (ticket?.state !== 'live') return;
    const current = worker();
    const works = store.liveWorks(ticket.botId, ticket.threadId);
    for (const workId of works) {
      store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId }, { activeWorkIds: current.activeWorkIds, entry: 'pc', stop: cause ?? kind });
    }
    current.sync();
    log({ event: 'desktop-stop', kind, cancelled: works.length });
  };
  const tools = createDesktopTools({
    store, pilot, mode: () => mode.live(), turnOpen,
    onStep: step => log({ event: 'desktop-step', ...step }), onTraceLost: () => log({ event: 'desktop-trace-lost' }),
  });
  return { mode, pilot, tools, stops: serveDesktopStops({ send, on }, { onStop: endTurn }) };
}
