import {
  browserSupportsWebAuthn, platformAuthenticatorIsAvailable, startAuthentication, startRegistration,
  type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import type { Passkeys } from './access-key';

/** Metro picks this file for the web client only, so the native bundles never carry the WebAuthn library. */
export const passkeys: Passkeys = {
  supported: async () => typeof location !== 'undefined' && location.protocol === 'https:' && browserSupportsWebAuthn() && await platformAuthenticatorIsAvailable(),
  // The PC built these options with @simplewebauthn/server; the phone only passes them on.
  create: options => startRegistration({ optionsJSON: options as unknown as PublicKeyCredentialCreationOptionsJSON }),
  get: options => startAuthentication({ optionsJSON: options as unknown as PublicKeyCredentialRequestOptionsJSON }),
};
