import { z } from 'zod';
import { API_ENGINE_KINDS, type ApiEngineKind } from './protocol.js';

/** The contract of `/api/providers/config*`, shared by the server and the PC page. It never carries a key back. */

/** Where a provider's settings come from. `settings`: a local server without a key, kept in `providers.json`. */
export const PROVIDER_CONFIG_SOURCES = ['env', 'vault', 'session', 'settings'] as const;
export type ProviderConfigSource = (typeof PROVIDER_CONFIG_SOURCES)[number];

export const ProviderConfigViewSchema = z.strictObject({
  provider: z.enum(API_ENGINE_KINDS),
  configured: z.boolean(),
  source: z.enum(PROVIDER_CONFIG_SOURCES).nullable(),
  /** True when the provider comes back after a restart of EzraBot. */
  persistent: z.boolean(),
  baseUrl: z.string().optional(),
  model: z.string().optional(),
});
export type ProviderConfigView = z.infer<typeof ProviderConfigViewSchema>;

export const ProvidersConfigReplySchema = z.strictObject({
  ok: z.literal(true),
  /** True when the encrypted OS keyring keeps keys across restarts; false: session memory only. */
  vaultPersistent: z.boolean(),
  providers: z.array(ProviderConfigViewSchema),
});
export type ProvidersConfigView = Omit<z.infer<typeof ProvidersConfigReplySchema>, 'ok'>;

export const CLOUD_PROVIDERS = ['openai', 'anthropic', 'gemini'] as const;

export const ProviderConfigInputSchema = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.enum(CLOUD_PROVIDERS), apiKey: z.string().max(1024) }),
  z.strictObject({
    provider: z.literal('local'),
    baseUrl: z.string().max(2048),
    model: z.string().max(200).optional(),
    apiKey: z.string().max(1024).optional(),
  }),
]);
export type ProviderConfigInput = z.infer<typeof ProviderConfigInputSchema>;
export const ProviderRemoveSchema = z.strictObject({ provider: z.enum(API_ENGINE_KINDS) });

export type ProviderDeskReply = { status: number; body: ({ ok: true } & ProvidersConfigView) | { ok: false; message: string } };

/** What `/api/providers/config*` serves. Built by `createProviderDesk` in `provider-config.ts`. */
export type ProviderDesk = {
  /** Restores the providers saved from the page, at start-up, before any port opens. Returns the kinds turned on. */
  restore(): Promise<ApiEngineKind[]>;
  view(): ProvidersConfigView;
  save(body: unknown): Promise<ProviderDeskReply>;
  remove(body: unknown): Promise<ProviderDeskReply>;
  /** Asks the local server again for its state and models, so the page shows a server started after its setting. */
  refresh(): Promise<ProviderDeskReply>;
};
