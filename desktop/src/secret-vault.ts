import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Encrypted secret storage for the desktop app, backed by Electron's OS keyring (`safeStorage`).
 * Never writes plaintext to disk: when OS encryption is unavailable, `available()` is false and
 * callers keep keys in server RAM for the current session only.
 */
export type SafeStoragePort = {
  isEncryptionAvailable(): boolean;
  /** On Linux, `basic_text` uses a fixed key (`peanuts`) rather than the OS keyring and must be refused. */
  getSelectedStorageBackend?: () => string;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
};

/** The named secrets the vault may hold, one `<slot>.key.enc` file each. Any other name is refused: a slot never becomes a path chosen by the server. */
export const VAULT_SLOTS = ['composio', 'openai', 'anthropic', 'gemini', 'local', 'honcho', 'telegram', 'slack-app', 'slack-bot', 'brave', 'tavily', 'xai', 'compatible', 'decision'] as const;
export type VaultSlot = (typeof VAULT_SLOTS)[number];
export const DEFAULT_SLOT: VaultSlot = 'composio';

export const isVaultSlot = (value: unknown): value is VaultSlot => VAULT_SLOTS.some(slot => slot === value);

export type SecretVault = {
  available(): boolean;
  read(slot?: VaultSlot): string | null;
  save(value: string, slot?: VaultSlot): void;
  remove(slot?: VaultSlot): void;
};

const MAX_BYTES = 4096;
const KEY_PATTERN = /^[\x21-\x7e]{8,256}$/;
/** The xAI sign-in: a JSON object of exactly these four fields, at most 16 KiB. Its ciphertext may reach 32 KiB. */
const MAX_OAUTH_BYTES = 16 * 1024;
const OAUTH_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]{1,8000}$/;
const OAUTH_FIELDS = ['accessToken', 'clientId', 'expiresAt', 'refreshToken'];

function isOAuthSecret(plain: string): boolean {
  if (plain.length > MAX_OAUTH_BYTES || !/^[\x20-\x7e]+$/.test(plain)) return false;
  let value: unknown;
  try {
    value = JSON.parse(plain);
  } catch {
    return false;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join() !== OAUTH_FIELDS.join()) return false;
  return typeof record.accessToken === 'string' && OAUTH_TOKEN.test(record.accessToken)
    && typeof record.refreshToken === 'string' && OAUTH_TOKEN.test(record.refreshToken)
    && typeof record.clientId === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(record.clientId)
    && Number.isSafeInteger(record.expiresAt) && (record.expiresAt as number) > 0;
}

/** Each slot holds an API key; `xai` holds either an API key or the serialized xAI sign-in so switching modes is one atomic rename. */
const validSecret = (plain: string, slot: VaultSlot): boolean => (slot === 'xai' ? isOAuthSecret(plain) || KEY_PATTERN.test(plain) : KEY_PATTERN.test(plain));
const maxCipherBytes = (slot: VaultSlot): number => (slot === 'xai' ? 2 * MAX_OAUTH_BYTES : MAX_BYTES);

export class SecretVaultError extends Error {}

function fileOf(slot: unknown): string {
  if (!isVaultSlot(slot)) throw new SecretVaultError('Emplacement de clé inconnu.');
  return `${slot}.key.enc`;
}

export const vaultPath = (rootDir: string, slot: VaultSlot = DEFAULT_SLOT): string => join(rootDir, fileOf(slot));

function statPath(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

export function createSecretVault(
  rootDir: string,
  storage: SafeStoragePort,
  ops: { fchmod?: (fd: number, mode: number) => void } = {},
): SecretVault {
  const fchmod = ops.fchmod ?? fchmodSync;

  function available(): boolean {
    try {
      if (!storage.isEncryptionAvailable()) return false;
      const backend = storage.getSelectedStorageBackend?.();
      if (backend === 'basic_text' || backend === 'unknown') return false;
      return true;
    } catch {
      return false;
    }
  }

  function read(slot: VaultSlot = DEFAULT_SLOT): string | null {
    if (!isVaultSlot(slot)) return null;
    const path = vaultPath(rootDir, slot);
    let found: Stats | null;
    try {
      found = statPath(path);
    } catch {
      return null;
    }
    if (!found?.isFile() || found.size === 0 || found.size > maxCipherBytes(slot)) return null;
    if (!available()) return null;
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return null;
    }
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.size === 0 || opened.size > maxCipherBytes(slot)) return null;
      const cipher = readFileSync(fd);
      const plain = storage.decryptString(cipher).trim();
      return validSecret(plain, slot) ? plain : null;
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
  }

  function save(value: string, slot: VaultSlot = DEFAULT_SLOT): void {
    const file = fileOf(slot);
    const path = join(rootDir, file);
    if (!available()) throw new SecretVaultError('Le trousseau chiffré du système n’est pas disponible.');
    const trimmed = value.trim();
    if (!validSecret(trimmed, slot)) throw new RangeError(slot === 'composio' ? 'Clé Composio invalide.' : 'Clé API invalide.');
    const found = statPath(path);
    if (found && !found.isFile()) throw new SecretVaultError('Le fichier de clé chiffré n’est pas un fichier ordinaire.');
    const cipher = storage.encryptString(trimmed);
    if (cipher.length === 0 || cipher.length > maxCipherBytes(slot)) throw new SecretVaultError('Le chiffrement de la clé a échoué.');
    const temp = join(rootDir, `.${file}.${randomBytes(8).toString('hex')}.tmp`);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try {
        // Apply 0600 on the temp descriptor BEFORE fsync and rename: a permission failure never touches the target.
        fchmod(fd, 0o600);
        writeSync(fd, cipher);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, path);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {}
      throw error;
    }
  }

  function remove(slot: VaultSlot = DEFAULT_SLOT): void {
    const path = join(rootDir, fileOf(slot));
    const found = statPath(path);
    if (!found) return;
    if (!found.isFile()) throw new SecretVaultError('Le fichier de clé chiffré n’est pas un fichier ordinaire.');
    unlinkSync(path);
  }

  return { available, read, save, remove };
}
