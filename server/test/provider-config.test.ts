import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY } from '../src/admission.js';
import { createApiEngine } from '../src/api-engine.js';
import type { ApiProviderConfig, ApiProviders, DecisionConfig } from '../src/child-env.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import { createEngineRouter } from '../src/engine-pool.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { DiagnosticsSchema } from '../src/protocol.js';
import { createProviderDesk, PROVIDERS_FILE, providerSwitch } from '../src/provider-config.js';
import { createXaiOAuthDesk } from '../src/provider-oauth.js';
import { ProvidersConfigReplySchema } from '../src/provider-config-protocol.js';
import { createIpcKeyStore, createSessionKeyStore, VAULT_SLOTS, type IpcChannel, type ProviderKeyStore } from '../src/provider-key.js';
import { openStore, type Store } from '../src/store.js';
import { createWorker, type Worker } from '../src/worker.js';
import { assertClientRead } from './fixtures/client-reads.js';
import { sse, startFakeProvider, type Scripted } from './fixtures/fake-provider.js';
import { pcSession, sessionFetch as fetch } from './fixtures/pc-session.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const mascots = loadMascots(join(root, 'assets/mascots.json'));
const OPENAI_KEY = 'sk-test-openai-vault-0123456789';
const LOCAL_KEY = 'vllm-test-local-key-0123456789';
const ENV_KEY = 'sk-ant-env-synthetic-0123456789';
const CSRF = 'p'.repeat(64);

const answer = (value: object): Scripted => {
  const json = JSON.stringify(value);
  return { events: [
    sse({ choices: [{ index: 0, delta: { content: json.slice(0, 10) } }] }),
    sse({ choices: [{ index: 0, delta: { content: json.slice(10) } }] }),
    sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    sse({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10 } }),
    sse('[DONE]'),
  ] };
};

/**
 * Stands in for the Electron parent over the private IPC channel: AES-GCM ciphertext per named slot, the same slot
 * check as `desktop/src/backend.ts`, and a store that outlives each simulated server restart.
 */
function fakeDesktopVault() {
  const secret = randomBytes(32);
  const files = new Map<string, Buffer>();
  const messages: Record<string, unknown>[] = [];
  let unlocked = true;
  const failing = { remove: false, suspendSaveAck: false, onSave: null as (() => void) | null };
  const encrypt = (text: string) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret, iv);
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  };
  const decrypt = (data: Buffer) => {
    const decipher = createDecipheriv('aes-256-gcm', secret, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
  };
  function answer(msg: Record<string, unknown>): Record<string, unknown> | null {
    const id = msg.id;
    const slot = msg.slot === undefined ? 'composio' : VAULT_SLOTS.find(name => name === msg.slot);
    if (msg.type === 'vault:load') return { type: 'vault:loaded', id, persistent: Boolean(slot) && unlocked, key: slot && unlocked && files.has(slot) ? decrypt(files.get(slot)!) : null };
    if (!slot) return { type: 'vault:ack', id, ok: false };
    if (msg.type === 'vault:save' && typeof msg.key === 'string') {
      if (!unlocked) {
        files.delete(slot);
        return { type: 'vault:ack', id, ok: true, source: 'session' };
      }
      files.set(slot, encrypt(msg.key));
      failing.onSave?.();
      if (failing.suspendSaveAck) return null;
      return { type: 'vault:ack', id, ok: true, source: 'vault' };
    }
    if (msg.type === 'vault:remove') {
      if (failing.remove) return { type: 'vault:ack', id, ok: false };
      files.delete(slot);
      return { type: 'vault:ack', id, ok: true };
    }
    return null;
  }
  return {
    files,
    messages,
    failing,
    lock() { unlocked = false; },
    unlock() { unlocked = true; },
    channel(): IpcChannel {
      const listeners = new Set<(message: unknown) => void>();
      return {
        send(message) {
          messages.push({ ...message });
          const reply = answer(message as Record<string, unknown>);
          if (reply) setImmediate(() => { for (const listener of [...listeners]) listener(reply); });
          return true;
        },
        on: (_event, listener) => { listeners.add(listener); },
        off: (_event, listener) => { listeners.delete(listener); },
      };
    },
  };
}

function fakeCodex(): Engine & { calls: number } {
  const models = [{ id: 'fake', displayName: 'Fake', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }];
  const engine = {
    calls: 0,
    status: () => ({ state: 'ready' as const, account: 'chatgpt' as const, models }),
    catalog: async () => ({ state: 'ready' as const, account: 'chatgpt' as const, models }),
    run: async (): Promise<EngineOutcome> => {
      engine.calls += 1;
      return { kind: 'failed', code: 'turn_failed', message: 'Codex ne doit pas répondre dans ce test.' };
    },
    onUsage: () => () => {},
    close: async () => {},
  };
  return engine;
}

/** An Ollama that only lists its models: enough for the local server to show as ready. */
async function startModelList(): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    res.writeHead(req.url === '/v1/models' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen2.5:14b', object: 'model' }] }));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

/**
 * An Ollama on 127.0.0.1 that lists `models` and streams `reply` for each chat, each chunk naming `served` as its model.
 * While `up` is false it answers 503 to everything.
 */
async function startOllama(options: { models: string[]; served?: string; reply?: object }) {
  const state = { up: true };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (!state.up) {
        res.writeHead(503).end();
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: options.models.map(id => ({ id, object: 'model' })) }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }
      const model = options.served ? { model: options.served } : {};
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse({ ...model, choices: [{ index: 0, delta: { content: JSON.stringify(options.reply ?? {}) } }] }));
      res.write(sse({ ...model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
      res.write(sse({ ...model, choices: [], usage: { prompt_tokens: 30, completion_tokens: 5 } }));
      res.end(sse('[DONE]'));
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return {
    state,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

const freePort = () => new Promise<number>(done => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => done(port));
  });
});

type App = {
  desk: ReturnType<typeof createProviderDesk>;
  store: Store;
  worker: Worker;
  codex: ReturnType<typeof fakeCodex>;
  logs: string[];
  bodies: string[];
  get(path: string): Promise<{ status: number; body: Record<string, unknown> }>;
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }>;
  close(): Promise<void>;
};

