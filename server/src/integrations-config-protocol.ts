import { z } from 'zod';

/**
 * The contracts of the desktop settings and of `/api/integrations/config*`, shared by the server, the desktop
 * parent and the PC page. No view schema carries a secret back: tokens and keys only travel in save inputs.
 * Pure Zod: the page imports this file directly, so it never imports a Node module.
 */

/** Where an integration's settings come from. `settings`: saved from the page in a server file, without any secret. */
export const INTEGRATION_CONFIG_SOURCES = ['env', 'vault', 'session', 'settings'] as const;
export type IntegrationConfigSource = (typeof INTEGRATION_CONFIG_SOURCES)[number];
const source = z.enum(INTEGRATION_CONFIG_SOURCES).nullable();

// Desktop app (Electron parent process).

export const DesktopSettingsSchema = z.strictObject({
  /** Closing the window keeps EzraBot running in the tray. */
  keepInBackground: z.boolean(),
  notifications: z.boolean(),
  startAtLogin: z.boolean(),
  /** Consent to the widget's local dictation: the sound stays on this PC and goes through Baruch's Parakeet engine. Off by default. */
  localDictation: z.boolean(),
});
export type DesktopSettings = z.infer<typeof DesktopSettingsSchema>;

export const DesktopSettingsPatchSchema = DesktopSettingsSchema.partial().refine(patch => Object.keys(patch).length > 0, {
  message: 'Indiquez au moins un réglage.',
});
export type DesktopSettingsPatch = z.infer<typeof DesktopSettingsPatchSchema>;

export const DesktopSettingsViewSchema = z.strictObject({
  /** False outside the desktop app: the server runs alone and has no window to configure. */
  available: z.boolean(),
  settings: DesktopSettingsSchema.nullable(),
  logsDir: z.string().nullable(),
});
export type DesktopSettingsView = z.infer<typeof DesktopSettingsViewSchema>;

export const DesktopSettingsReplySchema = z.strictObject({ ok: z.literal(true), ...DesktopSettingsViewSchema.shape });

// Integration views: what the page shows, never a secret.

const credential = { configured: z.boolean(), source, persistent: z.boolean() };
const timeoutMs = z.number().int().min(1).max(120_000);

export const ChannelsCredentialsViewSchema = z.strictObject({
  telegram: z.strictObject(credential),
  slack: z.strictObject({ ...credential, botUserId: z.string().optional() }),
});
export type ChannelsCredentialsView = z.infer<typeof ChannelsCredentialsViewSchema>;

export const HonchoConfigViewSchema = z.strictObject({
  ...credential,
  baseUrl: z.string().optional(),
  workspacePrefix: z.string().optional(),
  timeoutMs: timeoutMs.optional(),
});
export type HonchoConfigView = z.infer<typeof HonchoConfigViewSchema>;

export const WEB_SEARCH_PROVIDERS = ['searxng', 'brave', 'tavily'] as const;
export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];

export const WebSearchConfigViewSchema = z.strictObject({
  ...credential,
  provider: z.enum(WEB_SEARCH_PROVIDERS).optional(),
  baseUrl: z.string().optional(),
  /** True when the SearXNG instance runs on this machine or its private network. */
  local: z.boolean().optional(),
  timeoutMs: timeoutMs.optional(),
});
export type WebSearchConfigView = z.infer<typeof WebSearchConfigViewSchema>;

export const BUDGET_SOURCES = ['default', 'settings', 'env'] as const;
const count = z.number().int().nonnegative();

export const BudgetConfigViewSchema = z.strictObject({
  budget: z.string(),
  callsPerDay: count,
  spendPerDayUsdMicros: count.nullable(),
  source: z.enum(BUDGET_SOURCES),
  /** False when `MINO_BUDGETS` sets this budget: the environment wins over the page. */
  editable: z.boolean(),
  capabilities: z.array(z.string()),
});
export type BudgetConfigView = z.infer<typeof BudgetConfigViewSchema>;

export const PodmanConfigViewSchema = z.strictObject({
  configured: z.boolean(),
  source,
  browserImage: z.string().optional(),
  sandboxImage: z.string().optional(),
  /** The binary the server runs: `MINO_PODMAN_BIN`, else `podman`. Read-only: the page never names one. */
  podmanBin: z.string(),
  /** Null until a check ran. */
  podmanAvailable: z.boolean().nullable(),
});
export type PodmanConfigView = z.infer<typeof PodmanConfigViewSchema>;

