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

export type SecretVault = {
  available(): boolean;
  read(): string | null;
  save(value: string): void;
  remove(): void;
};

const FILE = 'composio.key.enc';
const MAX_BYTES = 4096;
const KEY_PATTERN = /^[\x21-\x7e]{8,256}$/;

export class SecretVaultError extends Error {}

export const vaultPath = (rootDir: string): string => join(rootDir, FILE);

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
  const path = vaultPath(rootDir);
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

  function read(): string | null {
    if (!available()) return null;
    let found: Stats | null;
    try {
      found = statPath(path);
    } catch {
      return null;
    }
    if (!found?.isFile() || found.size === 0 || found.size > MAX_BYTES) return null;
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return null;
    }
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.size === 0 || opened.size > MAX_BYTES) return null;
      const cipher = readFileSync(fd);
      const plain = storage.decryptString(cipher).trim();
      return KEY_PATTERN.test(plain) ? plain : null;
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
  }

  function save(value: string): void {
    if (!available()) throw new SecretVaultError('Le trousseau chiffré du système n’est pas disponible.');
    const trimmed = value.trim();
    if (!KEY_PATTERN.test(trimmed)) throw new RangeError('Clé Composio invalide.');
    const found = statPath(path);
    if (found && !found.isFile()) throw new SecretVaultError('Le fichier de clé chiffré n’est pas un fichier ordinaire.');
    const cipher = storage.encryptString(trimmed);
    if (cipher.length === 0 || cipher.length > MAX_BYTES) throw new SecretVaultError('Le chiffrement de la clé a échoué.');
    const temp = join(rootDir, `.${FILE}.${randomBytes(8).toString('hex')}.tmp`);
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

  function remove(): void {
    const found = statPath(path);
    if (!found) return;
    if (!found.isFile()) throw new SecretVaultError('Le fichier de clé chiffré n’est pas un fichier ordinaire.');
    unlinkSync(path);
  }

  return { available, read, save, remove };
}
