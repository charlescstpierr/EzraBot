import { isIP } from 'node:net';
import { z } from 'zod';
import { MODEL_ID, type ApiEngineKind } from './protocol.js';

const PROVIDER_VARIABLE = /^(COMPOSIO_|HONCHO_|EZRABOT_(TELEGRAM|SLACK)_|EZRABOT_SECRET_BRIDGE$|DBUS_SESSION_BUS_ADDRESS$|GNOME_KEYRING_|NODE_CHANNEL_|MINO_WEB_SEARCH$|BRAVE_API_KEY$|TAVILY_API_KEY$|OPENAI_API_KEY$|ANTHROPIC_API_KEY$|GEMINI_API_KEY$|XAI_API_KEY$|MINO_(OPENAI|ANTHROPIC|GEMINI|LOCAL|XAI|COMPATIBLE)_BASE_URL$|MINO_(LOCAL|COMPATIBLE)_(API_KEY|MODEL)$|MINO_DECISION_(BASE_URL|API_KEY|MODEL)$|MINO_XAI_OAUTH_(URL|CLIENT_ID)$)/i;

export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !PROVIDER_VARIABLE.test(name)));
}

export function takeProviderKey(env: NodeJS.ProcessEnv): string | null {
  const key = env.COMPOSIO_API_KEY?.trim();
  delete env.COMPOSIO_API_KEY;
  return key ? key : null;
}

export type HonchoConfig = { baseUrl: string; apiKey: string; workspacePrefix: string; timeoutMs: number };

export class HonchoConfigError extends Error {
  constructor() {
    super('La configuration Honcho est incomplète ou invalide. Donnez ensemble HONCHO_BASE_URL (https), HONCHO_API_KEY et HONCHO_WORKSPACE_PREFIX (lettres, chiffres, _ ou -, 40 au plus), ou aucune des trois.');
  }
}

const HonchoEnvSchema = z.strictObject({
  baseUrl: z.url({ protocol: /^https$/ }),
  apiKey: z.string().min(1).max(8192).regex(/^[\x21-\x7e]+$/),
  workspacePrefix: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/),
  timeoutMs: z.number().int().min(1).max(120_000),
});

/**
 * Reads the Honcho settings of this server, then removes every `HONCHO_*` variable from the environment,
 * so no engine and no child process ever inherits them. Null when none of the three settings is given: no call is possible.
 */
export function takeHonchoConfig(env: NodeJS.ProcessEnv): HonchoConfig | null {
  const given = { baseUrl: env.HONCHO_BASE_URL?.trim(), apiKey: env.HONCHO_API_KEY?.trim(), workspacePrefix: env.HONCHO_WORKSPACE_PREFIX?.trim() };
  const timeout = env.HONCHO_TIMEOUT_MS?.trim();
  for (const name of Object.keys(env)) if (/^HONCHO_/i.test(name)) delete env[name];
  if (!given.baseUrl && !given.apiKey && !given.workspacePrefix) return null;
  const parsed = HonchoEnvSchema.safeParse({ ...given, timeoutMs: timeout ? Number(timeout) : 8000 });
  if (!parsed.success) throw new HonchoConfigError();
  return parsed.data;
}

/**
 * `apiKey` is empty for `local` and `compatible` without a key, and for `xai` signed in, whose token comes from `getApiKey`.
 * `model` is the preferred model of `local` and `compatible`.
 */
export type ApiProviderConfig = {
  apiKey: string;
  baseUrl: string;
  model?: string;
  /** The xAI sign-in's access token, renewed when it is about to expire. */
  getApiKey?: (signal?: AbortSignal) => Promise<string>;
};
export type ApiProviders = Partial<Record<ApiEngineKind, ApiProviderConfig>>;

/** The providers configured by one key and an optional address. */
export type KeyedProviderKind = Exclude<ApiEngineKind, 'local' | 'compatible'>;

export const API_PROVIDER_ENV: Record<KeyedProviderKind, { key: string; url: string; base: string }> = {
  openai: { key: 'OPENAI_API_KEY', url: 'MINO_OPENAI_BASE_URL', base: 'https://api.openai.com/v1' },
  anthropic: { key: 'ANTHROPIC_API_KEY', url: 'MINO_ANTHROPIC_BASE_URL', base: 'https://api.anthropic.com/v1' },
  gemini: { key: 'GEMINI_API_KEY', url: 'MINO_GEMINI_BASE_URL', base: 'https://generativelanguage.googleapis.com/v1beta' },
  xai: { key: 'XAI_API_KEY', url: 'MINO_XAI_BASE_URL', base: 'https://api.x.ai/v1' },
};

export class ApiProviderConfigError extends Error {}

const ApiKeySchema = z.string().min(1).max(8192).regex(/^[\x21-\x7e]+$/);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** A literal loopback IP: no name, so no DNS answer can send the local key or prompts to another machine. */
const isLiteralLoopback = (host: string) => host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));

