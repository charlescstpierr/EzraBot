import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import { blockedAddress, validateBrowserUrl, type Lookup } from './browser-sandbox.js';
import { externalData } from './mcp-client.js';

export const WEB_SEARCH_LIMITS = {
  queryChars: 400,
  defaultResults: 5,
  maxResults: 10,
  titleChars: 200,
  snippetChars: 500,
  responseBytes: 256 * 1024,
  timeoutMs: 10_000,
  /** The framed text one search gives back to the model. */
  framedBytes: 24 * 1024,
} as const;

/** The variables that configure the search. Read once, then removed so no child process inherits them. */
export const WEB_SEARCH_VARIABLES = ['MINO_WEB_SEARCH', 'BRAVE_API_KEY', 'TAVILY_API_KEY'] as const;

const BRAVE_URL = 'https://api.search.brave.com/res/v1/web/search';
const TAVILY_URL = 'https://api.tavily.com/search';

export type WebSearchConfig =
  | { provider: 'searxng'; baseUrl: string; local: boolean; timeoutMs: number }
  | { provider: 'brave' | 'tavily'; apiKey: string; timeoutMs: number };

export class WebSearchConfigError extends Error {
  constructor() {
    super('MINO_WEB_SEARCH est invalide. Donnez un objet JSON : {"provider":"searxng","baseUrl":"https://…"} (http ou https sur la boucle locale seulement avec "local":true), ou {"provider":"brave"} avec BRAVE_API_KEY, ou {"provider":"tavily"} avec TAVILY_API_KEY. "timeoutMs" va de 1 000 à 30 000.');
  }
}

const apiKey = z.string().min(1).max(512).regex(/^[\x21-\x7e]+$/);
const timeoutMs = z.number().int().min(1_000).max(30_000).default(WEB_SEARCH_LIMITS.timeoutMs);
const ConfigSchema = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('searxng'), baseUrl: z.string().max(2048), local: z.boolean().default(false), timeoutMs }),
  z.strictObject({ provider: z.literal('brave'), apiKey: apiKey.optional(), timeoutMs }),
  z.strictObject({ provider: z.literal('tavily'), apiKey: apiKey.optional(), timeoutMs }),
]);

const isLoopback = (host: string) => host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));

/**
 * The SearXNG base URL, without a trailing slash, or null. A public https host by default;
 * with `local`, only a loopback host, in http or https. Never credentials, a query or a fragment.
 */
export function searxngBase(raw: string, local: boolean): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (local) {
    if (!isLoopback(host) || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null;
  } else if (url.protocol !== 'https:' || !validateBrowserUrl(url.href).ok) {
    return null;
  }
  return url.href.replace(/\/+$/, '');
}

/** Reads the search settings, then removes every search variable from `env`. Null when `MINO_WEB_SEARCH` is not set. */
export function takeWebSearchConfig(env: NodeJS.ProcessEnv): WebSearchConfig | null {
  const raw = env.MINO_WEB_SEARCH?.trim();
  const keys = { brave: env.BRAVE_API_KEY?.trim(), tavily: env.TAVILY_API_KEY?.trim() };
  for (const name of WEB_SEARCH_VARIABLES) delete env[name];
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new WebSearchConfigError();
  }
  const parsed = ConfigSchema.safeParse(value);
  if (!parsed.success) throw new WebSearchConfigError();
  const config = parsed.data;
  if (config.provider === 'searxng') {
    const baseUrl = searxngBase(config.baseUrl, config.local);
    if (!baseUrl) throw new WebSearchConfigError();
    return { ...config, baseUrl };
  }
  const key = apiKey.safeParse(config.apiKey ?? keys[config.provider]);
  if (!key.success) throw new WebSearchConfigError();
  return { provider: config.provider, apiKey: key.data, timeoutMs: config.timeoutMs };
}

export type SearchHit = { title: string; url: string; snippet: string };
export type WebSearchResult = { query: string; provider: WebSearchConfig['provider']; fetchedAt: string; results: SearchHit[] };

/**
 * `refused`: nothing was sent. `failed`: the provider answered with nothing usable.
 * `unknown`: the request may have left and no trustworthy answer came back.
 */
export type WebSearchOutcome =
  | { kind: 'done'; value: WebSearchResult }
  | { kind: 'refused' | 'failed' | 'unknown'; message: string };

export type WebSearch = {
  readonly provider: WebSearchConfig['provider'];
  search(input: { query: string; limit?: number | undefined; signal?: AbortSignal | undefined }): Promise<WebSearchOutcome>;
};

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

const text = z.string().optional().catch(undefined);
const Hit = z.looseObject({ url: text, title: text, content: text, description: text });
const Hits = z.array(z.unknown()).catch([]);
const RESULTS: Record<WebSearchConfig['provider'], (body: unknown) => unknown[]> = {
  searxng: body => z.looseObject({ results: Hits }).catch({ results: [] }).parse(body).results,
  brave: body => z.looseObject({ web: z.looseObject({ results: Hits }).catch({ results: [] }) }).catch({ web: { results: [] } }).parse(body).web.results,
  tavily: body => z.looseObject({ results: Hits }).catch({ results: [] }).parse(body).results,
};

