import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Admission } from './admission.js';
import { createApiEngine } from './api-engine.js';
import {
  API_PROVIDER_ENV, ApiProviderConfigError, compatibleProviderConfig, localProviderConfig, XAI_OAUTH_DEFAULTS,
  type ApiProviderConfig, type ApiProviders, type KeyedProviderKind, type LocalFieldNames, type XaiOAuthConfig,
} from './child-env.js';
import type { Engine } from './engine.js';
import type { EngineRouter } from './engine-pool.js';
import { bindKey, KEY_BINDING, matchesKeyBinding, parseXaiOAuthSecret, type ProviderKeyStore, type VaultSlot, type XaiOAuthSecret } from './provider-key.js';
import { xaiTokenSource, type XaiOAuthHost, type XaiTokenSource } from './provider-oauth.js';
import { API_ENGINE_KINDS, MODEL_ID, type ApiEngineKind } from './protocol.js';
import {
  COMPATIBLE_PRESET_IDS, COMPATIBLE_PRESETS, presetAddress, presetOf, ProviderConfigInputSchema, ProviderRefreshSchema, ProviderRemoveSchema,
  type CompatiblePresetId, type ProviderConfigInput, type ProviderConfigSource, type ProviderConfigView, type ProviderDesk, type ProviderDeskReply,
  type ProvidersConfigView, type RefreshableProvider,
} from './provider-config-protocol.js';
import { PROVIDER_KEY_PATTERN } from './tools-protocol.js';

/**
 * The AI providers the PC page configures while the server runs: OpenAI, Anthropic, Gemini and xAI by their key
 * (xAI also by its sign-in), the local Ollama or vLLM server by its loopback address, and an OpenAI-compatible gateway
 * (OpenRouter, TrustedRouter, Privatemode AI, Amazon Bedrock, LiteLLM or another) by its preset or address.
 *
 * Keys and the xAI sign-in live only in the encrypted OS keyring of the desktop app (over its private IPC channel) or,
 * without it, in this process's memory for the session. They never reach a file in clear, `process.env`, a child process,
 * a log, a page or `/api/diagnostics`. Only the addresses and models of the local server and of the gateway, which are
 * not secrets, are written to `providers.json` in the data folder.
 */

export const PROVIDER_LABELS: Record<ApiEngineKind, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', local: 'Le serveur local (Ollama / vLLM)',
  xai: 'xAI (Grok)', compatible: 'La passerelle OpenAI',
};

/** The two providers reached at an address of the person's choosing: a key is optional, the address is kept in `providers.json`. */
type ServerKind = 'local' | 'compatible';
const SERVER_FIELDS: Record<ServerKind, LocalFieldNames> = {
  local: { url: 'L’adresse du serveur local', key: 'La clé du serveur local', model: 'Le modèle local' },
  compatible: { url: 'L’adresse de la passerelle', key: 'La clé de la passerelle', model: 'Le modèle de la passerelle' },
};
const serverConfig = (kind: ServerKind, given: { url: string; key?: string; model?: string }) =>
  (kind === 'local' ? localProviderConfig(given, SERVER_FIELDS.local) : compatibleProviderConfig(given, SERVER_FIELDS.compatible));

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
const SettingsFileSchema = z.strictObject({
  local: z.strictObject(SERVER_ENTRY).refine(bound).optional(),
  compatible: z.strictObject({ ...SERVER_ENTRY, preset: z.enum(COMPATIBLE_PRESET_IDS) }).refine(bound).optional(),
});
type SettingsFile = z.infer<typeof SettingsFileSchema>;

type Active = {
  config: ApiProviderConfig;
  source: Exclude<ProviderConfigSource, 'env'>;
  persistent: boolean;
  /** xAI only. */
  authMode?: 'api_key' | 'oauth';
  /** The gateway only. */
  preset?: CompatiblePresetId;
};

