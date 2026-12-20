import { z } from 'zod';
import { API_ENGINE_KINDS, type ApiEngineKind } from './protocol.js';
import { BEDROCK_REGION_CODES, COMPATIBLE_PRESET_IDS, DECISION_PRESET_IDS } from './provider-presets.js';

/** The contract of `/api/providers/config*` and `/api/providers/oauth/xai/*`, shared by the server and the PC page. It never carries a key or a token back. */

/** Where a provider's settings come from. `settings`: a server without a key, kept in `providers.json`. */
export const PROVIDER_CONFIG_SOURCES = ['env', 'vault', 'session', 'settings'] as const;
export type ProviderConfigSource = (typeof PROVIDER_CONFIG_SOURCES)[number];

export * from './provider-presets.js';

export const XAI_AUTH_MODES = ['api_key', 'oauth'] as const;

export const ProviderConfigViewSchema = z.strictObject({
  provider: z.enum(API_ENGINE_KINDS),
  configured: z.boolean(),
  source: z.enum(PROVIDER_CONFIG_SOURCES).nullable(),
  /** True when the provider comes back after a restart of EzraBot. */
  persistent: z.boolean(),
  baseUrl: z.string().optional(),
  model: z.string().optional(),
  /** xAI only: an API key or the xAI sign-in. Null while xAI is off. */
  authMode: z.enum(XAI_AUTH_MODES).nullable().optional(),
  /** The gateway only. */
  preset: z.enum(COMPATIBLE_PRESET_IDS).optional(),
  region: z.enum(BEDROCK_REGION_CODES).optional(),
});
export type ProviderConfigView = z.infer<typeof ProviderConfigViewSchema>;

/** The decision model, as the page sees it. Off until a key and a model are saved. Never a key. */
export const DecisionViewSchema = z.strictObject({
  configured: z.boolean(),
  source: z.enum(PROVIDER_CONFIG_SOURCES).nullable(),
  persistent: z.boolean(),
  preset: z.enum(DECISION_PRESET_IDS).optional(),
  baseUrl: z.string().optional(),
  model: z.string().optional(),
  /** True when the capture of the page may leave the PC with the question. */
  screenshots: z.boolean(),
});
export type DecisionView = z.infer<typeof DecisionViewSchema>;

export const ProvidersConfigReplySchema = z.strictObject({
  ok: z.literal(true),
  /** True when the encrypted OS keyring keeps keys across restarts; false: session memory only. */
  vaultPersistent: z.boolean(),
  providers: z.array(ProviderConfigViewSchema),
  decision: DecisionViewSchema,
});
export type ProvidersConfigView = Omit<z.infer<typeof ProvidersConfigReplySchema>, 'ok'>;

export const CLOUD_PROVIDERS = ['openai', 'anthropic', 'gemini', 'xai'] as const;

export const ProviderConfigInputSchema = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.enum(CLOUD_PROVIDERS), apiKey: z.string().max(1024) }),
  z.strictObject({
    provider: z.literal('local'),
    baseUrl: z.string().max(2048),
    model: z.string().max(200).optional(),
    apiKey: z.string().max(1024).optional(),
  }),
  z.strictObject({
    provider: z.literal('compatible'),
    preset: z.enum(COMPATIBLE_PRESET_IDS),
    /** Required by an editable preset. A locked preset may repeat its own address, never another. */
    baseUrl: z.string().max(2048).optional(),
    region: z.enum(BEDROCK_REGION_CODES).optional(),
    model: z.string().max(200).optional(),
    apiKey: z.string().max(1024).optional(),
  }),
]);
export type ProviderConfigInput = z.infer<typeof ProviderConfigInputSchema>;
export const ProviderRemoveSchema = z.strictObject({ provider: z.enum(API_ENGINE_KINDS) });

/** Saves the decision model. Its key may stay empty only to keep the key saved for the same address. */
export const DecisionInputSchema = z.strictObject({
  preset: z.enum(DECISION_PRESET_IDS),
  /** Required by `custom`. OpenRouter may repeat its own address, never another. */
  baseUrl: z.string().max(2048).optional(),
  model: z.string().max(200),
  apiKey: z.string().max(1024).optional(),
  screenshots: z.boolean(),
});
export type DecisionInput = z.infer<typeof DecisionInputSchema>;