/** Markup removed, control characters and runs of spaces collapsed, cut at `max` code points. */
function clean(raw: string | undefined, max: number): string {
  const flat = (raw ?? '').replace(/<[^>]*>/g, '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  const points = Array.from(flat);
  return points.length <= max ? flat : points.slice(0, max - 1).join('') + '…';
}

/** Only results whose URL the isolated browser could open: public http or https, no credentials. */
export function normalizeHits(provider: WebSearchConfig['provider'], body: unknown, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (const raw of RESULTS[provider](body)) {
    if (hits.length >= limit) break;
    const hit = Hit.safeParse(raw);
    if (!hit.success || !hit.data.url) continue;
    const checked = validateBrowserUrl(hit.data.url);
    if (!checked.ok || seen.has(checked.url.href)) continue;
    seen.add(checked.url.href);
    hits.push({
      title: clean(hit.data.title, WEB_SEARCH_LIMITS.titleChars),
      url: checked.url.href,
      snippet: clean(hit.data.content ?? hit.data.description, WEB_SEARCH_LIMITS.snippetChars),
    });
  }
  return hits;
}

/** The body, or null once it passes `max` bytes: the rest is never read. */
async function boundedBody(response: Response, max: number): Promise<Buffer | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

/** The search result as the model receives it: untrusted external data, with its provider and time. */
export function frameSearch(result: WebSearchResult): string {
  return externalData(`web:${result.provider}`, JSON.stringify(result), WEB_SEARCH_LIMITS.framedBytes);
}

export function createWebSearch(config: WebSearchConfig, options: { fetch?: Fetch; lookup?: Lookup; now?: () => string; maxResponseBytes?: number } = {}): WebSearch {
  const send: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const lookup: Lookup = options.lookup ?? (host => dnsLookup(host, { all: true, verbatim: true }));
  const now = options.now ?? (() => new Date().toISOString());
  const maxBytes = options.maxResponseBytes ?? WEB_SEARCH_LIMITS.responseBytes;

  function request(query: string, limit: number): { url: string; init: RequestInit } {
    const accept = { accept: 'application/json' };
    if (config.provider === 'searxng') {
      return { url: `${config.baseUrl}/search?${new URLSearchParams({ q: query, format: 'json', safesearch: '1' })}`, init: { method: 'GET', headers: accept } };
    }
    if (config.provider === 'brave') {
      return { url: `${BRAVE_URL}?${new URLSearchParams({ q: query, count: String(limit) })}`, init: { method: 'GET', headers: { ...accept, 'x-subscription-token': config.apiKey } } };
    }
    return {
      url: TAVILY_URL,
      init: { method: 'POST', headers: { ...accept, 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` }, body: JSON.stringify({ query, max_results: limit }) },
    };
  }

  /** A public SearXNG host must still resolve only to public addresses. */
  async function hostProblem(): Promise<string | null> {
    if (config.provider !== 'searxng' || config.local) return null;
    const host = new URL(config.baseUrl).hostname.replace(/^\[(.*)\]$/, '$1');
    if (isIP(host)) return null;
    try {
      const answers = await lookup(host);
      if (!answers.length) return `Le moteur de recherche « ${host} » ne se résout vers aucune adresse.`;
      const blocked = answers.find(answer => blockedAddress(answer.address));
      return blocked ? `Le moteur de recherche « ${host} » se résout vers ${blocked.address}, une adresse locale, privée ou réservée.` : null;
    } catch {
      return `Le moteur de recherche « ${host} » ne se résout pas.`;
    }
  }

  return {
    provider: config.provider,
    async search(input) {
      const query = clean(input.query, Number.POSITIVE_INFINITY);
      const limit = input.limit ?? WEB_SEARCH_LIMITS.defaultResults;
      if (!query || Array.from(query).length > WEB_SEARCH_LIMITS.queryChars) return { kind: 'refused', message: `La recherche va de 1 à ${WEB_SEARCH_LIMITS.queryChars} caractères.` };
      if (!Number.isInteger(limit) || limit < 1 || limit > WEB_SEARCH_LIMITS.maxResults) return { kind: 'refused', message: `Le nombre de résultats va de 1 à ${WEB_SEARCH_LIMITS.maxResults}.` };
      if (input.signal?.aborted) return { kind: 'refused', message: 'Recherche annulée avec le tour.' };
      const problem = await hostProblem();
      if (problem) return { kind: 'refused', message: problem };
      const { url, init } = request(query, limit);
      const signal = AbortSignal.any([AbortSignal.timeout(config.timeoutMs), ...(input.signal ? [input.signal] : [])]);
      let body: Buffer | null;
      try {
        const response = await send(url, { ...init, redirect: 'manual', signal });
        if (!response.ok) {
          await response.body?.cancel();
          return { kind: 'failed', message: `Le moteur de recherche a répondu ${response.status}.` };
        }
        body = await boundedBody(response, maxBytes);
      } catch {
        return { kind: 'unknown', message: input.signal?.aborted ? 'Recherche annulée avec le tour.' : 'Le moteur de recherche n’a pas répondu à temps ou est injoignable.' };
      }
      if (!body) return { kind: 'failed', message: `La réponse du moteur de recherche dépasse ${maxBytes} octets.` };
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        return { kind: 'failed', message: 'Le moteur de recherche a donné une réponse illisible.' };
      }
      return { kind: 'done', value: { query, provider: config.provider, fetchedAt: now(), results: normalizeHits(config.provider, parsed, limit) } };
    },
  };
}
