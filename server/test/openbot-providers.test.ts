import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, withApiCapabilities } from '../src/admission.js';
import { MODELS_CACHE_TTL_MS, createApiEngine } from '../src/api-engine.js';
import { ApiProviderConfigError, childEnv, compatibleProviderConfig, takeApiProviderConfig, takeXaiOAuthConfig, XAI_OAUTH_DEFAULTS, type ApiProviderConfig } from '../src/child-env.js';
import { composeContext } from '../src/context.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import type { Engine, RunInput } from '../src/engine.js';
import { createEngineRouter } from '../src/engine-pool.js';
import { createIntegrationsDesk } from '../src/integrations-config.js';
import { COMPATIBLE_PRESETS, presetAddress, presetOf } from '../src/provider-config-protocol.js';
import { createProviderDesk, providerSwitch } from '../src/provider-config.js';
import { isValidSecret, parseXaiOAuthSecret, type ProviderKeyStore, type VaultSlot } from '../src/provider-key.js';
import { createXaiOAuthDesk, REFRESH_MARGIN_MS, verificationUrl, xaiTokenSource, type XaiOAuthHost } from '../src/provider-oauth.js';
import { openStore } from '../src/store.js';
import { costUsdMicros } from '../src/usage-ledger.js';
import { png } from './fixtures/documents.js';
import { sse } from './fixtures/fake-provider.js';

/** The decision model of a stand-in desk: off. */
const DECISION_OFF = { configured: false, source: null, persistent: false, screenshots: false };
const REPLY = JSON.stringify({ reply: 'Bonjour depuis la passerelle', deliverable: null });
const { turn } = composeContext({
  bot: { name: 'Nova', title: 'test', instructions: '', replyStyle: 'concise', contextSize: 'short' },
  memories: [],
  exchanges: [],
  request: { text: 'Bonjour', attachments: [] },
});
const input = (model: string | null = null): RunInput => ({
  turn, choice: { model, effort: null, speed: 'standard' }, signal: new AbortController().signal,
  depart: () => ({ ok: true }), continueTurn: () => ({ ok: true }),
  onStage: () => {}, onThread: () => {}, onTurn: () => {}, onText: () => {}, onBilled: () => {},
});
const succeeded = (outcome: EngineOutcome) => {
  assert.equal(outcome.kind, 'succeeded', outcome.kind === 'failed' ? `${outcome.code}: ${outcome.message}` : outcome.kind);
};

type Seen = { method: string; url: string; authorization: string | undefined; body: string };
type Handler = (seen: Seen, res: ServerResponse) => void;

/** A provider on 127.0.0.1: `/models` answers by `models`, a chat answers `REPLY`, and every request is kept. */
async function startGateway(options: { models?: (res: ServerResponse) => void; extra?: Handler } = {}) {
  const seen: Seen[] = [];
  let release: (() => void) | null = null;
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const entry = { method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(entry);
      if (entry.url.endsWith('/models')) {
        if (options.models) return options.models(res);
        res.writeHead(404).end();
        return;
      }
      if (entry.url.endsWith('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sse({ choices: [{ index: 0, delta: { content: REPLY } }] }));
        res.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
        res.write(sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
        res.end(sse('[DONE]'));
        return;
      }
      if (options.extra) return options.extra(entry, res);
      res.writeHead(404).end();
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return {
    seen,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hold: () => new Promise<void>(done => { release = done; }),
    release: () => release?.(),
    close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

const listing = (ids: string[]) => (res: ServerResponse) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ object: 'list', data: ids.map(id => ({ id, object: 'model' })) }));
};
const models = (seen: Seen[]) => seen.filter(entry => entry.url.endsWith('/models')).length;

test('a gateway speaks plain Chat Completions: max_tokens, a JSON mode, the schema in its instructions and no effort', async () => {
  const gateway = await startGateway();
  const engine = createApiEngine({ provider: 'compatible', apiKey: 'or-synthetic-key-0123456789', baseUrl: gateway.baseUrl, model: 'anthropic/claude-sonnet-5.5' });
  try {
    succeeded(await engine.run(input()));
    const chat = gateway.seen.find(entry => entry.url.endsWith('/chat/completions'))!;
    const body = JSON.parse(chat.body) as Record<string, unknown>;
    assert.equal(body.model, 'anthropic/claude-sonnet-5.5');
    assert.equal(body.max_tokens, 32_000);
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.max_completion_tokens, undefined);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.match(JSON.stringify(body.messages), /uniquement un objet JSON/);
    assert.equal(chat.authorization, 'Bearer or-synthetic-key-0123456789');
    assert.equal(models(gateway.seen), 0, 'a turn on the known model never lists the models');
  } finally {
    await engine.close();
    await gateway.close();
  }
});

test('xAI defaults to Grok 4.7, takes a strict schema and max_tokens, and sends no effort', async () => {
  const gateway = await startGateway();
  const engine = createApiEngine({ provider: 'xai', apiKey: 'xai-synthetic-key-0123456789', baseUrl: gateway.baseUrl });
  try {
    const status = engine.status();
    assert.equal(status.state, 'ready');
    assert.deepEqual(status.state === 'ready' ? status.models.map(model => [model.id, model.displayName, model.isDefault]) : [], [['grok-4.7', 'Grok 4.7', true]]);
    succeeded(await engine.run(input()));
    const body = JSON.parse(gateway.seen.find(entry => entry.url.endsWith('/chat/completions'))!.body) as Record<string, unknown>;
    assert.equal(body.model, 'grok-4.7');
    assert.equal(body.max_tokens, 32_000);
    assert.equal(body.reasoning_effort, undefined);
    assert.equal((body.response_format as { type: string }).type, 'json_schema');
  } finally {
    await engine.close();
    await gateway.close();
  }
});

test('xAI and a gateway start ready without any network call', async () => {
  const gateway = await startGateway({ models: listing(['x']) });
  const xai = createApiEngine({ provider: 'xai', apiKey: 'xai-synthetic-key-0123456789', baseUrl: gateway.baseUrl });
  const compatible = createApiEngine({ provider: 'compatible', apiKey: '', baseUrl: gateway.baseUrl, model: 'glm-latest' });
  try {
    assert.equal(xai.status().state, 'ready');
    assert.equal(compatible.status().state, 'ready');
    await new Promise(done => setTimeout(done, 50));
    assert.equal(gateway.seen.length, 0);
  } finally {
    await Promise.all([xai.close(), compatible.close()]);
    await gateway.close();
  }
});

test('/models is read once for concurrent callers, kept five minutes, and read again past that or on Vérifier', async () => {
  let clock = 1_000_000;
  const gateway = await startGateway({ models: res => void gateway.hold().then(() => listing(['glm-latest', 'llama-4', 'mistral-large'])(res)) });
  const engine = createApiEngine({ provider: 'compatible', apiKey: 'pm-synthetic-key-0123456789', baseUrl: gateway.baseUrl, model: 'glm-latest' }, () => clock);
  try {
    const first = engine.catalog();
    const second = engine.catalog();
    await new Promise(done => setTimeout(done, 30));
    gateway.release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(models(gateway.seen), 1, 'one read shared by both callers');
    assert.deepEqual(a, b);
    assert.deepEqual(a.state === 'ready' ? a.models.map(model => [model.id, model.isDefault]) : [], [['glm-latest', true], ['llama-4', false], ['mistral-large', false]]);
    assert.equal(gateway.seen.find(entry => entry.url.endsWith('/models'))?.authorization, 'Bearer pm-synthetic-key-0123456789');

    clock += MODELS_CACHE_TTL_MS - 1;
    await engine.catalog();
    assert.equal(models(gateway.seen), 1, 'fresh for five minutes');
    clock += 1;
    const again = engine.catalog();
    await new Promise(done => setTimeout(done, 30));
    gateway.release();
    await again;
    assert.equal(models(gateway.seen), 2, 'read again once stale');
    const forced = engine.refreshCatalog!();
    await new Promise(done => setTimeout(done, 30));
    gateway.release();
    await forced;
    assert.equal(models(gateway.seen), 3, 'Vérifier reads past the cache');
  } finally {
    gateway.release();
    await engine.close();
    await gateway.close();
  }
});

