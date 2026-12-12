import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { isAbsolute, join, normalize } from 'node:path';
import { z } from 'zod';
import type { AdmissionPolicy } from './admission-protocol.js';
import type { HonchoConfig } from './child-env.js';
import type { ChannelCredentials } from './channel-runtime.js';
import type { ChannelKind } from './channel-adapter.js';
import {
  IntegrationRemoveInputSchema,
  IntegrationSaveInputSchema,
  type BudgetConfigView,
  type IntegrationConfigSource,
  type IntegrationsConfigView,
  type IntegrationsDesk,
  type IntegrationsDeskReply,
  type IntegrationSaveInput,
} from './integrations-config-protocol.js';
import { bindKey, KEY_BINDING, matchesKeyBinding, type ProviderKeyStore, type VaultSlot } from './provider-key.js';
import { PROVIDER_KEY_PATTERN } from './tools-protocol.js';
import { searxngBase, type WebSearchConfig } from './web-search.js';

/**
 * The integrations the PC page configures while the server runs: Telegram and Slack, Honcho, the web search, the daily
 * budgets, Podman and the phone connection over HTTPS.
 *
 * Tokens and keys live only in the encrypted OS keyring of the desktop app or, without it, in this process's memory for
 * the session. They never reach `integrations.json`, `process.env`, a child process, a log or a reply. The file holds the
 * settings that are not secrets, and `keyed: true` for each section whose secret the keyring keeps, so a start-up loads
 * only those slots. Without the file, a start-up loads nothing and imports nothing.
 */

export const INTEGRATIONS_FILE = 'integrations.json';
const MAX_FILE_BYTES = 32 * 1024;

const SLACK_USER = /^[A-Z0-9]{2,64}$/;
const SLACK_APP_TOKEN = /^xapp-[A-Za-z0-9-]{1,250}$/;
const SLACK_BOT_TOKEN = /^xoxb-[A-Za-z0-9-]{1,250}$/;
const PREFIX = /^[a-zA-Z0-9_-]{1,40}$/;
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,511}$/;
const BUDGET_NAME = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)*$/;
const SEARCH_TIMEOUT = { min: 1_000, max: 30_000, fallback: 10_000 } as const;
const HONCHO_TIMEOUT = 8_000;
const MAX_PEM_BYTES = 256 * 1024;

const count = z.number().int().nonnegative();
const timeoutMs = z.number().int().min(1).max(120_000);
const SettingsSchema = z.strictObject({
  telegram: z.strictObject({ keyed: z.literal(true) }).optional(),
  slack: z.strictObject({ keyed: z.literal(true), botUserId: z.string().regex(SLACK_USER).optional() }).optional(),
  /** `keyBinding` ties the kept key to `baseUrl`: a file whose address changed never sends the key there. */
  honcho: z.strictObject({ keyed: z.literal(true), keyBinding: z.string().regex(KEY_BINDING), baseUrl: z.string().max(2048), workspacePrefix: z.string().regex(PREFIX), timeoutMs }).optional(),
  webSearch: z.discriminatedUnion('provider', [
    z.strictObject({ provider: z.literal('searxng'), baseUrl: z.string().max(2048), local: z.boolean(), timeoutMs }),
    z.strictObject({ provider: z.enum(['brave', 'tavily']), keyed: z.literal(true), timeoutMs }),
  ]).optional(),
  budgets: z.record(z.string().max(60).regex(BUDGET_NAME), z.strictObject({ callsPerDay: count.max(1_000_000), spendPerDayUsdMicros: count.nullable() })).optional(),
  /** No binary: the server runs only the Podman of `MINO_PODMAN_BIN` or `PATH`, never a path from this file. */
  podman: z.strictObject({ browserImage: z.string().regex(IMAGE).optional(), sandboxImage: z.string().regex(IMAGE).optional() }).optional(),
  mobile: z.strictObject({
    url: z.string().max(2048), certPath: z.string().max(4096), keyPath: z.string().max(4096), bind: z.string().max(256), allowedOrigins: z.array(z.string().max(2048)).max(32),
  }).optional(),
});
export type IntegrationsSettings = z.infer<typeof SettingsSchema>;
type Section = keyof IntegrationsSettings;

export type PodmanSettings = NonNullable<IntegrationsSettings['podman']>;
export type MobileSettings = { url: string; certPath: string; keyPath: string; bind: string; allowedOrigins: string[] };
/** The settings with the certificate and its key read once from their files: the phone server uses these bytes, never the paths. */
export type MobilePhone = { settings: MobileSettings; tls: { cert: string; key: string } };
type Budget = AdmissionPolicy['budgets'][string];

/** A refusal the page shows as is. */
export class IntegrationRefused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** What the environment set at start-up. Each such integration is shown as `env` and the page cannot change it. */
export type IntegrationsEnv = {
  telegram: boolean;
  slack: { botUserId?: string } | null;
  honcho: HonchoConfig | null;
  webSearch: WebSearchConfig | null;
  /** The budgets `MINO_BUDGETS` names. */
  budgets: ReadonlySet<string>;
  podman: PodmanSettings | null;
  /** The Podman binary the host trusts: `MINO_PODMAN_BIN`, else `podman`. Shown, never changed from the page. */
  podmanBin: string;
  mobile: MobileSettings | null;
  /** Every secret of the environment, so the file guard refuses any of them too. */
  secrets: readonly string[];
};

/** The running parts each change turns on, replaces or off. Each hook converges to the given state. */
export type IntegrationsRuntime = {
  channels: { setCredentials(credentials: ChannelCredentials): Promise<{ reason: string | null }>; removeCredentials(kind: ChannelKind): Promise<unknown> };
  honcho(config: HonchoConfig | null): Promise<void>;
  webSearch(config: WebSearchConfig | null): void;
  budgets: { policy(): AdmissionPolicy; setBudget(budget: string, ceiling: Budget): void; resetBudget(budget: string, fallback: Budget | null): void };
  /** The ceiling EzraBot ships for a budget, or null. */
  shippedBudget(budget: string): Budget | null;
  /** Applies the browser image; the sandbox image applies at the next start. */
  podman(settings: PodmanSettings | null): Promise<void>;
  /** Runs the host's Podman binary once. */
  checkPodman(): Promise<boolean>;
  /** Starts, restarts or stops the phone server. Throws `IntegrationRefused` when it cannot listen. */
  mobile(phone: MobilePhone | null): Promise<void>;
  mobileRunning(): boolean;
  close(): Promise<void>;
};

