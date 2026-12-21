import { createDesktopModeRegistry, serveDesktopModeIpc, type DesktopModeChannel, type DesktopModeRegistry } from './desktop-mode.js';
import { createDesktopPilotGateway, type DesktopPilotGateway } from './desktop-pilot.js';
import type { Store } from './store.js';

export type DesktopApp = { mode: DesktopModeRegistry; pilot: DesktopPilotGateway };

/**
 * The desktop mode and the desktop pilot live only beside the desktop app, on the private channel of the process that
 * started this server, and end with that channel. #393 gives the pilot to the Bot's « bureau » tool.
 */
export function serveDesktopApp(store: Store, log: (event: Record<string, unknown>) => void): DesktopApp {
  const send = (message: object) => process.connected && process.send!(message);
  const modeChannel: DesktopModeChannel = { send, on: (event, listener) => { process.on(event, listener); } };
  const mode = createDesktopModeRegistry({
    spaceId: store.spaceId,
    conversation: (botId, threadId) => store.liveConversation(botId, threadId),
    onEnd: (generation, reason) => modeChannel.send({ type: 'desktop:mode:ended', generation, reason }),
  });
  serveDesktopModeIpc(modeChannel, mode);
  store.onChange(() => mode.sweep());
  const pilot = createDesktopPilotGateway({
    store, log,
    channel: { send, on: listener => { process.on('message', listener); }, off: listener => { process.off('message', listener); } },
  });
  process.once('disconnect', () => {
    mode.end('link');
    pilot.close();
  });
  return { mode, pilot };
}