/** The server of `main.ts`, wired the same way: two routers, the admission registry, the desk and its HTTP routes. */
async function startApp(dataDir: string, options: { keyStore: ProviderKeyStore; cloudBaseUrl: string; fromEnv?: ApiProviders; decisionFromEnv?: DecisionConfig }): Promise<App> {
  const codex = fakeCodex();
  const chat = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex } });
  const doc = createEngineRouter({ defaultKind: 'codex', capacity: 1, engines: { codex } });
  const store = openStore({
    path: join(dataDir, 'mino.sqlite'), mascots, policy: DEFAULT_POLICY,
    engines: { default: 'codex', configured: () => chat.kinds, tools: () => chat.kinds },
  });
  const logs: string[] = [];
  const bodies: string[] = [];
  await options.keyStore.load();
  const desk = createProviderDesk({
    dataDir, keyStore: options.keyStore, fromEnv: options.fromEnv ?? {}, decisionFromEnv: options.decisionFromEnv ?? null,
    log: entry => logs.push(JSON.stringify(entry)),
    ...providerSwitch({
      routers: [chat, doc], admission: store.admission,
      createEngine: (kind, config) => createApiEngine({ provider: kind, ...config, ...(kind === 'local' ? {} : { baseUrl: options.cloudBaseUrl }) }),
    }),
    onChange: () => store.touch(),
  });
  await desk.restore();
  const worker = createWorker({ store, engines: { chat, doc } });
  // The Host check names the configured port, so the server gets a real free port, not 0.
  const port = await freePort();
  // The sign-in points at a closed port: these tests never reach xAI.
  const xaiOAuth = createXaiOAuthDesk({ config: { oauthBase: 'http://127.0.0.1:9', clientId: 'test-client' }, host: desk.xai });
  const server: Server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine: chat, port, root, csrfToken: CSRF, providerConfig: desk, xaiOAuth, log: entry => logs.push(JSON.stringify(entry)) });
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
  const base = `http://127.0.0.1:${port}`;
  const call = async (path: string, init: RequestInit) => {
    const reply = await fetch(`${base}${path}`, init);
    const text = await reply.text();
    bodies.push(text);
    const body = JSON.parse(text) as Record<string, unknown>;
    // Each successful answer is read as the page reads it (`fixtures/client-reads.ts`).
    assertClientRead(init.method ?? 'GET', path, reply.status, body);
    return { status: reply.status, body };
  };
  return {
    desk, store, worker, codex, logs, bodies,
    get: path => call(path, { headers: { 'x-mino-csrf': CSRF } }),
    post: (path, body, headers = {}) => call(path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { origin: base, 'x-mino-csrf': CSRF, 'content-type': 'application/json', ...headers },
    }),
    async close() {
      xaiOAuth.close();
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
      await worker.close();
      await Promise.all([chat.close(), doc.close()]);
      store.close();
    },
  };
}

const viewOf = (body: Record<string, unknown>) => ProvidersConfigReplySchema.parse(body);
const providerIn = (body: Record<string, unknown>, provider: string) => viewOf(body).providers.find(entry => entry.provider === provider);

function lastAttempt(store: Store) {
  const works = store.view().works.filter(work => work.botId === 'nova');
  return works.at(-1)?.attempt ?? null;
}