export type ProviderDeskOptions = {
  dataDir: string;
  keyStore: ProviderKeyStore;
  /** Providers set by the environment at start-up. Shown as `env`; the page cannot change or remove them. */
  fromEnv: ApiProviders;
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
  // Every router builds its own engine from the same settings, so the first one speaks for the state shown on the page.
  const probe = async (kind: RefreshableProvider) => {
    await options.routers[0]?.engineFor(kind)?.refreshCatalog?.();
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

export function createProviderDesk(options: ProviderDeskOptions): ProviderDesk & { xai: XaiOAuthHost } {
  const { dataDir, keyStore, fromEnv } = options;
  const oauthBase = (options.xaiOAuth ?? XAI_OAUTH_DEFAULTS).oauthBase;
  const log = options.log ?? (() => {});
  const file = join(dataDir, PROVIDERS_FILE);
  const active = new Map<ApiEngineKind, Active>();
  /** The token source of the xAI sign-in that is on, if any. Retired as soon as another one or a key replaces it. */
  let xaiTokens: XaiTokenSource | null = null;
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
        const parsed = SettingsFileSchema.safeParse(JSON.parse(readFileSync(fd, 'utf8')));
        if (!parsed.success) throw new Error('unexpected content');
        return parsed.data;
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
    const keys = [pending, ...[...active.values()].map(({ config }) => config.apiKey), ...Object.values(fromEnv).map(config => config.apiKey)];
    if (keys.some(key => key && text.includes(key))) throw new Error('providers.json would contain a key');
    const found = statOrNull(file);
    if (found && !found.isFile()) throw new Error('providers.json is not a regular file');
    if (!settings.local && !settings.compatible) {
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

  /** What the page may see of a provider's settings: addresses, models, the gateway preset and the xAI mode. Never a key. */
  function shown(provider: ApiEngineKind, config: ApiProviderConfig | undefined, saved: Active | undefined): Partial<ProviderConfigView> {
    if (provider === 'xai') return { authMode: config ? saved?.authMode ?? 'api_key' : null };
    if (!config || (provider !== 'local' && provider !== 'compatible')) return {};
    const address = { baseUrl: config.baseUrl, ...(config.model ? { model: config.model } : {}) };
    if (provider === 'local') return address;
    const inferred = presetOf(config.baseUrl);
    const preset = saved?.preset ?? inferred.preset;
    return { ...address, preset, ...(preset === 'bedrock' && inferred.region ? { region: inferred.region } : {}) };
  }

  function view(): ProvidersConfigView {
    return {
      vaultPersistent: keyStore.persistent,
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

  function refuseEnv(kind: ApiEngineKind): void {
    if (fromEnv[kind]) {
      throw new Refused(409, `${PROVIDER_LABELS[kind]} est réglé par une variable d’environnement du serveur. Changez-la à cet endroit, puis redémarrez EzraBot. Rien n’a été modifié.`);
    }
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
      if (previous !== null) await keyStore.save(previous, slot);
      else await keyStore.remove(slot);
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

  /** Builds a fresh xAI OAuth config without retiring the previous token source until the switch commits. */
  function buildXaiOAuthConfig(secret: XaiOAuthSecret): { config: ApiProviderConfig; tokens: XaiTokenSource } {
    const tokens = xaiTokenSource({
      secret, oauthBase,
      // Saved in turn with the page's changes: a renewal never brings back a sign-in removed meanwhile.
      persist: next => serial(async () => {
        if (xaiTokens === tokens) await keyStore.save(JSON.stringify(next), 'xai-oauth');
      }),
    });
    return { config: { apiKey: '', baseUrl: API_PROVIDER_ENV.xai.base, getApiKey: tokens.getAuthToken }, tokens };
  }

  async function saveKeyed(kind: KeyedProviderKind, rawKey: string): Promise<void> {
    const apiKey = rawKey.trim();
    if (!PROVIDER_KEY_PATTERN.test(apiKey)) {
      throw new Refused(422, `La clé ${PROVIDER_LABELS[kind]} est invalide : collez la clé entière, de 8 à 256 caractères visibles, sans espace.`);
    }
    if (kind === 'xai') {
      const previousOAuth = await keyStore.load('xai-oauth').catch(() => null);
      if (previousOAuth !== null || active.get('xai')?.authMode === 'oauth') {
        // Remove the opposite slot before writing the new key: a failing delete never leaves both slots in the vault.
        try {
          await keyStore.remove('xai-oauth');
        } catch {
          throw new Refused(503, 'Le trousseau du système n’a pas pu retirer l’ancienne connexion xAI. Rien n’a été modifié. Réessayez.');
        }
      }
      let source: 'vault' | 'session';
      try {
        source = await keep('xai', apiKey);
      } catch (error) {
        const restored = previousOAuth === null ? true : await restoreVaultSlot('xai-oauth', previousOAuth);
        if (!restored) throw new Refused(503, 'Le trousseau du système n’a pas pu enregistrer la clé xAI ni rétablir l’ancienne connexion. Vérifiez xAI puis réessayez.');
        throw error;
      }
      const config: ApiProviderConfig = { apiKey, baseUrl: API_PROVIDER_ENV.xai.base };
      await options.apply('xai', config);
      retireXaiTokens();
      active.set('xai', { config, source, persistent: source === 'vault', authMode: 'api_key' });
      return;
    }
    const source = await keep(kind, apiKey);
    const config: ApiProviderConfig = { apiKey, baseUrl: API_PROVIDER_ENV[kind].base };
    await options.apply(kind, config);
    active.set(kind, { config, source, persistent: source === 'vault' });
  }

  function restoreSettings(previous: SettingsFile, kind: ServerKind): void {
    try {
      writeSettings(previous);
      log({ event: 'providers', action: 'rollback', provider: kind, ok: true });
    } catch {
      log({ event: 'providers', action: 'rollback', provider: kind, ok: false });
    }
  }

  const unsaved = (kind: ServerKind) => new Refused(503, kind === 'local'
    ? 'Les réglages du serveur local n’ont pas pu être enregistrés. Rien n’a été activé.'
    : 'Les réglages de la passerelle n’ont pas pu être enregistrés. Rien n’a été activé.');

  function writeSettingsOrRefuse(kind: ServerKind, settings: SettingsFile, pending = ''): void {
    try {
      writeSettings(settings, pending);
    } catch {
      throw unsaved(kind);
    }
  }

  /**
   * Saves the local server or the gateway: its address and model in `providers.json`, its optional key in the keyring.
   * A kept key is bound to its address by a salted hash, and every failure rolls `providers.json` back, so a restart
   * never pairs an address with a key saved for another one.
   */
  async function saveServer(kind: ServerKind, config: ApiProviderConfig, key: string | undefined, preset?: CompatiblePresetId): Promise<void> {
    const previous = readSettings();
    const withEntry = (keyBinding?: string | null): SettingsFile => {
      const next: SettingsFile = { ...previous };
      if (keyBinding === null) {
        delete next[kind];
        return next;
      }
      const entry = { baseUrl: config.baseUrl, ...(config.model ? { model: config.model } : {}), keyed: Boolean(keyBinding), ...(keyBinding ? { keyBinding } : {}) };
      if (kind === 'compatible') next.compatible = { ...entry, preset: preset ?? 'custom' };
      else next.local = entry;
      return next;
    };
    const done = (source: Active['source']) => {
      active.set(kind, { config, source, persistent: source !== 'session', ...(preset ? { preset } : {}) });
    };
    if (!key) {
      writeSettingsOrRefuse(kind, withEntry());
      try {
        await forget(kind);
      } catch (error) {
        restoreSettings(previous, kind);
        throw error;
      }
      await options.apply(kind, config);
      done('settings');
      return;
    }
    await keyStore.load(kind);
    const hadVault = keyStore.persistent;
    const binding = bindKey(key, config.baseUrl);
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
    await options.apply(kind, config);
    done(source);
  }

  function checked(kind: ServerKind, given: { url: string; key?: string | undefined; model?: string | undefined }): ApiProviderConfig {
    const { url, key, model } = given;
    try {
      return serverConfig(kind, { url, ...(key ? { key } : {}), ...(model ? { model } : {}) });
    } catch (error) {
      if (error instanceof ApiProviderConfigError) throw new Refused(422, error.message);
      throw error;
    }
  }

  function checkedKey(kind: ServerKind, raw: string | undefined): string | undefined {
    const key = raw?.trim();
    if (key && !PROVIDER_KEY_PATTERN.test(key)) throw new Refused(422, `${SERVER_FIELDS[kind].key} doit compter de 8 à 256 caractères visibles, sans espace.`);
    return key || undefined;
  }

  async function saveLocal(input: Extract<ProviderConfigInput, { provider: 'local' }>): Promise<void> {
    const key = input.apiKey?.trim();
    const config = checked('local', { url: input.baseUrl.trim(), key, model: input.model?.trim() });
    await saveServer('local', config, checkedKey('local', key));
  }

  /** A locked preset connects to its own address (Bedrock's, in the chosen Region). Its default model fills an empty one. */
  async function saveCompatible(input: Extract<ProviderConfigInput, { provider: 'compatible' }>): Promise<void> {
    const preset = COMPATIBLE_PRESETS[input.preset];
    if (input.region && !preset.regions) throw new Refused(422, `${preset.label} ne se règle pas par région.`);
    const locked = presetAddress(input.preset, input.region);
    const given = input.baseUrl?.trim().replace(/\/+$/, '');
    if (locked && given && given !== locked) throw new Refused(422, `L’adresse de ${preset.label} est fixe : ${locked}. Choisissez « Personnalisé » pour une autre adresse.`);
    const url = locked ?? given;
    if (!url) throw new Refused(422, `Indiquez l’adresse de ${preset.label}, par exemple ${preset.baseUrl || 'https://passerelle.example/v1'}.`);
    const key = input.apiKey?.trim();
    const model = input.model?.trim() || preset.defaultModel;
    const config = checked('compatible', { url, key, model });
    await saveServer('compatible', config, checkedKey('compatible', key), input.preset);
  }

  async function removeServer(kind: ServerKind): Promise<void> {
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

  /** xAI comes back by its key, or else by its sign-in. Neither makes any network call. */
  async function restoreXai(loadedKey: string | null): Promise<boolean> {
    if (loadedKey && PROVIDER_KEY_PATTERN.test(loadedKey)) {
      const config = { apiKey: loadedKey, baseUrl: API_PROVIDER_ENV.xai.base };
      await options.apply('xai', config);
      active.set('xai', { config, source: 'vault', persistent: true, authMode: 'api_key' });
      return true;
    }
    const secret = parseXaiOAuthSecret((await keyStore.load('xai-oauth')) ?? '');
    if (!secret) return false;
    const built = buildXaiOAuthConfig(secret);
    await options.apply('xai', built.config);
    retireXaiTokens();
    xaiTokens = built.tokens;
    active.set('xai', { config: built.config, source: 'vault', persistent: true, authMode: 'oauth' });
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
        const previousOAuth = await keyStore.load('xai-oauth').catch(() => null);
        const previousKey = await keyStore.load('xai').catch(() => null);
        let removedOldKey = false;
        let wroteOAuth = false;
        const rollback = async (nextTokens: XaiTokenSource | null, restoreEngine: boolean): Promise<boolean> => {
          nextTokens?.retire();
          const okOAuth = wroteOAuth ? await restoreVaultSlot('xai-oauth', previousOAuth) : true;
          const okKey = removedOldKey && previousKey !== null ? await restoreVaultSlot('xai', previousKey) : true;
          if (restoreEngine) await options.apply('xai', previousActive ? previousActive.config : null).catch(() => {});
          return okOAuth && okKey;
        };
        if (shouldCommit && !shouldCommit()) return;
        // Remove the opposite slot before writing the new one: a failing delete never leaves both slots in the vault.
        if (previousKey !== null || previousActive?.authMode === 'api_key') {
          try {
            await keyStore.remove('xai');
            removedOldKey = true;
          } catch {
            throw new Refused(503, 'Le trousseau du système n’a pas pu retirer l’ancienne clé xAI. Rien n’a été modifié. Réessayez.');
          }
        }
        if (shouldCommit && !shouldCommit()) {
          await rollback(null, false);
          return;
        }
        let source: 'vault' | 'session';
        try {
          source = await keep('xai-oauth', JSON.stringify(secret));
          wroteOAuth = true;
        } catch (error) {
          const restored = await rollback(null, false);
          if (!restored) throw new Refused(503, 'Le trousseau du système n’a pas pu enregistrer la connexion xAI ni rétablir l’ancienne clé. Vérifiez xAI puis réessayez.');
          throw error;
        }
        if (shouldCommit && !shouldCommit()) {
          await rollback(null, false);
          return;
        }
        const built = buildXaiOAuthConfig(secret);
        try {
          await options.apply('xai', built.config);
        } catch (error) {
          await rollback(built.tokens, true);
          throw error;
        }
        if (shouldCommit && !shouldCommit()) {
          await rollback(built.tokens, true);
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
      await forget('xai-oauth');
      retireXaiTokens();
      if (active.get('xai')?.authMode !== 'oauth') return;
      active.delete('xai');
      await options.apply('xai', null);
      log({ event: 'providers', action: 'remove', provider: 'xai', ok: true, authMode: 'oauth' });
    })),
  };

  return {
    xai,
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
        if (kind === 'xai') {
          await forget('xai-oauth');
          retireXaiTokens();
        }
        active.delete(kind);
        await options.apply(kind, null);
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
  };
}
