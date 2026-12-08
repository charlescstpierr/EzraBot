import { Composio, ComposioToolInputRequiredError, ComposioRequestCancelledError, SessionPreset, type ToolRouterSession, type ConnectionRequestState } from '@composio/core';
import { classifyToolAction } from './approval-policy.js';
import { schemaSha256, type AccountFacts, type Pin, type RawToolFacts, type SendResult } from './tool-ledger.js';
import { ACCOUNT_STATUSES, type ServiceOption } from './tools-protocol.js';

export type ProviderErrorCategory = 'unauthorized' | 'not_found' | 'rate_limited' | 'timeout' | 'unavailable';

export class ProviderError extends Error {
  constructor(readonly category: ProviderErrorCategory) {
    super(`provider:${category}`);
  }
}

export type Provider = {
  catalog(signal?: AbortSignal): Promise<ServiceOption[]>;
  startLink(serviceId: string, alias: string, callbackUrl: string, signal?: AbortSignal): Promise<{ accountId: string; toolkit: string; redirectUrl: string }>;
  /** The account as the provider reports it for this space's owner, or null when the owner has no such account. */
  account(accountId: string, toolkit: string, signal?: AbortSignal): Promise<AccountFacts | null>;
  /** The raw catalogue of a session pinned to this account, optionally limited to some actions. */
  toolsFor(toolkit: string, accountId: string, only?: readonly string[], signal?: AbortSignal): Promise<RawToolFacts[]>;
  /**
   * Sends one approved action once. It never retries and never falls back to another execution path.
   * `requireReadOnly`: a rule approved it as a read, so the session that executes must still describe a read.
   */
  send(pin: Pin, args: Record<string, unknown>, options?: { requireReadOnly?: boolean; signal?: AbortSignal }): Promise<SendResult>;
};

type Sdk = InstanceType<typeof Composio>;
// SDK 0.29.0 declares a narrower session return type; its exported class includes request options.
type SdkSession = ToolRouterSession<never, never, never>;

export type SdkPort = {
  /** `create` is used only to open a Composio-managed OAuth 2 configuration for a service that has none yet. */
  authConfigs: Pick<Sdk['authConfigs'], 'list'> & Partial<Pick<Sdk['authConfigs'], 'create'>>;
  /** The provider's catalogue of toolkits. Without it the services are the existing configurations only. */
  toolkits?: { get(...args: Parameters<Sdk['toolkits']['get']>): ReturnType<Sdk['toolkits']['get']> };
  connectedAccounts: Pick<Sdk['connectedAccounts'], 'list'>;
  sessions: { create(...args: Parameters<Sdk['sessions']['create']>): Promise<SessionPort> };
  tools: Pick<Sdk['tools'], 'getRawToolRouterSessionTools'>;
};
export type SessionPort = Pick<SdkSession, 'sessionId' | 'execute'> & {
  authorize(...args: Parameters<SdkSession['authorize']>): Promise<ConnectionRequestState>;
};

const API_BASE_URL = 'https://backend.composio.dev';
const PAGE_LIMIT = 50;
const MAX_PAGES = 20;
/** A service offered without a configuration of the person's: Composio's own OAuth 2 app, opened at the first connection. */
const MANAGED_PREFIX = 'managed:';
const MANAGED_LIMIT = 50;
const MANAGED_TIMEOUT_MS = 8_000;
const TOOLKIT_SLUG = /^[a-z0-9_-]{1,63}$/;
const isInternalToolkit = (slug: string): boolean => slug.toLowerCase().startsWith('composio');

/**
 * The key is passed explicitly with a fixed address, and every other credential source is switched off:
 * the SDK otherwise reads the environment and a file in the home directory.
 */
export function createComposioSdk(apiKey: string): SdkPort {
  return new Composio({
    apiKey, userApiKey: null, orgApiKey: null, baseURL: API_BASE_URL,
    allowTracking: false, disableVersionCheck: true, logLevel: 'silent',
    dangerouslyAllowAutoUploadDownloadFiles: false, fileUploadDirs: false,
  });
}

function numericStatus(error: object): number | undefined {
  const record = error as Record<string, unknown>;
  if (typeof record.status === 'number') return record.status;
  if (typeof record.statusCode === 'number') return record.statusCode;
  return undefined;
}