export const MobileConfigViewSchema = z.strictObject({
  configured: z.boolean(),
  source,
  running: z.boolean(),
  url: z.string().optional(),
  certPath: z.string().optional(),
  keyPath: z.string().optional(),
  bind: z.string().optional(),
  allowedOrigins: z.array(z.string()),
  lastError: z.string().nullable(),
});
export type MobileConfigView = z.infer<typeof MobileConfigViewSchema>;

export const IntegrationsConfigViewSchema = z.strictObject({
  /** True when the encrypted OS keyring keeps secrets across restarts; false: session memory only. */
  vaultPersistent: z.boolean(),
  channels: ChannelsCredentialsViewSchema,
  honcho: HonchoConfigViewSchema,
  webSearch: WebSearchConfigViewSchema,
  budgets: z.array(BudgetConfigViewSchema),
  podman: PodmanConfigViewSchema,
  mobile: MobileConfigViewSchema,
});
export type IntegrationsConfigView = z.infer<typeof IntegrationsConfigViewSchema>;

export const IntegrationsConfigReplySchema = z.strictObject({ ok: z.literal(true), ...IntegrationsConfigViewSchema.shape });

// Inputs. Lengths are bounded here; the desk checks the meaning (key pattern, https, readable file).

const secret = z.string().max(1024);
const url = z.string().max(2048);
const path = z.string().min(1).max(4096);
const image = z.string().min(1).max(512);
/** Same names as the admission policy's budgets. */
const budgetName = z.string().max(60).regex(/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)*$/);

const WebSearchSaveSchema = z.discriminatedUnion('provider', [
  z.strictObject({ section: z.literal('webSearch'), provider: z.literal('searxng'), baseUrl: url, local: z.boolean().optional(), timeoutMs: timeoutMs.optional() }),
  /** Without `apiKey`, the key already kept for this provider stays. */
  z.strictObject({ section: z.literal('webSearch'), provider: z.enum(['brave', 'tavily']), apiKey: secret.optional(), timeoutMs: timeoutMs.optional() }),
]);

export const IntegrationSaveInputSchema = z.discriminatedUnion('section', [
  z.strictObject({ section: z.literal('telegram'), token: secret }),
  /** A first setup needs both tokens. Once they are kept, `botUserId` alone may change. */
  z.strictObject({ section: z.literal('slack'), appToken: secret.optional(), botToken: secret.optional(), botUserId: z.string().max(64).optional() })
    .refine(input => input.appToken !== undefined || input.botToken !== undefined || input.botUserId !== undefined, { message: 'Indiquez au moins un champ Slack.' }),
  z.strictObject({
    section: z.literal('honcho'),
    baseUrl: url,
    workspacePrefix: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/),
    /** Without `apiKey`, the key already kept stays. */
    apiKey: secret.optional(),
    timeoutMs: timeoutMs.optional(),
  }),
  WebSearchSaveSchema,
  z.strictObject({ section: z.literal('budget'), budget: budgetName, callsPerDay: count.max(1_000_000), spendPerDayUsdMicros: count.nullable().optional() }),
  z.strictObject({ section: z.literal('podman'), browserImage: image.optional(), sandboxImage: image.optional() }),
  z.strictObject({ section: z.literal('mobile'), url, certPath: path, keyPath: path, bind: z.string().max(256).optional(), allowedOrigins: z.array(url).max(32).optional() }),
]);
export type IntegrationSaveInput = z.infer<typeof IntegrationSaveInputSchema>;

export const INTEGRATION_SECTIONS = ['telegram', 'slack', 'honcho', 'webSearch', 'podman', 'mobile'] as const;
export type IntegrationSection = (typeof INTEGRATION_SECTIONS)[number];

export const IntegrationRemoveInputSchema = z.discriminatedUnion('section', [
  z.strictObject({ section: z.enum(INTEGRATION_SECTIONS) }),
  /** Resets a budget changed from the page back to its default. */
  z.strictObject({ section: z.literal('budget'), budget: budgetName }),
]);
export type IntegrationRemoveInput = z.infer<typeof IntegrationRemoveInputSchema>;

export type IntegrationsDeskReply = { status: number; body: ({ ok: true } & IntegrationsConfigView) | { ok: false; message: string } };

/** What `/api/integrations/config*` serves. */
export type IntegrationsDesk = {
  /** Restores the integrations saved from the page, at start-up, before any port opens. */
  restore(): Promise<void>;
  view(): IntegrationsConfigView;
  save(body: unknown): Promise<IntegrationsDeskReply>;
  remove(body: unknown): Promise<IntegrationsDeskReply>;
  /** Runs the Podman binary once and records whether it answers. */
  checkPodman(): Promise<IntegrationsDeskReply>;
  close(): Promise<void>;
};
