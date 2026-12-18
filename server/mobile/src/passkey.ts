import type { Passkeys } from './access-key';

/** The native app keeps the usual takeover: passkeys go through the phone's web client, in `passkey.web.ts`. */
export const passkeys: Passkeys = {
  supported: async () => false,
  create: () => Promise.reject(new Error('passkey_unsupported')),
  get: () => Promise.reject(new Error('passkey_unsupported')),
};
