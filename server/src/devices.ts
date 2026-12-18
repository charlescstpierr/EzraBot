import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { DeviceError } from './device-error.js';
import { PairClaimSchema, type PairGrant, type PairStatus } from './mobile-protocol.js';

const rowSchema = z.object({ id: z.string(), space: z.string(), name: z.string(), token_hash: z.string(), pairing_id: z.string(), state: z.enum(['pending', 'active', 'revoked']), code: z.string(), created: z.number(), expires: z.number(), browser_control: z.number() });
const grantSchema = z.object({ id: z.string(), space: z.string(), secret_hash: z.string(), expires: z.number() });
const keySchema = z.object({
  device_id: z.string(), space: z.string(), state: z.enum(['pending', 'valid']), credential_id: z.string(), public_key: z.instanceof(Uint8Array),
  counter: z.number(), origin: z.string(), reference: z.string(), created: z.number(), expires: z.number(),
});
type KeyRow = z.infer<typeof keySchema>;
type Row = z.infer<typeof rowSchema>;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** How long a new access key waits for the owner's validation. */
export const ACCESS_KEY_PENDING_MS = 10 * 60_000;
const ACCESS_KEYS_TABLE = `CREATE TABLE IF NOT EXISTS access_keys(device_id TEXT PRIMARY KEY, space TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','valid')), credential_id TEXT UNIQUE NOT NULL, public_key BLOB NOT NULL, counter INTEGER NOT NULL,
  origin TEXT NOT NULL, reference TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL)`;
const KEY_EXISTS = 'Ce téléphone a déjà une clé d’accès, validée ou en attente. Retirez-la depuis la page Téléphones du PC avant d’en créer une autre.';
export type AccessKeyView = { state: 'pending' | 'valid' | 'expired'; reference: string; expiresAt: string };
const keyView = (key: KeyRow, at: number): AccessKeyView => ({
  state: key.state === 'pending' && key.expires <= at ? 'expired' : key.state, reference: key.reference, expiresAt: new Date(key.expires).toISOString(),
});
const REFERENCE_LETTERS = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
/** Eight letters in two groups, about 39 bits: no secret, only a way to tell one request from another. */
function newReference(): string {
  const letters = Array.from({ length: 8 }, () => REFERENCE_LETTERS[randomInt(0, REFERENCE_LETTERS.length)]).join('');
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}
/** A reference as a person types it: case, spaces and dashes do not count. */
export const normalizeReference = (text: string) => {
  const letters = text.toUpperCase().replace(/[\s-]/g, '');
  return /^[A-Z0-9]{8}$/.test(letters) ? `${letters.slice(0, 4)}-${letters.slice(4)}` : '';
};

export type PendingAccessKey = { deviceId: string; deviceName: string; reference: string; origin: string; createdAt: string; expiresAt: string };

/** The access keys that wait for validation, for an active device of their own space. */
export function pendingAccessKeys(db: DatabaseSync, at: number): PendingAccessKey[] {
  const rows = db.prepare(`SELECT k.device_id AS deviceId, d.name AS deviceName, k.reference, k.origin, k.created, k.expires
    FROM access_keys k JOIN devices d ON d.id=k.device_id
    WHERE k.state='pending' AND k.expires>? AND d.space=k.space AND d.state='active' AND d.expires>? ORDER BY k.created`).all(at, at);
  const shape = z.object({ deviceId: z.string(), deviceName: z.string(), reference: z.string(), origin: z.string(), created: z.number(), expires: z.number() });
  return rows.map(value => {
    const { created, expires, ...row } = shape.parse(value);
    return { ...row, createdAt: new Date(created).toISOString(), expiresAt: new Date(expires).toISOString() };
  });
}

/**
 * Validates one waiting access key in a single statement: the reference the owner compared, a request still in time and a
 * device still active in the key's space. True only when that key changed.
 */
export function validatePendingAccessKey(db: DatabaseSync, deviceId: string, reference: string, at: number): boolean {
  const wanted = normalizeReference(reference);
  if (!wanted) return false;
  const update = db.prepare(`UPDATE access_keys SET state='valid' WHERE device_id=? AND state='pending' AND reference=? AND expires>?
    AND EXISTS (SELECT 1 FROM devices d WHERE d.id=access_keys.device_id AND d.space=access_keys.space AND d.state='active' AND d.expires>?)`);
  return Number(update.run(deviceId, wanted, at, at).changes) === 1;
}

export type Devices = ReturnType<typeof openDevices>;