export type IntegrationsDeskOptions = {
  dataDir: string;
  keyStore: ProviderKeyStore;
  fromEnv: IntegrationsEnv;
  runtime: IntegrationsRuntime;
  /** The ports the phone connection must not take. */
  reservedPorts: readonly number[];
  /** The file as read once at start-up. Absent: `restore` reads it. */
  settings?: IntegrationsSettings;
  /** Told after each change, so the pages read the view again. */
  onChange?(): void;
  log?(entry: Record<string, unknown>): void;
};

type Kept = { source: 'vault' | 'session'; persistent: boolean };
/** Keyring slots as they were before a change: the previous secret, or null for an empty slot. */
type UndoValue = { kind: 'restore'; value: string } | { kind: 'remove' } | { kind: 'keep' };
type Undo = ReadonlyArray<readonly [VaultSlot, UndoValue]>;
type Active = {
  telegram: (Kept & { token: string }) | null;
  slack: (Kept & { appToken: string; botToken: string; botUserId?: string }) | null;
  honcho: (Kept & { config: HonchoConfig }) | null;
  /** A SearXNG search keeps no secret: it lives in the settings file. */
  webSearch: { config: WebSearchConfig; kept: Kept | null } | null;
};

function statOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Reads `integrations.json` once. A missing file costs one `lstat`; an unreadable one is logged and ignored. */
export function readIntegrationsSettings(dataDir: string, log: (entry: Record<string, unknown>) => void = () => {}): IntegrationsSettings {
  const file = join(dataDir, INTEGRATIONS_FILE);
  try {
    const found = statOrNull(file);
    if (!found) return {};
    if (!found.isFile() || found.size > MAX_FILE_BYTES) throw new Error('not a small regular file');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const parsed = SettingsSchema.safeParse(JSON.parse(readFileSync(fd, 'utf8')));
      if (!parsed.success) throw new Error('unexpected content');
      return parsed.data;
    } finally {
      closeSync(fd);
    }
  } catch {
    log({ event: 'integrations', action: 'settings-read', ok: false });
    return {};
  }
}

// Meaning checks, shared by a save and a restore.

function checkSecret(raw: string, label: string): string {
  const value = raw.trim();
  if (!PROVIDER_KEY_PATTERN.test(value)) throw new IntegrationRefused(422, `${label} est invalide : collez la valeur entière, de 8 à 256 caractères visibles, sans espace.`);
  return value;
}

function checkHonchoUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new IntegrationRefused(422, 'L’adresse Honcho doit être une adresse https complète.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || /[?#]/.test(raw)) {
    throw new IntegrationRefused(422, 'L’adresse Honcho doit être une adresse https, sans identifiant, paramètre ni fragment.');
  }
  return url.href;
}

function checkSearchTimeout(value: number | undefined): number {
  if (value === undefined) return SEARCH_TIMEOUT.fallback;
  if (value < SEARCH_TIMEOUT.min || value > SEARCH_TIMEOUT.max) throw new IntegrationRefused(422, 'Le délai de la recherche va de 1 000 à 30 000 ms.');
  return value;
}

function checkSearxng(raw: string, local: boolean): string {
  const base = searxngBase(raw.trim(), local);
  if (!base) {
    throw new IntegrationRefused(422, local
      ? 'Une instance SearXNG locale doit avoir une adresse http ou https sur cette machine (127.0.0.1, ::1 ou localhost).'
      : 'L’instance SearXNG doit avoir une adresse https publique, sans identifiant, paramètre ni fragment.');
  }
  return base;
}

function checkImage(raw: string | undefined, label: string): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!IMAGE.test(value)) throw new IntegrationRefused(422, `${label} doit être une référence d’image valide, sans espace ni tiret au début.`);
  return value;
}

function checkOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new IntegrationRefused(422, 'Une origine autorisée doit être une adresse http ou https complète.');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new IntegrationRefused(422, 'Une origine autorisée doit être une origine http ou https, sans chemin ni identifiant.');
  }
  return url.origin;
}

/** Reads a certificate file once, through one descriptor: the bytes checked are the bytes the phone server gets. */
function readPem(raw: string, label: string): { path: string; text: string } {
  const path = raw.trim();
  if (!isAbsolute(path) || normalize(path) !== path || /\0/.test(path)) throw new IntegrationRefused(422, `${label} doit être un chemin absolu, sans « .. ».`);
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO in place of the file never holds the server.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    throw new IntegrationRefused(422, missing ? `${label} doit désigner un fichier ordinaire existant.` : `${label} n’est pas lisible par EzraBot.`);
  }
  try {
    const found = fstatSync(fd);
    if (!found.isFile() || found.size < 1 || found.size > MAX_PEM_BYTES) throw new IntegrationRefused(422, `${label} doit désigner un fichier ordinaire existant, de 256 Kio au plus.`);
    return { path, text: readFileSync(fd, 'utf8') };
  } catch (error) {
    throw error instanceof IntegrationRefused ? error : new IntegrationRefused(422, `${label} n’est pas lisible par EzraBot.`);
  } finally {
    closeSync(fd);
  }
}

