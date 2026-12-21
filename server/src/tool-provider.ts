import type { AccountFacts, Pin, RawToolFacts, SendResult } from './tool-ledger.js';
import type { ServiceOption } from './tools-protocol.js';

export type ProviderErrorCategory = 'unauthorized' | 'not_found' | 'rate_limited' | 'timeout' | 'unavailable';

export class ProviderError extends Error {
  constructor(readonly category: ProviderErrorCategory) {
    super(`provider:${category}`);
  }
}

export type Provider = {
  catalog(signal?: AbortSignal): Promise<ServiceOption[]>;
  startLink(serviceId: string, alias: string, callbackUrl: string, signal?: AbortSignal): Promise<{ accountId: string; toolkit: string; redirectUrl: string }>;
  /**
   * The account as the provider reports it for this space's owner, or null when the owner has no such account.
   * `canRead` is asked before each request to the provider. Once false, the read fails and asks nothing more.
   */
  account(accountId: string, toolkit: string, signal?: AbortSignal, canRead?: () => boolean): Promise<AccountFacts | null>;
  /** The raw catalogue of a session pinned to this account, optionally limited to some actions. `canRead` as in `account`. */
  toolsFor(toolkit: string, accountId: string, only?: readonly string[], signal?: AbortSignal, canRead?: () => boolean): Promise<RawToolFacts[]>;
  /**
   * Sends one approved action once. It never retries and never falls back to another execution path.
   * `requireReadOnly`: a rule approved it as a read, so the session that executes must still describe a read.
   */
  send(pin: Pin, args: Record<string, unknown>, options?: {
    requireReadOnly?: boolean; signal?: AbortSignal; canSend?: () => boolean;
  }): Promise<SendResult>;
};

/** A provider built at its first call, so a server that has no key never loads the provider's SDK. */
export function providerOnFirstCall(load: () => Promise<Provider>): Provider {
  let loaded: Promise<Provider> | undefined;
  const provider = () => {
    if (!loaded) {
      const attempt = load();
      loaded = attempt;
      void attempt.catch(() => {
        if (loaded === attempt) loaded = undefined;
      });
    }
    return loaded;
  };
  return {
    catalog: async signal => (await provider()).catalog(signal),
    startLink: async (serviceId, alias, callbackUrl, signal) => (await provider()).startLink(serviceId, alias, callbackUrl, signal),
    account: async (accountId, toolkit, signal, canRead) => (await provider()).account(accountId, toolkit, signal, canRead),
    toolsFor: async (toolkit, accountId, only, signal, canRead) => (await provider()).toolsFor(toolkit, accountId, only, signal, canRead),
    send: async (pin, args, options) => (await provider()).send(pin, args, options),
  };
}