export function openDevices(options: { path: string; spaceId: string; publicUrl: string; now?: () => number }) {
  const db = new DatabaseSync(options.path);
  chmodSync(options.path, 0o600);
  db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY, space TEXT NOT NULL, secret_hash TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, space TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, pairing_id TEXT UNIQUE NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','active','revoked')), code TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);`);
  if (!db.prepare('PRAGMA table_info(devices)').all().some(column => z.object({ name: z.string() }).parse(column).name === 'browser_control')) {
    db.exec('ALTER TABLE devices ADD COLUMN browser_control INTEGER NOT NULL DEFAULT 0');
  }
  db.exec(ACCESS_KEYS_TABLE);
  const now = options.now ?? Date.now;
  const changes = new Set<() => void>();
  const changed = () => { for (const listener of changes) listener(); };
  function tx<T>(action: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try { const value = action(); db.exec('COMMIT'); return value; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function row(id: string): Row | null {
    const value = db.prepare('SELECT * FROM devices WHERE id=?').get(id);
    return value ? rowSchema.parse(value) : null;
  }
  function active(device: Row | null): device is Row {
    return device !== null && device.space === options.spaceId && device.state === 'active' && device.expires > now();
  }
  function keyRow(deviceId: string) {
    const value = db.prepare('SELECT * FROM access_keys WHERE device_id=? AND space=?').get(deviceId, options.spaceId);
    return value ? keySchema.parse(value) : null;
  }
  function status(device: Row): PairStatus {
    return { state: device.state === 'revoked' ? 'revoked' : device.expires <= now() ? 'expired' : device.state, deviceId: device.id, spaceId: device.space, confirmCode: device.code };
  }
  function authenticate(token: string, space: string, pending = false): Row {
    if (!/^[a-f0-9]{64}$/.test(token)) throw new DeviceError(401, 'device_unauthorized', 'Appareil non autorisé. Associez-le depuis votre ordinateur.');
    const raw = db.prepare('SELECT * FROM devices WHERE token_hash=?').get(sha(token));
    const device = raw ? rowSchema.parse(raw) : null;
    if (!device || device.state === 'revoked' || device.expires <= now()) throw new DeviceError(401, 'device_unauthorized', 'L’accès de cet appareil a expiré ou a été retiré.');
    if (device.space !== options.spaceId || space !== options.spaceId) throw new DeviceError(409, 'space_mismatch', 'Cet accès appartient à un autre espace. Associez de nouveau cet appareil.');
    if (device.state !== 'active' && !pending) throw new DeviceError(403, 'pairing_pending', 'Confirmez cet appareil sur votre ordinateur.');
    return device;
  }
  return {
    publicUrl: options.publicUrl,
    spaceId: options.spaceId,
    createGrant(): PairGrant {
      const count = db.prepare("SELECT COUNT(*) AS n FROM devices WHERE space=? AND state<>'revoked' AND expires>?").get(options.spaceId, now());
      if (z.object({ n: z.number() }).parse(count).n >= 16) throw new DeviceError(409, 'device_limit', 'Retirez un ancien appareil avant d’en associer un autre.');
      const secret = randomBytes(32).toString('hex');
      const pairingId = randomUUID();
      const expires = now() + 5 * 60_000;
      tx(() => {
        db.prepare('DELETE FROM grants WHERE expires<=?').run(now());
        db.prepare("DELETE FROM grants WHERE space=? AND id NOT IN (SELECT id FROM grants WHERE space=? ORDER BY expires DESC LIMIT 2) AND id NOT IN (SELECT pairing_id FROM devices WHERE space=? AND state='pending' AND expires>?)").run(options.spaceId, options.spaceId, options.spaceId, now());
        db.prepare('INSERT INTO grants VALUES(?,?,?,?)').run(pairingId, options.spaceId, sha(secret), expires);
      });
      changed();
      return { version: 1, url: options.publicUrl, spaceId: options.spaceId, pairingId, secret, expiresAt: new Date(expires).toISOString() };
    },
    createBrowserGrant(): PairGrant {
      const count = z.object({ n: z.number() }).parse(db.prepare("SELECT COUNT(*) AS n FROM devices WHERE space=? AND state<>'revoked' AND expires>?").get(options.spaceId, now())).n;
      if (count >= 16) throw new DeviceError(409, 'device_limit', 'Retirez un ancien appareil avant d’en associer un autre.');
      const secret = randomBytes(32).toString('hex');
      const pairingId = randomUUID();
      const expires = now() + 5 * 60_000;
      tx(() => {
        db.prepare('DELETE FROM grants WHERE expires<=?').run(now());
        db.prepare('INSERT INTO grants VALUES(?,?,?,?)').run(pairingId, options.spaceId, sha(secret), expires);
      });
      return { version: 1, url: options.publicUrl, spaceId: options.spaceId, pairingId, secret, expiresAt: new Date(expires).toISOString() };
    },
    claim(input: unknown): PairStatus {
      const command = PairClaimSchema.safeParse(input);
      if (!command.success) throw new DeviceError(422, 'invalid_pairing', 'Association incomplète. Scannez le code affiché sur votre ordinateur.');
      const c = command.data;
      const result = tx(() => {
        const prior = db.prepare('SELECT * FROM devices WHERE pairing_id=?').get(c.pairingId);
        if (prior) {
          const device = rowSchema.parse(prior);
          if (device.id !== c.deviceId || device.token_hash !== sha(c.deviceToken) || device.name !== c.deviceName || device.space !== options.spaceId) throw new DeviceError(409, 'pairing_claimed', 'Ce code est déjà utilisé par un autre appareil.');
          return status(device);
        }
        const value = db.prepare('SELECT * FROM grants WHERE id=?').get(c.pairingId);
        const grant = value ? grantSchema.parse(value) : null;
        if (!grant || grant.space !== options.spaceId || grant.expires <= now() || !timingSafeEqual(Buffer.from(grant.secret_hash), Buffer.from(sha(c.secret)))) throw new DeviceError(403, 'pairing_expired', 'Ce code n’est plus valable. Créez une nouvelle association sur votre ordinateur.');
        const count = z.object({ n: z.number() }).parse(db.prepare("SELECT COUNT(*) AS n FROM devices WHERE space=? AND state<>'revoked' AND expires>?").get(options.spaceId, now())).n;
        if (count >= 16) throw new DeviceError(409, 'device_limit', 'Retirez un ancien appareil.');
        if (row(c.deviceId) || db.prepare('SELECT id FROM devices WHERE token_hash=?').get(sha(c.deviceToken))) throw new DeviceError(409, 'device_conflict', 'Cet identifiant d’appareil est déjà utilisé. Recommencez l’association.');
        db.prepare('INSERT INTO devices(id,space,name,token_hash,pairing_id,state,code,created,expires) VALUES(?,?,?,?,?,?,?,?,?)').run(c.deviceId, options.spaceId, c.deviceName, sha(c.deviceToken), c.pairingId, 'pending', String(randomInt(0, 1_000_000)).padStart(6, '0'), now(), grant.expires);
        const device = row(c.deviceId);
        if (!device) throw new Error('Device claim not recorded');
        return status(device);
      });
      changed();
      return result;
    },
    approve(pairingId: string, deviceId: string, confirmCode: string): void {
      tx(() => {
        const device = row(deviceId);
        if (!device || device.space !== options.spaceId || device.pairing_id !== pairingId || device.code !== confirmCode || device.state === 'revoked' || device.expires <= now()) throw new DeviceError(409, 'pairing_stale', 'Cette association n’est plus valable.');
        if (device.state === 'active') return;
        const grant = db.prepare('SELECT expires FROM grants WHERE id=?').get(pairingId);
        if (!grant || z.object({ expires: z.number() }).parse(grant).expires <= now()) throw new DeviceError(409, 'pairing_expired', 'Le code a expiré.');
        db.prepare("UPDATE devices SET state='active', expires=? WHERE id=?").run(now() + 30 * 24 * 60 * 60_000, deviceId);
        db.prepare('DELETE FROM grants WHERE id=?').run(pairingId);
      });
      changed();
    },
    revoke(deviceId: string): void {
      tx(() => {
        db.prepare("UPDATE devices SET state='revoked', browser_control=0 WHERE id=? AND space=?").run(deviceId, options.spaceId);
        db.prepare('DELETE FROM access_keys WHERE device_id=? AND space=?').run(deviceId, options.spaceId);
      });
      changed();
    },
    /** The access key of an active device, as its phone and the PC show it. `expired`: a request nobody validated in time. */
    accessKey(deviceId: string): AccessKeyView | null {
      const key = keyRow(deviceId);
      return key && active(row(deviceId)) ? keyView(key, now()) : null;
    },
    /**
     * Records a new key of an active device as waiting for validation. A device keeps one key: a key in use or still
     * waiting is never replaced here; the PC removes it first. Only a request nobody validated in time gives way.
     */
    addPendingKey(key: { deviceId: string; credentialId: string; publicKey: Uint8Array; counter: number; origin: string }) {
      const reference = newReference();
      const expires = now() + ACCESS_KEY_PENDING_MS;
      tx(() => {
        if (!active(row(key.deviceId))) throw new DeviceError(401, 'device_unauthorized', 'L’accès de cet appareil a expiré ou a été retiré.');
        const prior = keyRow(key.deviceId);
        if (prior && (prior.state === 'valid' || prior.expires > now())) throw new DeviceError(409, 'access_key_exists', KEY_EXISTS);
        db.prepare('DELETE FROM access_keys WHERE device_id=?').run(key.deviceId);
        if (db.prepare('SELECT 1 FROM access_keys WHERE credential_id=?').get(key.credentialId)) throw new DeviceError(409, 'access_key_exists', KEY_EXISTS);
        db.prepare('INSERT INTO access_keys VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(key.deviceId, options.spaceId, 'pending', key.credentialId, key.publicKey, key.counter, key.origin, reference, now(), expires);
      });
      changed();
      return { reference, expiresAt: new Date(expires).toISOString() };
    },
    /** Validates the waiting key of this device when `reference` is the one it shows. */
    validateAccessKey(deviceId: string, reference: string): void {
      const key = keyRow(deviceId);
      if (key?.state === 'valid') throw new DeviceError(409, 'access_key_stale', 'Cette clé d’accès est déjà validée.');
      if (!key || !validatePendingAccessKey(db, deviceId, reference, now())) {
        throw new DeviceError(409, 'access_key_stale', 'Cette demande de clé d’accès n’est plus valable ou sa référence diffère.');
      }
      changed();
    },
    removeAccessKey(deviceId: string): void {
      db.prepare('DELETE FROM access_keys WHERE device_id=? AND space=?').run(deviceId, options.spaceId);
      changed();
    },
    /** The validated key of an active device of this space, for this server's origin. */
    validKey(deviceId: string, origin: string): { credentialId: string; publicKey: Uint8Array; counter: number } | null {
      const key = keyRow(deviceId);
      if (!key || key.state !== 'valid' || key.origin !== origin || !active(row(deviceId))) return null;
      return { credentialId: key.credential_id, publicKey: key.public_key, counter: key.counter };
    },
    /** Records the counter of one confirmation. False when the key changed, or another confirmation came first. */
    recordKeyUse(deviceId: string, credentialId: string, previous: number, next: number): boolean {
      return Number(db.prepare("UPDATE access_keys SET counter=? WHERE device_id=? AND space=? AND credential_id=? AND state='valid' AND counter=?")
        .run(next, deviceId, options.spaceId, credentialId, previous).changes) === 1;
    },
    setBrowserControl(deviceId: string, allowed: boolean): void {
      if (allowed) {
        const device = row(deviceId);
        if (!device || device.space !== options.spaceId || device.state !== 'active' || device.expires <= now()) {
          throw new DeviceError(409, 'device_inactive', 'Seul un appareil associé et actif peut recevoir ce droit.');
        }
      }
      db.prepare('UPDATE devices SET browser_control=? WHERE id=? AND space=?').run(allowed ? 1 : 0, deviceId, options.spaceId);
      changed();
    },
    isActive(deviceId: string): boolean {
      return active(row(deviceId));
    },
    mayControlBrowser(deviceId: string): boolean {
      const device = row(deviceId);
      return active(device) && device.browser_control === 1;
    },
    authenticate,
    pairStatus(token: string, space: string): PairStatus { return status(authenticate(token, space, true)); },
    list() {
      return db.prepare('SELECT * FROM devices WHERE space=? ORDER BY created DESC').all(options.spaceId).map(value => {
        const device = rowSchema.parse(value);
        const key = status(device).state === 'active' ? keyRow(device.id) : null;
        return { id: device.id, name: device.name, pairingId: device.pairing_id, confirmCode: device.code, state: status(device).state, browserControl: status(device).state === 'active' && device.browser_control === 1, accessKey: key && keyView(key, now()), createdAt: new Date(device.created).toISOString(), expiresAt: new Date(device.expires).toISOString() };
      });
    },
    onChange(listener: () => void) { changes.add(listener); return () => { changes.delete(listener); }; },
    close() { changes.clear(); db.close(); },
  };
}