function checkMobile(input: { url: string; certPath: string; keyPath: string; bind?: string | undefined; allowedOrigins?: readonly string[] | undefined }, reserved: readonly number[]): MobilePhone {
  let url: URL;
  try {
    url = new URL(input.url.trim());
  } catch {
    throw new IntegrationRefused(422, 'L’adresse du téléphone doit être une origine https complète, par exemple https://192.168.1.20:4443.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new IntegrationRefused(422, 'L’adresse du téléphone doit contenir uniquement une origine https.');
  }
  const port = Number(url.port || 443);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || reserved.includes(port)) {
    throw new IntegrationRefused(422, 'Choisissez pour le téléphone un port entre 1024 et 65535, distinct de ceux d’EzraBot.');
  }
  const bind = input.bind?.trim() || '127.0.0.1';
  if (!isIP(bind)) throw new IntegrationRefused(422, 'L’adresse d’écoute doit être une adresse IP, par exemple 127.0.0.1 ou 0.0.0.0.');
  const allowedOrigins = [...new Set((input.allowedOrigins ?? []).map(checkOrigin))];
  const cert = readPem(input.certPath, 'Le certificat');
  const key = readPem(input.keyPath, 'La clé du certificat');
  return { settings: { url: url.origin, certPath: cert.path, keyPath: key.path, bind, allowedOrigins }, tls: { cert: cert.text, key: key.text } };
}

const ENV_MESSAGE: Record<Section | 'budget', string> = {
  telegram: 'Telegram est réglé par une variable d’environnement du serveur',
  slack: 'Slack est réglé par des variables d’environnement du serveur',
  honcho: 'Honcho est réglé par des variables d’environnement du serveur',
  webSearch: 'La recherche web est réglée par MINO_WEB_SEARCH',
  budgets: 'Ce budget est réglé par MINO_BUDGETS',
  budget: 'Ce budget est réglé par MINO_BUDGETS',
  podman: 'Podman est réglé par des variables d’environnement du serveur',
  mobile: 'La connexion téléphone est réglée par des variables d’environnement du serveur',
};