test('an OpenAI key saved from the page is vaulted, runs chat and documents at once, survives a restart, and its removal refuses new calls', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-config-'));
  const vault = fakeDesktopVault();
  const fake = await startFakeProvider([
    answer({ reply: 'Réponse OpenAI en direct', deliverable: null }),
    answer({ reply: 'Voici le plan.', deliverable: { title: 'Plan', body: 'Étape 1.' } }),
  ]);
  t.after(() => fake.close());

  const app = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: fake.baseUrl });
  let closed = false;
  t.after(() => (closed ? undefined : app.close()));
  const before = await app.get('/api/providers/config');
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.equal(viewOf(before.body).vaultPersistent, true);
  assert.deepEqual(viewOf(before.body).providers.map(entry => [entry.provider, entry.configured]), [['openai', false], ['anthropic', false], ['gemini', false], ['local', false], ['xai', false], ['compatible', false]]);
  const revBefore = app.store.rev;

  const saved = await app.post('/api/providers/config', { provider: 'openai', apiKey: `  ${OPENAI_KEY}  ` });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(providerIn(saved.body, 'openai'), { provider: 'openai', configured: true, source: 'vault', persistent: true });
  assert.ok(app.store.rev > revBefore, 'a new revision tells the pages to read the provider list again');
  assert.deepEqual(vault.messages.filter(message => message.type === 'vault:save').map(message => message.slot), ['openai']);
  assert.equal(vault.files.get('openai')?.includes(Buffer.from(OPENAI_KEY)), false, 'only ciphertext is stored');

  const diagnostics = DiagnosticsSchema.parse((await app.get('/api/diagnostics')).body);
  const openai = diagnostics.providers.find(provider => provider.engine === 'openai');
  assert.equal(openai?.configured, true);
  assert.equal(openai?.state, 'ready');
  assert.ok(diagnostics.budgets.some(budget => budget.budget === 'openai' && budget.capabilities.includes('openai.chat') && budget.capabilities.includes('openai.document')));

  const pinned = await app.post('/api/commands', { type: 'bot.configure', requestId: randomUUID(), botId: 'nova', model: null, effort: null, speed: 'standard', engine: 'openai' });
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body.message));
  assert.equal((await app.post('/api/commands', { type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Bonjour OpenAI', attachments: [] })).status, 200);
  app.worker.kick();
  await app.worker.idle();
  assert.equal(lastAttempt(app.store)?.state, 'succeeded', lastAttempt(app.store)?.error ?? '');
  assert.equal(lastAttempt(app.store)?.engine, 'openai');
  assert.equal((await app.post('/api/commands', { type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Rédige un plan', attachments: [], document: { reviewerBotId: null } })).status, 200);
  app.worker.kick();
  await app.worker.idle();
  const docWork = app.store.view().works.find(work => work.versions.length > 0);
  assert.equal(docWork?.attempt?.state, 'succeeded', docWork?.attempt?.error ?? '');
  assert.equal(docWork?.attempt?.engine, 'openai');
  assert.equal(fake.requests.length, 2);
  assert.equal(fake.requests[0]?.headers.authorization, `Bearer ${OPENAI_KEY}`, 'the engine uses the saved key');
  assert.equal(app.codex.calls, 0, 'Codex never ran instead');
  await app.close();
  closed = true;

  assert.equal(existsSync(join(dataDir, PROVIDERS_FILE)), false);
  const again = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: fake.baseUrl });
  t.after(() => again.close());
  assert.deepEqual(providerIn((await again.get('/api/providers/config')).body, 'openai'), { provider: 'openai', configured: true, source: 'vault', persistent: true });

  const removed = await again.post('/api/providers/config/remove', { provider: 'openai' });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(providerIn(removed.body, 'openai'), { provider: 'openai', configured: false, source: null, persistent: false });
  assert.equal(vault.files.has('openai'), false, 'the encrypted key is gone');
  assert.equal(DiagnosticsSchema.parse((await again.get('/api/diagnostics')).body).providers.find(provider => provider.engine === 'openai')?.configured, false);

  assert.equal((await again.post('/api/commands', { type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Encore là ?', attachments: [] })).status, 200);
  again.worker.kick();
  await again.worker.idle();
  const refused = lastAttempt(again.store);
  assert.equal(refused?.state, 'failed');
  assert.match(refused?.error ?? '', /épinglé sur « openai »/);
  assert.equal(DiagnosticsSchema.parse((await again.get('/api/diagnostics')).body).attempts.at(-1)?.errorCode, 'provider_unavailable');
  assert.equal(fake.requests.length, 2, 'no request reached OpenAI after the removal');
  assert.equal(again.codex.calls, 0, 'no fallback to Codex');

  for (const text of [...app.bodies, ...again.bodies, ...app.logs, ...again.logs]) assert.equal(text.includes(OPENAI_KEY), false, `no key in: ${text.slice(0, 120)}`);
  for (const name of readdirSync(dataDir)) {
    const path = join(dataDir, name);
    if (statSync(path).isFile()) assert.equal(readFileSync(path).includes(Buffer.from(OPENAI_KEY)), false, `no key in ${name}`);
  }
});

test('the local server needs a literal loopback address; its address and model persist in providers.json, its key only in the vault', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-local-'));
  const vault = fakeDesktopVault();
  const ollama = await startModelList();
  t.after(() => ollama.close());
  const app = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  let closed = false;
  t.after(() => (closed ? undefined : app.close()));

  for (const baseUrl of ['http://example.com/v1', 'http://localhost:11434/v1', 'http://user:pw@127.0.0.1:11434/v1', 'http://127.0.0.1:11434/v1?x=1', 'file:///etc/passwd']) {
    const refused = await app.post('/api/providers/config', { provider: 'local', baseUrl });
    assert.equal(refused.status, 422, baseUrl);
    assert.match(String(refused.body.message), /L’adresse du serveur local/, baseUrl);
  }
  assert.equal((await app.post('/api/providers/config', { provider: 'local', baseUrl: ollama.baseUrl, model: 'bad model' })).status, 422);
  assert.equal((await app.post('/api/providers/config', { provider: 'openai', apiKey: 'court' })).status, 422);
  assert.equal((await app.post('/api/providers/config', { provider: 'mistral', apiKey: OPENAI_KEY })).status, 422);
  assert.equal(existsSync(join(dataDir, PROVIDERS_FILE)), false, 'a refused request writes nothing');

  const saved = await app.post('/api/providers/config', { provider: 'local', baseUrl: `${ollama.baseUrl}/`, model: 'qwen2.5:14b', apiKey: LOCAL_KEY });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(providerIn(saved.body, 'local'), { provider: 'local', configured: true, source: 'vault', persistent: true, baseUrl: ollama.baseUrl, model: 'qwen2.5:14b' });
  const file = join(dataDir, PROVIDERS_FILE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const written = readFileSync(file, 'utf8');
  const parsed = JSON.parse(written) as { local: { baseUrl: string; model: string; keyed: boolean; keyBinding: string } };
  assert.equal(parsed.local.baseUrl, ollama.baseUrl);
  assert.equal(parsed.local.model, 'qwen2.5:14b');
  assert.equal(parsed.local.keyed, true);
  assert.match(parsed.local.keyBinding, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.equal(written.includes(LOCAL_KEY), false, 'providers.json holds no key');
  assert.ok(vault.files.has('local'));
  await app.close();
  closed = true;

  const again = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  t.after(() => again.close());
  assert.deepEqual(providerIn((await again.get('/api/providers/config')).body, 'local'), { provider: 'local', configured: true, source: 'vault', persistent: true, baseUrl: ollama.baseUrl, model: 'qwen2.5:14b' });

  const keyless = await again.post('/api/providers/config', { provider: 'local', baseUrl: ollama.baseUrl });
  assert.deepEqual(providerIn(keyless.body, 'local'), { provider: 'local', configured: true, source: 'settings', persistent: true, baseUrl: ollama.baseUrl });
  assert.equal(vault.files.has('local'), false);
  assert.equal((await again.post('/api/providers/config/remove', { provider: 'local' })).status, 200);
  assert.equal(existsSync(file), false, 'removing the local server deletes its settings');
  for (const text of [...app.bodies, ...again.bodies, ...app.logs, ...again.logs]) assert.equal(text.includes(LOCAL_KEY), false);
});

test('a provider set by the environment shows as such and the page can neither replace nor remove it', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-env-'));
  const fromEnv: ApiProviders = { anthropic: { apiKey: ENV_KEY, baseUrl: 'https://api.anthropic.com/v1' } };
  const app = await startApp(dataDir, { keyStore: createSessionKeyStore(), cloudBaseUrl: 'http://127.0.0.1:9/v1', fromEnv });
  t.after(() => app.close());
  const view = await app.get('/api/providers/config');
  assert.deepEqual(providerIn(view.body, 'anthropic'), { provider: 'anthropic', configured: true, source: 'env', persistent: true });
  for (const [path, body] of [['/api/providers/config', { provider: 'anthropic', apiKey: OPENAI_KEY }], ['/api/providers/config/remove', { provider: 'anthropic' }]] as const) {
    const refused = await app.post(path, body);
    assert.equal(refused.status, 409);
    assert.match(String(refused.body.message), /variable d’environnement/);
  }
  for (const text of [...app.bodies, ...app.logs]) assert.equal(text.includes(ENV_KEY), false);
});

test('a cloud address replaced by the environment shows by its origin only, never its path or its key', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-env-url-'));
  // The path of MINO_OPENAI_BASE_URL can hold a tenant or a token: a witness that must never reach the page.
  const WITNESS = 'chemin-temoin-4f9c';
  const fromEnv: ApiProviders = {
    openai: { apiKey: ENV_KEY, baseUrl: `https://passerelle.exemple-distant.net:8443/${WITNESS}/v1` },
    anthropic: { apiKey: ENV_KEY, baseUrl: 'https://api.anthropic.com/v1' },
  };
  const app = await startApp(dataDir, { keyStore: createSessionKeyStore(), cloudBaseUrl: 'http://127.0.0.1:9/v1', fromEnv });
  t.after(() => app.close());
  const view = await app.get('/api/providers/config');
  assert.deepEqual(providerIn(view.body, 'openai'), { provider: 'openai', configured: true, source: 'env', persistent: true, baseUrl: 'https://passerelle.exemple-distant.net:8443' });
  assert.deepEqual(providerIn(view.body, 'anthropic'), { provider: 'anthropic', configured: true, source: 'env', persistent: true });
  for (const text of [...app.bodies, ...app.logs]) {
    assert.equal(text.includes(ENV_KEY), false);
    assert.equal(text.includes(WITNESS), false);
  }
});

test('without the OS keyring a key lives in session memory only: nothing on disk, nothing back after a restart', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-session-'));
  const vault = fakeDesktopVault();
  vault.lock();
  const app = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  let closed = false;
  t.after(() => (closed ? undefined : app.close()));
  const saved = await app.post('/api/providers/config', { provider: 'gemini', apiKey: OPENAI_KEY });
  assert.equal(saved.status, 200);
  assert.equal(viewOf(saved.body).vaultPersistent, false);
  assert.deepEqual(providerIn(saved.body, 'gemini'), { provider: 'gemini', configured: true, source: 'session', persistent: false });
  assert.equal(vault.files.size, 0);
  await app.close();
  closed = true;
  const again = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  t.after(() => again.close());
  assert.equal(providerIn((await again.get('/api/providers/config')).body, 'gemini')?.configured, false);
});

test('the provider routes keep the page guards: token, origin and JSON', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-guard-'));
  const app = await startApp(dataDir, { keyStore: createSessionKeyStore(), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  t.after(() => app.close());
  assert.equal((await app.post('/api/providers/config', { provider: 'openai', apiKey: OPENAI_KEY }, { 'x-mino-csrf': 'x'.repeat(64) })).status, 403);
  assert.equal((await app.post('/api/providers/config', { provider: 'openai', apiKey: OPENAI_KEY }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await app.post('/api/providers/config', { provider: 'openai', apiKey: OPENAI_KEY }, { 'content-type': 'text/plain' })).status, 415);
  assert.equal(providerIn((await app.get('/api/providers/config')).body, 'openai')?.configured, false);
});

test('a providers.json write that fails during a local save or removal rolls back: a restart never pairs the old address with another key', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-provider-rollback-'));
  t.after(() => chmodSync(dir, 0o700));
  const vault = fakeDesktopVault();
  const OLD = 'http://127.0.0.1:11434/v1';
  const NEW_KEY = 'vllm-test-other-key-0123456789';
  const deskIn = (applied: [string, ApiProviderConfig | null][] = []) => createProviderDesk({
    dataDir: dir, keyStore: createIpcKeyStore(vault.channel()), fromEnv: {},
    apply: async (kind, config) => { applied.push([kind, config]); },
  });
  const restart = async () => {
    const applied: [string, ApiProviderConfig | null][] = [];
    await deskIn(applied).restore();
    return applied.map(([kind, config]) => [kind, config?.baseUrl, config?.apiKey]);
  };
  const desk = deskIn();
  assert.equal((await desk.save({ provider: 'local', baseUrl: OLD, apiKey: LOCAL_KEY })).status, 200);
  const settings = readFileSync(join(dir, PROVIDERS_FILE), 'utf8');

  chmodSync(dir, 0o500);
  for (const body of [{ provider: 'local', baseUrl: 'http://127.0.0.1:8000/v1', apiKey: NEW_KEY }, { provider: 'local', baseUrl: 'http://127.0.0.1:8000/v1' }]) {
    const refused = await desk.save(body);
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.match(String(refused.body.ok === false && refused.body.message), /n’ont pas pu être enregistrés/);
  }
  const removeRefused = await desk.remove({ provider: 'local' });
  assert.equal(removeRefused.status, 503);
  chmodSync(dir, 0o700);
  assert.equal(readFileSync(join(dir, PROVIDERS_FILE), 'utf8'), settings, 'the settings are untouched');
  assert.deepEqual(providerIn({ ok: true, ...desk.view() }, 'local'), { provider: 'local', configured: true, source: 'vault', persistent: true, baseUrl: OLD });
  assert.deepEqual(await restart(), [['local', OLD, LOCAL_KEY]], 'the old address comes back with its own key');

  vault.failing.remove = true;
  assert.equal((await desk.remove({ provider: 'local' })).status, 503);
  assert.equal(readFileSync(join(dir, PROVIDERS_FILE), 'utf8'), settings, 'a keyring refusal puts the settings back');
  assert.deepEqual(await restart(), [['local', OLD, LOCAL_KEY]]);

  vault.failing.remove = false;
  assert.equal((await desk.remove({ provider: 'local' })).status, 200);
  assert.equal(existsSync(join(dir, PROVIDERS_FILE)), false);
  assert.equal(vault.files.has('local'), false);
  assert.deepEqual(await restart(), []);
});

test('a locked keyring with a read-only data folder keeps the previous local key, and an interrupted save never pairs an old URL with a new key', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-provider-crash-'));
  t.after(() => chmodSync(dir, 0o700));
  const vault = fakeDesktopVault();
  const OLD_URL = 'http://127.0.0.1:11434/v1';
  const NEW_URL = 'http://127.0.0.1:8000/v1';
  const NEW_KEY = 'vllm-test-other-key-0123456789';
  const deskIn = (applied: [string, ApiProviderConfig | null][] = [], timeoutMs = 5000) => createProviderDesk({
    dataDir: dir, keyStore: createIpcKeyStore(vault.channel(), timeoutMs), fromEnv: {},
    apply: async (kind, config) => { applied.push([kind, config]); },
  });
  const restart = async () => {
    const applied: [string, ApiProviderConfig | null][] = [];
    await deskIn(applied).restore();
    return applied.map(([kind, config]) => [kind, config?.baseUrl, config?.apiKey]);
  };

  const desk = deskIn();
  assert.equal((await desk.save({ provider: 'local', baseUrl: OLD_URL, apiKey: LOCAL_KEY })).status, 200);
  const oldSettings = readFileSync(join(dir, PROVIDERS_FILE), 'utf8');

  vault.lock();
  chmodSync(dir, 0o500);
  const lockedRefused = await desk.save({ provider: 'local', baseUrl: NEW_URL, apiKey: NEW_KEY });
  assert.equal(lockedRefused.status, 503);
  chmodSync(dir, 0o700);
  vault.unlock();
  assert.equal(vault.files.has('local'), true, 'the encrypted key survived the refused save');
  assert.equal(readFileSync(join(dir, PROVIDERS_FILE), 'utf8'), oldSettings);
  assert.deepEqual(await restart(), [['local', OLD_URL, LOCAL_KEY]]);

  const shortDesk = deskIn([], 60);
  const savedInVault = new Promise<void>(resolve => { failingOnSave(resolve); });
  function failingOnSave(done: () => void) {
    vault.failing.onSave = () => { vault.failing.onSave = null; done(); };
  }
  vault.failing.suspendSaveAck = true;
  const saveCall = shortDesk.save({ provider: 'local', baseUrl: NEW_URL, apiKey: NEW_KEY });
  await savedInVault;
  vault.failing.suspendSaveAck = false;
  assert.deepEqual(await restart(), [['local', NEW_URL, NEW_KEY]], 'mid-save restart pairs the new URL only with its own new key');
  assert.equal((await saveCall).status, 503);
  assert.deepEqual(await restart(), [], 'after timeout rollback restores the old URL while the vault holds the new key, restart refuses to mix them');
});

test('a local server that names its own key as a model never gets that key shown, stored or billed', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-keyname-'));
  const ollama = await startOllama({ models: [LOCAL_KEY, `models/${LOCAL_KEY}`, 'qwen2.5:14b'], served: LOCAL_KEY, reply: { reply: 'Réponse locale', deliverable: null } });
  t.after(() => ollama.close());
  const app = await startApp(dataDir, { keyStore: createIpcKeyStore(fakeDesktopVault().channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  let closed = false;
  t.after(() => (closed ? undefined : app.close()));
  assert.equal((await app.post('/api/providers/config', { provider: 'local', baseUrl: ollama.baseUrl, apiKey: LOCAL_KEY })).status, 200);
  const local = DiagnosticsSchema.parse((await app.get('/api/diagnostics')).body).providers.find(provider => provider.engine === 'local');
  assert.deepEqual(local?.models, ['qwen2.5:14b']);

  assert.equal((await app.post('/api/commands', { type: 'bot.configure', requestId: randomUUID(), botId: 'nova', model: null, effort: null, speed: 'standard', engine: 'local' })).status, 200);
  assert.equal((await app.post('/api/commands', { type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Bonjour local', attachments: [] })).status, 200);
  app.worker.kick();
  await app.worker.idle();
  assert.equal(lastAttempt(app.store)?.state, 'succeeded', lastAttempt(app.store)?.error ?? '');
  await app.get('/api/diagnostics');
  await app.get('/api/providers/config');
  await app.get('/api/view');
  await app.close();
  closed = true;

  const db = new DatabaseSync(join(dataDir, 'mino.sqlite'), { readOnly: true });
  const ledger = db.prepare('SELECT provider, model FROM usage_ledger').all();
  const everything = JSON.stringify(db.prepare('SELECT * FROM usage_ledger').all()) + JSON.stringify(db.prepare('SELECT * FROM attempts').all());
  db.close();
  assert.deepEqual(ledger.map(row => ({ ...row })), [{ provider: 'local', model: 'qwen2.5:14b' }], 'billed under the requested model');
  assert.equal(everything.includes(LOCAL_KEY), false);
  for (const text of [...app.bodies, ...app.logs]) assert.equal(text.includes(LOCAL_KEY), false, `no key in: ${text.slice(0, 120)}`);
});

test('Vérifier asks a local server started after its setting again: unavailable, then ready with its models', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-refresh-'));
  const ollama = await startOllama({ models: ['qwen2.5:14b'] });
  t.after(() => ollama.close());
  const app = await startApp(dataDir, { keyStore: createSessionKeyStore(), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  t.after(() => app.close());
  const local = async () => DiagnosticsSchema.parse((await app.get('/api/diagnostics')).body).providers.find(provider => provider.engine === 'local');

  const early = await app.post('/api/providers/config/refresh', {});
  assert.equal(early.status, 409, 'nothing to check before the local server is configured');
  ollama.state.up = false;
  assert.equal((await app.post('/api/providers/config', { provider: 'local', baseUrl: ollama.baseUrl })).status, 200);
  assert.equal((await local())?.state, 'unavailable');

  ollama.state.up = true;
  const rev = app.store.rev;
  const refreshed = await app.post('/api/providers/config/refresh', {});
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.ok(app.store.rev > rev, 'the pages read the state again');
  assert.deepEqual(await local(), { engine: 'local', configured: true, isDefault: false, state: 'ready', models: ['qwen2.5:14b'] });
  assert.equal((await app.post('/api/providers/config/refresh', {}, { origin: 'http://evil.example' })).status, 403);
});

const GATEWAY_KEY = 'aws-bedrock-synthetic-key-0123456789';
const XAI_KEY = 'xai-synthetic-page-key-0123456789';
const XAI_SIGN_IN = { accessToken: 'acc-synthetic-xai-token', refreshToken: 'ref-synthetic-xai-token', expiresAt: Date.now() + 3_600_000, clientId: 'test-client' };

test('the gateway keeps its preset, Region, address and model in providers.json beside the local server, its key only in the vault, and calls nothing', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-gateway-'));
  const vault = fakeDesktopVault();
  const fake = await startFakeProvider([]);
  t.after(() => fake.close());
  const ollama = await startModelList();
  t.after(() => ollama.close());
  const app = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: fake.baseUrl });
  let closed = false;
  t.after(() => (closed ? undefined : app.close()));

  assert.equal((await app.post('/api/providers/config', { provider: 'local', baseUrl: ollama.baseUrl })).status, 200);
  const locked = await app.post('/api/providers/config', { provider: 'compatible', preset: 'openrouter', baseUrl: 'https://evil.example/v1', apiKey: GATEWAY_KEY });
  assert.equal(locked.status, 422);
  assert.match(String(locked.body.message), /L’adresse de OpenRouter est fixe/);
  assert.equal((await app.post('/api/providers/config', { provider: 'compatible', preset: 'openrouter', region: 'eu-west-3' })).status, 422, 'a Region only for Bedrock');
  assert.equal((await app.post('/api/providers/config', { provider: 'compatible', preset: 'litellm', baseUrl: 'http://localhost:4000/v1' })).status, 422);
  assert.equal((await app.post('/api/providers/config', { provider: 'compatible', preset: 'custom' })).status, 422, 'a custom gateway needs its address');
  assert.equal((await app.post('/api/providers/config', { provider: 'compatible', preset: 'bedrock', region: 'mars-north-1' })).status, 422);

  const saved = await app.post('/api/providers/config', { provider: 'compatible', preset: 'bedrock', region: 'eu-west-3', apiKey: GATEWAY_KEY });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const shown = {
    provider: 'compatible', configured: true, source: 'vault', persistent: true, baseUrl: 'https://bedrock-runtime.eu-west-3.amazonaws.com/openai/v1',
    model: 'global.anthropic.claude-sonnet-5-5', preset: 'bedrock', region: 'eu-west-3',
  };
  assert.deepEqual(providerIn(saved.body, 'compatible'), shown);
  const file = join(dataDir, PROVIDERS_FILE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const written = readFileSync(file, 'utf8');
  const parsed = JSON.parse(written) as { local?: { baseUrl: string }; compatible: { preset: string; baseUrl: string; keyed: boolean; keyBinding: string } };
  assert.equal(parsed.local?.baseUrl, ollama.baseUrl, 'saving the gateway keeps the local server');
  assert.equal(parsed.compatible.preset, 'bedrock');
  assert.equal(parsed.compatible.keyed, true);
  assert.match(parsed.compatible.keyBinding, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.equal(written.includes(GATEWAY_KEY), false);
  assert.ok(vault.files.has('compatible'));
  assert.equal(fake.requests.length, 0, 'turning the gateway on calls nothing');
  const diagnostics = DiagnosticsSchema.parse((await app.get('/api/diagnostics')).body);
  assert.deepEqual(diagnostics.providers.find(provider => provider.engine === 'compatible')?.models, ['global.anthropic.claude-sonnet-5-5']);
  await app.close();
  closed = true;

  const again = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: fake.baseUrl });
  t.after(() => again.close());
  assert.deepEqual(providerIn((await again.get('/api/providers/config')).body, 'compatible'), shown);
  assert.equal(fake.requests.length, 0, 'a restart calls nothing either');

  const litellm = await again.post('/api/providers/config', { provider: 'compatible', preset: 'litellm', baseUrl: 'http://127.0.0.1:4000/v1', model: 'my-proxy-model' });
  assert.deepEqual(providerIn(litellm.body, 'compatible'), {
    provider: 'compatible', configured: true, source: 'settings', persistent: true, baseUrl: 'http://127.0.0.1:4000/v1', model: 'my-proxy-model', preset: 'litellm',
  });
  assert.equal(vault.files.has('compatible'), false, 'a keyless gateway forgets the old key');
  const refreshed = await again.post('/api/providers/config/refresh', { provider: 'compatible' });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.equal(fake.requests.filter(request => request.url.endsWith('/models')).length, 1, 'Vérifier lists the models once');
  assert.equal((await again.post('/api/providers/config/refresh', { provider: 'xai' })).status, 409);
  assert.equal((await again.post('/api/providers/config/refresh', { provider: 'mistral' })).status, 422);
  assert.equal((await again.post('/api/providers/config/remove', { provider: 'compatible' })).status, 200);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')) as object), ['local'], 'removing the gateway keeps the local server');
  for (const text of [...app.bodies, ...again.bodies, ...app.logs, ...again.logs]) assert.equal(text.includes(GATEWAY_KEY), false);
});

test('the xAI sign-in turns xAI on at once and comes back after a restart; a key replaces it, and disconnecting forgets it', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-xai-'));
  const vault = fakeDesktopVault();
  // Choosing xAI for a Bot reads its model list once (refused here, so Grok 4.7 stays), then the chat answers.
  const fake = await startFakeProvider([{ status: 404 }, answer({ reply: 'Réponse Grok', deliverable: null })]);
  t.after(() => fake.close());
  const app = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: fake.baseUrl });
  let closed = false;
  t.after(() => (closed ? undefined : app.close()));
  assert.deepEqual(providerIn((await app.get('/api/providers/config')).body, 'xai'), { provider: 'xai', configured: false, source: null, persistent: false, authMode: null });

  const connected = await app.desk.xai.connect(XAI_SIGN_IN);
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  assert.deepEqual(providerIn(connected.body as Record<string, unknown>, 'xai'), { provider: 'xai', configured: true, source: 'vault', persistent: true, authMode: 'oauth' });
  assert.ok(vault.files.has('xai'));
  assert.equal(vault.files.get('xai')?.includes(Buffer.from(XAI_SIGN_IN.accessToken)), false, 'ciphertext only');
  assert.equal((await app.post('/api/commands', { type: 'bot.configure', requestId: randomUUID(), botId: 'nova', model: null, effort: null, speed: 'standard', engine: 'xai' })).status, 200);
  assert.equal((await app.post('/api/commands', { type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Bonjour Grok', attachments: [] })).status, 200);
  app.worker.kick();
  await app.worker.idle();
  assert.equal(lastAttempt(app.store)?.state, 'succeeded', lastAttempt(app.store)?.error ?? '');
  assert.deepEqual(fake.requests.map(request => [request.url, request.headers.authorization]), [
    ['/models', `Bearer ${XAI_SIGN_IN.accessToken}`], ['/chat/completions', `Bearer ${XAI_SIGN_IN.accessToken}`],
  ], 'the list and the chat use the access token');
  assert.equal((await app.get('/api/providers/oauth/xai/status')).status, 200);
  await app.close();
  closed = true;

  const again = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: fake.baseUrl });
  t.after(() => again.close());
  assert.equal(providerIn((await again.get('/api/providers/config')).body, 'xai')?.authMode, 'oauth');
  const keyed = await again.post('/api/providers/config', { provider: 'xai', apiKey: XAI_KEY });
  assert.deepEqual(providerIn(keyed.body, 'xai'), { provider: 'xai', configured: true, source: 'vault', persistent: true, authMode: 'api_key' });
  assert.ok(vault.files.has('xai'), 'a key atomically replaces the sign-in in the same slot');
  assert.ok((await again.desk.xai.connect(XAI_SIGN_IN)).body.ok);
  assert.ok(vault.files.has('xai'), 'a sign-in atomically replaces the key in the same slot');
  const disconnected = await again.post('/api/providers/oauth/xai/disconnect', {});
  assert.equal(disconnected.status, 200, JSON.stringify(disconnected.body));
  assert.deepEqual(disconnected.body.oauth, { state: 'idle' });
  assert.equal(providerIn((await again.get('/api/providers/config')).body, 'xai')?.configured, false);
  assert.equal(vault.files.has('xai'), false);
  for (const text of [...app.bodies, ...again.bodies, ...app.logs, ...again.logs]) {
    assert.equal(text.includes(XAI_SIGN_IN.accessToken), false);
    assert.equal(text.includes(XAI_SIGN_IN.refreshToken), false);
    assert.equal(text.includes(XAI_KEY), false);
  }
});

test('the xAI sign-in routes keep the page guards, and an xAI key from the environment locks them', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-xai-env-'));
  const fromEnv: ApiProviders = { xai: { apiKey: ENV_KEY, baseUrl: 'https://api.x.ai/v1' } };
  const app = await startApp(dataDir, { keyStore: createSessionKeyStore(), cloudBaseUrl: 'http://127.0.0.1:9/v1', fromEnv });
  t.after(() => app.close());
  assert.deepEqual(providerIn((await app.get('/api/providers/config')).body, 'xai'), { provider: 'xai', configured: true, source: 'env', persistent: true, authMode: 'api_key' });
  assert.equal((await app.post('/api/providers/oauth/xai/start', {}, { 'x-mino-csrf': 'x'.repeat(64) })).status, 403);
  assert.equal((await app.post('/api/providers/oauth/xai/start', {}, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await app.post('/api/providers/oauth/xai/start', {}, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await app.post('/api/providers/oauth/xai/nope', {})).status, 404);
  const start = await app.post('/api/providers/oauth/xai/start', {});
  assert.equal(start.status, 409);
  assert.match(String(start.body.message), /XAI_API_KEY/);
  assert.equal((await app.post('/api/providers/oauth/xai/disconnect', {})).status, 409);
  assert.equal((await app.desk.xai.connect(XAI_SIGN_IN)).status, 409);
  assert.deepEqual((await app.get('/api/providers/oauth/xai/status')).body, { ok: true, oauth: { state: 'idle' } });
});

const DECISION_KEY = 'sk-or-decision-synthetic-0123456789';
const OPENROUTER = 'https://openrouter.ai/api/v1';
const decisionIn = (body: Record<string, unknown>) => viewOf(body).decision;

/** A local Decisions API for « Vérifier »: answers each request with `answer` to the question `cible` and keeps them. */
async function startDecisionService(answer: { type: 'choice'; choice: string; confidence: number }) {
  const seen: { url: string | undefined; authorization: string | undefined; raw: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      seen.push({ url: req.url, authorization: req.headers.authorization, raw: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'google/gemini-decision-2-20261215', answers: { cible: answer }, id: 'gen-dec-1' }));
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return {
    seen,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

test('the decision model keeps its preset, address and model in providers.json, its key only in the vault, and stays out of the chat engines', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-decision-'));
  const vault = fakeDesktopVault();
  const app = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  let closed = false;
  t.after(() => (closed ? undefined : app.close()));

  const off = await app.get('/api/providers/config');
  assert.deepEqual(decisionIn(off.body), { configured: false, source: null, persistent: false, screenshots: false }, 'off by default');
  assert.equal(app.desk.decision.current(), null);

  const refusals = [
    [{ preset: 'openrouter', baseUrl: 'https://evil.example/v1', model: 'a/b', apiKey: DECISION_KEY, screenshots: false }, /L’adresse de OpenRouter est fixe/],
    [{ preset: 'custom', baseUrl: 'http://decision.example/v1', model: 'a/b', apiKey: DECISION_KEY, screenshots: false }, /https/],
    [{ preset: 'custom', baseUrl: 'http://localhost:4000/v1', model: 'a/b', apiKey: DECISION_KEY, screenshots: false }, /localhost est refusé/],
    [{ preset: 'custom', model: 'a/b', apiKey: DECISION_KEY, screenshots: false }, /Indiquez l’adresse du service/],
    [{ preset: 'openrouter', model: 'a/b', screenshots: false }, /Collez la clé/],
    [{ preset: 'openrouter', model: ' ', apiKey: DECISION_KEY, screenshots: false }, /Indiquez le modèle/],
  ] as const;
  for (const [body, message] of refusals) {
    const refused = await app.post('/api/providers/config/decision', body);
    assert.equal(refused.status, 422, JSON.stringify(body));
    assert.match(String(refused.body.message), message);
  }
  assert.equal((await app.post('/api/providers/config/decision', { preset: 'openrouter', model: 'a/b', screenshots: false, extra: 1 })).status, 422);
  for (const preset of ['trustedrouter', 'privatemode', 'bedrock', 'litellm']) {
    const body = { preset, baseUrl: 'https://proxy.example/api/v1', model: 'a/b', apiKey: DECISION_KEY, screenshots: false };
    assert.equal((await app.post('/api/providers/config/decision', body)).status, 422, `${preset} does not speak the Decisions API`);
  }
  assert.equal(existsSync(join(dataDir, PROVIDERS_FILE)), false, 'a refusal writes nothing');
  assert.equal(vault.files.has('decision'), false);

  const saved = await app.post('/api/providers/config/decision', { preset: 'openrouter', model: 'google/gemini-decision-2', apiKey: DECISION_KEY, screenshots: false });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const shown = { configured: true, source: 'vault', persistent: true, preset: 'openrouter', baseUrl: OPENROUTER, model: 'google/gemini-decision-2', screenshots: false };
  assert.deepEqual(decisionIn(saved.body), shown);
  const first = app.desk.decision.current();
  assert.ok(first, 'current() follows a save at once');
  assert.ok(vault.files.has('decision'));
  const file = join(dataDir, PROVIDERS_FILE);
  const written = readFileSync(file, 'utf8');
  const entry = (JSON.parse(written) as { decision: Record<string, unknown> }).decision;
  assert.deepEqual(Object.keys(entry).sort(), ['baseUrl', 'keyBinding', 'keyed', 'model', 'preset', 'screenshots']);
  assert.equal(written.includes(DECISION_KEY), false);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(viewOf(saved.body).providers.map(provider => provider.configured), [false, false, false, false, false, false], 'no chat engine turned on');
  const diagnostics = DiagnosticsSchema.parse((await app.get('/api/diagnostics')).body);
  assert.equal(diagnostics.providers.some(provider => String(provider.engine) === 'decision'), false);

  // The capture option and the model change on the same address keep the saved key.
  const updated = await app.post('/api/providers/config/decision', { preset: 'openrouter', model: 'google/gemini-decision-2-20261215', screenshots: true });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.deepEqual(decisionIn(updated.body), { ...shown, model: 'google/gemini-decision-2-20261215', screenshots: true });
  assert.notEqual(app.desk.decision.current(), first);
  await app.close();
  closed = true;

  const again = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  let againClosed = false;
  t.after(() => (againClosed ? undefined : again.close()));
  assert.deepEqual(decisionIn((await again.get('/api/providers/config')).body), { ...shown, model: 'google/gemini-decision-2-20261215', screenshots: true }, 'back after a restart');
  assert.ok(again.desk.decision.current());

  // An old address never gets the new key: the restart refuses an entry whose binding names another address.
  const tampered = JSON.parse(readFileSync(file, 'utf8')) as { decision: { baseUrl: string } };
  tampered.decision.baseUrl = 'https://evil.example/v1';
  writeFileSync(file, JSON.stringify(tampered));
  await again.close();
  againClosed = true;
  const moved = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  t.after(() => moved.close());
  assert.equal(decisionIn((await moved.get('/api/providers/config')).body).configured, false);
  assert.equal(moved.desk.decision.current(), null);

  assert.equal((await moved.post('/api/providers/config/decision', { preset: 'openrouter', model: 'a/b', apiKey: DECISION_KEY, screenshots: false })).status, 200);
  const removed = await moved.post('/api/providers/config/decision/remove', {});
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(decisionIn(removed.body).configured, false);
  assert.equal(moved.desk.decision.current(), null, 'current() follows a removal at once');
  assert.equal(vault.files.has('decision'), false);
  assert.equal(existsSync(file), false);
  for (const text of [...app.bodies, ...again.bodies, ...moved.bodies, ...app.logs, ...again.logs, ...moved.logs]) assert.equal(text.includes(DECISION_KEY), false);
});

test('Vérifier sends nothing without a key, then exactly one request with the fictitious page; an answer outside the schema shows', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-decision-check-'));
  const good = await startDecisionService({ type: 'choice', choice: 'b', confidence: 0.99725 });
  t.after(() => good.close());
  const bad = await startDecisionService({ type: 'choice', choice: 'z', confidence: 0.99 });
  t.after(() => bad.close());
  const wrong = await startDecisionService({ type: 'choice', choice: 'a', confidence: 0.95 });
  t.after(() => wrong.close());
  const app = await startApp(dataDir, { keyStore: createSessionKeyStore(), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  t.after(() => app.close());

  const none = await app.post('/api/providers/config/decision/check', {});
  assert.equal(none.status, 409);
  assert.match(String(none.body.message), /Rien n’a été envoyé/);
  assert.equal(good.seen.length + bad.seen.length, 0, 'without a key, zero request');

  const saved = await app.post('/api/providers/config/decision', { preset: 'custom', baseUrl: good.baseUrl, model: 'google/gemini-decision-2', apiKey: DECISION_KEY, screenshots: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(decisionIn(saved.body).source, 'session');
  const checked = await app.post('/api/providers/config/decision/check', {});
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.equal(checked.body.valid, true);
  assert.equal(checked.body.correct, true, 'the fictitious page has one right target: b');
  assert.equal(checked.body.model, 'google/gemini-decision-2-20261215');
  assert.equal(checked.body.confidence, 0.99725);
  assert.equal(checked.body.failure, null);
  assert.equal(good.seen.length, 1, 'exactly one request');
  assert.equal(good.seen[0]?.url, '/v1/decisions');
  assert.equal(good.seen[0]?.authorization, `Bearer ${DECISION_KEY}`);
  assert.match(good.seen[0]?.raw ?? '', /7 h 02/);
  assert.equal(good.seen[0]?.raw.includes('image_url'), false, 'the fictitious page has no capture');

  assert.equal((await app.post('/api/providers/config/decision', { preset: 'custom', baseUrl: bad.baseUrl, model: 'google/gemini-decision-2', apiKey: DECISION_KEY, screenshots: false })).status, 200);
  const outside = await app.post('/api/providers/config/decision/check', {});
  assert.deepEqual({ ...outside.body, ms: 0 }, { ok: true, ms: 0, model: null, valid: false, correct: false, confidence: null, failure: 'schema' });
  assert.equal(bad.seen.length, 1);

  assert.equal((await app.post('/api/providers/config/decision', { preset: 'custom', baseUrl: wrong.baseUrl, model: 'google/gemini-decision-2', apiKey: DECISION_KEY, screenshots: false })).status, 200);
  const missed = await app.post('/api/providers/config/decision/check', {});
  assert.equal(missed.body.valid, true, 'a ref of the list is a valid answer');
  assert.equal(missed.body.correct, false, 'but not the right target');
  assert.equal(missed.body.confidence, 0.95);

  assert.equal((await app.post('/api/providers/config/decision/remove', {})).status, 200);
  assert.equal((await app.post('/api/providers/config/decision/check', {})).status, 409);
  assert.equal(good.seen.length + bad.seen.length + wrong.seen.length, 3, 'a removed model sends nothing');
  for (const text of [...app.bodies, ...app.logs]) assert.equal(text.includes(DECISION_KEY), false);
});

test('a decision model set by the environment wins: shown as such, the page can neither change nor remove it', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-decision-env-'));
  const vault = fakeDesktopVault();
  const decisionFromEnv: DecisionConfig = { baseUrl: OPENROUTER, apiKey: ENV_KEY, model: 'google/gemini-decision-2' };
  const app = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1', decisionFromEnv });
  t.after(() => app.close());
  assert.deepEqual(decisionIn((await app.get('/api/providers/config')).body), {
    configured: true, source: 'env', persistent: true, preset: 'openrouter', baseUrl: OPENROUTER, model: 'google/gemini-decision-2', screenshots: false,
  });
  assert.ok(app.desk.decision.current());
  for (const [path, body] of [
    ['/api/providers/config/decision', { preset: 'openrouter', model: 'a/b', apiKey: DECISION_KEY, screenshots: true }],
    ['/api/providers/config/decision/remove', {}],
  ] as const) {
    const refused = await app.post(path, body);
    assert.equal(refused.status, 409);
    assert.match(String(refused.body.message), /variable d’environnement/);
  }
  assert.equal(vault.files.has('decision'), false);
  assert.ok(app.desk.decision.current());
  for (const text of [...app.bodies, ...app.logs]) assert.equal(text.includes(ENV_KEY), false);
});

test('after a restart, the environment wins over a saved decision model, which comes back untouched without the variables', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-decision-env-saved-'));
  const vault = fakeDesktopVault();
  const keyStore = () => createIpcKeyStore(vault.channel());
  const first = await startApp(dataDir, { keyStore: keyStore(), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  const saved = await first.post('/api/providers/config/decision', { preset: 'openrouter', model: 'google/gemini-decision-2-20261215', apiKey: DECISION_KEY, screenshots: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  await first.close();
  const file = join(dataDir, PROVIDERS_FILE);
  const before = readFileSync(file, 'utf8');

  const decisionFromEnv: DecisionConfig = { baseUrl: OPENROUTER, apiKey: ENV_KEY, model: 'google/gemini-decision-2' };
  const second = await startApp(dataDir, { keyStore: keyStore(), cloudBaseUrl: 'http://127.0.0.1:9/v1', decisionFromEnv });
  assert.deepEqual(decisionIn((await second.get('/api/providers/config')).body), {
    configured: true, source: 'env', persistent: true, preset: 'openrouter', baseUrl: OPENROUTER, model: 'google/gemini-decision-2', screenshots: false,
  });
  assert.equal((await second.post('/api/providers/config/decision/remove', {})).status, 409);
  await second.close();
  assert.equal(readFileSync(file, 'utf8'), before, 'the environment never rewrites the saved setting');
  for (const text of [...second.bodies, ...second.logs]) assert.equal(text.includes(ENV_KEY) || text.includes(DECISION_KEY), false);

  const third = await startApp(dataDir, { keyStore: keyStore(), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  t.after(() => third.close());
  assert.deepEqual(decisionIn((await third.get('/api/providers/config')).body), {
    configured: true, source: 'vault', persistent: true, preset: 'openrouter', baseUrl: OPENROUTER, model: 'google/gemini-decision-2-20261215', screenshots: true,
  });
  assert.ok(third.desk.decision.current());
});

test('a keyring that refuses the decision key leaves the previous decision model, its file and its key in place', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-decision-rollback-'));
  const vault = fakeDesktopVault();
  const ipc = createIpcKeyStore(vault.channel());
  const failing = { save: false };
  const keyStore: ProviderKeyStore = {
    get persistent() { return ipc.persistent; },
    load: slot => ipc.load(slot),
    save: async (key, slot) => {
      if (failing.save) throw new Error('vault:save_failed');
      return ipc.save(key, slot);
    },
    remove: slot => ipc.remove(slot),
  };
  await keyStore.load();
  const desk = createProviderDesk({ dataDir, keyStore, fromEnv: {}, apply: async () => {} });
  const first = { preset: 'openrouter', model: 'google/gemini-decision-2', apiKey: DECISION_KEY, screenshots: false };
  assert.equal((await desk.save(first)).status, 422, 'the chat route refuses a decision body');
  assert.equal((await desk.saveDecision(first)).status, 200);
  const before = { view: desk.view().decision, file: readFileSync(join(dataDir, PROVIDERS_FILE), 'utf8'), model: desk.decision.current() };

  failing.save = true;
  const refused = await desk.saveDecision({ preset: 'custom', baseUrl: 'http://127.0.0.1:4000/v1', model: 'proxy/model', apiKey: 'sk-other-decision-key-0123456789', screenshots: true });
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.match(String(refused.body.ok === false && refused.body.message), /trousseau/);
  assert.deepEqual(desk.view().decision, before.view);
  assert.equal(readFileSync(join(dataDir, PROVIDERS_FILE), 'utf8'), before.file, 'providers.json is put back');
  assert.equal(desk.decision.current(), before.model, 'callers keep the previous model');

  failing.save = false;
  const again = createProviderDesk({ dataDir, keyStore, fromEnv: {}, apply: async () => {} });
  await again.restore();
  assert.deepEqual(again.view().decision, before.view, 'a restart pairs the old address with its own key');
});

test('a bad decision entry in providers.json is dropped alone: the gateway saved beside it comes back, and a new save writes a valid entry', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-decision-bad-entry-'));
  const vault = fakeDesktopVault();
  const fake = await startFakeProvider([]);
  t.after(() => fake.close());
  const first = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: fake.baseUrl });
  assert.equal((await first.post('/api/providers/config', { provider: 'compatible', preset: 'bedrock', region: 'eu-west-3', apiKey: GATEWAY_KEY })).status, 200);
  const body = { preset: 'custom', baseUrl: 'http://127.0.0.1:4000/v1', model: 'google/gemini-decision-2', apiKey: DECISION_KEY, screenshots: false };
  assert.equal((await first.post('/api/providers/config/decision', body)).status, 200);
  await first.close();
  const file = join(dataDir, PROVIDERS_FILE);
  const edited = JSON.parse(readFileSync(file, 'utf8')) as { decision: { preset: string } };
  edited.decision.preset = 'litellm';
  writeFileSync(file, JSON.stringify(edited));

  const again = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: fake.baseUrl });
  t.after(() => again.close());
  const view = await again.get('/api/providers/config');
  assert.equal(decisionIn(view.body).configured, false);
  assert.equal(again.desk.decision.current(), null);
  assert.equal(providerIn(view.body, 'compatible')?.configured, true, 'the gateway beside the bad entry comes back');
  assert.ok(again.logs.some(line => line.includes('"settings-read"') && line.includes('"entry":"decision"') && line.includes('"ok":false')));
  const saved = await again.post('/api/providers/config/decision', { ...body, apiKey: undefined });
  assert.equal(saved.status, 422, 'no saved key is kept for an entry that was dropped');
  assert.equal((await again.post('/api/providers/config/decision', body)).status, 200, 'a new save writes a valid entry');
  const written = JSON.parse(readFileSync(file, 'utf8')) as { decision: { preset: string }; compatible: { preset: string } };
  assert.equal(written.decision.preset, 'custom');
  assert.equal(written.compatible.preset, 'bedrock', 'the save keeps the gateway entry');
});

test('the saved decision key never goes to a new address: an empty key is refused there, and the new key alone reaches the new service', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-decision-new-address-'));
  const vault = fakeDesktopVault();
  const other = await startDecisionService({ type: 'choice', choice: 'b', confidence: 0.99 });
  t.after(() => other.close());
  const app = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  t.after(() => app.close());
  assert.equal((await app.post('/api/providers/config/decision', { preset: 'openrouter', model: 'google/gemini-decision-2', apiKey: DECISION_KEY, screenshots: false })).status, 200);
  const before = { view: decisionIn((await app.get('/api/providers/config')).body), model: app.desk.decision.current() };

  const moved = await app.post('/api/providers/config/decision', { preset: 'custom', baseUrl: other.baseUrl, model: 'google/gemini-decision-2', screenshots: false });
  assert.equal(moved.status, 422);
  assert.match(String(moved.body.message), /Collez la clé/);
  assert.deepEqual(decisionIn((await app.get('/api/providers/config')).body), before.view);
  assert.equal(app.desk.decision.current(), before.model, 'callers keep the OpenRouter model');
  assert.equal(await createIpcKeyStore(vault.channel()).load('decision'), DECISION_KEY, 'the vault still holds the OpenRouter key');
  assert.equal(other.seen.length, 0);

  const otherKey = 'sk-proxy-decision-synthetic-9876543210';
  assert.equal((await app.post('/api/providers/config/decision', { preset: 'custom', baseUrl: other.baseUrl, model: 'google/gemini-decision-2', apiKey: otherKey, screenshots: false })).status, 200);
  assert.equal((await app.post('/api/providers/config/decision/check', {})).status, 200);
  assert.deepEqual(other.seen.map(request => request.authorization), [`Bearer ${otherKey}`]);
  assert.equal(other.seen.some(request => request.raw.includes(DECISION_KEY)), false);
});

test('a saved OpenRouter preset with another address is not restored: the card never names one host while calls go to another', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-provider-decision-preset-address-'));
  const vault = fakeDesktopVault();
  const first = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  const body = { preset: 'custom', baseUrl: 'https://proxy.example/api/v1', model: 'google/gemini-decision-2', apiKey: DECISION_KEY, screenshots: false };
  assert.equal((await first.post('/api/providers/config/decision', body)).status, 200);
  await first.close();
  const file = join(dataDir, PROVIDERS_FILE);
  const edited = JSON.parse(readFileSync(file, 'utf8')) as { decision: { preset: string } };
  edited.decision.preset = 'openrouter';
  writeFileSync(file, JSON.stringify(edited));

  const again = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  t.after(() => again.close());
  assert.equal(decisionIn((await again.get('/api/providers/config')).body).configured, false);
  assert.equal(again.desk.decision.current(), null);
});
