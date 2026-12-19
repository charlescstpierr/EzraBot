import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Admission } from './admission.js';
import { createApiEngine } from './api-engine.js';
import {
  API_PROVIDER_ENV, ApiProviderConfigError, compatibleProviderConfig, localProviderConfig, XAI_OAUTH_DEFAULTS,
  type ApiProviderConfig, type ApiProviders, type DecisionConfig, type KeyedProviderKind, type LocalFieldNames, type XaiOAuthConfig,
} from './child-env.js';
import {
  createDecisionModel, DECISION_CHECK_ANSWER, DECISION_CHECK_REQUEST, type DecisionHost, type DecisionModel, type DecisionSettings,
} from './decision-model.js';
import type { Engine } from './engine.js';
import type { EngineRouter } from './engine-pool.js';
import { bindKey, KEY_BINDING, matchesKeyBinding, parseXaiOAuthSecret, type ProviderKeyStore, type VaultSlot, type XaiOAuthSecret } from './provider-key.js';
import { xaiTokenSource, type XaiOAuthHost, type XaiTokenSource } from './provider-oauth.js';
import { API_ENGINE_KINDS, MODEL_ID, type ApiEngineKind } from './protocol.js';
import {
  COMPATIBLE_PRESET_IDS, COMPATIBLE_PRESETS, DECISION_DEFAULT_MODEL, DECISION_PRESET_IDS, DecisionInputSchema, presetAddress, presetOf,
  ProviderConfigInputSchema, ProviderRefreshSchema, ProviderRemoveSchema,
  type BedrockRegion, type CompatiblePresetId, type DecisionCheckReply, type DecisionInput, type DecisionPresetId, type DecisionView,
  type ProviderConfigInput, type ProviderConfigSource, type ProviderConfigView, type ProviderDesk, type ProviderDeskReply,
  type ProvidersConfigView, type RefreshableProvider,
} from './provider-config-protocol.js';
import { PROVIDER_KEY_PATTERN } from './tools-protocol.js';

/**
 * The AI providers the PC page configures while the server runs: OpenAI, Anthropic, Gemini and xAI by their key
 * (xAI also by its sign-in), the local Ollama or vLLM server by its loopback address, and an OpenAI-compatible gateway
 * (OpenRouter, TrustedRouter, Privatemode AI, Amazon Bedrock, LiteLLM or another) by its preset or address.
 *
 * The decision model is a slot of its own: a service that speaks OpenRouter's Decisions API, its key and its model, that
 * later browser tools ask to pick one item in a closed list. It is never a chat engine and never reaches a router or the
 * admission registry.
 *
 * Keys and the xAI sign-in live only in the encrypted OS keyring of the desktop app (over its private IPC channel) or,
 * without it, in this process's memory for the session. They never reach a file in clear, `process.env`, a child process,
 * a log, a page or `/api/diagnostics`. Only the addresses and models of the local server and of the gateway, which are
 * not secrets, are written to `providers.json` in the data folder.
 */

export const PROVIDER_LABELS: Record<ApiEngineKind, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', local: 'Le serveur local (Ollama / vLLM)',
  xai: 'xAI (Grok)', compatible: 'La passerelle API',
};

/** The two providers reached at an address of the person's choosing: a key is optional, the address is kept in `providers.json`. */
type ServerKind = 'local' | 'compatible';
/** The entries of `providers.json`: the two servers, and the decision model, whose key is required. */
type SettingsKind = ServerKind | 'decision';
const SERVER_FIELDS: Record<SettingsKind, LocalFieldNames> = {
  local: { url: 'L’adresse du serveur local', key: 'La clé du serveur local', model: 'Le modèle local' },
  compatible: { url: 'L’adresse de la passerelle', key: 'La clé de la passerelle', model: 'Le modèle de la passerelle' },
  decision: { url: 'L’adresse du modèle de décision', key: 'La clé du modèle de décision', model: 'Le modèle de décision' },
};
const serverConfig = (kind: SettingsKind, given: { url: string; key?: string; model?: string }) =>
  (kind === 'local' ? localProviderConfig(given, SERVER_FIELDS.local) : compatibleProviderConfig(given, SERVER_FIELDS[kind]));
const DECISION_LABEL = 'Le modèle de décision';

export const PROVIDERS_FILE = 'providers.json';
const MAX_FILE_BYTES = 16 * 1024;
const SERVER_ENTRY = {
  baseUrl: z.string().max(2048),
  model: z.string().regex(MODEL_ID).optional(),
  keyed: z.boolean(),
  keyBinding: z.string().regex(KEY_BINDING).optional(),
};
/** A kept key is always bound to the address it was saved for. */
const bound = (entry: { keyed: boolean; keyBinding?: string | undefined }) => !entry.keyed || Boolean(entry.keyBinding);
/** Each entry is read on its own: one bad entry (a hand edit, another build) is dropped and the others stay. */
const SETTINGS_ENTRIES = {
  local: z.strictObject(SERVER_ENTRY).refine(bound),
  compatible: z.strictObject({ ...SERVER_ENTRY, preset: z.enum(COMPATIBLE_PRESET_IDS) }).refine(bound),
  decision: z.strictObject({
    ...SERVER_ENTRY, model: z.string().regex(MODEL_ID), preset: z.enum(DECISION_PRESET_IDS), screenshots: z.boolean(),
  }).refine(bound),
} as const;
const SettingsFileSchema = z.strictObject({
  local: SETTINGS_ENTRIES.local.optional(),
  compatible: SETTINGS_ENTRIES.compatible.optional(),
  decision: SETTINGS_ENTRIES.decision.optional(),
});
type SettingsFile = z.infer<typeof SettingsFileSchema>;
const SETTINGS_KINDS = Object.keys(SETTINGS_ENTRIES) as SettingsKind[];

