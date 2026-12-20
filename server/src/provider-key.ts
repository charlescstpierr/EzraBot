import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { DesktopIpcRequest } from './desktop-bridge.js';
import { PROVIDER_KEY_PATTERN, type ProviderKeySource } from './tools-protocol.js';

/** The named secrets of the desktop vault. A request without a slot names the Composio key. */
export const VAULT_SLOTS = ['composio', 'openai', 'anthropic', 'gemini', 'local', 'honcho', 'telegram', 'slack-app', 'slack-bot', 'brave', 'tavily', 'xai', 'compatible', 'decision'] as const;
export type VaultSlot = (typeof VAULT_SLOTS)[number];

const invalidKey = (slot: VaultSlot) => new RangeError(slot === 'composio' ? 'Clé Composio invalide.' : 'Clé API invalide.');

/** A token of the xAI sign-in: visible ASCII without the quote or backslash, so its JSON needs no escape. */
const OAUTH_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]{1,8000}$/;
/** The xAI sign-in kept in the `xai` slot, serialized whole. No other field is accepted. */
export const XaiOAuthSecretSchema = z.strictObject({
  accessToken: z.string().regex(OAUTH_TOKEN),
  refreshToken: z.string().regex(OAUTH_TOKEN),
  /** Milliseconds since the epoch. */
  expiresAt: z.number().int().positive(),
  clientId: z.string().regex(/^[A-Za-z0-9._-]{1,200}$/),
});
export type XaiOAuthSecret = z.infer<typeof XaiOAuthSecretSchema>;
export const MAX_OAUTH_SECRET_BYTES = 16 * 1024;