export function createIntegrationsDesk(options: IntegrationsDeskOptions): IntegrationsDesk {
  const { dataDir, keyStore, fromEnv, runtime } = options;
  const log = options.log ?? (() => {});
  const file = join(dataDir, INTEGRATIONS_FILE);
  let settings: IntegrationsSettings = {};
  const active: Active = { telegram: null, slack: null, honcho: null, webSearch: null };
  let podmanAvailable: boolean | null = null;
  let mobileError: string | null = null;
  let closed = false;
  /** One change at a time: two pages saving at once never interleave a keyring write and a restart. */
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const kept = (source: 'vault' | 'session'): Kept => ({ source, persistent: source === 'vault' });

  function secrets(): string[] {
    return [
      ...fromEnv.secrets,
      ...(active.telegram ? [active.telegram.token] : []),
      ...(active.slack ? [active.slack.appToken, active.slack.botToken] : []),
      ...(active.honcho ? [active.honcho.config.apiKey] : []),
      ...(active.webSearch?.config.provider === 'brave' || active.webSearch?.config.provider === 'tavily' ? [active.webSearch.config.apiKey] : []),
    ].filter(Boolean);
  }

  /** Written whole, 0600, through a temporary file renamed over the old one. Refuses any content that holds a secret. */
  function writeSettings(next: IntegrationsSettings, pending: readonly string[]): void {
    const clean = Object.fromEntries(Object.entries(SettingsSchema.parse(next)).filter(([, value]) => value !== undefined && !(typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0)));
    const text = JSON.stringify(clean, null, 2) + '\n';
    if ([...pending, ...secrets()].some(secret => secret && text.includes(secret))) throw new Error('integrations.json would contain a secret');
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error('integrations.json too large');
    const found = statOrNull(file);
    if (found && !found.isFile()) throw new Error('integrations.json is not a regular file');
    if (!Object.keys(clean).length) {
      if (found) unlinkSync(file);
      settings = {};
      return;
    }
    const temp = join(dataDir, `.${INTEGRATIONS_FILE}.${randomBytes(8).toString('hex')}.tmp`);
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
    settings = clean as IntegrationsSettings;
  }

  function commit<K extends Section>(section: K, value: IntegrationsSettings[K] | undefined, pending: readonly string[] = []): void {
    try {
      writeSettings({ ...settings, [section]: value }, pending);
    } catch {
      throw new IntegrationRefused(503, 'Les réglages n’ont pas pu être enregistrés sur ce PC. Rien n’a été modifié.');
    }
  }

  /** Puts the keyring back as it was before a failed change: restores known secrets, removes fresh ones, leaves unreadable ones untouched. */
  async function putBack(undo: Undo): Promise<void> {
    for (const [slot, entry] of undo) {
      if (entry.kind === 'keep') continue;
      try {
        if (entry.kind === 'restore') await keyStore.save(entry.value, slot);
        else await keyStore.remove(slot);
      } catch {
        log({ event: 'integrations', action: 'rollback', slot, ok: false });
      }
    }
  }

  /** Puts a section of the file back after a later step failed. Best effort, like `putBack`. */
  function restoreSettings<K extends Section>(section: K, value: IntegrationsSettings[K] | undefined): void {
    try {
      writeSettings({ ...settings, [section]: value }, []);
    } catch {
      log({ event: 'integrations', action: 'rollback', section, ok: false });
    }
  }

  /**
   * Builds the rollback list before mutating vault slots. When a section is recorded as keyed on disk
   * but was not restored into `active`, re-read each slot first. On save/rotation (`allowUnreadable: false`),
   * a `null` read on a keyed slot refuses with 503 before touching any slot so an unreadable token is never
   * overwritten without a rollback value. On explicit removal (`allowUnreadable: true`), unreadable slots are
   * marked `keep` and deleted only after `integrations.json` commits cleanly.
   */
  async function vaultUndo(
    slots: readonly VaultSlot[],
    known: Partial<Record<VaultSlot, string>>,
    mayExistInVault: boolean,
    allowUnreadable = false,
  ): Promise<Undo> {
    const entries: Array<readonly [VaultSlot, UndoValue]> = [];
    for (const slot of slots) {
      const value = known[slot];
      if (value !== undefined) {
        entries.push([slot, { kind: 'restore', value }]);
        continue;
      }
      if (!mayExistInVault) {
        entries.push([slot, { kind: 'remove' }]);
        continue;
      }
      let stored: string | null;
      try {
        stored = await keyStore.load(slot);
      } catch {
        throw new IntegrationRefused(503, 'Le trousseau du système n’a pas pu relire les secrets existants. Rien n’a été modifié. Réessayez.');
      }
      if (stored !== null) entries.push([slot, { kind: 'restore', value: stored }]);
      else if (!allowUnreadable) {
        throw new IntegrationRefused(503, 'Un secret existant n’a pas pu être relu dans le trousseau. Retirez d’abord cette intégration avant d’enregistrer de nouveaux secrets.');
      } else entries.push([slot, { kind: 'keep' }]);
    }
    return entries;
  }

  /**
   * Keeps every secret in the keyring, or in session memory when it has none. The source is `vault` only when all went there.
   * A failed write puts back only the slots already written, so the keyring never keeps half of a change.
   */
  async function keep(entries: ReadonlyArray<readonly [VaultSlot, string]>, undo: Undo): Promise<'vault' | 'session'> {
    const undoBySlot = new Map(undo);
    const written: Array<readonly [VaultSlot, UndoValue]> = [];
    try {
      const sources = [];
      for (const [slot, value] of entries) {
        sources.push(await keyStore.save(value, slot));
        written.push([slot, undoBySlot.get(slot) ?? { kind: 'remove' }]);
      }
      return sources.every(source => source === 'vault') ? 'vault' : 'session';
    } catch {
      await putBack(written);
      throw new IntegrationRefused(503, 'Le trousseau du système n’a pas pu enregistrer le secret. Rien n’a été modifié. Réessayez.');
    }
  }

  async function forget(slots: readonly VaultSlot[]): Promise<void> {
    for (const slot of slots) await keyStore.remove(slot);
  }

  /**
   * Takes a keyed section off: removes restorable slots first, commits `integrations.json`, and only then
   * cleans up any unreadable (`keep`) slots. Any failure before commit restores every removed slot and never
   * touches an unreadable slot.
   */
  async function removeKeyed(section: Section, undo: Undo): Promise<void> {
    const restorable = undo.filter(([, entry]) => entry.kind !== 'keep');
    const unreadable = undo.filter(([, entry]) => entry.kind === 'keep').map(([slot]) => slot);
    const removed: Array<readonly [VaultSlot, UndoValue]> = [];
    try {
      for (const entry of restorable) {
        await keyStore.remove(entry[0]);
        removed.push(entry);
      }
    } catch {
      await putBack(removed);
      throw new IntegrationRefused(503, 'Le trousseau du système n’a pas pu retirer le secret. Rien n’a été modifié. Réessayez.');
    }
    try {
      commit(section, undefined);
    } catch (error) {
      await putBack(removed);
      throw error;
    }
    for (const slot of unreadable) {
      await keyStore.remove(slot).catch(() => log({ event: 'integrations', action: 'forget', section, slot, ok: false }));
    }
  }

  function refuseEnv(section: Section | 'budget', locked: boolean): void {
    if (locked) throw new IntegrationRefused(409, `${ENV_MESSAGE[section]}. Changez-la à cet endroit, puis redémarrez EzraBot. Rien n’a été modifié.`);
  }

  // Views.

  const credentialView = (env: boolean, saved: Kept | null) =>
    env ? { configured: true, source: 'env' as const, persistent: true }
      : saved ? { configured: true, source: saved.source, persistent: saved.persistent }
        : { configured: false, source: null, persistent: false };

  function budgetsView(): BudgetConfigView[] {
    const policy = runtime.budgets.policy();
    const names = [...new Set([...Object.keys(policy.budgets), ...Object.keys(settings.budgets ?? {})])].sort();
    return names.flatMap(budget => {
      const ceiling = policy.budgets[budget];
      if (!ceiling) return [];
      const env = fromEnv.budgets.has(budget);
      return [{
        budget,
        callsPerDay: ceiling.callsPerDay,
        spendPerDayUsdMicros: ceiling.spendPerDay?.currency === 'USD' ? ceiling.spendPerDay.micros : null,
        source: env ? 'env' as const : settings.budgets?.[budget] ? 'settings' as const : 'default' as const,
        editable: !env,
        capabilities: Object.entries(policy.capabilities).filter(([, declared]) => declared.budget === budget).map(([capability]) => capability).sort(),
      }];
    });
  }

  function view(): IntegrationsConfigView {
    const honcho = fromEnv.honcho ?? active.honcho?.config;
    const search = fromEnv.webSearch ?? active.webSearch?.config;
    const podman = fromEnv.podman ?? settings.podman;
    const mobile = fromEnv.mobile ?? settings.mobile;
    const settingsSource = (env: unknown, saved: unknown): IntegrationConfigSource | null => (env ? 'env' : saved ? 'settings' : null);
    const searchKept = fromEnv.webSearch ? null : active.webSearch?.kept ?? null;
    return {
      vaultPersistent: keyStore.persistent,
      channels: {
        telegram: credentialView(fromEnv.telegram, active.telegram),
        slack: {
          ...credentialView(fromEnv.slack !== null, active.slack),
          ...((fromEnv.slack ?? active.slack)?.botUserId ? { botUserId: (fromEnv.slack ?? active.slack)?.botUserId } : {}),
        },
      },
      honcho: {
        ...credentialView(fromEnv.honcho !== null, active.honcho),
        ...(honcho ? { baseUrl: honcho.baseUrl, workspacePrefix: honcho.workspacePrefix, timeoutMs: honcho.timeoutMs } : {}),
      },
      webSearch: {
        ...(fromEnv.webSearch ? credentialView(true, null)
          : search ? { configured: true, source: searchKept?.source ?? 'settings', persistent: searchKept?.persistent ?? true }
            : credentialView(false, null)),
        ...(search ? { provider: search.provider, timeoutMs: search.timeoutMs } : {}),
        ...(search?.provider === 'searxng' ? { baseUrl: search.baseUrl, local: search.local } : {}),
      },
      budgets: budgetsView(),
      podman: {
        configured: Boolean(podman), source: settingsSource(fromEnv.podman, settings.podman),
        ...(podman?.browserImage ? { browserImage: podman.browserImage } : {}),
        ...(podman?.sandboxImage ? { sandboxImage: podman.sandboxImage } : {}),
        podmanBin: fromEnv.podmanBin,
        podmanAvailable,
      },
      mobile: {
        configured: Boolean(mobile), source: settingsSource(fromEnv.mobile, settings.mobile),
        running: fromEnv.mobile ? true : runtime.mobileRunning(),
        ...(mobile ? { url: mobile.url, certPath: mobile.certPath, keyPath: mobile.keyPath, bind: mobile.bind } : {}),
        allowedOrigins: mobile?.allowedOrigins ?? [],
        lastError: fromEnv.mobile ? null : mobileError,
      },
    };
  }

  // Saves.

  async function saveTelegram(rawToken: string): Promise<void> {
    refuseEnv('telegram', fromEnv.telegram);
    const token = checkSecret(rawToken, 'Le jeton Telegram');
    const previous = active.telegram;
    const undo = await vaultUndo(['telegram'], previous?.source === 'vault' ? { telegram: previous.token } : {}, Boolean(settings.telegram?.keyed));
    const source = await keep([['telegram', token]], undo);
    try {
      const status = await runtime.channels.setCredentials({ kind: 'telegram', token });
      if (status.reason?.startsWith('Configuration refusée')) throw new IntegrationRefused(422, `Telegram a refusé ce jeton. ${status.reason}`);
      commit('telegram', source === 'vault' ? { keyed: true } : undefined, [token]);
    } catch (error) {
      await (previous ? runtime.channels.setCredentials({ kind: 'telegram', token: previous.token }) : runtime.channels.removeCredentials('telegram')).catch(() => undefined);
      await putBack(undo);
      throw error;
    }
    active.telegram = { token, ...kept(source) };
  }

  async function saveSlack(input: { appToken?: string | undefined; botToken?: string | undefined; botUserId?: string | undefined }): Promise<void> {
    refuseEnv('slack', fromEnv.slack !== null);
    const previous = active.slack;
    const appToken = input.appToken === undefined ? previous?.appToken : checkSecret(input.appToken, 'Le jeton d’application Slack');
    const botToken = input.botToken === undefined ? previous?.botToken : checkSecret(input.botToken, 'Le jeton de bot Slack');
    if (!appToken || !botToken) throw new IntegrationRefused(422, 'Une première configuration Slack exige le jeton d’application (xapp-) et le jeton de bot (xoxb-).');
    if (!SLACK_APP_TOKEN.test(appToken)) throw new IntegrationRefused(422, 'Le jeton d’application Slack doit commencer par xapp-.');
    if (!SLACK_BOT_TOKEN.test(botToken)) throw new IntegrationRefused(422, 'Le jeton de bot Slack doit commencer par xoxb-.');
    const botUserId = input.botUserId === undefined ? previous?.botUserId : input.botUserId.trim() || undefined;
    if (botUserId !== undefined && !SLACK_USER.test(botUserId)) throw new IntegrationRefused(422, 'L’identifiant du bot Slack doit être fait de majuscules et de chiffres, par exemple U012ABCDEF.');
    const changed: Array<readonly [VaultSlot, string]> = [
      ...(appToken !== previous?.appToken ? [['slack-app', appToken] as const] : []),
      ...(botToken !== previous?.botToken ? [['slack-bot', botToken] as const] : []),
    ];
    const vaulted = previous?.source === 'vault';
    const undo = await vaultUndo(
      changed.map(([slot]) => slot),
      vaulted ? { 'slack-app': previous.appToken, 'slack-bot': previous.botToken } : {},
      Boolean(settings.slack?.keyed),
    );
    const source = changed.length ? await keep(changed, undo) : previous?.source ?? 'session';
    const merged = changed.length && previous && previous.source !== source ? 'session' : source;
    const credentials = { kind: 'slack' as const, appToken, botToken, ...(botUserId ? { botUserId } : {}) };
    try {
      const status = await runtime.channels.setCredentials(credentials);
      if (status.reason?.startsWith('Configuration refusée')) throw new IntegrationRefused(422, `Slack a refusé ces jetons. ${status.reason}`);
      commit('slack', merged === 'vault' ? { keyed: true, ...(botUserId ? { botUserId } : {}) } : undefined, [appToken, botToken]);
    } catch (error) {
      await (previous ? runtime.channels.setCredentials({ kind: 'slack', appToken: previous.appToken, botToken: previous.botToken, ...(previous.botUserId ? { botUserId: previous.botUserId } : {}) })
        : runtime.channels.removeCredentials('slack')).catch(() => undefined);
      await putBack(undo);
      throw error;
    }
    active.slack = { appToken, botToken, ...(botUserId ? { botUserId } : {}), ...kept(merged) };
  }

  async function saveHoncho(input: { baseUrl: string; workspacePrefix: string; apiKey?: string | undefined; timeoutMs?: number | undefined }): Promise<void> {
    refuseEnv('honcho', fromEnv.honcho !== null);
    const previous = active.honcho;
    const baseUrl = checkHonchoUrl(input.baseUrl);
    // A kept key goes only to the address it was saved for.
    if (input.apiKey === undefined && previous && previous.config.baseUrl !== baseUrl) {
      throw new IntegrationRefused(422, 'Une nouvelle adresse Honcho exige de saisir de nouveau sa clé API. Rien n’a été modifié.');
    }
    const apiKey = input.apiKey === undefined ? previous?.config.apiKey : checkSecret(input.apiKey, 'La clé Honcho');
    if (!apiKey) throw new IntegrationRefused(422, 'Une première configuration Honcho exige sa clé API.');
    const config: HonchoConfig = { baseUrl, apiKey, workspacePrefix: input.workspacePrefix, timeoutMs: input.timeoutMs ?? previous?.config.timeoutMs ?? HONCHO_TIMEOUT };
    const undo = apiKey !== previous?.config.apiKey
      ? await vaultUndo(['honcho'], previous?.source === 'vault' ? { honcho: previous.config.apiKey } : {}, Boolean(settings.honcho?.keyed))
      : [];
    const source = undo.length ? await keep([['honcho', apiKey]], undo) : previous?.source ?? 'session';
    const saved = settings.honcho;
    // The file and the keyring hold the change before Honcho runs: a new address gets no call that a restart would not keep.
    try {
      commit('honcho', source === 'vault' ? { keyed: true, keyBinding: bindKey(apiKey, baseUrl), baseUrl, workspacePrefix: config.workspacePrefix, timeoutMs: config.timeoutMs } : undefined, [apiKey]);
    } catch (error) {
      await putBack(undo);
      throw error;
    }
    try {
      await runtime.honcho(config);
    } catch (error) {
      restoreSettings('honcho', saved);
      await runtime.honcho(previous?.config ?? null).catch(() => undefined);
      await putBack(undo);
      throw error instanceof IntegrationRefused ? error : new IntegrationRefused(422, 'Honcho n’a pas pu être activé avec ces réglages. Rien n’a été modifié.');
    }
    active.honcho = { config, ...kept(source) };
  }

  async function saveWebSearch(input: Extract<IntegrationSaveInput, { section: 'webSearch' }>): Promise<void> {
    refuseEnv('webSearch', fromEnv.webSearch !== null);
    const previous = active.webSearch;
    const timeout = checkSearchTimeout(input.timeoutMs ?? previous?.config.timeoutMs);
    const previousKey = previous?.config.provider === 'brave' || previous?.config.provider === 'tavily' ? previous.config : null;
    let config: WebSearchConfig;
    let changed: Array<readonly [VaultSlot, string]> = [];
    if (input.provider === 'searxng') {
      const local = input.local ?? false;
      config = { provider: 'searxng', baseUrl: checkSearxng(input.baseUrl, local), local, timeoutMs: timeout };
    } else {
      const sameProvider = previousKey?.provider === input.provider ? previousKey : null;
      const apiKey = input.apiKey === undefined ? sameProvider?.apiKey : checkSecret(input.apiKey, input.provider === 'brave' ? 'La clé Brave' : 'La clé Tavily');
      if (!apiKey) throw new IntegrationRefused(422, `Indiquez la clé ${input.provider === 'brave' ? 'Brave' : 'Tavily'}.`);
      config = { provider: input.provider, apiKey, timeoutMs: timeout };
      if (apiKey !== sameProvider?.apiKey) changed = [[input.provider, apiKey]];
    }
    const savedSearch = settings.webSearch;
    const undo = await vaultUndo(
      changed.map(([slot]) => slot),
      previousKey && previous?.kept?.source === 'vault' ? { [previousKey.provider]: previousKey.apiKey } : {},
      Boolean(savedSearch && savedSearch.provider !== 'searxng' && savedSearch.provider === input.provider && savedSearch.keyed),
    );
    const source = changed.length ? await keep(changed, undo) : config.provider === 'searxng' ? null : previous?.kept?.source ?? 'session';
    // The key of the other provider leaves the keyring once the new search runs.
    const stale: VaultSlot[] = previousKey && previousKey.provider !== config.provider ? [previousKey.provider] : [];
    try {
      runtime.webSearch(config);
      commit('webSearch', config.provider === 'searxng'
        ? { provider: 'searxng', baseUrl: config.baseUrl, local: config.local, timeoutMs: config.timeoutMs }
        : source === 'vault' ? { provider: config.provider, keyed: true, timeoutMs: config.timeoutMs } : undefined, changed.map(([, value]) => value));
    } catch (error) {
      try {
        runtime.webSearch(previous?.config ?? null);
      } catch {}
      await putBack(undo);
      throw error instanceof IntegrationRefused ? error : new IntegrationRefused(422, 'La recherche web n’a pas pu être activée avec ces réglages. Rien n’a été modifié.');
    }
    active.webSearch = { config, kept: source ? kept(source) : null };
    if (stale.length) await forget(stale).catch(() => log({ event: 'integrations', action: 'forget', section: 'webSearch', ok: false }));
  }

  function saveBudget(input: { budget: string; callsPerDay: number; spendPerDayUsdMicros?: number | null | undefined }): void {
    refuseEnv('budget', fromEnv.budgets.has(input.budget));
    const current = runtime.budgets.policy().budgets[input.budget];
    const currentUsd = current?.spendPerDay?.currency === 'USD' ? current.spendPerDay.micros : null;
    const spend = input.spendPerDayUsdMicros === undefined ? currentUsd : input.spendPerDayUsdMicros;
    if (input.budget === 'compatible' && spend !== null) {
      throw new IntegrationRefused(422, 'La passerelle compatible OpenAI n’a pas de grille de prix connue : réglez uniquement son plafond d’appels par jour.');
    }
    if (spend !== null && !Number.isSafeInteger(spend)) throw new IntegrationRefused(422, 'Le plafond de dépense doit être un nombre entier de micro-dollars.');
    const keepsOtherCurrency = input.spendPerDayUsdMicros === undefined && current?.spendPerDay && current.spendPerDay.currency !== 'USD';
    const ceiling: Budget = {
      callsPerDay: input.callsPerDay,
      ...(spend !== null ? { spendPerDay: { currency: 'USD', micros: spend } } : keepsOtherCurrency && current?.spendPerDay ? { spendPerDay: current.spendPerDay } : {}),
    };
    commit('budgets', { ...settings.budgets, [input.budget]: { callsPerDay: input.callsPerDay, spendPerDayUsdMicros: spend } });
    runtime.budgets.setBudget(input.budget, ceiling);
  }

  async function savePodman(input: { browserImage?: string | undefined; sandboxImage?: string | undefined }): Promise<void> {
    refuseEnv('podman', fromEnv.podman !== null);
    const browserImage = checkImage(input.browserImage, 'L’image du navigateur');
    const sandboxImage = checkImage(input.sandboxImage, 'L’image du bac à sable');
    if (!browserImage && !sandboxImage) throw new IntegrationRefused(422, 'Indiquez au moins une image.');
    const next: PodmanSettings = { ...(browserImage ? { browserImage } : {}), ...(sandboxImage ? { sandboxImage } : {}) };
    const previous = settings.podman;
    commit('podman', next);
    try {
      await runtime.podman(next);
    } catch {
      restoreSettings('podman', previous);
      await runtime.podman(previous ?? null).catch(() => undefined);
      throw new IntegrationRefused(422, 'Le navigateur Podman n’a pas pu démarrer avec ces réglages. Rien n’a été modifié.');
    }
  }

  /** Starts the phone server again on the saved settings, reading their files anew, or stops it. Best effort. */
  async function restartMobile(saved: MobileSettings | undefined): Promise<void> {
    try {
      await runtime.mobile(saved ? checkMobile(saved, options.reservedPorts) : null);
    } catch {
      log({ event: 'integrations', action: 'rollback', section: 'mobile', ok: false });
    }
  }

  async function saveMobile(input: Extract<IntegrationSaveInput, { section: 'mobile' }>): Promise<void> {
    refuseEnv('mobile', fromEnv.mobile !== null);
    const next = checkMobile(input, options.reservedPorts);
    const previous = settings.mobile;
    try {
      await runtime.mobile(next);
    } catch (error) {
      await restartMobile(previous);
      throw error instanceof IntegrationRefused ? error : new IntegrationRefused(422, 'La connexion téléphone n’a pas pu démarrer. Vérifiez le certificat, sa clé et le port.');
    }
    try {
      commit('mobile', next.settings);
    } catch (error) {
      await restartMobile(previous);
      throw error;
    }
    mobileError = null;
  }

  async function save(input: IntegrationSaveInput): Promise<void> {
    switch (input.section) {
      case 'telegram': return saveTelegram(input.token);
      case 'slack': return saveSlack(input);
      case 'honcho': return saveHoncho(input);
      case 'webSearch': return saveWebSearch(input);
      case 'budget': return saveBudget(input);
      case 'podman': return savePodman(input);
      case 'mobile': return saveMobile(input);
    }
  }

  // Removals.

  async function remove(input: { section: 'budget'; budget: string } | { section: Exclude<Section, 'budgets'> }): Promise<void> {
    switch (input.section) {
      case 'budget': {
        refuseEnv('budget', fromEnv.budgets.has(input.budget));
        const { [input.budget]: _removed, ...rest } = settings.budgets ?? {};
        commit('budgets', rest);
        runtime.budgets.resetBudget(input.budget, runtime.shippedBudget(input.budget));
        return;
      }
      case 'telegram': {
        refuseEnv('telegram', fromEnv.telegram);
        const previous = active.telegram;
        const undo = await vaultUndo(['telegram'], previous?.source === 'vault' ? { telegram: previous.token } : {}, Boolean(settings.telegram?.keyed), true);
        await removeKeyed('telegram', undo);
        await runtime.channels.removeCredentials('telegram');
        active.telegram = null;
        return;
      }
      case 'slack': {
        refuseEnv('slack', fromEnv.slack !== null);
        const previous = active.slack;
        const vaulted = previous?.source === 'vault';
        const undo = await vaultUndo(
          ['slack-app', 'slack-bot'],
          vaulted ? { 'slack-app': previous.appToken, 'slack-bot': previous.botToken } : {},
          Boolean(settings.slack?.keyed),
          true,
        );
        await removeKeyed('slack', undo);
        await runtime.channels.removeCredentials('slack');
        active.slack = null;
        return;
      }
      case 'honcho': {
        refuseEnv('honcho', fromEnv.honcho !== null);
        const previous = active.honcho;
        const undo = await vaultUndo(['honcho'], previous?.source === 'vault' ? { honcho: previous.config.apiKey } : {}, Boolean(settings.honcho?.keyed), true);
        await removeKeyed('honcho', undo);
        await runtime.honcho(null);
        active.honcho = null;
        return;
      }
      case 'webSearch': {
        refuseEnv('webSearch', fromEnv.webSearch !== null);
        const previous = active.webSearch;
        const keyed = previous?.config.provider === 'brave' || previous?.config.provider === 'tavily' ? previous.config : null;
        const savedSearch = settings.webSearch;
        const savedSlot = savedSearch && savedSearch.provider !== 'searxng' && savedSearch.keyed ? savedSearch.provider : null;
        const slot = keyed?.provider ?? savedSlot;
        const undo = slot
          ? await vaultUndo([slot], keyed && previous?.kept?.source === 'vault' ? { [keyed.provider]: keyed.apiKey } : {}, Boolean(savedSlot === slot), true)
          : [];
        await removeKeyed('webSearch', undo);
        runtime.webSearch(null);
        active.webSearch = null;
        return;
      }
      case 'podman':
        refuseEnv('podman', fromEnv.podman !== null);
        commit('podman', undefined);
        await runtime.podman(null);
        podmanAvailable = null;
        return;
      case 'mobile':
        refuseEnv('mobile', fromEnv.mobile !== null);
        commit('mobile', undefined);
        await runtime.mobile(null);
        mobileError = null;
        return;
    }
  }

  // Start-up.

  /** The keyring slots the file says hold a secret, for the sections the environment leaves to the page. */
  function slotsToLoad(saved: IntegrationsSettings): VaultSlot[] {
    return [
      ...(saved.telegram && !fromEnv.telegram ? ['telegram' as const] : []),
      ...(saved.slack && !fromEnv.slack ? ['slack-app' as const, 'slack-bot' as const] : []),
      ...(saved.honcho && !fromEnv.honcho ? ['honcho' as const] : []),
      ...(saved.webSearch && saved.webSearch.provider !== 'searxng' && !fromEnv.webSearch ? [saved.webSearch.provider] : []),
    ];
  }

  async function restoreSection(section: Section, work: () => Promise<boolean | void> | boolean | void): Promise<Section | null> {
    try {
      return (await work()) === false ? null : section;
    } catch (error) {
      log({ event: 'integrations', action: 'restore', section, ok: false });
      if (section === 'mobile') mobileError = error instanceof IntegrationRefused ? error.message : 'La connexion téléphone n’a pas pu démarrer.';
      return null;
    }
  }

  async function restore(): Promise<void> {
    const saved = options.settings ?? readIntegrationsSettings(dataDir, log);
    settings = saved;
    const slots = slotsToLoad(saved);
    if (!slots.length && !saved.budgets && !saved.webSearch && !saved.podman && !saved.mobile) return;
    const loaded = new Map(await Promise.all(slots.map(async slot => [slot, await keyStore.load(slot).catch(() => null)] as const)));
    const key = (slot: VaultSlot) => {
      const value = loaded.get(slot);
      return value && PROVIDER_KEY_PATTERN.test(value) ? value : null;
    };
    const vault = kept('vault');
    const restored = await Promise.all([
      restoreSection('budgets', () => {
        if (!saved.budgets) return false;
        for (const [budget, ceiling] of Object.entries(saved.budgets)) {
          if (fromEnv.budgets.has(budget)) continue;
          const spendMicros = budget === 'compatible' ? null : ceiling.spendPerDayUsdMicros;
          runtime.budgets.setBudget(budget, { callsPerDay: ceiling.callsPerDay, ...(spendMicros === null ? {} : { spendPerDay: { currency: 'USD', micros: spendMicros } }) });
        }
      }),
      restoreSection('telegram', async () => {
        const token = saved.telegram && !fromEnv.telegram ? key('telegram') : null;
        if (!token) return false;
        await runtime.channels.setCredentials({ kind: 'telegram', token });
        active.telegram = { token, ...vault };
      }),
      restoreSection('slack', async () => {
        const [appToken, botToken] = saved.slack && !fromEnv.slack ? [key('slack-app'), key('slack-bot')] : [null, null];
        if (!appToken || !botToken || !SLACK_APP_TOKEN.test(appToken) || !SLACK_BOT_TOKEN.test(botToken)) return false;
        const botUserId = saved.slack?.botUserId;
        await runtime.channels.setCredentials({ kind: 'slack', appToken, botToken, ...(botUserId ? { botUserId } : {}) });
        active.slack = { appToken, botToken, ...(botUserId ? { botUserId } : {}), ...vault };
      }),
      restoreSection('honcho', async () => {
        const apiKey = saved.honcho && !fromEnv.honcho ? key('honcho') : null;
        if (!apiKey || !saved.honcho) return false;
        const baseUrl = checkHonchoUrl(saved.honcho.baseUrl);
        // A file whose address changed after the save never sends the kept key there.
        if (!matchesKeyBinding(apiKey, baseUrl, saved.honcho.keyBinding)) throw new IntegrationRefused(422, 'La clé Honcho ne correspond pas à cette adresse.');
        const config: HonchoConfig = { baseUrl, apiKey, workspacePrefix: saved.honcho.workspacePrefix, timeoutMs: saved.honcho.timeoutMs };
        await runtime.honcho(config);
        active.honcho = { config, ...vault };
      }),
      restoreSection('webSearch', () => {
        const search = fromEnv.webSearch ? undefined : saved.webSearch;
        if (!search) return false;
        const timeout = checkSearchTimeout(search.timeoutMs);
        let config: WebSearchConfig;
        if (search.provider === 'searxng') config = { provider: 'searxng', baseUrl: checkSearxng(search.baseUrl, search.local), local: search.local, timeoutMs: timeout };
        else {
          const apiKey = key(search.provider);
          if (!apiKey) return false;
          config = { provider: search.provider, apiKey, timeoutMs: timeout };
        }
        runtime.webSearch(config);
        active.webSearch = { config, kept: config.provider === 'searxng' ? null : vault };
      }),
      restoreSection('podman', async () => {
        if (!saved.podman || fromEnv.podman) return false;
        checkImage(saved.podman.browserImage, 'L’image du navigateur');
        await runtime.podman(saved.podman);
      }),
      restoreSection('mobile', async () => {
        if (!saved.mobile || fromEnv.mobile) return false;
        await runtime.mobile(checkMobile(saved.mobile, options.reservedPorts));
      }),
    ]);
    const names = restored.filter((section): section is Section => section !== null);
    if (names.length) log({ event: 'integrations', action: 'restore', restored: names });
  }

  const invalid = (): IntegrationsDeskReply => ({ status: 422, body: { ok: false, message: 'Cette demande est incomplète ou invalide. Rien n’a été modifié.' } });

  async function guarded(action: string, section: string, work: () => Promise<void> | void): Promise<IntegrationsDeskReply> {
    if (closed) return { status: 503, body: { ok: false, message: 'EzraBot s’arrête. Rien n’a été modifié.' } };
    try {
      await work();
    } catch (error) {
      if (error instanceof IntegrationRefused) {
        log({ event: 'integrations', action, section, ok: false, status: error.status });
        return { status: error.status, body: { ok: false, message: error.message } };
      }
      log({ event: 'integrations', action, section, ok: false, status: 500 });
      return { status: 500, body: { ok: false, message: 'L’intégration n’a pas pu être modifiée. Rien d’autre n’a changé.' } };
    }
    log({ event: 'integrations', action, section, ok: true });
    options.onChange?.();
    return { status: 200, body: { ok: true, ...view() } };
  }

  return {
    restore: () => serial(restore),
    view,
    save: body => serial(() => {
      const parsed = IntegrationSaveInputSchema.safeParse(body);
      if (!parsed.success) return Promise.resolve(invalid());
      return guarded('save', parsed.data.section, () => save(parsed.data));
    }),
    remove: body => serial(() => {
      const parsed = IntegrationRemoveInputSchema.safeParse(body);
      if (!parsed.success) return Promise.resolve(invalid());
      return guarded('remove', parsed.data.section, () => remove(parsed.data));
    }),
    checkPodman: () => serial(() => guarded('check', 'podman', async () => {
      podmanAvailable = await runtime.checkPodman().catch(() => false);
    })),
    close: () => serial(async () => {
      closed = true;
      await runtime.close();
    }),
  };
}