test('a gateway without /models keeps its model and still answers; without any model it is unavailable', async () => {
  const gateway = await startGateway();
  const named = createApiEngine({ provider: 'compatible', apiKey: '', baseUrl: gateway.baseUrl, model: 'global.anthropic.claude-sonnet-5-5' });
  const unnamed = createApiEngine({ provider: 'compatible', apiKey: '', baseUrl: gateway.baseUrl });
  try {
    const status = await named.catalog();
    assert.deepEqual(status.state === 'ready' ? status.models.map(model => model.id) : status, ['global.anthropic.claude-sonnet-5-5']);
    succeeded(await named.run(input()));
    assert.equal(gateway.seen.find(entry => entry.url.endsWith('/chat/completions'))?.authorization, undefined, 'no key, no authorization');
    assert.equal((await unnamed.catalog()).state, 'unavailable');
    const outcome = await unnamed.run(input());
    assert.equal(outcome.kind === 'failed' ? outcome.code : outcome.kind, 'provider_unavailable');
  } finally {
    await Promise.all([named.close(), unnamed.close()]);
    await gateway.close();
  }
});

test('a model the provider lists but the engine does not know yet is looked up once, then used', async () => {
  const gateway = await startGateway({ models: listing(['grok-4.7', 'grok-4.7-fast', 'sk-xai-leaked-key-0123456789']) });
  const engine = createApiEngine({ provider: 'xai', apiKey: 'sk-xai-leaked-key-0123456789', baseUrl: gateway.baseUrl });
  try {
    succeeded(await engine.run(input('grok-4.7-fast')));
    assert.equal(models(gateway.seen), 1);
    const status = engine.status();
    assert.deepEqual(status.state === 'ready' ? status.models.map(model => model.id) : [], ['grok-4.7', 'grok-4.7-fast'], 'a name holding the key is never offered');
    succeeded(await engine.run(input('grok-4.7-fast')));
    assert.equal(models(gateway.seen), 1, 'known now: no second read');
  } finally {
    await engine.close();
    await gateway.close();
  }
});

test('each xAI request takes the current token from getApiKey; a failed renewal stops the turn before anything leaves', async () => {
  const gateway = await startGateway();
  const tokens = ['tok-first-0123456789', 'tok-second-0123456789'];
  let fail = false;
  const engine = createApiEngine({
    provider: 'xai', apiKey: '', baseUrl: gateway.baseUrl,
    getApiKey: async () => {
      if (fail) throw new Error('refused');
      return tokens.shift() ?? 'tok-last-0123456789';
    },
  });
  try {
    succeeded(await engine.run(input()));
    succeeded(await engine.run(input()));
    assert.deepEqual(gateway.seen.map(entry => entry.authorization), ['Bearer tok-first-0123456789', 'Bearer tok-second-0123456789']);
    fail = true;
    const outcome = await engine.run(input());
    assert.equal(outcome.kind === 'failed' ? outcome.code : outcome.kind, 'unauthorized');
    assert.equal(gateway.seen.length, 2, 'nothing sent with a token that could not be renewed');
  } finally {
    await engine.close();
    await gateway.close();
  }
});

test('the gateway address is https or a literal loopback IP, without identifier, query or fragment; its key and model are optional', () => {
  assert.deepEqual(compatibleProviderConfig({ url: 'https://openrouter.ai/api/v1/' }), { apiKey: '', baseUrl: 'https://openrouter.ai/api/v1' });
  assert.equal(compatibleProviderConfig({ url: 'http://127.0.0.1:4000/v1' }).baseUrl, 'http://127.0.0.1:4000/v1');
  assert.equal(compatibleProviderConfig({ url: 'http://[::1]:4000/v1', model: 'anthropic/claude-sonnet-5.5' }).model, 'anthropic/claude-sonnet-5.5');
  for (const url of ['http://localhost:4000/v1', 'http://192.168.1.2/v1', 'http://127.1/v1', 'https://user:pw@openrouter.ai/api/v1', 'https://openrouter.ai/api/v1?x=1', 'https://openrouter.ai/api/v1#a', 'https://openrouter.ai/api/v1?', 'ftp://example.com/v1']) {
    assert.throws(() => compatibleProviderConfig({ url }), ApiProviderConfigError, url);
  }
  assert.throws(() => compatibleProviderConfig({ url: 'https://openrouter.ai/api/v1', key: 'has space' }), ApiProviderConfigError);
  assert.throws(() => compatibleProviderConfig({ url: 'https://openrouter.ai/api/v1', model: '../etc' }), ApiProviderConfigError);
});