type Active = {
  config: ApiProviderConfig;
  source: Exclude<ProviderConfigSource, 'env'>;
  persistent: boolean;
  /** xAI only. */
  authMode?: 'api_key' | 'oauth';
  /** The gateway only. */
  preset?: CompatiblePresetId;
};
type DecisionActive = { settings: DecisionSettings; source: Exclude<ProviderConfigSource, 'env'>; preset: DecisionPresetId };

export type ProviderDeskOptions = {
  dataDir: string;
  keyStore: ProviderKeyStore;
  /** Providers set by the environment at start-up. Shown as `env`; the page cannot change or remove them. */
  fromEnv: ApiProviders;
  /** The decision model set by the environment at start-up, the same way. */
  decisionFromEnv?: DecisionConfig | null;
  /** Where the xAI sign-in renews its token. */
  xaiOAuth?: XaiOAuthConfig;
  /** Turns a provider on with its settings, or off with null, in every engine router and in the admission registry. */
  apply(kind: ApiEngineKind, config: ApiProviderConfig | null): Promise<void>;
  /** Asks the local server, xAI or the gateway again for its state and models. */
  probe?(kind: RefreshableProvider): Promise<void>;
  /** Told after each change, so the pages read the view and the provider list again. */
  onChange?(): void;
  log?(entry: Record<string, unknown>): void;
};

/**
 * Builds the switch that turns a provider on or off while the server runs: the chat and document routers each get
 * their own engine, and its chat and document calls get their admission ceilings. Only the local server is asked for
 * its models when it is turned on: xAI and the gateway start with the models they know, without any call.
 */
export function providerSwitch(options: {
  routers: readonly EngineRouter[];
  admission: Pick<Admission, 'enableApiProvider'>;
  createEngine?: (kind: ApiEngineKind, config: ApiProviderConfig) => Engine;
}): Pick<ProviderDeskOptions, 'apply' | 'probe'> {
  const createEngine = options.createEngine ?? ((kind, config) => createApiEngine({ provider: kind, ...config }));
  // Every router builds its own engine from the same settings: one probe reads `/models` once and shares the result only if the engines were not replaced meanwhile.
  const probe = async (kind: RefreshableProvider) => {
    const primary = options.routers[0]?.engineFor(kind);
    const peers = options.routers.slice(1).map(router => [router, router.engineFor(kind)] as const);
    const fresh = await primary?.refreshCatalog?.();
    if (!fresh || options.routers[0]?.engineFor(kind) !== primary) return;
    for (const [router, peer] of peers) {
      if (peer && router.engineFor(kind) === peer) peer.syncCatalog?.(fresh);
    }
  };
  return {
    probe,
    async apply(kind, config) {
      if (!config) {
        await Promise.all(options.routers.map(router => router.removeEngine(kind)));
        return;
      }
      options.admission.enableApiProvider(kind);
      await Promise.all(options.routers.map(router => router.setEngine(kind, createEngine(kind, config))));
      if (kind === 'local') await probe('local');
    },
  };
}

class Refused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function statOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

