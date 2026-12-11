import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Admission } from './admission.js';
import { createApiEngine } from './api-engine.js';
import { API_PROVIDER_ENV, ApiProviderConfigError, localProviderConfig, type ApiProviderConfig, type ApiProviders } from './child-env.js';
import type { Engine } from './engine.js';
import type { EngineRouter } from './engine-pool.js';
import type { ProviderKeyStore } from './provider-key.js';
import { API_ENGINE_KINDS, MODEL_ID, type ApiEngineKind } from './protocol.js';
import { ProviderConfigInputSchema, ProviderRemoveSchema, type ProviderConfigSource, type ProviderConfigView, type ProviderDesk, type ProviderDeskReply, type ProvidersConfigView } from './provider-config-protocol.js';
import { PROVIDER_KEY_PATTERN } from './tools-protocol.js';

/**
 * The AI providers the PC page configures while the server runs: OpenAI, Anthropic and Gemini by their key,
 * the local Ollama or vLLM server by its loopback address, an optional model and an optional key.
 *
 * Keys live only in the encrypted OS keyring of the desktop app (over its private IPC channel) or, without it,
 * in this process's memory for the session. They never reach a file in clear, `process.env`, a child process,
 * a log, a page or `/api/diagnostics`. Only the local server's address and model, which are not secrets,
 * are written to `providers.json` in the data folder.
 */

export const PROVIDER_LABELS: Record<ApiEngineKind, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', local: 'Le serveur local (Ollama / vLLM)',
};
const LOCAL_FIELDS = { url: 'L’adresse du serveur local', key: 'La clé du serveur local', model: 'Le modèle local' };

export const PROVIDERS_FILE = 'providers.json';
const MAX_FILE_BYTES = 16 * 1024;
const KEY_BINDING = /^[0-9a-f]{32}:[0-9a-f]{64}$/;
const SettingsFileSchema = z.strictObject({
  local: z.strictObject({
    baseUrl: z.string().max(2048),
    model: z.string().regex(MODEL_ID).optional(),
    keyed: z.boolean(),
    keyBinding: z.string().regex(KEY_BINDING).optional(),
  }).refine(local => !local.keyed || Boolean(local.keyBinding)).optional(),
});
type SettingsFile = z.infer<typeof SettingsFileSchema>;