/** Walks wrapped SDK errors (e.g. `error.cause.status`) so encapsulated 401/403 refusals are never downgraded. */
function categoryOf(error: unknown): ProviderErrorCategory {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current !== null && current !== undefined && !seen.has(current); depth += 1) {
    seen.add(current);
    if (current instanceof ProviderError) return current.category;
    if (current instanceof ComposioRequestCancelledError) return 'timeout';
    if (typeof current === 'object') {
      const status = numericStatus(current);
      if (status === 401 || status === 403) return 'unauthorized';
      if (status === 404) return 'not_found';
      if (status === 429) return 'rate_limited';
      current = 'cause' in current ? (current as { cause?: unknown }).cause : undefined;
    } else {
      break;
    }
  }
  return 'unavailable';
}

function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal): Promise<T> {
  if (outer?.aborted) return Promise.reject(new ProviderError('timeout'));
  const controller = new AbortController();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    };
    const onOuterAbort = () => {
      controller.abort();
      cleanup();
      reject(new ProviderError('timeout'));
    };
    outer?.addEventListener('abort', onOuterAbort, { once: true });
    const timer = setTimeout(() => {
      controller.abort();
      cleanup();
      reject(new ProviderError('timeout'));
    }, ms);
    void Promise.resolve()
      .then(() => work(controller.signal))
      .then(
        value => {
          cleanup();
          if (outer?.aborted || controller.signal.aborted) reject(new ProviderError('timeout'));
          else resolve(value);
        },
        (error: unknown) => {
          cleanup();
          reject(error);
        },
      );
  });
}