test('XAI_API_KEY, MINO_COMPATIBLE_* and MINO_XAI_OAUTH_* are read once, removed, and never reach a child process', () => {
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin', XAI_API_KEY: 'xai-env-synthetic-0123456789', MINO_COMPATIBLE_BASE_URL: 'https://openrouter.ai/api/v1',
    MINO_COMPATIBLE_API_KEY: 'or-env-synthetic-0123456789', MINO_COMPATIBLE_MODEL: 'anthropic/claude-sonnet-5.5',
    MINO_XAI_OAUTH_URL: 'http://127.0.0.1:9999', MINO_XAI_OAUTH_CLIENT_ID: 'test-client', MINO_XAI_BASE_URL: 'https://api.x.ai/v1',
  };
  assert.deepEqual(Object.keys(childEnv(env)), ['PATH']);
  const providers = takeApiProviderConfig(env);
  assert.deepEqual(providers.xai, { apiKey: 'xai-env-synthetic-0123456789', baseUrl: 'https://api.x.ai/v1' });
  assert.deepEqual(providers.compatible, { apiKey: 'or-env-synthetic-0123456789', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-5.5' });
  assert.deepEqual(takeXaiOAuthConfig(env), { oauthBase: 'http://127.0.0.1:9999', clientId: 'test-client' });
  assert.deepEqual(Object.keys(env), ['PATH']);
  assert.deepEqual(takeXaiOAuthConfig({}), XAI_OAUTH_DEFAULTS);
  assert.deepEqual(takeApiProviderConfig({ XAI_API_KEY: 'xai-env-synthetic-0123456789' }).xai?.baseUrl, 'https://api.x.ai/v1');
  assert.throws(() => takeApiProviderConfig({ MINO_COMPATIBLE_MODEL: 'glm-latest' }), ApiProviderConfigError);
  assert.throws(() => takeXaiOAuthConfig({ MINO_XAI_OAUTH_URL: 'http://auth.example' }), ApiProviderConfigError);
});

test('the OpenBot presets: locked addresses, Bedrock by Region, and any other address read back as custom', () => {
  assert.equal(presetAddress('openrouter', undefined), 'https://openrouter.ai/api/v1');
  assert.equal(presetAddress('bedrock', 'eu-west-3'), 'https://bedrock-runtime.eu-west-3.amazonaws.com/openai/v1');
  assert.equal(presetAddress('bedrock', undefined), COMPATIBLE_PRESETS.bedrock.baseUrl);
  assert.equal(presetAddress('litellm', undefined), null);
  assert.equal(presetAddress('custom', undefined), null);
  assert.deepEqual(presetOf('https://bedrock-runtime.ap-south-2.amazonaws.com/openai/v1'), { preset: 'bedrock', region: 'ap-south-2' });
  assert.deepEqual(presetOf('https://proxyless-api.privatemode.ai/v1'), { preset: 'privatemode' });
  assert.deepEqual(presetOf('http://127.0.0.1:4000/v1'), { preset: 'litellm' });
  assert.deepEqual(presetOf('https://gateway.example/v1'), { preset: 'custom' });
});

test('a gateway has no known price: its cost is unknown, never zero; Grok 4.7 and Gemini 3.8 Flash have theirs', () => {
  assert.equal(costUsdMicros('compatible', 'anthropic/claude-sonnet-5.5', 1000, 1000), null);
  assert.equal(costUsdMicros('local', 'qwen2.5:14b', 1000, 1000), 0);
  assert.equal(costUsdMicros('xai', 'grok-4.7', 100_000, 100_000), 800_000);
  assert.equal(costUsdMicros('xai', 'grok-4.7', 1_000_000, 1_000_000), 16_000_000, 'past 200k input tokens, the long-context rate');
  assert.equal(costUsdMicros('xai', 'grok-4.7', 200_001, 0), 800_004);
  assert.equal(costUsdMicros('gemini', 'gemini-3.8-flash', 1_000_000, 1_000_000), 4_500_000);
  assert.equal(costUsdMicros('xai', 'grok-unknown', 1, 1), null);
});

const SECRET = { accessToken: 'acc.eyJ-synthetic', refreshToken: 'ref-synthetic-0123', expiresAt: 1_900_000_000_000, clientId: 'b1a00492-073a-47ea-816f-4c329264a828' };

test('the xai slot takes either a strict sign-in object or an API key; every other slot keeps the strict key pattern', () => {
  assert.deepEqual(parseXaiOAuthSecret(JSON.stringify(SECRET)), SECRET);
  assert.equal(isValidSecret(JSON.stringify(SECRET), 'xai'), true);
  assert.equal(isValidSecret(JSON.stringify({ ...SECRET, accessToken: 'a'.repeat(300) }), 'xai'), true, 'xai slot holds large OAuth tokens');
  assert.equal(isValidSecret(JSON.stringify({ ...SECRET, accessToken: 'a'.repeat(300) }), 'openai'), false, 'other API key slots keep the 256-character cap');
  assert.equal(isValidSecret('xai-key-synthetic-0123', 'xai'), true);
  for (const bad of [
    { ...SECRET, extra: 1 }, { ...SECRET, accessToken: '' }, { ...SECRET, accessToken: 'has space' }, { ...SECRET, refreshToken: 'quo"te' },
    { ...SECRET, expiresAt: '1' }, { ...SECRET, expiresAt: -1 }, { ...SECRET, clientId: 'a b' }, { accessToken: 'a', refreshToken: 'b', expiresAt: 1 },
  ]) assert.equal(parseXaiOAuthSecret(JSON.stringify(bad)), null, JSON.stringify(bad));
  assert.equal(parseXaiOAuthSecret(JSON.stringify({ ...SECRET, accessToken: 'a'.repeat(8000), refreshToken: 'b'.repeat(8000) })) !== null, true, 'up to 16 KiB');
  assert.equal(parseXaiOAuthSecret(JSON.stringify({ ...SECRET, accessToken: 'a'.repeat(8001) })), null);
  assert.equal(isValidSecret('sk-short', 'openai'), true);
  assert.equal(isValidSecret('short', 'openai'), false);
});

test('the verification page must be https://accounts.x.ai on port 443 without identifier, or the test server’s own origin', () => {
  const base = XAI_OAUTH_DEFAULTS.oauthBase;
  const plain = 'https://accounts.x.ai/oauth2/device';
  const complete = 'https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH&referrer=ezrabot';
  assert.equal(verificationUrl({ verification_uri: plain }, base), plain);
  assert.equal(verificationUrl({ verification_uri: plain, verification_uri_complete: complete }, base), complete);
  for (const url of ['http://accounts.x.ai/oauth2/device', 'https://accounts.x.ai.evil.example/oauth2/device', 'https://evil.example/oauth2/device',
    'https://user@accounts.x.ai/oauth2/device', 'https://user:password@accounts.x.ai/oauth2/device', 'https://accounts.x.ai:444/oauth2/device', '/oauth2/device', 'javascript:alert(1)']) {
    assert.equal(verificationUrl({ verification_uri: url }, base), null, url);
    assert.equal(verificationUrl({ verification_uri_complete: url }, base), null, url);
  }
  assert.equal(verificationUrl({ verification_uri: 'http://127.0.0.1:9/device' }, 'http://127.0.0.1:9'), 'http://127.0.0.1:9/device');
  assert.equal(verificationUrl({ verification_uri: 'http://127.0.0.1:10/device' }, 'http://127.0.0.1:9'), null, 'another port is another origin');
  assert.equal(verificationUrl({ verification_uri: 'https://evil.example/device' }, 'https://auth.example'), null, 'only a loopback test server names its own page');
});

/** xAI's OAuth server on 127.0.0.1, answering each token request with the next scripted answer. */
async function startOAuth(tokenAnswers: { status: number; body: object }[], device: object = {}) {
  const requests: { url: string; form: URLSearchParams }[] = [];
  const gateway = await startGateway({
    extra: (seen, res) => {
      const form = new URLSearchParams(seen.body);
      requests.push({ url: seen.url, form });
      const answer = seen.url === '/oauth2/device/code'
        ? { status: 200, body: { device_code: 'dev-code', user_code: 'ABCD-EFGH', verification_uri: `${originOf()}/device`, interval: 1, expires_in: 600, ...device } }
        : tokenAnswers.shift() ?? { status: 400, body: { error: 'authorization_pending' } };
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    },
  });
  const originOf = () => gateway.origin;
  return { ...gateway, requests };
}

function fakeHost(locked = false) {
  const connected: unknown[] = [];
  let disconnects = 0;
  const host: XaiOAuthHost = {
    locked: () => locked,
    connect: async secret => {
      connected.push(secret);
      return { status: 200, body: { ok: true, vaultPersistent: true, providers: [], decision: DECISION_OFF } };
    },
    disconnect: async () => {
      disconnects += 1;
      return { status: 200, body: { ok: true, vaultPersistent: true, providers: [], decision: DECISION_OFF } };
    },
  };
  return { host, connected, disconnects: () => disconnects };
}

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise(done => setTimeout(done, 5));
  }
};

