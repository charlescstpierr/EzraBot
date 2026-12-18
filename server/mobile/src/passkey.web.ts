import {
  browserSupportsWebAuthn, platformAuthenticatorIsAvailable, startAuthentication, startRegistration,
} from '@simplewebauthn/browser';
import { z } from 'zod';
import type { Passkeys } from './access-key';

const registration = z.looseObject({
  challenge: z.string(),
  rp: z.looseObject({ id: z.string(), name: z.string() }),
  user: z.looseObject({ id: z.string(), name: z.string(), displayName: z.string() }),
  pubKeyCredParams: z.array(z.object({ type: z.literal('public-key'), alg: z.number() })).min(1),
  authenticatorSelection: z.looseObject({ authenticatorAttachment: z.literal('platform'), userVerification: z.literal('required') }),
});

const confirmation = z.looseObject({
  challenge: z.string(), rpId: z.string(), userVerification: z.literal('required'),
  allowCredentials: z.array(z.looseObject({ id: z.string(), type: z.literal('public-key') })).length(1),
});

/** Metro picks this file for the web client only, so the native bundles never carry the WebAuthn library. */
export const passkeys: Passkeys = {
  supported: async () => typeof location !== 'undefined' && location.protocol === 'https:' && browserSupportsWebAuthn() && await platformAuthenticatorIsAvailable(),
  create: async options => startRegistration({ optionsJSON: registration.parse(options) }),
  get: async options => startAuthentication({ optionsJSON: confirmation.parse(options) }),
};