export function createComposioProvider(options: {
  sdk: SdkPort;
  ownerId: string;
  readTimeoutMs?: number;
  executeTimeoutMs?: number;
  managedTimeoutMs?: number;
}): Provider {
  const { sdk, ownerId } = options;
  const readTimeout = options.readTimeoutMs ?? 30_000;
  const executeTimeout = options.executeTimeoutMs ?? 120_000;
  const managedTimeout = options.managedTimeoutMs ?? Math.min(readTimeout, MANAGED_TIMEOUT_MS);
  /** Serialises per-toolkit managed Auth Config lookup/creation so concurrent clicks never create duplicates. */
  const pendingAuthConfigs = new Map<string, Promise<string>>();

  async function guarded<T>(body: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal): Promise<T> {
    try {
      return await within(readTimeout, body, outer);
    } catch (error) {
      throw new ProviderError(categoryOf(error));
    }
  }

  const pinnedSession = (toolkit: string, accountId: string, only: readonly string[] | undefined, signal: AbortSignal) =>
    sdk.sessions.create(ownerId, {
      sessionPreset: SessionPreset.DIRECT_TOOLS,
      toolkits: { enable: [toolkit] },
      ...(only ? { tools: { [toolkit]: { enable: [...only] } } } : {}),
      connectedAccounts: { [toolkit]: accountId },
      manageConnections: false,
      sandbox: { enable: false },
      proxyExecute: false,
    }, { signal });

  const rawTools = async (sessionId: string, signal: AbortSignal): Promise<RawToolFacts[]> =>
    (await sdk.tools.getRawToolRouterSessionTools(sessionId, undefined, { signal })).map(tool => ({
      slug: tool.slug,
      toolkit: tool.toolkit?.slug ?? '',
      name: tool.name,
      description: tool.description ?? '',
      tags: tool.tags ?? [],
      version: tool.version ?? null,
      inputSchema: tool.inputParameters ?? null,
    }));

  /**
   * Popular toolkits Composio connects with its own OAuth 2 app. Runs under its own independent timeout
   * after `authConfigs.list` finishes, so a slow optional lookup never discards existing configurations;
   * an unauthorized refusal or an aborted caller signal still propagates.
   */
  async function managedToolkits(outer?: AbortSignal): Promise<{ slug: string; name: string }[]> {
    if (!sdk.toolkits) return [];
    if (outer?.aborted) throw new ProviderError('timeout');
    try {
      const listed = await within(
        managedTimeout,
        signal => sdk.toolkits!.get({ managedBy: 'composio', sortBy: 'usage', limit: MANAGED_LIMIT }, { signal }),
        outer,
      );
      return listed
        .filter(item => TOOLKIT_SLUG.test(item.slug) && !isInternalToolkit(item.slug) && item.composioManagedAuthSchemes?.includes('OAUTH2'))
        .map(item => ({ slug: item.slug, name: item.name }));
    } catch (error) {
      const category = categoryOf(error);
      if (category === 'unauthorized' || outer?.aborted) throw new ProviderError(category === 'unauthorized' ? 'unauthorized' : 'timeout');
      return [];
    }
  }

  async function catalog(outer?: AbortSignal): Promise<ServiceOption[]> {
    const services = await guarded(async signal => {
      const list: ServiceOption[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const listed = await sdk.authConfigs.list({ showDisabled: false, limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) }, { signal });
        for (const config of listed.items) {
          if (config.status !== 'ENABLED') continue;
          if (!TOOLKIT_SLUG.test(config.toolkit.slug) || isInternalToolkit(config.toolkit.slug)) continue;
          const reason = config.authScheme !== 'OAUTH2'
            ? `Méthode de connexion non prise en charge ici (${config.authScheme ?? 'inconnue'}). Seul OAuth 2 est pris en charge.`
            : config.isEnabledForToolRouter === false ? 'Cette configuration n’est pas activée pour les sessions du fournisseur.' : null;
          list.push({ id: config.id, toolkit: config.toolkit.slug, name: config.name, connectable: reason === null, reason });
        }
        if (!listed.nextCursor) break;
        cursor = listed.nextCursor;
      }
      return list;
    }, outer);
    if (!sdk.authConfigs.create) return services;
    // Only a connectable OAuth 2 configuration deduplicates the managed option; an API_KEY config does not hide it.
    const connectableToolkits = new Set(services.filter(service => service.connectable).map(service => service.toolkit));
    for (const toolkit of await managedToolkits(outer)) {
      if (connectableToolkits.has(toolkit.slug)) continue;
      connectableToolkits.add(toolkit.slug);
      services.push({ id: MANAGED_PREFIX + toolkit.slug, toolkit: toolkit.slug, name: toolkit.name, connectable: true, reason: null });
    }
    return services;
  }

  /**
   * The configuration a connection uses. A managed service gets Composio's OAuth 2 app once, serialised per toolkit:
   * every page of enabled Auth Configs for that toolkit is checked so an existing OAuth 2 config is reused instead of duplicating.
   */
  async function authConfigFor(service: ServiceOption, signal: AbortSignal): Promise<string> {
    if (!service.id.startsWith(MANAGED_PREFIX)) return service.id;
    const create = sdk.authConfigs.create;
    if (!create) throw new ProviderError('not_found');
    const existingPending = pendingAuthConfigs.get(service.toolkit);
    if (existingPending) return existingPending;
    const work = (async () => {
      let cursor: string | undefined;
      let complete = false;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        if (signal.aborted) throw new ProviderError('timeout');
        const listed = await sdk.authConfigs.list(
          { toolkit: service.toolkit, showDisabled: false, limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
          { signal },
        );
        const existing = listed.items.find(
          config => config.toolkit.slug === service.toolkit && config.status === 'ENABLED' && config.authScheme === 'OAUTH2' && config.isEnabledForToolRouter !== false,
        );
        if (existing) return existing.id;
        if (!listed.nextCursor) {
          complete = true;
          break;
        }
        cursor = listed.nextCursor;
      }
      if (!complete) throw new ProviderError('unavailable');
      if (signal.aborted) throw new ProviderError('timeout');
      const created = await create.call(sdk.authConfigs, service.toolkit, { type: 'use_composio_managed_auth', name: `${service.name} (EzraBot)` }, { signal });
      return created.id;
    })();
    pendingAuthConfigs.set(service.toolkit, work);
    try {
      return await work;
    } finally {
      if (pendingAuthConfigs.get(service.toolkit) === work) pendingAuthConfigs.delete(service.toolkit);
    }
  }

  return {
    catalog,
    async startLink(serviceId, alias, callbackUrl, outer) {
      if (outer?.aborted) throw new ProviderError('timeout');
      const managed = serviceId.startsWith(MANAGED_PREFIX);
      const managedSlug = managed ? serviceId.slice(MANAGED_PREFIX.length) : null;
      if (managedSlug !== null && (!TOOLKIT_SLUG.test(managedSlug) || isInternalToolkit(managedSlug))) throw new ProviderError('not_found');
      const all = await catalog(outer);
      if (outer?.aborted) throw new ProviderError('timeout');
      const service = all.find(candidate => candidate.id === serviceId && candidate.connectable)
        ?? (managedSlug ? all.find(candidate => candidate.toolkit === managedSlug && candidate.connectable) : undefined);
      if (!service) throw new ProviderError('not_found');
      return guarded(async signal => {
        if (signal.aborted) throw new ProviderError('timeout');
        const authConfigId = await authConfigFor(service, signal);
        if (signal.aborted) throw new ProviderError('timeout');
        const session = await sdk.sessions.create(ownerId, {
          sessionPreset: SessionPreset.DIRECT_TOOLS,
          toolkits: { enable: [service.toolkit] },
          authConfigs: { [service.toolkit]: authConfigId },
          manageConnections: false,
          sandbox: { enable: false },
          proxyExecute: false,
        }, { signal });
        if (signal.aborted) throw new ProviderError('timeout');
        const request = await session.authorize(service.toolkit, { callbackUrl, alias }, { signal });
        if (!request.redirectUrl || !URL.canParse(request.redirectUrl) || new URL(request.redirectUrl).protocol !== 'https:') throw new ProviderError('unavailable');
        return { accountId: request.id, toolkit: service.toolkit, redirectUrl: request.redirectUrl };
      }, outer);
    },
    async account(accountId, toolkit, outer) {
      return guarded(async signal => {
        let cursor: string | undefined;
        for (let page = 0; page < MAX_PAGES; page += 1) {
          const listed = await sdk.connectedAccounts.list({ userIds: [ownerId], toolkitSlugs: [toolkit], limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) }, { signal });
          const found = listed.items.find(item => item.id === accountId);
          if (found) {
            const status = ACCOUNT_STATUSES.find(candidate => candidate === found.status);
            if (!status) throw new ProviderError('unavailable');
            return { id: found.id, toolkit: found.toolkit.slug, alias: found.alias?.trim() || found.wordId?.trim() || found.id, status: found.isDisabled ? 'INACTIVE' : status };
          }
          if (!listed.nextCursor) break;
          cursor = listed.nextCursor;
        }
        return null;
      }, outer);
    },
    async toolsFor(toolkit, accountId, only, outer) {
      return guarded(async signal => rawTools((await pinnedSession(toolkit, accountId, only, signal)).sessionId, signal), outer);
    },
    async send(pin, args, options) {
      if (options?.signal?.aborted) return { kind: 'not_sent', reason: 'session' };
      let session: SessionPort;
      let tools: RawToolFacts[];
      try {
        const opened = await within(readTimeout, signal => pinnedSession(pin.toolkit, pin.accountId, [pin.toolSlug], signal), options?.signal);
        session = opened;
        tools = await within(readTimeout, signal => rawTools(opened.sessionId, signal), options?.signal);
      } catch {
        return { kind: 'not_sent', reason: 'session' };
      }
      if (options?.signal?.aborted) return { kind: 'not_sent', reason: 'session' };
      // The check reads the session that will execute, because execute takes no version.
      const tool = tools.find(candidate => candidate.slug === pin.toolSlug);
      if (!tool || tool.toolkit !== pin.toolkit) return { kind: 'not_sent', reason: 'tool_absent' };
      if (!tool.version) return { kind: 'not_sent', reason: 'version_missing' };
      if (tool.version !== pin.version || schemaSha256(tool.inputSchema) !== pin.schemaSha256) return { kind: 'not_sent', reason: 'schema_changed' };
      if (options?.requireReadOnly && classifyToolAction(tool.slug, tool.description, tool.tags) !== 'read') return { kind: 'not_sent', reason: 'schema_changed' };
      if (options?.signal?.aborted) return { kind: 'not_sent', reason: 'session' };
      try {
        const result = await within(executeTimeout, signal => session.execute(pin.toolSlug, args, { account: pin.accountId }, { signal }), options?.signal);
        return { kind: result.resultType, data: result.data, error: result.error, logId: result.logId };
      } catch (error) {
        if (error instanceof ComposioToolInputRequiredError) return { kind: 'input_required' };
        if (error instanceof ProviderError || error instanceof ComposioRequestCancelledError) return { kind: 'unknown', category: 'timeout' };
        return { kind: 'unknown', category: error instanceof Error && error.name === 'ZodError' ? 'response' : 'transport' };
      }
    },
  };
}