test('the device sign-in waits while xAI says pending, slows down when asked, then saves the tokens and turns xAI on', async () => {
  const oauth = await startOAuth([
    { status: 400, body: { error: 'authorization_pending' } },
    { status: 400, body: { error: 'slow_down' } },
    { status: 200, body: { access_token: 'acc-synthetic', refresh_token: 'ref-synthetic', expires_in: 3600 } },
  ]);
  const { host, connected } = fakeHost();
  const desk = createXaiOAuthDesk({ config: { oauthBase: oauth.origin, clientId: 'test-client' }, host, pollUnitMs: 2, now: () => 1_000 });
  try {
    const started = await desk.start();
    assert.equal(started.status, 200);
    const state = started.body.ok ? started.body.oauth : null;
    assert.equal(state?.state, 'pending');
    assert.equal(state?.state === 'pending' && state.userCode, 'ABCD-EFGH');
    assert.equal(state?.state === 'pending' && state.verificationUrl, `${oauth.origin}/device`);
    const code = oauth.requests[0]!;
    assert.equal(code.url, '/oauth2/device/code');
    assert.equal(code.form.get('client_id'), 'test-client');
    assert.equal(code.form.get('scope'), 'openid profile email offline_access grok-cli:access api:access');
    assert.equal(code.form.get('referrer'), 'ezrabot');
    await until(() => connected.length === 1);
    assert.deepEqual(connected[0], { accessToken: 'acc-synthetic', refreshToken: 'ref-synthetic', expiresAt: 1_000 + 3_600_000, clientId: 'test-client' });
    const polls = oauth.requests.filter(request => request.url === '/oauth2/token');
    assert.equal(polls.length, 3);
    assert.equal(polls[0]!.form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
    assert.equal(polls[0]!.form.get('device_code'), 'dev-code');
    const done = desk.status().body;
    assert.deepEqual(done.ok ? done.oauth : null, { state: 'connected', connectedAt: 1_000 });
    assert.doesNotMatch(JSON.stringify(done), /acc-synthetic|ref-synthetic|dev-code/, 'no token or device code in the status');
  } finally {
    desk.close();
    await oauth.close();
  }
});

test('a denied, expired or unknown answer ends the sign-in in EzraBot’s words; cancel stops every poll', async () => {
  for (const [error, expected] of [['access_denied', /pas été approuvée/], ['expired_token', /expiré/], ['server_error', /arrêté la connexion/]] as const) {
    const oauth = await startOAuth([{ status: 400, body: { error } }]);
    const desk = createXaiOAuthDesk({ config: { oauthBase: oauth.origin, clientId: 'c' }, host: fakeHost().host, pollUnitMs: 2 });
    try {
      await desk.start();
      await until(() => { const body = desk.status().body; return body.ok && body.oauth.state === 'failed'; });
      const body = desk.status().body;
      assert.match(body.ok && body.oauth.state === 'failed' ? body.oauth.message : '', expected);
    } finally {
      desk.close();
      await oauth.close();
    }
  }
  const oauth = await startOAuth([]);
  const desk = createXaiOAuthDesk({ config: { oauthBase: oauth.origin, clientId: 'c' }, host: fakeHost().host, pollUnitMs: 5 });
  try {
    await desk.start();
    await until(() => oauth.requests.length >= 3);
    const cancelled = (await desk.cancel()).body;
    assert.deepEqual(cancelled.ok ? cancelled.oauth : null, { state: 'cancelled' });
    const after = oauth.requests.length;
    await new Promise(done => setTimeout(done, 60));
    assert.ok(oauth.requests.length <= after + 1, 'at most the request already in flight');
    const settled = oauth.requests.length;
    await new Promise(done => setTimeout(done, 60));
    assert.equal(oauth.requests.length, settled, 'no poll after cancel');
  } finally {
    desk.close();
    await oauth.close();
  }
});

test('a code past its expiry fails without another poll, and a foreign verification page is refused before any poll', async () => {
  let clock = 0;
  const oauth = await startOAuth([], { expires_in: 1 });
  const desk = createXaiOAuthDesk({ config: { oauthBase: oauth.origin, clientId: 'c' }, host: fakeHost().host, pollUnitMs: 5, now: () => clock });
  try {
    await desk.start();
    clock = 2_000;
    await until(() => { const body = desk.status().body; return body.ok && body.oauth.state === 'failed'; });
    assert.equal(oauth.requests.filter(request => request.url === '/oauth2/token').length, 0);
  } finally {
    desk.close();
    await oauth.close();
  }
  const foreign = await startOAuth([], { verification_uri: 'https://evil.example/device' });
  const second = createXaiOAuthDesk({ config: { oauthBase: foreign.origin, clientId: 'c' }, host: fakeHost().host, pollUnitMs: 2 });
  try {
    const refused = await second.start();
    assert.equal(refused.status, 502);
    await new Promise(done => setTimeout(done, 30));
    assert.equal(foreign.requests.filter(request => request.url === '/oauth2/token').length, 0);
  } finally {
    second.close();
    await foreign.close();
  }
});

test('an xAI key from the environment locks the sign-in: start and disconnect answer 409 and call nothing', async () => {
  const oauth = await startOAuth([]);
  const fake = fakeHost(true);
  const desk = createXaiOAuthDesk({ config: { oauthBase: oauth.origin, clientId: 'c' }, host: fake.host });
  try {
    assert.equal((await desk.start()).status, 409);
    assert.equal((await desk.disconnect()).status, 409);
    assert.equal(fake.disconnects(), 0);
    assert.equal(oauth.requests.length, 0);
  } finally {
    desk.close();
    await oauth.close();
  }
});

test('the access token is renewed only when it has under a minute left: one refresh for all callers, saved, no timer; a retired source renews but never saves', async () => {
  let clock = 0;
  const oauth = await startOAuth([
    { status: 200, body: { access_token: 'acc-renewed', expires_in: 3600 } }, { status: 400, body: { error: 'invalid_grant' } },
    { status: 200, body: { access_token: 'acc-retired', refresh_token: 'ref-new' } },
  ]);
  const saved: unknown[] = [];
  const source = xaiTokenSource({
    secret: { accessToken: 'acc-old', refreshToken: 'ref-old', expiresAt: REFRESH_MARGIN_MS + 1_000, clientId: 'c' },
    oauthBase: oauth.origin, persist: async next => { saved.push(next); }, now: () => clock,
  });
  try {
    assert.equal(await source.getAuthToken(), 'acc-old');
    assert.equal(oauth.requests.length, 0, 'a fresh token needs no call');
    clock = 1_001;
    const tokens = await Promise.all([source.getAuthToken(), source.getAuthToken(), source.getAuthToken()]);
    assert.deepEqual(tokens, ['acc-renewed', 'acc-renewed', 'acc-renewed']);
    assert.equal(oauth.requests.length, 1, 'one renewal shared');
    assert.equal(oauth.requests[0]!.form.get('grant_type'), 'refresh_token');
    assert.equal(oauth.requests[0]!.form.get('refresh_token'), 'ref-old');
    assert.deepEqual(saved, [{ accessToken: 'acc-renewed', refreshToken: 'ref-old', expiresAt: 1_001 + 3_600_000, clientId: 'c' }], 'the old refresh token is kept when none comes back');
    clock = 1_001 + 3_600_000;
    await assert.rejects(source.getAuthToken());
    source.retire();

    const retiredSaves: unknown[] = [];
    const retired = xaiTokenSource({ secret: { accessToken: 'a', refreshToken: 'r', expiresAt: 1, clientId: 'c' }, oauthBase: oauth.origin, persist: async next => { retiredSaves.push(next); } });
    retired.retire();
    assert.equal(await retired.getAuthToken(), 'acc-retired', 'a retired source still renews for its callers');
    assert.deepEqual(retiredSaves, [], 'a retired source never saves again');
  } finally {
    await oauth.close();
  }
});

function memoryVault(hooks: {
  onSave?: (slot: VaultSlot, value: string) => Promise<void> | void;
  onRemove?: (slot: VaultSlot) => Promise<void> | void;
} = {}) {
  const slots = new Map<VaultSlot, string>();
  const store: ProviderKeyStore = {
    persistent: true,
    load: async (slot = 'composio') => slots.get(slot) ?? null,
    save: async (key, slot = 'composio') => {
      await hooks.onSave?.(slot, key);
      slots.set(slot, key);
      return 'vault';
    },
    remove: async (slot = 'composio') => {
      await hooks.onRemove?.(slot);
      slots.delete(slot);
    },
  };
  return { slots, store };
}

test('refreshing xAI when the OAuth token must renew never deadlocks the provider queue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-xai-refresh-'));
  const oauth = await startOAuth([{ status: 200, body: { access_token: 'acc-fresh', refresh_token: 'ref-fresh', expires_in: 3600 } }]);
  const gateway = await startGateway({
    models: res => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'grok-4.7' }] }));
    },
  });
  const vault = memoryVault();
  let xaiEngine: Engine | null = null;
  const desk = createProviderDesk({
    dataDir: dir, keyStore: vault.store, fromEnv: {}, xaiOAuth: { oauthBase: oauth.origin, clientId: 'c' },
    apply: async (kind, config) => {
      if (kind !== 'xai') return;
      xaiEngine = config ? createApiEngine({ provider: 'xai', apiKey: config.apiKey, baseUrl: gateway.origin, ...(config.getApiKey ? { getApiKey: config.getApiKey } : {}) }) : null;
    },
    probe: async kind => {
      if (kind === 'xai') await xaiEngine?.refreshCatalog?.();
    },
  });
  try {
    const connected = await desk.xai.connect({ accessToken: 'acc-expired', refreshToken: 'ref-old', expiresAt: 1, clientId: 'c' });
    assert.equal(connected.status, 200);
    const refreshed = await desk.refresh({ provider: 'xai' });
    assert.equal(refreshed.status, 200);
    assert.match(vault.slots.get('xai') ?? '', /acc-fresh/);
    const disconnected = await desk.xai.disconnect();
    assert.equal(disconnected.status, 200);
    assert.equal(vault.slots.has('xai'), false);
  } finally {
    await oauth.close();
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelling xAI OAuth while the vault write is in flight rolls back and leaves xAI inactive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-xai-cancel-race-'));
  const oauth = await startOAuth([{ status: 200, body: { access_token: 'acc-race', refresh_token: 'ref-race', expires_in: 3600 } }]);
  let releaseSave: (() => void) | null = null;
  let saveStarted: (() => void) | null = null;
  const enteredSave = new Promise<void>(resolve => { saveStarted = resolve; });
  const vault = memoryVault({
    onSave: async slot => {
      if (slot !== 'xai' || releaseSave) return;
      saveStarted?.();
      await new Promise<void>(resolve => { releaseSave = resolve; });
    },
  });
  let applied: ApiProviderConfig | null = null;
  const providers = createProviderDesk({
    dataDir: dir, keyStore: vault.store, fromEnv: {}, xaiOAuth: { oauthBase: oauth.origin, clientId: 'c' },
    apply: async (kind, config) => { if (kind === 'xai') applied = config; },
  });
  const oauthDesk = createXaiOAuthDesk({ config: { oauthBase: oauth.origin, clientId: 'c' }, host: providers.xai, pollUnitMs: 2 });
  try {
    assert.equal((await oauthDesk.start()).status, 200);
    await enteredSave;
    const cancelPending = oauthDesk.cancel();
    releaseSave!();
    const cancelled = (await cancelPending).body;
    assert.deepEqual(cancelled.ok ? cancelled.oauth : null, { state: 'cancelled' });
    assert.equal(applied, null, 'xAI must stay inactive after cancel');
    assert.equal(vault.slots.has('xai'), false, 'vault slot rolled back');
    assert.equal(providers.view().providers.find(entry => entry.provider === 'xai')?.configured, false);
  } finally {
    oauthDesk.close();
    await oauth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('switching xAI between API key and OAuth is one atomic slot write: failures never erase or split the keyring', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-xai-switch-'));
  let failSave = false;
  let forceNullLoad = false;
  let failApply = false;
  const rawVault = memoryVault({
    onSave: slot => {
      if (slot === 'xai' && failSave) throw new Error('keyring locked');
    },
  });
  const store: ProviderKeyStore = {
    ...rawVault.store,
    load: async slot => (forceNullLoad ? null : rawVault.store.load(slot)),
  };
  const makeDesk = () => createProviderDesk({
    dataDir: dir, keyStore: store, fromEnv: {},
    apply: async () => {
      if (failApply) throw new Error('apply failed');
    },
  });
  try {
    const first = makeDesk();
    assert.equal((await first.xai.connect({ accessToken: 'acc-live', refreshToken: 'ref-live', expiresAt: Date.now() + 3_600_000, clientId: 'c' })).status, 200);

    // Case 1: load returns null and save fails -> single atomic slot was never deleted, OAuth survives restart.
    forceNullLoad = true;
    failSave = true;
    assert.equal((await first.save({ provider: 'xai', apiKey: 'xai-secret-key-1234' })).status, 503);
    failSave = false;
    forceNullLoad = false;
    assert.match(rawVault.slots.get('xai') ?? '', /acc-live/, 'existing OAuth slot untouched on failed save');

    // Case 2: save succeeds then apply() fails -> in-memory secret restores OAuth cleanly so restart matches view.
    failApply = true;
    const applyFailed = await first.save({ provider: 'xai', apiKey: 'xai-secret-key-1234' });
    assert.equal(applyFailed.status, 500);
    failApply = false;
    assert.match(rawVault.slots.get('xai') ?? '', /acc-live/, 'OAuth restored in vault after apply failure');
    assert.equal(first.view().providers.find(entry => entry.provider === 'xai')?.authMode, 'oauth');

    // Case 3: cancel through the OAuth desk handler while save is suspended and rollback fails -> cancel returns 503 and status reports failed.
    const oauthCancel = await startOAuth([{ status: 200, body: { access_token: 'acc-cancel', refresh_token: 'ref-cancel', expires_in: 3600 } }]);
    let releaseSuspend: (() => void) | null = null;
    let enteredSuspend: (() => void) | null = null;
    const suspended = new Promise<void>(resolve => { enteredSuspend = resolve; });
    let saves = 0;
    const brokenRollbackVault = memoryVault({
      onSave: async slot => {
        if (slot !== 'xai') return;
        saves += 1;
        if (saves === 2) {
          enteredSuspend?.();
          await new Promise<void>(resolve => { releaseSuspend = resolve; });
        }
        if (saves === 3) throw new Error('rollback write refused');
      },
    });
    const third = createProviderDesk({ dataDir: dir, keyStore: brokenRollbackVault.store, fromEnv: {}, xaiOAuth: { oauthBase: oauthCancel.origin, clientId: 'c' }, apply: async () => {} });
    const thirdOAuth = createXaiOAuthDesk({ config: { oauthBase: oauthCancel.origin, clientId: 'c' }, host: third.xai, pollUnitMs: 2 });
    try {
      assert.equal((await third.save({ provider: 'xai', apiKey: 'xai-secret-key-1234' })).status, 200);
      assert.equal((await thirdOAuth.start()).status, 200);
      await suspended;
      // Two concurrent cancel calls share the same rollback outcome (both receive 503).
      const cancelOne = thirdOAuth.cancel();
      const cancelTwo = thirdOAuth.cancel();
      releaseSuspend!();
      const [replyOne, replyTwo] = await Promise.all([cancelOne, cancelTwo]);
      assert.equal(replyOne.status, 503);
      assert.equal(replyTwo.status, 503);
      assert.equal(third.view().providers.find(entry => entry.provider === 'xai')?.persistent, false);
      const statusAfter = thirdOAuth.status().body;
      assert.equal(statusAfter.ok && statusAfter.oauth.state, 'failed');
    } finally {
      thirdOAuth.close();
      await oauthCancel.close();
    }

    // Case 3b: a newer start() that fails with 502 while an older cancel() awaits rollback keeps its failed state.
    const oauthGen = await startOAuth([{ status: 200, body: { access_token: 'acc-g', refresh_token: 'ref-g', expires_in: 3600 } }]);
    let releaseConnect: (() => void) | null = null;
    let enteredConnect: (() => void) | null = null;
    const inConnect = new Promise<void>(resolve => { enteredConnect = resolve; });
    const genDesk = createXaiOAuthDesk({
      config: { oauthBase: oauthGen.origin, clientId: 'c' },
      host: {
        locked: () => false,
        connect: async () => {
          enteredConnect?.();
          await new Promise<void>(resolve => { releaseConnect = resolve; });
          return { status: 200, body: { ok: true, vaultPersistent: false, providers: [], decision: DECISION_OFF } };
        },
        disconnect: async () => ({ status: 200, body: { ok: true, vaultPersistent: false, providers: [], decision: DECISION_OFF } }),
      },
      pollUnitMs: 2,
    });
    try {
      assert.equal((await genDesk.start()).status, 200);
      await inConnect;
      const oldCancel = genDesk.cancel();
      await oauthGen.close();
      assert.equal((await genDesk.start()).status, 502);
      releaseConnect!();
      await oldCancel;
      const finalStatus = genDesk.status().body;
      assert.equal(finalStatus.ok && finalStatus.oauth.state, 'failed', 'older cancel must not clobber newer failed start');
    } finally {
      genDesk.close();
    }

    // Case 4: rollback write degrades to session-only RAM -> saveKeyed returns 503 and marks persistent false.
    let degradeToSession = false;
    let failSecondApply = false;
    const degradingStore: ProviderKeyStore = {
      persistent: true,
      load: async () => null,
      save: async () => (degradeToSession ? 'session' : 'vault'),
      remove: async () => {},
    };
    const fourth = createProviderDesk({
      dataDir: dir, keyStore: degradingStore, fromEnv: {},
      apply: async () => { if (failSecondApply) throw new Error('apply refused'); },
    });
    assert.equal((await fourth.xai.connect({ accessToken: 'acc-p', refreshToken: 'ref-p', expiresAt: Date.now() + 3_600_000, clientId: 'c' })).status, 200);
    failSecondApply = true;
    degradeToSession = true;
    const degraded = await fourth.save({ provider: 'xai', apiKey: 'xai-secret-key-9999' });
    assert.equal(degraded.status, 503);
    assert.equal(fourth.view().providers.find(entry => entry.provider === 'xai')?.persistent, false);

    // Restart still restores API key from `first`'s vault cleanly after a valid save.
    assert.equal((await first.save({ provider: 'xai', apiKey: 'xai-secret-key-1234' })).status, 200);
    const restarted = makeDesk();
    await restarted.restore();
    assert.equal(restarted.view().providers.find(entry => entry.provider === 'xai')?.authMode, 'api_key');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SSE served model echoing an OAuth Bearer token is filtered out before billing', async () => {
  const oauthToken = 'oauth-secret-bearer-token-987654321';
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse({ model: `leaked-${oauthToken}`, choices: [{ index: 0, delta: { content: REPLY } }] }));
    res.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
    res.write(sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    res.end(sse('[DONE]'));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const billed: string[] = [];
  const engine = createApiEngine({
    provider: 'xai', apiKey: '', baseUrl: origin, getApiKey: async () => oauthToken,
  });
  try {
    const outcome = await engine.run({ ...input('grok-4.7'), onBilled: request => billed.push(request.model) });
    succeeded(outcome);
    assert.deepEqual(billed, ['grok-4.7']);
    assert.doesNotMatch(billed.join(' '), new RegExp(oauthToken));
  } finally {
    await engine.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('compatible rejects USD spend caps in Governance and admission, and costUsdMicros ignores prototype keys', async () => {
  assert.equal(costUsdMicros('xai', 'constructor', 1, 1), null);
  assert.equal(costUsdMicros('xai', 'toString', 1, 1), null);

  const dir = mkdtempSync(join(tmpdir(), 'mino-compat-budget-'));
  const mascots = loadMascots(resolve(fileURLToPath(new URL('../..', import.meta.url)), 'assets/mascots.json'));
  const store = openStore({ path: join(dir, 'mino.sqlite'), mascots, engines: { default: 'codex', configured: ['codex', 'compatible'], tools: ['codex', 'compatible'] } });
  const desk = createIntegrationsDesk({
    dataDir: dir,
    keyStore: memoryVault().store,
    fromEnv: { telegram: false, slack: null, honcho: null, webSearch: null, budgets: new Set(), podman: null, podmanBin: 'podman', mobile: null, secrets: [] },
    reservedPorts: [4317],
    runtime: {
      budgets: store.admission,
      shippedBudget: () => null,
      channels: { setCredentials: async () => ({ reason: null }), removeCredentials: async () => {} },
      honcho: async () => {},
      webSearch: () => {},
      podman: async () => {},
      checkPodman: async () => false,
      mobile: async () => {},
      mobileRunning: () => false,
      close: async () => {},
    },
  });
  try {
    store.admission.enableApiProvider('compatible');
    const refused = await desk.save({ section: 'budget', budget: 'compatible', callsPerDay: 100, spendPerDayUsdMicros: 0 });
    assert.equal(refused.status, 422);
    const allowed = await desk.save({ section: 'budget', budget: 'compatible', callsPerDay: 100, spendPerDayUsdMicros: null });
    assert.equal(allowed.status, 200);

    // Even if spendPerDay arrives directly on the admission policy (USD or another currency), compatible refuses rather than bypassing the cap.
    store.admission.setBudget('compatible', { callsPerDay: 100, spendPerDay: { currency: 'USD', micros: 0 } });
    assert.equal(store.admission.reserve({ capability: 'compatible.chat', source: { kind: 'lead', id: 'm1' }, target: { kind: 'chat', id: 'a1' } }).ok, false);
    store.admission.setBudget('compatible', { callsPerDay: 100, spendPerDay: { currency: 'EUR', micros: 0 } });
    assert.equal(store.admission.reserve({ capability: 'compatible.chat', source: { kind: 'lead', id: 'm2' }, target: { kind: 'chat', id: 'a2' } }).ok, false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelling an xAI OAuth reconnect during apply keeps the previous token source alive and persistent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-xai-reconnect-'));
  const oauth = await startOAuth([{ status: 200, body: { access_token: 'acc-rotated', refresh_token: 'ref-rotated', expires_in: 3600 } }]);
  const vault = memoryVault();
  const applied: { config: ApiProviderConfig | null } = { config: null };
  let applyCount = 0;
  let cancelled = false;
  const desk = createProviderDesk({
    dataDir: dir, keyStore: vault.store, fromEnv: {}, xaiOAuth: { oauthBase: oauth.origin, clientId: 'c' },
    apply: async (kind, config) => {
      if (kind !== 'xai') return;
      applyCount += 1;
      if (applyCount === 2) cancelled = true;
      applied.config = config;
    },
  });
  try {
    assert.equal((await desk.xai.connect({ accessToken: 'acc-1', refreshToken: 'ref-1', expiresAt: 1, clientId: 'c' })).status, 200);
    await desk.xai.connect({ accessToken: 'acc-2', refreshToken: 'ref-2', expiresAt: 9_999_999_999_999, clientId: 'c' }, () => !cancelled);
    assert.ok(applied.config?.getApiKey, 'previous OAuth config restored');
    const token = await applied.config.getApiKey();
    assert.equal(token, 'acc-rotated');
    assert.match(vault.slots.get('xai') ?? '', /ref-rotated/, 'previous token source stayed unretired and persisted renewal');
  } finally {
    await oauth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('switching xAI from OAuth to API key when all vault deletes fail still succeeds atomically in one slot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-xai-oauth-to-key-'));
  let blockAllDeletes = false;
  const vault = memoryVault({
    onRemove: () => {
      if (blockAllDeletes) throw new Error('keyring delete refused');
    },
  });
  const makeDesk = () => createProviderDesk({ dataDir: dir, keyStore: vault.store, fromEnv: {}, apply: async () => {} });
  try {
    const first = makeDesk();
    assert.equal((await first.xai.connect({ accessToken: 'acc-live', refreshToken: 'ref-live', expiresAt: Date.now() + 3_600_000, clientId: 'c' })).status, 200);
    blockAllDeletes = true;
    const switched = await first.save({ provider: 'xai', apiKey: 'xai-new-key-12345678' });
    assert.equal(switched.status, 200);
    assert.equal(vault.slots.get('xai'), 'xai-new-key-12345678');
    assert.equal(first.view().providers.find(entry => entry.provider === 'xai')?.authMode, 'api_key');

    const second = makeDesk();
    await second.restore();
    assert.equal(second.view().providers.find(entry => entry.provider === 'xai')?.authMode, 'api_key');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catalogModel uses own DISPLAY_NAMES only so prototype names like constructor keep a string displayName', async () => {
  const gateway = await startGateway({
    models: res => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'constructor' }] }));
    },
  });
  const engine = createApiEngine({ provider: 'local', apiKey: '', baseUrl: gateway.origin });
  try {
    const status = await engine.catalog();
    assert.equal(status.state, 'ready');
    const serialized = JSON.parse(JSON.stringify(status.models)) as Array<{ id: string; displayName?: string }>;
    assert.equal(serialized[0]?.id, 'constructor');
    assert.equal(serialized[0]?.displayName, 'constructor');
  } finally {
    await engine.close();
    await gateway.close();
  }
});

test('saving an xAI API key or removing xAI cancels pending OAuth and resets OAuth status to idle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-xai-sync-'));
  let approve = false;
  const oauth = await startGateway({
    extra: (seen, res) => {
      res.setHeader('content-type', 'application/json');
      if (seen.url === '/oauth2/device/code') {
        res.end(JSON.stringify({ device_code: 'd', user_code: 'ABCD-EFGH', verification_uri: `${oauth.origin}/device`, interval: 1, expires_in: 600 }));
        return;
      }
      if (approve) {
        approve = false;
        res.end(JSON.stringify({ access_token: 'acc-late', refresh_token: 'ref-late', expires_in: 3600 }));
        return;
      }
      res.writeHead(400).end(JSON.stringify({ error: 'authorization_pending' }));
    },
  });
  const vault = memoryVault();
  const desk = createProviderDesk({ dataDir: dir, keyStore: vault.store, fromEnv: {}, xaiOAuth: { oauthBase: oauth.origin, clientId: 'c' }, apply: async () => {} });
  const oauthDesk = createXaiOAuthDesk({ config: { oauthBase: oauth.origin, clientId: 'c' }, host: desk.xai, pollUnitMs: 5 });
  try {
    // Case A: remove('xai') while OAuth is pending cancels the poll and keeps xAI removed.
    assert.equal((await desk.save({ provider: 'xai', apiKey: 'xai-initial-key-1234' })).status, 200);
    assert.equal((await oauthDesk.start()).status, 200);
    assert.equal((await desk.remove({ provider: 'xai' })).status, 200);
    approve = true;
    await new Promise(done => setTimeout(done, 40));
    assert.equal(desk.view().providers.find(p => p.provider === 'xai')?.configured, false);
    assert.equal(vault.slots.has('xai'), false);
    const afterRemove = oauthDesk.status().body;
    assert.deepEqual(afterRemove.ok ? afterRemove.oauth : null, { state: 'idle' });

    // Case B: save({ provider: 'xai', apiKey }) while OAuth is pending prevents late poll overwrite.
    approve = false;
    assert.equal((await oauthDesk.start()).status, 200);
    assert.equal((await desk.save({ provider: 'xai', apiKey: 'xai-manual-key-5678' })).status, 200);
    approve = true;
    await new Promise(done => setTimeout(done, 40));
    assert.equal(desk.view().providers.find(p => p.provider === 'xai')?.authMode, 'api_key');
    assert.equal(vault.slots.get('xai'), 'xai-manual-key-5678');
    const afterKey = oauthDesk.status().body;
    assert.deepEqual(afterKey.ok ? afterKey.oauth : null, { state: 'idle' });

    // Case C: after connected OAuth, removing xAI via desk clears OAuth status from connected to idle.
    approve = true;
    assert.equal((await oauthDesk.start()).status, 200);
    await until(() => { const b = oauthDesk.status().body; return b.ok && b.oauth.state === 'connected'; });
    assert.equal((await desk.remove({ provider: 'xai' })).status, 200);
    const afterDisconnectViaRemove = oauthDesk.status().body;
    assert.deepEqual(afterDisconnectViaRemove.ok ? afterDisconnectViaRemove.oauth : null, { state: 'idle' });
  } finally {
    oauthDesk.close();
    await oauth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('updating a compatible gateway model on the same address keeps its saved key, while changing address forgets it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-compat-keep-key-'));
  const vault = memoryVault();
  let lastConfig: ApiProviderConfig | null = null;
  const makeDesk = () => createProviderDesk({
    dataDir: dir, keyStore: vault.store, fromEnv: {},
    apply: async (kind, config) => { if (kind === 'compatible') lastConfig = config; },
  });
  try {
    const desk = makeDesk();
    assert.equal((await desk.save({ provider: 'compatible', preset: 'openrouter', model: 'anthropic/claude-sonnet-5.5', apiKey: 'or-keep-this-key-1234' })).status, 200);
    assert.equal(vault.slots.get('compatible'), 'or-keep-this-key-1234');

    // Update only the model on the exact same OpenRouter URL without retyping the key.
    const updated = await desk.save({ provider: 'compatible', preset: 'openrouter', model: 'openai/gpt-5' });
    assert.equal(updated.status, 200);
    assert.equal(vault.slots.get('compatible'), 'or-keep-this-key-1234', 'key kept in vault');
    assert.equal((lastConfig as ApiProviderConfig | null)?.apiKey, 'or-keep-this-key-1234');
    assert.equal((lastConfig as ApiProviderConfig | null)?.model, 'openai/gpt-5');
    assert.equal(desk.view().providers.find(p => p.provider === 'compatible')?.source, 'vault');

    // Restart restores the kept key with the updated model.
    const restarted = makeDesk();
    await restarted.restore();
    assert.equal((lastConfig as ApiProviderConfig | null)?.apiKey, 'or-keep-this-key-1234');
    assert.equal((lastConfig as ApiProviderConfig | null)?.model, 'openai/gpt-5');

    // Changing address to LiteLLM without a key forgets the old key.
    assert.equal((await restarted.save({ provider: 'compatible', preset: 'litellm', baseUrl: 'http://127.0.0.1:4000/v1', model: 'local-model' })).status, 200);
    assert.equal(vault.slots.has('compatible'), false);
    assert.equal(restarted.view().providers.find(p => p.provider === 'compatible')?.source, 'settings');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compatible without default model starts as starting, probes once on save, syncs doc router and drops stale models on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-compat-starting-'));
  let online = true;
  const gateway = await startGateway({
    models: res => {
      if (!online) {
        res.writeHead(503).end();
        return;
      }
      listing(['llama-3-70b'])(res);
    },
  });
  const idle = createApiEngine({ provider: 'compatible', apiKey: '', baseUrl: gateway.baseUrl });
  const dummyCodex: Engine = {
    status: () => ({ state: 'ready', account: 'chatgpt', models: [] }),
    catalog: async () => ({ state: 'ready', account: 'chatgpt', models: [] }),
    onUsage: () => () => {},
    run: async () => ({ kind: 'cancelled' }),
    close: async () => {},
  };
  const chat = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex: dummyCodex } });
  const doc = createEngineRouter({ defaultKind: 'codex', capacity: 1, engines: { codex: dummyCodex } });
  const desk = createProviderDesk({
    dataDir: dir, keyStore: memoryVault().store, fromEnv: {},
    ...providerSwitch({ routers: [chat, doc], admission: { enableApiProvider: () => {} } }),
  });
  try {
    // Before any /models read, a gateway without default model reports `starting` (not `unavailable`) and makes 0 calls.
    assert.equal(idle.status().state, 'starting');
    assert.equal(models(gateway.seen), 0);

    // Explicit UI save without default model probes once and updates BOTH chat and doc routers.
    assert.equal((await desk.save({ provider: 'compatible', preset: 'litellm', baseUrl: gateway.baseUrl })).status, 200);
    assert.equal(models(gateway.seen), 1, 'single /models call shared across chat and doc');
    assert.equal(chat.engineFor('compatible')?.status().state, 'ready');
    assert.equal(doc.engineFor('compatible')?.status().state, 'ready');

    // When /models later fails, Vérifier resets stale discovered models back to unavailable on BOTH routers.
    online = false;
    assert.equal((await desk.refresh({ provider: 'compatible' })).status, 200);
    assert.equal(models(gateway.seen), 2);
    assert.equal(chat.engineFor('compatible')?.status().state, 'unavailable');
    assert.equal(doc.engineFor('compatible')?.status().state, 'unavailable');
  } finally {
    await Promise.all([idle.close(), chat.close(), doc.close()]);
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SSE delta text echoing the active credential fails the turn and holds back split prefixes from onText', async () => {
  const oauthToken = 'oauth-secret-bearer-token-987654321';
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse({ choices: [{ index: 0, delta: { content: `{"reply":"secret ${oauthToken.slice(0, 14)}` } }] }));
    res.write(sse({ choices: [{ index: 0, delta: { content: `${oauthToken.slice(14)}","deliverable":null}` }, finish_reason: 'stop' }] }));
    res.end(sse('[DONE]'));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const streamed: string[] = [];
  const engine = createApiEngine({ provider: 'xai', apiKey: '', baseUrl: origin, getApiKey: async () => oauthToken });
  try {
    const outcome = await engine.run({ ...input('grok-4.7'), onText: chunk => streamed.push(chunk.text) });
    assert.equal(outcome.kind, 'failed');
    if (outcome.kind === 'failed') assert.equal(outcome.code, 'invalid_output');
    assert.equal(streamed.some(text => text.includes(oauthToken.slice(0, 6))), false, 'not even a split prefix of the secret reaches onText');
  } finally {
    await engine.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('OAuth token renewal falling back to session memory updates persistent to false in view()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-xai-session-renew-'));
  const oauth = await startOAuth([{ status: 200, body: { access_token: 'acc-renewed', refresh_token: 'ref-renewed', expires_in: 3600 } }]);
  let degrade = false;
  let changes = 0;
  const store: ProviderKeyStore = {
    persistent: true,
    load: async () => null,
    save: async () => (degrade ? 'session' : 'vault'),
    remove: async () => {},
  };
  let applied: ApiProviderConfig | null = null;
  const desk = createProviderDesk({
    dataDir: dir, keyStore: store, fromEnv: {}, xaiOAuth: { oauthBase: oauth.origin, clientId: 'c' },
    apply: async (kind, config) => { if (kind === 'xai') applied = config; },
    onChange: () => { changes += 1; },
  });
  try {
    assert.equal((await desk.xai.connect({ accessToken: 'acc-old', refreshToken: 'ref-old', expiresAt: 1, clientId: 'c' })).status, 200);
    assert.equal(desk.view().providers.find(p => p.provider === 'xai')?.persistent, true);
    degrade = true;
    const beforeChanges = changes;
    const token = await (applied as ApiProviderConfig | null)?.getApiKey?.();
    assert.equal(token, 'acc-renewed');
    const viewAfter = desk.view().providers.find(p => p.provider === 'xai');
    assert.equal(viewAfter?.source, 'session');
    assert.equal(viewAfter?.persistent, false);
    assert.ok(changes > beforeChanges, 'UI notified of persistence downgrade');
  } finally {
    await oauth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('aborting a turn while /models discovery is in flight cancels immediately without aborting other callers', async () => {
  const gate: { release?: () => void } = {};
  let enteredModels: (() => void) | null = null;
  const modelsStarted = new Promise<void>(resolve => { enteredModels = resolve; });
  const gateway = await startGateway({
    models: res => {
      enteredModels?.();
      void new Promise<void>(resolve => { gate.release = resolve; }).then(() => listing(['discovered-model'])(res));
    },
  });
  const engine = createApiEngine({ provider: 'compatible', apiKey: '', baseUrl: gateway.baseUrl });
  try {
    const controller = new AbortController();
    const cancelledTurn = engine.run({ ...input(), signal: controller.signal });
    const waitingTurn = engine.run(input());
    await modelsStarted;
    controller.abort();
    const outcome1 = await cancelledTurn;
    assert.equal(outcome1.kind, 'cancelled', 'aborted turn does not wait for /models');
    gate.release?.();
    succeeded(await waitingTurn);
    assert.equal(models(gateway.seen), 1, 'shared /models read completed cleanly for the other caller');
  } finally {
    gate.release?.();
    await engine.close();
    await gateway.close();
  }
});

test('compatible gateway receives image descriptions rather than raw image bytes, matching local server rules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-compat-images-'));
  const mascots = loadMascots(resolve(fileURLToPath(new URL('../..', import.meta.url)), 'assets/mascots.json'));
  const store = openStore({
    path: join(dir, 'mino.sqlite'), mascots,
    policy: withApiCapabilities(DEFAULT_POLICY, ['compatible']),
    engines: { default: 'compatible', configured: ['compatible'], tools: ['compatible'] },
  });
  try {
    const uploaded = store.upload({ name: 'capture.png', mediaType: 'image/png', bytes: png() });
    assert.equal(uploaded.ok, true);
    const sent = store.dispatch({ type: 'message.send', requestId: 'req-img-compat', botId: 'nova', text: 'Décris cette image', attachments: [], files: [uploaded.file.id] });
    assert.equal(sent.ok, true);
    const claim = store.claimNext('chat');
    assert.ok(claim);
    assert.deepEqual(claim.turn.images ?? [], [], 'compatible gateway must not receive raw base64 image bytes');
    assert.match(claim.turn.input, /capture\.png/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stale /models probe never overwrites a newly replaced doc router engine', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-stale-probe-'));
  const gate: { release?: () => void } = {};
  let enteredA: (() => void) | null = null;
  const aStarted = new Promise<void>(resolve => { enteredA = resolve; });
  const gatewayA = await startGateway({
    models: res => {
      enteredA?.();
      void new Promise<void>(resolve => { gate.release = resolve; }).then(() => listing(['a-old'])(res));
    },
  });
  const gatewayB = await startGateway({ models: listing(['b-new']) });
  const dummyCodex: Engine = {
    status: () => ({ state: 'ready', account: 'chatgpt', models: [] }),
    catalog: async () => ({ state: 'ready', account: 'chatgpt', models: [] }),
    onUsage: () => () => {},
    run: async () => ({ kind: 'cancelled' }),
    close: async () => {},
  };
  const chat = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex: dummyCodex } });
  const doc = createEngineRouter({ defaultKind: 'codex', capacity: 1, engines: { codex: dummyCodex } });
  const desk = createProviderDesk({
    dataDir: dir, keyStore: memoryVault().store, fromEnv: {},
    ...providerSwitch({ routers: [chat, doc], admission: { enableApiProvider: () => {} } }),
  });
  try {
    assert.equal((await desk.save({ provider: 'compatible', preset: 'litellm', baseUrl: gatewayA.baseUrl, model: 'a-default' })).status, 200);
    const staleRefresh = desk.refresh({ provider: 'compatible' });
    await aStarted;
    assert.equal((await desk.save({ provider: 'compatible', preset: 'litellm', baseUrl: gatewayB.baseUrl })).status, 200);
    gate.release?.();
    await staleRefresh;
    const chatModels = chat.engineFor('compatible')?.status();
    const docModels = doc.engineFor('compatible')?.status();
    assert.deepEqual(chatModels?.state === 'ready' ? chatModels.models.map(m => m.id) : chatModels, ['b-new']);
    assert.deepEqual(docModels?.state === 'ready' ? docModels.models.map(m => m.id) : docModels, ['b-new']);
  } finally {
    gate.release?.();
    await Promise.all([chat.close(), doc.close(), gatewayA.close(), gatewayB.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a late xAI disconnect never clobbers a newer pending OAuth start', async () => {
  const oauth = await startOAuth([]);
  const gate: { release?: () => void } = {};
  let enteredDisconnect: (() => void) | null = null;
  const inDisconnect = new Promise<void>(resolve => { enteredDisconnect = resolve; });
  const desk = createXaiOAuthDesk({
    config: { oauthBase: oauth.origin, clientId: 'c' },
    host: {
      locked: () => false,
      connect: async () => ({ status: 200, body: { ok: true, vaultPersistent: true, providers: [], decision: DECISION_OFF } }),
      disconnect: async () => {
        enteredDisconnect?.();
        await new Promise<void>(resolve => { gate.release = resolve; });
        return { status: 200, body: { ok: true, vaultPersistent: true, providers: [], decision: DECISION_OFF } };
      },
    },
    pollUnitMs: 5,
  });
  try {
    const pendingDisconnect = desk.disconnect();
    await inDisconnect;
    const started = await desk.start();
    assert.equal(started.status, 200);
    gate.release?.();
    await pendingDisconnect;
    const after = desk.status().body;
    assert.equal(after.ok && after.oauth.state, 'pending', 'late disconnect must not clobber newer pending start');
  } finally {
    gate.release?.();
    desk.close();
    await oauth.close();
  }
});