/**
 * The raw authority must already be a strict decimal `127.x.y.z` or `[::1]`: WHATWG `URL` would turn
 * `127.1`, `0x7f000001`, `2130706433` or `0177.0.0.1` into `127.0.0.1` and hide what the operator wrote.
 */
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const LOOPBACK_AUTHORITY = new RegExp(`^https?://(?:\\[::1\\]|127(?:\\.${OCTET}){3})(?::\\d+)?(?:[/?#]|$)`, 'i');

function baseUrlOf(raw: string, name: string, loopback: (host: string) => boolean = host => LOOPBACK.has(host)): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiProviderConfigError(`${name} doit être une adresse https, ou http sur la boucle locale.`);
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && loopback(url.hostname));
  // The href is compared whole: an empty `?` or `#` leaves `search` and `hash` empty but would still swallow the request path.
  if (!secure || url.username || url.password || url.href !== `${url.origin}${url.pathname}`) {
    throw new ApiProviderConfigError(`${name} doit être une adresse https, ou http sur la boucle locale, sans identifiant, requête ni fragment.`);
  }
  return url.href.replace(/\/+$/, '');
}

/** How a local-server error names each field: the variables of the environment, or the fields of the PC page. */
export type LocalFieldNames = { url: string; key: string; model: string };
const LOCAL_ENV_NAMES: LocalFieldNames = { url: 'MINO_LOCAL_BASE_URL', key: 'MINO_LOCAL_API_KEY', model: 'MINO_LOCAL_MODEL' };

/**
 * Checks the address, the optional key and the optional model of the OpenAI-compatible server on this computer.
 * The address must be a literal loopback IP: no name, no identifier, no query, no fragment.
 */
export function localProviderConfig(given: { url: string; key?: string; model?: string }, names: LocalFieldNames = LOCAL_ENV_NAMES): ApiProviderConfig {
  const { url, key, model } = given;
  if (!LOOPBACK_AUTHORITY.test(url)) {
    throw new ApiProviderConfigError(`${names.url} doit viser cet ordinateur par une IP de bouclage littérale : 127.0.0.1 (ou 127.0.0.0/8) ou [::1], par exemple http://127.0.0.1:11434/v1. Le nom localhost est refusé.`);
  }
  const baseUrl = baseUrlOf(url, names.url, isLiteralLoopback);
  if (key && !ApiKeySchema.safeParse(key).success) throw new ApiProviderConfigError(`${names.key} contient des caractères invalides.`);
  if (model && !MODEL_ID.test(model)) throw new ApiProviderConfigError(`${names.model} n’est pas un identifiant de modèle valide, par exemple qwen2.5:14b.`);
  return { apiKey: key ?? '', baseUrl, ...(model ? { model } : {}) };
}

/** How a gateway error names each field: the variables of the environment, or the fields of the PC page. */
const COMPATIBLE_ENV_NAMES: LocalFieldNames = { url: 'MINO_COMPATIBLE_BASE_URL', key: 'MINO_COMPATIBLE_API_KEY', model: 'MINO_COMPATIBLE_MODEL' };

/**
 * Checks the address, the optional key and the optional model of an OpenAI-compatible gateway (OpenRouter, LiteLLM, Bedrock…).
 * The address is https, or http on a literal loopback IP (a LiteLLM proxy on this computer): no `localhost`, no identifier,
 * no query, no fragment. A proxy without a master key takes no key.
 */
export function compatibleProviderConfig(given: { url: string; key?: string; model?: string }, names: LocalFieldNames = COMPATIBLE_ENV_NAMES): ApiProviderConfig {
  const { url, key, model } = given;
  if (/^http:/i.test(url) && !LOOPBACK_AUTHORITY.test(url)) {
    throw new ApiProviderConfigError(`${names.url} doit être une adresse https, ou http sur une IP de bouclage littérale (127.0.0.1 ou [::1]). Le nom localhost est refusé.`);
  }
  const baseUrl = baseUrlOf(url, names.url, isLiteralLoopback);
  if (key && !ApiKeySchema.safeParse(key).success) throw new ApiProviderConfigError(`${names.key} contient des caractères invalides.`);
  if (model && !MODEL_ID.test(model)) throw new ApiProviderConfigError(`${names.model} n’est pas un identifiant de modèle valide, par exemple anthropic/claude-sonnet-5.5.`);
  return { apiKey: key ?? '', baseUrl, ...(model ? { model } : {}) };
}

function compatibleConfig(env: NodeJS.ProcessEnv): ApiProviderConfig | null {
  const url = env.MINO_COMPATIBLE_BASE_URL?.trim();
  const key = env.MINO_COMPATIBLE_API_KEY?.trim();
  const model = env.MINO_COMPATIBLE_MODEL?.trim();
  delete env.MINO_COMPATIBLE_BASE_URL;
  delete env.MINO_COMPATIBLE_API_KEY;
  delete env.MINO_COMPATIBLE_MODEL;
  if (!url) {
    if (key || model) throw new ApiProviderConfigError('MINO_COMPATIBLE_API_KEY et MINO_COMPATIBLE_MODEL exigent MINO_COMPATIBLE_BASE_URL.');
    return null;
  }
  return compatibleProviderConfig({ url, ...(key ? { key } : {}), ...(model ? { model } : {}) });
}