/**
 * The answer of « Vérifier »: one request with a fixed fictitious page. `model` is null when no valid answer came back.
 * `correct`: the model picked the page's right target. `confidence`: the probability of its pick, null without a pick.
 */
export const DecisionCheckReplySchema = z.strictObject({
  ok: z.literal(true),
  ms: z.number().int().nonnegative(),
  model: z.string().nullable(),
  valid: z.boolean(),
  correct: z.boolean(),
  confidence: z.number().min(0).max(1).nullable(),
  failure: z.enum(['timeout', 'http', 'schema', 'aborted']).nullable(),
});
export type DecisionCheck = Omit<z.infer<typeof DecisionCheckReplySchema>, 'ok'>;
export type DecisionCheckReply = { status: number; body: z.infer<typeof DecisionCheckReplySchema> | { ok: false; message: string } };

/** The providers whose models the server asks for again. An empty body means the local server. */
export const REFRESHABLE_PROVIDERS = ['local', 'xai', 'compatible'] as const;
export type RefreshableProvider = (typeof REFRESHABLE_PROVIDERS)[number];
export const ProviderRefreshSchema = z.strictObject({ provider: z.enum(REFRESHABLE_PROVIDERS).optional() });

export type ProviderDeskReply = { status: number; body: ({ ok: true } & ProvidersConfigView) | { ok: false; message: string } };

/** The xAI sign-in, as `/api/providers/oauth/xai/*` shows it. No token ever appears here. */
export const XaiOAuthStateSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('idle') }),
  z.strictObject({
    state: z.literal('pending'),
    attemptId: z.string(),
    verificationUrl: z.string(),
    userCode: z.string(),
    /** Milliseconds since the epoch. */
    expiresAt: z.number(),
  }),
  z.strictObject({ state: z.literal('connected'), connectedAt: z.number() }),
  z.strictObject({ state: z.literal('failed'), message: z.string() }),
  z.strictObject({ state: z.literal('cancelled') }),
]);
export type XaiOAuthState = z.infer<typeof XaiOAuthStateSchema>;
export const XaiOAuthReplySchema = z.strictObject({ ok: z.literal(true), oauth: XaiOAuthStateSchema });
export type XaiOAuthReply = { status: number; body: z.infer<typeof XaiOAuthReplySchema> | { ok: false; message: string } };

/** What `/api/providers/oauth/xai/*` serves. Built by `createXaiOAuthDesk` in `provider-oauth.ts`. */
export type XaiOAuthDesk = {
  start(): Promise<XaiOAuthReply>;
  status(): XaiOAuthReply;
  cancel(): Promise<XaiOAuthReply>;
  disconnect(): Promise<XaiOAuthReply>;
  /** Stops any waiting sign-in and clears the OAuth state when xAI is changed or removed directly. */
  reset(): void;
  /** Stops a sign-in still waiting for its approval. */
  close(): void;
};

/** What `/api/providers/config*` serves. Built by `createProviderDesk` in `provider-config.ts`. */
export type ProviderDesk = {
  /** Restores the providers saved from the page, at start-up, before any port opens. Returns the kinds turned on. */
  restore(): Promise<ApiEngineKind[]>;
  view(): ProvidersConfigView;
  save(body: unknown): Promise<ProviderDeskReply>;
  remove(body: unknown): Promise<ProviderDeskReply>;
  /** Asks the local server, xAI or the gateway again for its models, so the page shows a server started after its setting. */
  refresh(body?: unknown): Promise<ProviderDeskReply>;
  /** Saves or removes the decision model, a slot of its own beside the chat engines. */
  saveDecision(body: unknown): Promise<ProviderDeskReply>;
  removeDecision(): Promise<ProviderDeskReply>;
  /** Sends one request with a fixed fictitious page. Without a decision model it sends nothing. */
  checkDecision(): Promise<DecisionCheckReply>;
};