export function parseXaiOAuthSecret(value: string): XaiOAuthSecret | null {
  if (value.length > MAX_OAUTH_SECRET_BYTES || !/^[\x20-\x7e]+$/.test(value)) return null;
  try {
    const parsed = XaiOAuthSecretSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Each slot holds an API key; `xai` holds either an API key or the serialized xAI sign-in so switching modes is atomic. */
export const isValidSecret = (value: string, slot: VaultSlot): boolean =>
  slot === 'xai' ? parseXaiOAuthSecret(value.trim()) !== null || isValidProviderKey(value) : isValidProviderKey(value);

/**
 * Keeps provider keys (Composio and the AI providers) off disk in plaintext.
 * - Under the Electron desktop app with an encrypted OS keyring (`safeStorage`), the parent process
 *   holds the encrypted blob and talks to this server over the private parent-child IPC channel.
 * - Without an encrypted OS vault (CLI server or headless desktop), the key lives in this process's
 *   RAM for the current session only, so no read-only child sandbox can read it from the filesystem.
 */
export type ProviderKeyStore = {
  /** True only when an encrypted OS vault persists the key across restarts. */
  readonly persistent: boolean;
  /** Loads the persisted key of `slot` (Composio by default), or null when absent or session-only. */
  load(slot?: VaultSlot): Promise<string | null>;
  /** Saves the key and returns where it lives (`vault` or `session`). */
  save(key: string, slot?: VaultSlot): Promise<Exclude<ProviderKeySource, 'env'>>;
  /** Removes the persisted key, if any. */
  remove(slot?: VaultSlot): Promise<void>;
};

export type VaultIpcRequest =
  | { type: 'vault:load'; id: string; slot?: VaultSlot }
  | { type: 'vault:save'; id: string; key: string; slot?: VaultSlot }
  | { type: 'vault:remove'; id: string; slot?: VaultSlot };

export type VaultIpcReply =
  | { type: 'vault:loaded'; id: string; persistent: boolean; key: string | null }
  | { type: 'vault:ack'; id: string; ok: boolean; source?: 'vault' | 'session' };

/** The private parent-child Node IPC channel. Vault and desktop messages share it, each matched to its reply by `id`. */
export type IpcChannel = {
  send(message: VaultIpcRequest | DesktopIpcRequest): boolean;
  on(event: 'message', listener: (message: unknown) => void): void;
  off(event: 'message', listener: (message: unknown) => void): void;
};

export const isValidProviderKey = (value: string): boolean => PROVIDER_KEY_PATTERN.test(value.trim());

/** A salted scrypt of a kept key and the address it may reach, saved beside that address in a settings file. */
export const KEY_BINDING = /^[0-9a-f]{32}:[0-9a-f]{64}$/;

export function bindKey(apiKey: string, baseUrl: string): string {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(apiKey, `${salt}\0${baseUrl}`, 32).toString('hex')}`;
}

/** False when the settings file names another address than the one the key was saved for: the key never goes there. */
export function matchesKeyBinding(apiKey: string, baseUrl: string, binding: string | undefined): boolean {
  if (!binding || !KEY_BINDING.test(binding)) return false;
  const [salt, expected] = binding.split(':');
  if (!salt || !expected) return false;
  return timingSafeEqual(scryptSync(apiKey, `${salt}\0${baseUrl}`, 32), Buffer.from(expected, 'hex'));
}

/** Session-only key store: never writes any file to disk. */
export function createSessionKeyStore(): ProviderKeyStore {
  return {
    persistent: false,
    async load() { return null; },
    async save(key: string, slot: VaultSlot = 'composio') {
      if (!isValidSecret(key, slot)) throw invalidKey(slot);
      return 'session';
    },
    async remove() {},
  };
}

function isVaultReply(value: unknown): value is VaultIpcReply {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && (record.type === 'vault:loaded' || record.type === 'vault:ack');
}

/**
 * Sends one request over the shared channel and resolves with the first reply of the same `id` that `isReply` accepts.
 * Rejects with `<prefix>:timeout` or `<prefix>:closed`.
 */
export function requestOverIpc<Reply extends { id: string }>(
  channel: IpcChannel,
  message: VaultIpcRequest | DesktopIpcRequest,
  isReply: (value: unknown) => value is Reply,
  timeoutMs: number,
  prefix: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: unknown) => {
      if (!isReply(raw) || raw.id !== message.id) return;
      clearTimeout(timer);
      channel.off('message', onMessage);
      resolve(raw);
    };
    const timer = setTimeout(() => {
      channel.off('message', onMessage);
      reject(new Error(`${prefix}:timeout`));
    }, timeoutMs);
    channel.on('message', onMessage);
    if (!channel.send(message)) {
      clearTimeout(timer);
      channel.off('message', onMessage);
      reject(new Error(`${prefix}:closed`));
    }
  });
}

/** Talks to the Electron parent process over the private Node IPC channel (never inherited by Codex/Claude). */
export function createIpcKeyStore(channel: IpcChannel, timeoutMs = 5000): ProviderKeyStore {
  let persistent = false;
  const request = (message: VaultIpcRequest) => requestOverIpc(channel, message, isVaultReply, timeoutMs, 'vault');

  /** The Composio key travels without a slot, so an older desktop parent still understands it. */
  const named = (slot: VaultSlot) => (slot === 'composio' ? {} : { slot });

  return {
    get persistent() { return persistent; },
    async load(slot: VaultSlot = 'composio') {
      try {
        const reply = await request({ type: 'vault:load', id: randomUUID(), ...named(slot) });
        if (reply.type !== 'vault:loaded') return null;
        persistent = reply.persistent;
        if (typeof reply.key !== 'string') return null;
        const trimmed = reply.key.trim();
        return isValidSecret(trimmed, slot) ? trimmed : null;
      } catch {
        persistent = false;
        return null;
      }
    },
    async save(key: string, slot: VaultSlot = 'composio') {
      const value = key.trim();
      if (!isValidSecret(value, slot)) throw invalidKey(slot);
      const reply = await request({ type: 'vault:save', id: randomUUID(), key: value, ...named(slot) });
      if (reply.type !== 'vault:ack' || !reply.ok) throw new Error('vault:save_failed');
      const source = reply.source ?? 'vault';
      persistent = source === 'vault';
      return source;
    },
    async remove(slot: VaultSlot = 'composio') {
      const reply = await request({ type: 'vault:remove', id: randomUUID(), ...named(slot) });
      if (reply.type !== 'vault:ack' || !reply.ok) throw new Error('vault:remove_failed');
    },
  };
}

/** Picks the desktop IPC vault when the desktop app announced one, otherwise session RAM only. */
export function takeKeyStore(env: NodeJS.ProcessEnv, channel?: IpcChannel): ProviderKeyStore {
  const bridge = env.EZRABOT_SECRET_BRIDGE === '1';
  delete env.EZRABOT_SECRET_BRIDGE;
  if (bridge && channel) return createIpcKeyStore(channel);
  return createSessionKeyStore();
}