/** The decision model: a service that speaks OpenRouter's Decisions API and picks one item in a closed list. Never a chat engine. */
export type DecisionConfig = { baseUrl: string; apiKey: string; model: string };
const DECISION_ENV_NAMES: LocalFieldNames = { url: 'MINO_DECISION_BASE_URL', key: 'MINO_DECISION_API_KEY', model: 'MINO_DECISION_MODEL' };

/**
 * Reads `MINO_DECISION_BASE_URL`, `MINO_DECISION_API_KEY` and `MINO_DECISION_MODEL`, then removes them.
 * Null when none is given. The three go together: without a key or a model, no call is possible.
 */
export function takeDecisionConfig(env: NodeJS.ProcessEnv): DecisionConfig | null {
  const url = env.MINO_DECISION_BASE_URL?.trim();
  const key = env.MINO_DECISION_API_KEY?.trim();
  const model = env.MINO_DECISION_MODEL?.trim();
  delete env.MINO_DECISION_BASE_URL;
  delete env.MINO_DECISION_API_KEY;
  delete env.MINO_DECISION_MODEL;
  if (!url && !key && !model) return null;
  if (!url || !key || !model) {
    throw new ApiProviderConfigError('MINO_DECISION_BASE_URL, MINO_DECISION_API_KEY et MINO_DECISION_MODEL vont ensemble : donnez les trois, ou aucune.');
  }
  const config = compatibleProviderConfig({ url, key, model }, DECISION_ENV_NAMES);
  return { baseUrl: config.baseUrl, apiKey: key, model };
}

/** Where the xAI sign-in goes, and the OAuth client it names. */
export type XaiOAuthConfig = { oauthBase: string; clientId: string };
export const XAI_OAUTH_DEFAULTS: XaiOAuthConfig = { oauthBase: 'https://auth.x.ai', clientId: 'b1a00492-073a-47ea-816f-4c329264a828' };

/** Reads `MINO_XAI_OAUTH_URL` and `MINO_XAI_OAUTH_CLIENT_ID`, then removes them. Both are optional. */
export function takeXaiOAuthConfig(env: NodeJS.ProcessEnv): XaiOAuthConfig {
  const url = env.MINO_XAI_OAUTH_URL?.trim();
  const clientId = env.MINO_XAI_OAUTH_CLIENT_ID?.trim();
  delete env.MINO_XAI_OAUTH_URL;
  delete env.MINO_XAI_OAUTH_CLIENT_ID;
  if (clientId && !/^[A-Za-z0-9._-]{1,200}$/.test(clientId)) throw new ApiProviderConfigError('MINO_XAI_OAUTH_CLIENT_ID n’est pas un identifiant de client OAuth valide.');
  return {
    oauthBase: url ? baseUrlOf(url, 'MINO_XAI_OAUTH_URL', isLiteralLoopback) : XAI_OAUTH_DEFAULTS.oauthBase,
    clientId: clientId || XAI_OAUTH_DEFAULTS.clientId,
  };
}

/** The OpenAI-compatible server on this computer: configured by its address, the key and the model are optional. */
function localConfig(env: NodeJS.ProcessEnv): ApiProviderConfig | null {
  const url = env.MINO_LOCAL_BASE_URL?.trim();
  const key = env.MINO_LOCAL_API_KEY?.trim();
  const model = env.MINO_LOCAL_MODEL?.trim();
  delete env.MINO_LOCAL_BASE_URL;
  delete env.MINO_LOCAL_API_KEY;
  delete env.MINO_LOCAL_MODEL;
  if (!url) {
    if (key || model) throw new ApiProviderConfigError('MINO_LOCAL_API_KEY et MINO_LOCAL_MODEL exigent MINO_LOCAL_BASE_URL.');
    return null;
  }
  return localProviderConfig({ url, ...(key ? { key } : {}), ...(model ? { model } : {}) });
}

/**
 * Reads the key and optional base URL of each direct API provider, then removes them from the environment,
 * so no engine, MCP server, container or browser ever inherits them. A cloud provider without a key is not configured;
 * the local server and the compatible gateway are configured by their address alone.
 */
export function takeApiProviderConfig(env: NodeJS.ProcessEnv): ApiProviders {
  const local = localConfig(env);
  const compatible = compatibleConfig(env);
  const providers: ApiProviders = { ...(local ? { local } : {}), ...(compatible ? { compatible } : {}) };
  for (const [kind, names] of Object.entries(API_PROVIDER_ENV) as [keyof typeof API_PROVIDER_ENV, (typeof API_PROVIDER_ENV)[keyof typeof API_PROVIDER_ENV]][]) {
    const key = env[names.key]?.trim();
    const url = env[names.url]?.trim();
    delete env[names.key];
    delete env[names.url];
    if (!key) {
      if (url) throw new ApiProviderConfigError(`${names.url} exige ${names.key}.`);
      continue;
    }
    if (!ApiKeySchema.safeParse(key).success) throw new ApiProviderConfigError(`${names.key} contient des caractères invalides.`);
    providers[kind] = { apiKey: key, baseUrl: url ? baseUrlOf(url, names.url) : names.base };
  }
  return providers;
}
