import { z } from 'zod';
import { AccessKeyReplySchema, BrowserSessionSchema, DeviceSessionSchema, type AccessKeyReply } from './generated/mobile-protocol';
import { RemoteError, type Storage, type Transport } from './controller';
import type { Acquire, BrowserControlClient } from './browser-control';

export type CeremonyOptions = Extract<AccessKeyReply, { state: 'options' }>['options'];
export type Prepared = { ceremonyId: string; options: CeremonyOptions };

/** The passkey of this phone, as its browser offers it. The native app has none: `supported` answers false there. */
export type Passkeys = {
  supported(): Promise<boolean>;
  create(options: CeremonyOptions): Promise<unknown>;
  get(options: CeremonyOptions): Promise<unknown>;
};

export const ACCESS_KEY_FALLBACK = 'Ce navigateur ne propose pas de clé d’accès. Ouvrez Mino dans Safari ou Chrome, à son adresse HTTPS, avec Face ID, Touch ID ou le code du téléphone. Sinon, le PC peut donner à ce téléphone le droit de prendre la main.';

const SavedSchema = z.object({ session: z.union([DeviceSessionSchema, BrowserSessionSchema]) });
type Reply<S extends AccessKeyReply['state']> = Extract<AccessKeyReply, { state: S }>;

export function createAccessKeyClient(storage: Pick<Storage, 'readSecret'>, transport: Transport) {
  async function post<S extends AccessKeyReply['state']>(route: string, body: unknown, states: readonly S[]): Promise<Reply<S>> {
    const raw = await storage.readSecret();
    if (!raw) throw new RemoteError(401, 'device_unauthorized', 'Associe d’abord ce téléphone à ton ordinateur.');
    const value = AccessKeyReplySchema.parse(await transport(SavedSchema.parse(JSON.parse(raw)).session, `/m/access-key/${route}`, JSON.stringify(body)));
    if (!states.some(state => state === value.state)) throw new RemoteError(502, 'unexpected_reply', 'Le PC a donné une réponse inattendue.');
    return value as Reply<S>;
  }
  return {
    async status(onValidated?: () => void) {
      const reply = await post('status', {}, ['absent', 'pending', 'valid']);
      if (reply.state === 'valid') onValidated?.();
      return reply;
    },
    options: () => post('options', {}, ['options']),
    register: (ceremonyId: string, response: unknown) => post('register', { ceremonyId, response }, ['registered']),
  };
}
export type AccessKeyClient = ReturnType<typeof createAccessKeyClient>;

function passkeyFailed(error: unknown): never {
  if (error instanceof RemoteError) throw error;
  throw new RemoteError(0, 'access_key_cancelled', 'Confirmation annulée ou impossible sur ce téléphone. La main reste au Bot.');
}

/**
 * Opens the passkey prompt at once, inside the press that asked for it, as Safari requires. The answer then goes to the
 * PC, which verifies it and gives this phone the one session it was asked for.
 */
export function confirmedAcquire(client: BrowserControlClient, passkeys: Passkeys, prepared: Prepared): Acquire {
  const proof = passkeys.get(prepared.options).catch(passkeyFailed);
  return signal => proof.then(response => client.confirm(prepared.ceremonyId, response, signal));
}

/** Creates the passkey at once, inside the press, and sends it to the PC, where it waits for the owner. */
export function registerKey(client: AccessKeyClient, passkeys: Passkeys, prepared: Prepared): Promise<Reply<'registered'>> {
  return passkeys.create(prepared.options).catch(passkeyFailed).then(response => client.register(prepared.ceremonyId, response));
}