function bindLocalKey(apiKey: string, baseUrl: string): string {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(apiKey, `${salt}\0${baseUrl}`, 32).toString('hex')}`;
}

function matchesLocalKey(apiKey: string, baseUrl: string, binding: string | undefined): boolean {
  if (!binding || !KEY_BINDING.test(binding)) return false;
  const [salt, expected] = binding.split(':');
  if (!salt || !expected) return false;
  return timingSafeEqual(scryptSync(apiKey, `${salt}\0${baseUrl}`, 32), Buffer.from(expected, 'hex'));
}

type Active = { config: ApiProviderConfig; source: Exclude<ProviderConfigSource, 'env'>; persistent: boolean };

export type ProviderDeskOptions = {
  dataDir: string;
  keyStore: ProviderKeyStore;
  /** Providers set by the environment at start-up. Shown as `env`; the page cannot change or remove them. */
  fromEnv: ApiProviders;
  /** Turns a provider on with its settings, or off with null, in every engine router and in the admission registry. */
  apply(kind: ApiEngineKind, config: ApiProviderConfig | null): Promise<void>;
  /** Asks the configured local server again for its state and models. */
  probeLocal?(): Promise<void>;
  /** Told after each change, so the pages read the view and the provider list again. */
  onChange?(): void;
  log?(entry: Record<string, unknown>): void;
};

/**
 * Builds the switch that turns a provider on or off while the server runs: the chat and document routers each get
 * their own engine, and its chat and document calls get their admission ceilings.
 */
export function providerSwitch(options: {
  routers: readonly EngineRouter[];
  admission: Pick<Admission, 'enableApiProvider'>;
  createEngine?: (kind: ApiEngineKind, config: ApiProviderConfig) => Engine;
}): Pick<ProviderDeskOptions, 'apply' | 'probeLocal'> {
  const createEngine = options.createEngine ?? ((kind, config) => createApiEngine({ provider: kind, ...config }));
  // Every router builds its own engine from the same settings, so the first one speaks for the state shown on the page.
  const probeLocal = async () => {
    await options.routers[0]?.engineFor('local')?.catalog();
  };
  return {
    probeLocal,
    async apply(kind, config) {
      if (!config) {
        await Promise.all(options.routers.map(router => router.removeEngine(kind)));
        return;
      }
      options.admission.enableApiProvider(kind);
      await Promise.all(options.routers.map(router => router.setEngine(kind, createEngine(kind, config))));
      if (kind === 'local') await probeLocal();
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

export function createProviderDesk(options: ProviderDeskOptions): ProviderDesk {
  const { dataDir, keyStore, fromEnv } = options;
  const log = options.log ?? (() => {});
  const file = join(dataDir, PROVIDERS_FILE);
  const active = new Map<ApiEngineKind, Active>();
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
    if (!settings.local) {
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

  function view(): ProvidersConfigView {
    return {
      vaultPersistent: keyStore.persistent,
      providers: API_ENGINE_KINDS.map((provider): ProviderConfigView => {
        const env = fromEnv[provider];
        const saved = active.get(provider);
        const config = env ?? saved?.config;
        const shown = provider === 'local' && config ? { baseUrl: config.baseUrl, ...(config.model ? { model: config.model } : {}) } : {};
        if (env) return { provider, configured: true, source: 'env', persistent: true, ...shown };
        if (saved) return { provider, configured: true, source: saved.source, persistent: saved.persistent, ...shown };
        return { provider, configured: false, source: null, persistent: false };
      }),
    };
  }

  const ok = (): ProviderDeskReply => ({ status: 200, body: { ok: true, ...view() } });

  function refuseEnv(kind: ApiEngineKind): void {
    if (fromEnv[kind]) {
      throw new Refused(409, `${PROVIDER_LABELS[kind]} est réglé par une variable d’environnement du serveur. Changez-la à cet endroit, puis redémarrez EzraBot. Rien n’a été modifié.`);
    }
  }

  /** Persists the key in the keyring, or in session memory when the keyring is unavailable. */
  async function keep(kind: ApiEngineKind, apiKey: string): Promise<'vault' | 'session'> {
    try {
      return await keyStore.save(apiKey, kind);
    } catch {
      throw new Refused(503, 'Le trousseau du système n’a pas pu enregistrer la clé. Rien n’a été modifié. Réessayez.');
    }
  }

  async function forget(kind: ApiEngineKind): Promise<void> {
    try {
      await keyStore.remove(kind);
    } catch {
      throw new Refused(503, 'Le trousseau du système n’a pas pu retirer la clé. Réessayez.');
    }
  }

  async function saveCloud(kind: Exclude<ApiEngineKind, 'local'>, rawKey: string): Promise<void> {
    const apiKey = rawKey.trim();
    if (!PROVIDER_KEY_PATTERN.test(apiKey)) {
      throw new Refused(422, `La clé ${PROVIDER_LABELS[kind]} est invalide : collez la clé entière, de 8 à 256 caractères visibles, sans espace.`);
    }
    const source = await keep(kind, apiKey);
    const config: ApiProviderConfig = { apiKey, baseUrl: API_PROVIDER_ENV[kind].base };
    await options.apply(kind, config);
    active.set(kind, { config, source, persistent: source === 'vault' });
  }

  function restoreSettings(previous: SettingsFile): void {
    try {
      writeSettings(previous);
      log({ event: 'providers', action: 'rollback', provider: 'local', ok: true });
    } catch {
      log({ event: 'providers', action: 'rollback', provider: 'local', ok: false });
    }
  }

  function writeSettingsOrRefuse(settings: SettingsFile, pending = ''): void {
    try {
      writeSettings(settings, pending);
    } catch {
      throw new Refused(503, 'Les réglages du serveur local n’ont pas pu être enregistrés. Rien n’a été activé.');
    }
  }

  async function saveLocal(input: { baseUrl: string; model?: string | undefined; apiKey?: string | undefined }): Promise<void> {
    const key = input.apiKey?.trim();
    const model = input.model?.trim();
    let config: ApiProviderConfig;
    try {
      config = localProviderConfig({ url: input.baseUrl.trim(), ...(key ? { key } : {}), ...(model ? { model } : {}) }, LOCAL_FIELDS);
    } catch (error) {
      if (error instanceof ApiProviderConfigError) throw new Refused(422, error.message);
      throw error;
    }
    if (key && !PROVIDER_KEY_PATTERN.test(key)) throw new Refused(422, 'La clé du serveur local doit compter de 8 à 256 caractères visibles, sans espace.');
    const previousSettings = readSettings();
    const localSettings = (keyBinding?: string): SettingsFile => ({
      local: {
        baseUrl: config.baseUrl,
        ...(config.model ? { model: config.model } : {}),
        keyed: Boolean(keyBinding),
        ...(keyBinding ? { keyBinding } : {}),
      },
    });
    if (!key) {
      writeSettingsOrRefuse(localSettings());
      try {
        await forget('local');
      } catch (error) {
        restoreSettings(previousSettings);
        throw error;
      }
      await options.apply('local', config);
      active.set('local', { config, source: 'settings', persistent: true });
      return;
    }
    await keyStore.load('local');
    const hadVault = keyStore.persistent;
    const binding = bindLocalKey(key, config.baseUrl);
    writeSettingsOrRefuse(hadVault ? localSettings(binding) : {}, key);
    let source: 'vault' | 'session';
    try {
      source = await keep('local', key);
    } catch (error) {
      restoreSettings(previousSettings);
      throw error;
    }
    if (source === 'session' && hadVault) {
      writeSettingsOrRefuse({}, key);
    } else if (source === 'vault' && !hadVault) {
      try {
        writeSettings(localSettings(binding), key);
      } catch {
        try {
          await keyStore.remove('local');
        } catch {}
        throw new Refused(503, 'Les réglages du serveur local n’ont pas pu être enregistrés. Rien n’a été activé.');
      }
    }
    await options.apply('local', config);
    active.set('local', { config, source, persistent: source === 'vault' });
  }

  async function removeLocal(): Promise<void> {
    const previous = readSettings();
    try {
      writeSettings({});
    } catch {
      throw new Refused(503, 'Les réglages du serveur local n’ont pas pu être effacés. Rien n’a été modifié. Réessayez.');
    }
    try {
      await keyStore.remove('local');
    } catch {
      restoreSettings(previous);
      throw new Refused(503, 'Le trousseau du système n’a pas pu retirer la clé. Réessayez.');
    }
  }

  async function restoreOne(kind: ApiEngineKind, settings: SettingsFile, loadedKey: string | null): Promise<boolean> {
    if (kind !== 'local') {
      if (!loadedKey || !PROVIDER_KEY_PATTERN.test(loadedKey)) return false;
      const config = { apiKey: loadedKey, baseUrl: API_PROVIDER_ENV[kind].base };
      await options.apply(kind, config);
      active.set(kind, { config, source: 'vault', persistent: true });
      return true;
    }
    const saved = settings.local;
    if (!saved) return false;
    if (saved.keyed && (!loadedKey || !matchesLocalKey(loadedKey, saved.baseUrl, saved.keyBinding))) return false;
    const config = localProviderConfig({ url: saved.baseUrl, ...(loadedKey ? { key: loadedKey } : {}), ...(saved.model ? { model: saved.model } : {}) }, LOCAL_FIELDS);
    await options.apply('local', config);
    active.set('local', { config, source: loadedKey ? 'vault' : 'settings', persistent: true });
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

  return {
    restore: () => serial(async () => {
      const settings = readSettings();
      const candidates = API_ENGINE_KINDS.filter(kind => !fromEnv[kind]);
      const loaded = await Promise.all(candidates.map(async kind => {
        if (kind === 'local' && !settings.local?.keyed) return { kind, ok: true as const, key: null };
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
      if (!parsed.success) return Promise.resolve({ status: 422, body: { ok: false as const, message: 'Cette demande est incomplète ou invalide. Rien n’a été modifié.' } });
      const input = parsed.data;
      return guarded('save', async () => {
        refuseEnv(input.provider);
        if (input.provider === 'local') await saveLocal(input);
        else await saveCloud(input.provider, input.apiKey);
        log({ event: 'providers', action: 'save', provider: input.provider, ok: true, source: active.get(input.provider)?.source });
      });
    }),
    remove: body => serial(() => {
      const parsed = ProviderRemoveSchema.safeParse(body);
      if (!parsed.success) return Promise.resolve({ status: 422, body: { ok: false as const, message: 'Cette demande est incomplète ou invalide. Rien n’a été modifié.' } });
      const kind = parsed.data.provider;
      return guarded('remove', async () => {
        refuseEnv(kind);
        if (kind === 'local') await removeLocal();
        else await forget(kind);
        active.delete(kind);
        await options.apply(kind, null);
        log({ event: 'providers', action: 'remove', provider: kind, ok: true });
      });
    }),
    refresh: () => serial(() => guarded('refresh', async () => {
      if (!fromEnv.local && !active.has('local')) throw new Refused(409, 'Le serveur local n’est pas configuré. Rien n’a été vérifié.');
      await options.probeLocal?.();
    })),
  };
}