export function createProviderDesk(options: ProviderDeskOptions): ProviderDesk & { xai: XaiOAuthHost; decision: DecisionHost } {
  const { dataDir, keyStore, fromEnv } = options;
  const decisionEnv: DecisionSettings | null = options.decisionFromEnv ? { ...options.decisionFromEnv, screenshots: false } : null;
  const oauthBase = (options.xaiOAuth ?? XAI_OAUTH_DEFAULTS).oauthBase;
  const log = options.log ?? (() => {});
  const file = join(dataDir, PROVIDERS_FILE);
  const active = new Map<ApiEngineKind, Active>();
  /** The decision model saved from the page, and the client callers get. Replaced at once by a save or a removal. */
  let decision: DecisionActive | null = null;
  let decisionModel: DecisionModel | null = decisionEnv ? createDecisionModel(decisionEnv) : null;
  /** The token source of the xAI sign-in that is on, if any. Retired as soon as another one or a key replaces it. */
  let xaiTokens: XaiTokenSource | null = null;
  /** Bound by `createXaiOAuthDesk` so direct xAI saves/removals cancel pending OAuth polls and clear stale OAuth status. */
  let resetXaiOAuth: () => void = () => {};
  /** One change at a time: two pages saving at once never interleave a keyring write and an engine switch. */
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  function readSettings(): SettingsFile {
    try {
      const found = statOrNull(file);
      if (!found) return {};
      if (!found.isFile() || found.size > MAX_FILE_BYTES) throw new Error('not a small regular file');
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const raw: unknown = JSON.parse(readFileSync(fd, 'utf8'));
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('unexpected content');
        const read: Record<string, unknown> = {};
        for (const kind of SETTINGS_KINDS) {
          const value = (raw as Record<string, unknown>)[kind];
          if (value === undefined) continue;
          const parsed = SETTINGS_ENTRIES[kind].safeParse(value);
          if (parsed.success) read[kind] = parsed.data;
          else log({ event: 'providers', action: 'settings-read', entry: kind, ok: false });
        }
        return SettingsFileSchema.parse(read);
      } finally {
        closeSync(fd);
      }
    } catch {
      log({ event: 'providers', action: 'settings-read', ok: false });
      return {};
    }
  }

  /** Written whole, 0600, through a temporary file renamed over the old one. Refuses any content that holds a key. */
  function writeSettings(settings: SettingsFile, pending = ''): void {
    const text = JSON.stringify(SettingsFileSchema.parse(settings), null, 2) + '\n';
    const keys = [
      pending, ...[...active.values()].map(({ config }) => config.apiKey), ...Object.values(fromEnv).map(config => config.apiKey),
      decision?.settings.apiKey, decisionEnv?.apiKey,
    ];
    if (keys.some(key => key && text.includes(key))) throw new Error('providers.json would contain a key');
    const found = statOrNull(file);
    if (found && !found.isFile()) throw new Error('providers.json is not a regular file');
    if (!settings.local && !settings.compatible && !settings.decision) {
      if (found) unlinkSync(file);
      return;
    }
    const temp = join(dataDir, `.${PROVIDERS_FILE}.${randomBytes(8).toString('hex')}.tmp`);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try {
        writeSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, file);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {}
      throw error;
    }
  }

  /**
   * What the page may see of a provider's settings: addresses, models, the gateway preset and the xAI mode. Never a key.
   * A cloud provider shows its address only when the environment replaced the provider's own, and then by its origin:
   * the path of `MINO_<PROVIDER>_BASE_URL` can hold a tenant or a token. The engine keeps the whole address.
   */
  function shown(provider: ApiEngineKind, config: ApiProviderConfig | undefined, saved: Active | undefined): Partial<ProviderConfigView> {
    if (provider !== 'local' && provider !== 'compatible') {
      const moved = config && config.baseUrl !== API_PROVIDER_ENV[provider].base ? { baseUrl: new URL(config.baseUrl).origin } : {};
      return provider === 'xai' ? { authMode: config ? saved?.authMode ?? 'api_key' : null, ...moved } : moved;
    }
    if (!config) return {};
    const address = { baseUrl: config.baseUrl, ...(config.model ? { model: config.model } : {}) };
    if (provider === 'local') return address;
    const inferred = presetOf(config.baseUrl);
    const preset = saved?.preset ?? inferred.preset;
    return { ...address, preset, ...(preset === 'bedrock' && inferred.region ? { region: inferred.region } : {}) };
  }

  /** The decision model as the page sees it: its preset, address, model and capture choice. Never its key. */
  function decisionView(): DecisionView {
    const settings = decisionEnv ?? decision?.settings;
    if (!settings) return { configured: false, source: null, persistent: false, screenshots: false };
    const inferred = settings.baseUrl === COMPATIBLE_PRESETS.openrouter.baseUrl ? 'openrouter' : 'custom';
    const preset = decision && !decisionEnv ? decision.preset : inferred;
    const source = decisionEnv ? 'env' : decision?.source ?? null;
    return {
      configured: true, source, persistent: source !== 'session',
      preset, baseUrl: settings.baseUrl, model: settings.model, screenshots: settings.screenshots,
    };
  }

  function view(): ProvidersConfigView {
    return {
      vaultPersistent: keyStore.persistent,
      decision: decisionView(),
      providers: API_ENGINE_KINDS.map((provider): ProviderConfigView => {
        const env = fromEnv[provider];
        const saved = env ? undefined : active.get(provider);
        const extra = shown(provider, env ?? saved?.config, saved);
        if (env) return { provider, configured: true, source: 'env', persistent: true, ...extra };
        if (saved) return { provider, configured: true, source: saved.source, persistent: saved.persistent, ...extra };
        return { provider, configured: false, source: null, persistent: false, ...extra };
      }),
    };
  }

  const ok = (): ProviderDeskReply => ({ status: 200, body: { ok: true, ...view() } });

  const setByEnv = (label: string) =>
    new Refused(409, `${label} est réglé par une variable d’environnement du serveur. Changez-la à cet endroit, puis redémarrez EzraBot. Rien n’a été modifié.`);

  function refuseEnv(kind: ApiEngineKind): void {
    if (fromEnv[kind]) throw setByEnv(PROVIDER_LABELS[kind]);
  }

  /** Persists the secret in the keyring, or in session memory when the keyring is unavailable. */
  async function keep(slot: VaultSlot, secret: string): Promise<'vault' | 'session'> {
    try {
      return await keyStore.save(secret, slot);
    } catch {
      throw new Refused(503, 'Le trousseau du système n’a pas pu enregistrer la clé. Rien n’a été modifié. Réessayez.');
    }
  }

  async function forget(slot: VaultSlot): Promise<void> {
    try {
      await keyStore.remove(slot);
    } catch {
      throw new Refused(503, 'Le trousseau du système n’a pas pu retirer la clé. Réessayez.');
    }
  }

  async function restoreVaultSlot(slot: VaultSlot, previous: string | null): Promise<boolean> {
    try {
      // Restoring a previously persistent secret counts as restored only when the OS keyring keeps it again (not a RAM fallback).
      if (previous !== null) return (await keyStore.save(previous, slot)) === 'vault';
      await keyStore.remove(slot);
      return true;
    } catch {
      log({ event: 'providers', action: 'rollback', slot, ok: false });
      return false;
    }
  }

  function retireXaiTokens(): void {
    xaiTokens?.retire();
    xaiTokens = null;
  }

  /** The exact xAI credential currently persisted in memory, so rollback never depends on re-reading the keyring. */
  function currentXaiVaultValue(): string | null {
    const entry = active.get('xai');
    if (!entry?.persistent) return null;
    if (entry.authMode === 'oauth') return xaiTokens ? JSON.stringify(xaiTokens.currentSecret()) : null;
    return entry.config.apiKey || null;
  }

  /** Builds a fresh xAI OAuth config without retiring the previous token source until the switch commits. */
  function buildXaiOAuthConfig(secret: XaiOAuthSecret): { config: ApiProviderConfig; tokens: XaiTokenSource } {
    const tokens = xaiTokenSource({
      secret, oauthBase,
      // Saved in turn with the page's changes: a renewal never brings back a sign-in removed meanwhile.
      persist: next => serial(async () => {
        if (xaiTokens !== tokens) return;
        let stored: 'vault' | 'session' = 'session';
        try {
          stored = await keyStore.save(JSON.stringify(next), 'xai');
        } catch {
          log({ event: 'providers', action: 'xai-refresh-persist', ok: false });
        }
        const current = active.get('xai');
        if (current && current.authMode === 'oauth') {
          const persistent = stored === 'vault';
          if (current.source !== stored || current.persistent !== persistent) {
            active.set('xai', { ...current, source: stored, persistent });
            options.onChange?.();
          }
        }
      }),
    });
    return { config: { apiKey: '', baseUrl: API_PROVIDER_ENV.xai.base, getApiKey: tokens.getAuthToken }, tokens };
  }

  async function saveKeyed(kind: KeyedProviderKind, rawKey: string): Promise<void> {
    const apiKey = rawKey.trim();
    if (!PROVIDER_KEY_PATTERN.test(apiKey) || (kind === 'xai' && parseXaiOAuthSecret(apiKey) !== null)) {
      throw new Refused(422, `La clé ${PROVIDER_LABELS[kind]} est invalide : collez la clé entière, de 8 à 256 caractères visibles, sans espace.`);
    }
    const previousVault = kind === 'xai' ? currentXaiVaultValue() : null;
    // One atomic vault write replaces any previous key or xAI OAuth sign-in in the same slot.
    const source = await keep(kind, apiKey);
    const config: ApiProviderConfig = { apiKey, baseUrl: API_PROVIDER_ENV[kind].base };
    try {
      await options.apply(kind, config);
    } catch (error) {
      if (kind === 'xai') {
        const restored = await restoreVaultSlot('xai', previousVault);
        if (!restored) {
          const previousActive = active.get('xai');
          if (previousActive) active.set('xai', { ...previousActive, persistent: false });
          throw new Refused(503, 'xAI n’a pas pu être activé et le trousseau n’a pas pu être rétabli. Vérifiez xAI puis réessayez.');
        }
      }
      throw error;
    }
    if (kind === 'xai') retireXaiTokens();
    active.set(kind, { config, source, persistent: source === 'vault', ...(kind === 'xai' ? { authMode: 'api_key' as const } : {}) });
    if (kind === 'xai') resetXaiOAuth();
  }

  function restoreSettings(previous: SettingsFile, kind: SettingsKind): void {
    try {
      writeSettings(previous);
      log({ event: 'providers', action: 'rollback', provider: kind, ok: true });
    } catch {
      log({ event: 'providers', action: 'rollback', provider: kind, ok: false });
    }
  }

  const UNSAVED: Record<SettingsKind, string> = {
    local: 'Les réglages du serveur local n’ont pas pu être enregistrés. Rien n’a été activé.',
    compatible: 'Les réglages de la passerelle n’ont pas pu être enregistrés. Rien n’a été activé.',
    decision: 'Les réglages du modèle de décision n’ont pas pu être enregistrés. Rien n’a été activé.',
  };
  const unsaved = (kind: SettingsKind) => new Refused(503, UNSAVED[kind]);

  function writeSettingsOrRefuse(kind: SettingsKind, settings: SettingsFile, pending = ''): void {
    try {
      writeSettings(settings, pending);
    } catch {
      throw unsaved(kind);
    }
  }

  /**
   * What `saveSettings` keeps: the entry of `kind` in `providers.json` and its key in the keyring. `reuse`: the source of
   * the key already kept for this exact address, when no new key was typed. `commit` turns the setting on.
   */
  type Saving<K extends SettingsKind> = {
    kind: K;
    baseUrl: string;
    key: string | undefined;
    reuse: Active['source'] | null;
    entry(keyBinding: string | undefined): NonNullable<SettingsFile[K]>;
    commit(source: Active['source']): Promise<void>;
  };

  /**
   * Saves the local server, the gateway or the decision model: its address and model in `providers.json`, its key in the
   * keyring. A kept key is bound to its address by a salted hash, and every failure rolls `providers.json` back, so a
   * restart never pairs an address with a key saved for another one.
   */
  async function saveSettings<K extends SettingsKind>(saving: Saving<K>): Promise<void> {
    const { kind, key } = saving;
    const previous = readSettings();
    const withEntry = (keyBinding?: string | null): SettingsFile => {
      const next: SettingsFile = { ...previous };
      if (keyBinding === null) delete next[kind];
      else next[kind] = saving.entry(keyBinding);
      return next;
    };
    if (saving.reuse && key) {
      if (saving.reuse === 'vault') {
        const binding = previous[kind]?.keyBinding ?? bindKey(key, saving.baseUrl);
        writeSettingsOrRefuse(kind, withEntry(binding), key);
        try {
          await saving.commit('vault');
        } catch (error) {
          restoreSettings(previous, kind);
          throw error;
        }
        return;
      }
      await saving.commit('session');
      return;
    }
    if (!key) {
      writeSettingsOrRefuse(kind, withEntry());
      try {
        await forget(kind);
      } catch (error) {
        restoreSettings(previous, kind);
        throw error;
      }
      await saving.commit('settings');
      return;
    }
    await keyStore.load(kind);
    const hadVault = keyStore.persistent;
    const binding = bindKey(key, saving.baseUrl);
    writeSettingsOrRefuse(kind, withEntry(hadVault ? binding : null), key);
    let source: 'vault' | 'session';
    try {
      source = await keep(kind, key);
    } catch (error) {
      restoreSettings(previous, kind);
      throw error;
    }
    if (source === 'session' && hadVault) {
      writeSettingsOrRefuse(kind, withEntry(null), key);
    } else if (source === 'vault' && !hadVault) {
      try {
        writeSettings(withEntry(binding), key);
      } catch {
        try {
          await keyStore.remove(kind);
        } catch {}
        throw unsaved(kind);
      }
    }
    await saving.commit(source);
  }

  /** Saves the local server or the gateway, then turns its engine on in every router. */
  function saveServer(
    kind: ServerKind, config: ApiProviderConfig, key: string | undefined, preset?: CompatiblePresetId, reuse: Active['source'] | null = null,
  ): Promise<void> {
    return saveSettings({
      kind, baseUrl: config.baseUrl, key, reuse,
      entry: keyBinding => {
        const entry = { baseUrl: config.baseUrl, ...(config.model ? { model: config.model } : {}), keyed: Boolean(keyBinding), ...(keyBinding ? { keyBinding } : {}) };
        return kind === 'compatible' ? { ...entry, preset: preset ?? 'custom' } : entry;
      },
      commit: async source => {
        await options.apply(kind, config);
        active.set(kind, { config, source, persistent: source !== 'session', ...(preset ? { preset } : {}) });
      },
    });
  }

  function checked(kind: SettingsKind, given: { url: string; key?: string | undefined; model?: string | undefined }): ApiProviderConfig {
    const { url, key, model } = given;
    try {
      return serverConfig(kind, { url, ...(key ? { key } : {}), ...(model ? { model } : {}) });
    } catch (error) {
      if (error instanceof ApiProviderConfigError) throw new Refused(422, error.message);
      throw error;
    }
  }

  function checkedKey(kind: SettingsKind, raw: string | undefined): string | undefined {
    const key = raw?.trim();
    if (key && !PROVIDER_KEY_PATTERN.test(key)) throw new Refused(422, `${SERVER_FIELDS[kind].key} doit compter de 8 à 256 caractères visibles, sans espace.`);
    return key || undefined;
  }

  async function saveLocal(input: Extract<ProviderConfigInput, { provider: 'local' }>): Promise<void> {
    const key = input.apiKey?.trim();
    const config = checked('local', { url: input.baseUrl.trim(), key, model: input.model?.trim() });
    await saveServer('local', config, checkedKey('local', key));
  }

  /** A locked preset connects to its own address (Bedrock's, in the chosen Region). Any other address is refused. */
  function presetUrl(input: { preset: CompatiblePresetId; region?: BedrockRegion | undefined; baseUrl?: string | undefined }): string {
    const preset = COMPATIBLE_PRESETS[input.preset];
    if (input.region && !preset.regions) throw new Refused(422, `${preset.label} ne se règle pas par région.`);
    const locked = presetAddress(input.preset, input.region);
    const given = input.baseUrl?.trim().replace(/\/+$/, '');
    if (locked && given && given !== locked) throw new Refused(422, `L’adresse de ${preset.label} est fixe : ${locked}. Choisissez « Personnalisé » pour une autre adresse.`);
    const url = locked ?? given;
    if (!url) throw new Refused(422, `Indiquez l’adresse de ${preset.label}, par exemple ${preset.baseUrl || 'https://passerelle.example/v1'}.`);
    return url;
  }

  /** Its default model fills an empty one. */
  async function saveCompatible(input: Extract<ProviderConfigInput, { provider: 'compatible' }>): Promise<void> {
    const preset = COMPATIBLE_PRESETS[input.preset];
    const url = presetUrl(input);
    const typedKey = checkedKey('compatible', input.apiKey);
    const model = input.model?.trim() || preset.defaultModel;
    const baseConfig = checked('compatible', { url, ...(typedKey ? { key: typedKey } : {}), model });
    // Updating the model or preset on the exact same gateway address keeps the saved key instead of wiping it.
    const previous = active.get('compatible');
    const kept = !typedKey && previous?.config.apiKey && previous.config.baseUrl === baseConfig.baseUrl ? previous : null;
    const effectiveKey = kept ? kept.config.apiKey : typedKey;
    const config = kept ? checked('compatible', { url, key: kept.config.apiKey, model }) : baseConfig;
    await saveServer('compatible', config, effectiveKey, input.preset, kept?.source ?? null);
    if (!config.model) await options.probe?.('compatible');
  }

  /**
   * Saves the decision model. It needs a key: an empty key keeps only the key already saved for the same address.
   * It reaches no router: callers read it through `decision.current()`, which changes once the save is kept.
   */
  async function saveDecision(input: DecisionInput): Promise<void> {
    if (input.preset === 'custom' && !input.baseUrl?.trim()) {
      throw new Refused(422, 'Indiquez l’adresse du service, par exemple https://proxy.example/api/v1.');
    }
    const url = presetUrl(input);
    const typedKey = checkedKey('decision', input.apiKey);
    const model = input.model.trim();
    if (!model) throw new Refused(422, `Indiquez le modèle de décision, par exemple ${DECISION_DEFAULT_MODEL}.`);
    const { baseUrl } = checked('decision', { url, model });
    const kept = !typedKey && decision?.settings.baseUrl === baseUrl ? decision : null;
    const apiKey = typedKey ?? kept?.settings.apiKey;
    if (!apiKey) throw new Refused(422, 'Collez la clé du modèle de décision. Sans clé, rien n’est envoyé.');
    const settings: DecisionSettings = { baseUrl, apiKey, model, screenshots: input.screenshots };
    await saveSettings({
      kind: 'decision', baseUrl, key: apiKey, reuse: kept?.source ?? null,
      entry: keyBinding => ({
        preset: input.preset, baseUrl, model, keyed: Boolean(keyBinding), ...(keyBinding ? { keyBinding } : {}), screenshots: input.screenshots,
      }),
      commit: source => {
        decision = { settings, source, preset: input.preset };
        decisionModel = createDecisionModel(settings);
        return Promise.resolve();
      },
    });
  }

  async function removeServer(kind: SettingsKind): Promise<void> {
    const previous = readSettings();
    const next: SettingsFile = { ...previous };
    delete next[kind];
    try {
      writeSettings(next);
    } catch {
      throw new Refused(503, 'Les réglages n’ont pas pu être effacés. Rien n’a été modifié. Réessayez.');
    }
    try {
      await keyStore.remove(kind);
    } catch {
      restoreSettings(previous, kind);
      throw new Refused(503, 'Le trousseau du système n’a pas pu retirer la clé. Réessayez.');
    }
  }

  async function restoreServer(kind: ServerKind, settings: SettingsFile, loadedKey: string | null): Promise<boolean> {
    const saved = settings[kind];
    if (!saved) return false;
    if (saved.keyed && (!loadedKey || !matchesKeyBinding(loadedKey, saved.baseUrl, saved.keyBinding))) return false;
    const config = serverConfig(kind, { url: saved.baseUrl, ...(loadedKey ? { key: loadedKey } : {}), ...(saved.model ? { model: saved.model } : {}) });
    await options.apply(kind, config);
    const preset = kind === 'compatible' ? settings.compatible?.preset : undefined;
    active.set(kind, { config, source: loadedKey ? 'vault' : 'settings', persistent: true, ...(preset ? { preset } : {}) });
    return true;
  }

  /** The decision model comes back only with the key saved for its exact address. Makes no network call. */
  async function restoreDecision(saved: SettingsFile['decision']): Promise<void> {
    if (decisionEnv || !saved?.keyed) return;
    try {
      // A preset with a fixed address comes back only with that address: the card never names one host while calls go to another.
      if (saved.preset !== 'custom' && saved.baseUrl !== presetAddress(saved.preset, undefined)) {
        log({ event: 'providers', action: 'restore', provider: 'decision', ok: false });
        return;
      }
      const apiKey = await keyStore.load('decision');
      if (!apiKey || !matchesKeyBinding(apiKey, saved.baseUrl, saved.keyBinding)) return;
      const { baseUrl } = serverConfig('decision', { url: saved.baseUrl, key: apiKey, model: saved.model });
      const settings: DecisionSettings = { baseUrl, apiKey, model: saved.model, screenshots: saved.screenshots };
      decision = { settings, source: 'vault', preset: saved.preset };
      decisionModel = createDecisionModel(settings);
      log({ event: 'providers', action: 'restore', provider: 'decision', ok: true });
    } catch {
      log({ event: 'providers', action: 'restore', provider: 'decision', ok: false });
    }
  }

  /** xAI comes back from its single `xai` slot, as either a sign-in or an API key. Makes no network call. */
  async function restoreXai(loaded: string | null): Promise<boolean> {
    if (!loaded) return false;
    const secret = parseXaiOAuthSecret(loaded);
    if (secret) {
      const built = buildXaiOAuthConfig(secret);
      await options.apply('xai', built.config);
      retireXaiTokens();
      xaiTokens = built.tokens;
      active.set('xai', { config: built.config, source: 'vault', persistent: true, authMode: 'oauth' });
      return true;
    }
    if (!PROVIDER_KEY_PATTERN.test(loaded)) return false;
    const config = { apiKey: loaded, baseUrl: API_PROVIDER_ENV.xai.base };
    await options.apply('xai', config);
    active.set('xai', { config, source: 'vault', persistent: true, authMode: 'api_key' });
    return true;
  }

  async function restoreOne(kind: ApiEngineKind, settings: SettingsFile, loadedKey: string | null): Promise<boolean> {
    if (kind === 'local' || kind === 'compatible') return restoreServer(kind, settings, loadedKey);
    if (kind === 'xai') return restoreXai(loadedKey);
    if (!loadedKey || !PROVIDER_KEY_PATTERN.test(loadedKey)) return false;
    const config = { apiKey: loadedKey, baseUrl: API_PROVIDER_ENV[kind].base };
    await options.apply(kind, config);
    active.set(kind, { config, source: 'vault', persistent: true });
    return true;
  }

  async function guarded(action: string, work: () => Promise<void>): Promise<ProviderDeskReply> {
    try {
      await work();
    } catch (error) {
      if (error instanceof Refused) {
        log({ event: 'providers', action, ok: false, status: error.status });
        return { status: error.status, body: { ok: false, message: error.message } };
      }
      log({ event: 'providers', action, ok: false, status: 500 });
      return { status: 500, body: { ok: false, message: 'Le fournisseur n’a pas pu être modifié. Rien d’autre n’a changé.' } };
    }
    options.onChange?.();
    return ok();
  }

  const invalid = (): ProviderDeskReply => ({ status: 422, body: { ok: false, message: 'Cette demande est incomplète ou invalide. Rien n’a été modifié.' } });

  const xai: XaiOAuthHost = {
    locked: () => Boolean(fromEnv.xai),
    connect: (secret, shouldCommit) => serial(async () => {
      if (shouldCommit && !shouldCommit()) return ok();
      let committed = false;
      const reply = await guarded('xai-oauth-connect', async () => {
        refuseEnv('xai');
        const previousActive = active.get('xai');
        const previousVault = currentXaiVaultValue();
        const rollback = async (nextTokens: XaiTokenSource | null, restoreEngine: boolean): Promise<boolean> => {
          nextTokens?.retire();
          const restored = await restoreVaultSlot('xai', previousVault);
          if (!restored && previousActive) active.set('xai', { ...previousActive, persistent: false });
          if (restoreEngine) await options.apply('xai', previousActive ? previousActive.config : null).catch(() => {});
          return restored;
        };
        if (shouldCommit && !shouldCommit()) return;
        // One atomic vault write replaces any previous API key or OAuth sign-in in the same slot.
        const source = await keep('xai', JSON.stringify(secret));
        if (shouldCommit && !shouldCommit()) {
          if (!(await rollback(null, false))) {
            throw new Refused(503, 'L’annulation n’a pas pu rétablir l’ancien état xAI dans le trousseau. Vérifiez xAI puis réessayez.');
          }
          return;
        }
        const built = buildXaiOAuthConfig(secret);
        try {
          await options.apply('xai', built.config);
        } catch (error) {
          if (!(await rollback(built.tokens, true))) {
            throw new Refused(503, 'xAI n’a pas pu être activé et le trousseau n’a pas pu être rétabli. Vérifiez xAI puis réessayez.');
          }
          throw error;
        }
        if (shouldCommit && !shouldCommit()) {
          if (!(await rollback(built.tokens, true))) {
            throw new Refused(503, 'L’annulation n’a pas pu rétablir l’ancien état xAI dans le trousseau. Vérifiez xAI puis réessayez.');
          }
          return;
        }
        // Only retire the previous token source after the new engine commits, so a rollback keeps it alive.
        retireXaiTokens();
        xaiTokens = built.tokens;
        active.set('xai', { config: built.config, source, persistent: source === 'vault', authMode: 'oauth' });
        committed = true;
        log({ event: 'providers', action: 'save', provider: 'xai', ok: true, source, authMode: 'oauth' });
      });
      return committed || !reply.body.ok ? reply : ok();
    }),
    disconnect: () => serial(() => guarded('xai-oauth-disconnect', async () => {
      refuseEnv('xai');
      if (active.get('xai')?.authMode !== 'oauth') return;
      await forget('xai');
      retireXaiTokens();
      active.delete('xai');
      await options.apply('xai', null);
      log({ event: 'providers', action: 'remove', provider: 'xai', ok: true, authMode: 'oauth' });
    })),
    bindReset: fn => {
      resetXaiOAuth = fn;
    },
  };

  const decisionHost: DecisionHost = { current: () => decisionModel };
  const refuseDecisionEnv = () => {
    if (decisionEnv) throw setByEnv(DECISION_LABEL);
  };

  return {
    xai,
    decision: decisionHost,
    restore: () => serial(async () => {
      const settings = readSettings();
      const candidates = API_ENGINE_KINDS.filter(kind => !fromEnv[kind]);
      const loaded = await Promise.all(candidates.map(async kind => {
        if ((kind === 'local' || kind === 'compatible') && !settings[kind]?.keyed) return { kind, ok: true as const, key: null };
        try {
          return { kind, ok: true as const, key: await keyStore.load(kind) };
        } catch {
          return { kind, ok: false as const, key: null };
        }
      }));
      const restored: ApiEngineKind[] = [];
      for (const entry of loaded) {
        if (!entry.ok) {
          log({ event: 'providers', action: 'restore', provider: entry.kind, ok: false });
          continue;
        }
        try {
          if (await restoreOne(entry.kind, settings, entry.key)) restored.push(entry.kind);
        } catch {
          log({ event: 'providers', action: 'restore', provider: entry.kind, ok: false });
        }
      }
      if (restored.length) log({ event: 'providers', action: 'restore', restored });
      await restoreDecision(settings.decision);
      return restored;
    }),
    view,
    save: body => serial(() => {
      const parsed = ProviderConfigInputSchema.safeParse(body);
      if (!parsed.success) return Promise.resolve(invalid());
      const input = parsed.data;
      return guarded('save', async () => {
        refuseEnv(input.provider);
        if (input.provider === 'local') await saveLocal(input);
        else if (input.provider === 'compatible') await saveCompatible(input);
        else await saveKeyed(input.provider, input.apiKey);
        log({ event: 'providers', action: 'save', provider: input.provider, ok: true, source: active.get(input.provider)?.source });
      });
    }),
    remove: body => serial(() => {
      const parsed = ProviderRemoveSchema.safeParse(body);
      if (!parsed.success) return Promise.resolve(invalid());
      const kind = parsed.data.provider;
      return guarded('remove', async () => {
        refuseEnv(kind);
        if (kind === 'local' || kind === 'compatible') await removeServer(kind);
        else await forget(kind);
        if (kind === 'xai') retireXaiTokens();
        active.delete(kind);
        await options.apply(kind, null);
        if (kind === 'xai') resetXaiOAuth();
        log({ event: 'providers', action: 'remove', provider: kind, ok: true });
      });
    }),
    refresh: async body => {
      const parsed = ProviderRefreshSchema.safeParse(body ?? {});
      if (!parsed.success) return invalid();
      const kind = parsed.data.provider ?? 'local';
      return guarded('refresh', async () => {
        const configured = await serial(async () => Boolean(fromEnv[kind] || active.has(kind)));
        if (!configured) {
          throw new Refused(409, kind === 'local' ? 'Le serveur local n’est pas configuré. Rien n’a été vérifié.' : `${PROVIDER_LABELS[kind]} n’est pas configuré. Rien n’a été vérifié.`);
        }
        // Network probing runs outside `serial()` so an OAuth token refresh triggered by `/models` can persist without deadlocking the queue.
        await options.probe?.(kind);
      });
    },
    saveDecision: body => serial(() => {
      const parsed = DecisionInputSchema.safeParse(body);
      if (!parsed.success) return Promise.resolve(invalid());
      return guarded('decision-save', async () => {
        refuseDecisionEnv();
        await saveDecision(parsed.data);
        log({ event: 'providers', action: 'save', provider: 'decision', ok: true, source: decision?.source });
      });
    }),
    removeDecision: () => serial(() => guarded('decision-remove', async () => {
      refuseDecisionEnv();
      await removeServer('decision');
      decision = null;
      decisionModel = null;
      log({ event: 'providers', action: 'remove', provider: 'decision', ok: true });
    })),
    // Outside `serial()`: a slow service never holds a save back. The model is read once, so a removal meanwhile changes nothing here.
    checkDecision: async (): Promise<DecisionCheckReply> => {
      const model = decisionModel;
      if (!model) {
        log({ event: 'providers', action: 'decision-check', ok: false, status: 409 });
        return { status: 409, body: { ok: false, message: 'Le modèle de décision n’est pas réglé : aucune clé. Rien n’a été envoyé.' } };
      }
      const outcome = await model.choose(DECISION_CHECK_REQUEST);
      const failure = outcome.kind === 'failed' ? outcome.reason : null;
      log({ event: 'providers', action: 'decision-check', ok: !failure, ms: outcome.ms, ...(failure ? { failure } : {}) });
      const correct = outcome.kind === 'chosen' && outcome.ref === DECISION_CHECK_ANSWER;
      const confidence = outcome.kind === 'chosen' ? outcome.confidence : null;
      const served = outcome.kind === 'failed' ? null : outcome.model;
      return { status: 200, body: { ok: true, ms: outcome.ms, model: served, valid: !failure, correct, confidence, failure } };
    },
  };
}
