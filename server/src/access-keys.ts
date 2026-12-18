import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import { DeviceError } from './device-error.js';
import type { AccessKeyView, Devices } from './devices.js';
import { AccessKeyRegisterSchema, PhoneBrowserConfirmSchema, type AccessKeyReply } from './mobile-protocol.js';

/** How long the phone has to answer one challenge. */
export const CEREMONY_MS = 60_000;
const MAX_CEREMONIES = 64;

/** The one takeover a confirmation leads to. */
export type KeyBinding = { botId: string; threadId: string; sessionId: string; instance: string };

type Purpose = { kind: 'register' } | { kind: 'confirm'; credentialId: string; binding: KeyBinding };
type Ceremony = { id: string; deviceId: string; space: string; origin: string; challenge: string; expiresAt: number } & Purpose;
type RelyingParty = { origin: string; rpID: string };

/** Loaded on the first ceremony: a server without phones never reads the WebAuthn library. */
const webauthn = () => import('@simplewebauthn/server');

/** A DNS name of letters, digits and dashes, as a WebAuthn relying party needs it. An IP address has no passkey. */
function dnsName(hostname: string): boolean {
  return !isIP(hostname.replace(/^\[|\]$/g, '')) && hostname.length <= 253
    && hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

const ClientDataSchema = z.object({
  type: z.string(), challenge: z.string(), origin: z.string(), crossOrigin: z.boolean().optional(), topOrigin: z.unknown().optional(),
});

const NOT_RECOGNIZED = 'La clé d’accès n’a pas été reconnue. Rien n’a changé.';
const STALE = 'Cette demande de clé d’accès n’est plus valable. Recommencez depuis le téléphone.';
const EXISTS = 'Ce téléphone a déjà une clé d’accès, validée ou en attente. Retirez-la depuis la page Téléphones du PC avant d’en créer une autre.';
const KEY_CHANGED = 'La clé d’accès de ce téléphone a changé.';
const NO_DNS_NAME = 'Les clés d’accès demandent une adresse HTTPS avec un nom de domaine. Ce PC utilise une adresse IP.';
const refused = (message = NOT_RECOGNIZED) => new DeviceError(403, 'access_key_refused', message);
const stale = () => new DeviceError(409, 'access_key_stale', STALE);

/**
 * Checks what the phone's browser says it signed, before any verification: the page of this server, in no frame of
 * another site. The library checks the signature, the challenge, the origin and the relying party again.
 */
function sameOriginPage(clientDataJSON: string, type: 'webauthn.create' | 'webauthn.get', origin: string): void {
  let data: z.infer<typeof ClientDataSchema>;
  try {
    data = ClientDataSchema.parse(JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8')));
  } catch {
    throw refused();
  }
  if (data.type !== type || data.origin !== origin || data.crossOrigin === true || data.topOrigin !== undefined) {
    throw refused('Cette clé d’accès répond depuis une autre page. Ouvrez Mino à son adresse.');
  }
}

/**
 * The challenges in memory: one per device, at most `MAX_CEREMONIES`, each for one minute. `take` removes a challenge
 * before it is checked, so a second answer, or one past its minute, finds nothing.
 */
class Ceremonies {
  private readonly items = new Map<string, Ceremony>();

  constructor(private readonly devices: Devices, private readonly now: () => number) {}

  /** Drops the challenges of a device that lost its access or changed its key. */
  sweep() {
    for (const item of this.items.values()) {
      const keyChanged = item.kind === 'confirm' && this.devices.validKey(item.deviceId, item.origin)?.credentialId !== item.credentialId;
      if (item.expiresAt <= this.now() || !this.devices.isActive(item.deviceId) || keyChanged) this.items.delete(item.id);
    }
  }

  put(deviceId: string, origin: string, challenge: string, purpose: Purpose): string {
    this.sweep();
    for (const other of this.items.values()) if (other.deviceId === deviceId) this.items.delete(other.id);
    if (this.items.size >= MAX_CEREMONIES) throw new DeviceError(429, 'rate_limit', 'Trop de demandes de clé d’accès en cours. Réessayez dans une minute.');
    const id = randomBytes(32).toString('hex');
    this.items.set(id, { id, deviceId, space: this.devices.spaceId, origin, challenge, expiresAt: this.now() + CEREMONY_MS, ...purpose });
    return id;
  }

  take(id: string, kind: Ceremony['kind'], deviceId: string, origin: string): Ceremony {
    const item = this.items.get(id);
    this.items.delete(id);
    if (!item || item.kind !== kind || item.deviceId !== deviceId || item.space !== this.devices.spaceId || item.origin !== origin) throw stale();
    if (item.expiresAt <= this.now()) throw new DeviceError(409, 'access_key_late', 'La confirmation est arrivée après la limite d’une minute. Recommencez.');
    return item;
  }

  clear() {
    this.items.clear();
  }
}

/** Verifies a new passkey made with user verification on this phone. */
async function verifyNewKey(rp: RelyingParty, ceremony: Ceremony, input: z.infer<typeof AccessKeyRegisterSchema>) {
  const { response } = input;
  if (response.authenticatorAttachment === 'cross-platform') throw refused('Créez la clé d’accès sur ce téléphone, pas sur un autre appareil.');
  sameOriginPage(response.response.clientDataJSON, 'webauthn.create', rp.origin);
  let verified;
  try {
    verified = await (await webauthn()).verifyRegistrationResponse({
      response, expectedChallenge: ceremony.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: true,
    });
  } catch {
    throw refused();
  }
  if (!verified.verified || !verified.registrationInfo.userVerified) throw refused();
  return verified.registrationInfo.credential;
}

type StoredKey = { credentialId: string; publicKey: Uint8Array; counter: number };

/** Verifies one signature by `key`, with user verification, and returns its new counter. */
async function verifySignature(rp: RelyingParty, ceremony: Ceremony, key: StoredKey, input: z.infer<typeof PhoneBrowserConfirmSchema>) {
  const { response } = input;
  if (response.id !== key.credentialId) throw refused('Cette clé d’accès n’est pas celle que le PC a validée pour ce téléphone.');
  sameOriginPage(response.response.clientDataJSON, 'webauthn.get', rp.origin);
  let verified;
  try {
    verified = await (await webauthn()).verifyAuthenticationResponse({
      response, expectedChallenge: ceremony.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: true,
      credential: { id: key.credentialId, publicKey: new Uint8Array(key.publicKey), counter: key.counter },
    });
  } catch {
    throw refused();
  }
  if (!verified.verified || !verified.authenticationInfo.userVerified) throw refused();
  return verified.authenticationInfo.newCounter;
}

/** The key as its phone sees it: a request nobody validated in time is gone. */
function statusOf(key: AccessKeyView | null): AccessKeyReply {
  if (!key || key.state === 'expired') return { ok: true, state: 'absent' };
  if (key.state === 'valid') return { ok: true, state: 'valid', reference: key.reference };
  return { ok: true, state: 'pending', reference: key.reference, expiresAt: key.expiresAt };
}

/**
 * The WebAuthn ceremonies of the paired phones. Each challenge is bound to its device, its space and this server's
 * HTTPS origin; a confirmation is also bound to the key and to one browser session of one thread.
 */
export function createAccessKeys(options: { devices: Devices; publicUrl: string; now?: () => number }) {
  const { devices } = options;
  const url = new URL(options.publicUrl);
  const rp: RelyingParty | null = url.protocol === 'https:' && dnsName(url.hostname) ? { origin: url.origin, rpID: url.hostname } : null;
  const ceremonies = new Ceremonies(devices, options.now ?? Date.now);
  const unwatch = devices.onChange(() => ceremonies.sweep());
  function relyingParty(): RelyingParty {
    if (!rp) throw new DeviceError(503, 'access_key_unavailable', NO_DNS_NAME);
    return rp;
  }

  return {
    /** The origin a key belongs to, or null when this server's address can carry no passkey. */
    origin: rp?.origin ?? null,
    status: (deviceId: string) => statusOf(devices.accessKey(deviceId)),
    async registrationOptions(device: { id: string; name: string }): Promise<AccessKeyReply> {
      const { origin, rpID } = relyingParty();
      const key = devices.accessKey(device.id);
      if (key && key.state !== 'expired') throw new DeviceError(409, 'access_key_exists', EXISTS);
      const optionsJSON = await (await webauthn()).generateRegistrationOptions({
        rpName: 'Mino', rpID, userName: device.name, userID: randomBytes(16), challenge: randomBytes(32), timeout: CEREMONY_MS,
        attestationType: 'none', preferredAuthenticatorType: 'localDevice',
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'discouraged', userVerification: 'required' },
      });
      const ceremonyId = ceremonies.put(device.id, origin, optionsJSON.challenge, { kind: 'register' });
      return { ok: true, state: 'options', ceremonyId, options: { ...optionsJSON } };
    },
    /** Records a verified new passkey as waiting for the owner. */
    async register(deviceId: string, input: unknown, assertAuthorized: () => void): Promise<AccessKeyReply> {
      const parsed = AccessKeyRegisterSchema.safeParse(input);
      if (!parsed.success) throw new DeviceError(422, 'bad_input', 'Réponse de clé d’accès incomplète.');
      const party = relyingParty();
      const ceremony = ceremonies.take(parsed.data.ceremonyId, 'register', deviceId, party.origin);
      const credential = await verifyNewKey(party, ceremony, parsed.data);
      assertAuthorized();
      const { id: credentialId, publicKey, counter } = credential;
      return { ok: true, state: 'pending', ...devices.addPendingKey({ deviceId, credentialId, publicKey, counter, origin: party.origin }) };
    },
    /** A challenge for one takeover of `binding`, signed by the validated key of this phone. */
    async confirmOptions(deviceId: string, binding: KeyBinding) {
      const { origin, rpID } = relyingParty();
      const key = devices.validKey(deviceId, origin);
      if (!key) throw new DeviceError(403, 'access_key_required', 'Ce téléphone n’a pas de clé d’accès validée.');
      const optionsJSON = await (await webauthn()).generateAuthenticationOptions({
        rpID, challenge: randomBytes(32), timeout: CEREMONY_MS, userVerification: 'required',
        allowCredentials: [{ id: key.credentialId, transports: ['internal'] }],
      });
      if (devices.validKey(deviceId, origin)?.credentialId !== key.credentialId) throw refused(KEY_CHANGED);
      const ceremonyId = ceremonies.put(deviceId, origin, optionsJSON.challenge, { kind: 'confirm', credentialId: key.credentialId, binding });
      return { ceremonyId, options: { ...optionsJSON } };
    },
    /**
     * Verifies one confirmation: the challenge it answers, a signature by the validated key with user verification, and a
     * counter that moves once. Returns the session it was asked for, never a token.
     */
    async confirm(deviceId: string, input: unknown, assertAuthorized: () => void): Promise<{ credentialId: string; binding: KeyBinding }> {
      const parsed = PhoneBrowserConfirmSchema.safeParse(input);
      if (!parsed.success) throw new DeviceError(422, 'bad_input', 'Confirmation incomplète.');
      const party = relyingParty();
      const ceremony = ceremonies.take(parsed.data.ceremonyId, 'confirm', deviceId, party.origin);
      if (ceremony.kind !== 'confirm') throw stale();
      const key = devices.validKey(deviceId, party.origin);
      if (!key || key.credentialId !== ceremony.credentialId) throw refused(KEY_CHANGED);
      const counter = await verifySignature(party, ceremony, key, parsed.data);
      assertAuthorized();
      if (!devices.recordKeyUse(deviceId, key.credentialId, key.counter, counter)) {
        throw new DeviceError(409, 'access_key_stale', 'La clé d’accès a changé ou une autre confirmation est passée avant celle-ci.');
      }
      return { credentialId: key.credentialId, binding: ceremony.binding };
    },
    close() {
      unwatch();
      ceremonies.clear();
    },
  };
}
export type AccessKeys = ReturnType<typeof createAccessKeys>;
