import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { MODELS_CACHE_TTL_MS, createApiEngine } from '../src/api-engine.js';
import { ApiProviderConfigError, childEnv, compatibleProviderConfig, takeApiProviderConfig, takeXaiOAuthConfig, XAI_OAUTH_DEFAULTS } from '../src/child-env.js';
import { composeContext } from '../src/context.js';
import type { EngineOutcome } from '../src/domain.js';
import type { RunInput } from '../src/engine.js';
import { COMPATIBLE_PRESETS, presetAddress, presetOf } from '../src/provider-config-protocol.js';
import { isValidSecret, parseXaiOAuthSecret } from '../src/provider-key.js';
import { createXaiOAuthDesk, REFRESH_MARGIN_MS, verificationUrl, xaiTokenSource, type XaiOAuthHost } from '../src/provider-oauth.js';
import { costUsdMicros } from '../src/usage-ledger.js';
import { sse } from './fixtures/fake-provider.js';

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

test('the xai-oauth slot takes only the strict sign-in object; every other slot keeps the strict key pattern', () => {
  assert.deepEqual(parseXaiOAuthSecret(JSON.stringify(SECRET)), SECRET);
  assert.equal(isValidSecret(JSON.stringify(SECRET), 'xai-oauth'), true);
  assert.equal(isValidSecret(JSON.stringify({ ...SECRET, accessToken: 'a'.repeat(300) }), 'xai'), false, 'an API key slot keeps its 256-character cap');
  assert.equal(isValidSecret('xai-key-synthetic-0123', 'xai-oauth'), false);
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
      return { status: 200, body: { ok: true, vaultPersistent: true, providers: [] } };
    },
    disconnect: async () => {
      disconnects += 1;
      return { status: 200, body: { ok: true, vaultPersistent: true, providers: [] } };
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
    const cancelled = desk.cancel().body;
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

test('the access token is renewed only when it has under a minute left: one refresh for all callers, saved, no timer', async () => {
  let clock = 0;
  const oauth = await startOAuth([{ status: 200, body: { access_token: 'acc-renewed', expires_in: 3600 } }, { status: 400, body: { error: 'invalid_grant' } }]);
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
  } finally {
    await oauth.close();
  }
});

test('a retired token source renews for its callers but never saves again', async () => {
  const oauth = await startOAuth([{ status: 200, body: { access_token: 'acc-renewed', refresh_token: 'ref-new' } }]);
  const saved: unknown[] = [];
  const source = xaiTokenSource({ secret: { accessToken: 'a', refreshToken: 'r', expiresAt: 1, clientId: 'c' }, oauthBase: oauth.origin, persist: async next => { saved.push(next); } });
  try {
    source.retire();
    assert.equal(await source.getAuthToken(), 'acc-renewed');
    assert.deepEqual(saved, []);
  } finally {
    await oauth.close();
  }
});
