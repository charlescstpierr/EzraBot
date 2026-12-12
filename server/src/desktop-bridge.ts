import { randomUUID } from 'node:crypto';
import {
  DesktopSettingsSchema,
  type DesktopSettingsPatch,
  type DesktopSettingsView,
} from './integrations-config-protocol.js';
import { requestOverIpc, takeKeyStore, type IpcChannel, type ProviderKeyStore } from './provider-key.js';

/** Desktop settings travel over the same private parent-child IPC channel as the vault, with their own message types. */
export type DesktopIpcRequest =
  | { type: 'desktop:settings:get'; id: string }
  | { type: 'desktop:settings:set'; id: string; patch: DesktopSettingsPatch }
  | { type: 'desktop:logs:open'; id: string };

export type DesktopIpcReply =
  | { type: 'desktop:settings'; id: string; ok: boolean; settings?: unknown; logsDir?: unknown; message?: unknown }
  | { type: 'desktop:ack'; id: string; ok: boolean; message?: unknown };

/** Sent by the desktop app, unasked, when a setting changed from the tray. */
export const DESKTOP_SETTINGS_CHANGED = 'desktop:settings:changed';

/** True for a desktop reply only, so vault replies on the shared channel never match. Fields beyond `type`, `id` and `ok` are parsed by the caller. */
export function isDesktopIpcReply(value: unknown): value is DesktopIpcReply {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (record.type === 'desktop:settings' || record.type === 'desktop:ack') && typeof record.id === 'string' && typeof record.ok === 'boolean';
}

export type DesktopBridge = {
  /** True when the server runs under the desktop app, which owns the window, the tray and the logs. */
  readonly available: boolean;
  getSettings(): Promise<DesktopSettingsView>;
  updateSettings(patch: DesktopSettingsPatch): Promise<DesktopSettingsView>;
  openLogs(): Promise<void>;
  /** Calls `listener` each time a setting changes from the tray, so an open page reads the settings again. */
  onSettingsChanged(listener: () => void): void;
};

export class DesktopBridgeError extends Error {}

const UNAVAILABLE: DesktopSettingsView = { available: false, settings: null, logsDir: null };

/** The bridge of a server started without the desktop app: nothing to configure. */
export function createNoopDesktopBridge(): DesktopBridge {
  const refuse = async (): Promise<never> => { throw new DesktopBridgeError('L’application de bureau n’est pas lancée.'); };
  return {
    available: false,
    async getSettings() { return UNAVAILABLE; },
    updateSettings: refuse,
    openLogs: refuse,
    onSettingsChanged() {},
  };
}

function failure(reply: DesktopIpcReply): DesktopBridgeError {
  return new DesktopBridgeError(typeof reply.message === 'string' && reply.message ? reply.message : 'L’application de bureau a refusé la demande.');
}

function toView(reply: DesktopIpcReply): DesktopSettingsView {
  if (!reply.ok) throw failure(reply);
  if (reply.type !== 'desktop:settings') throw new DesktopBridgeError('Réponse inattendue de l’application de bureau.');
  const settings = DesktopSettingsSchema.safeParse(reply.settings);
  if (!settings.success) throw new DesktopBridgeError('Réglages du bureau invalides.');
  return { available: true, settings: settings.data, logsDir: typeof reply.logsDir === 'string' ? reply.logsDir : null };
}

export function createIpcDesktopBridge(channel: IpcChannel, timeoutMs = 5000): DesktopBridge {
  const request = (message: DesktopIpcRequest) => requestOverIpc(channel, message, isDesktopIpcReply, timeoutMs, 'desktop');
  return {
    available: true,
    async getSettings() {
      return toView(await request({ type: 'desktop:settings:get', id: randomUUID() }));
    },
    async updateSettings(patch) {
      return toView(await request({ type: 'desktop:settings:set', id: randomUUID(), patch }));
    },
    async openLogs() {
      const reply = await request({ type: 'desktop:logs:open', id: randomUUID() });
      if (!reply.ok) throw failure(reply);
    },
    onSettingsChanged(listener) {
      channel.on('message', message => {
        if (message && typeof message === 'object' && (message as { type?: unknown }).type === DESKTOP_SETTINGS_CHANGED) listener();
      });
    },
  };
}

/** Reads and removes `EZRABOT_SECRET_BRIDGE` once, then gives the key store and the desktop bridge of the same channel. */
export function takeDesktopBridges(env: NodeJS.ProcessEnv, channel?: IpcChannel): { keyStore: ProviderKeyStore; desktop: DesktopBridge } {
  const bridged = env.EZRABOT_SECRET_BRIDGE === '1' && channel !== undefined;
  const keyStore = takeKeyStore(env, channel);
  return { keyStore, desktop: bridged ? createIpcDesktopBridge(channel) : createNoopDesktopBridge() };
}
