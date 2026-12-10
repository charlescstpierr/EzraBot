import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY } from '../src/admission.js';
import { createApiEngine } from '../src/api-engine.js';
import type { ApiProviders } from '../src/child-env.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import { createEngineRouter } from '../src/engine-pool.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { DiagnosticsSchema } from '../src/protocol.js';
import { createProviderDesk, PROVIDERS_FILE, providerSwitch } from '../src/provider-config.js';
import { ProvidersConfigReplySchema } from '../src/provider-config-protocol.js';
import { createIpcKeyStore, createSessionKeyStore, VAULT_SLOTS, type IpcChannel, type ProviderKeyStore } from '../src/provider-key.js';
import { openStore, type Store } from '../src/store.js';
import { createWorker, type Worker } from '../src/worker.js';
import { sse, startFakeProvider, type Scripted } from './fixtures/fake-provider.js';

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
      return { type: 'vault:ack', id, ok: true, source: 'vault' };
    }
    if (msg.type === 'vault:remove') {
      files.delete(slot);
      return { type: 'vault:ack', id, ok: true };
    }
    return null;
  }
  return {
    files,
    messages,
    lock() { unlocked = false; },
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

const freePort = () => new Promise<number>(done => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => done(port));
  });
});

type App = {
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
async function startApp(dataDir: string, options: { keyStore: ProviderKeyStore; cloudBaseUrl: string; fromEnv?: ApiProviders }): Promise<App> {
  const codex = fakeCodex();
  const chat = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex } });
  const doc = createEngineRouter({ defaultKind: 'codex', capacity: 1, engines: { codex } });
  const store = openStore({
    path: join(dataDir, 'mino.sqlite'), mascots, policy: DEFAULT_POLICY,
    engines: { default: 'codex', configured: () => chat.kinds, tools: () => chat.kinds.filter(kind => kind !== 'claude') },
  });
  const logs: string[] = [];
  const bodies: string[] = [];
  await options.keyStore.load();
  const desk = createProviderDesk({
    dataDir, keyStore: options.keyStore, fromEnv: options.fromEnv ?? {},
    log: entry => logs.push(JSON.stringify(entry)),
    apply: providerSwitch({
      routers: [chat, doc], admission: store.admission,
      createEngine: (kind, config) => createApiEngine({ provider: kind, ...config, ...(kind === 'local' ? {} : { baseUrl: options.cloudBaseUrl }) }),
    }),
    onChange: () => store.touch(),
  });
  await desk.restore();
  const worker = createWorker({ store, engines: { chat, doc } });
  // The Host check names the configured port, so the server gets a real free port, not 0.
  const port = await freePort();
  const server: Server = createHttpServer({ store, worker, engine: chat, port, root, csrfToken: CSRF, providerConfig: desk, log: entry => logs.push(JSON.stringify(entry)) });
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
  const base = `http://127.0.0.1:${port}`;
  const call = async (path: string, init: RequestInit) => {
    const reply = await fetch(`${base}${path}`, init);
    const text = await reply.text();
    bodies.push(text);
    return { status: reply.status, body: JSON.parse(text) as Record<string, unknown> };
  };
  return {
    store, worker, codex, logs, bodies,
    get: path => call(path, { headers: { 'x-mino-csrf': CSRF } }),
    post: (path, body, headers = {}) => call(path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { origin: base, 'x-mino-csrf': CSRF, 'content-type': 'application/json', ...headers },
    }),
    async close() {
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
  assert.deepEqual(viewOf(before.body).providers.map(entry => [entry.provider, entry.configured]), [['openai', false], ['anthropic', false], ['gemini', false], ['local', false]]);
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

  // The Bot settings offer OpenAI now: pin a Bot to it, then chat and write a document, without restarting anything.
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

  // Restart: the key comes back from the encrypted vault and providers.json holds nothing for a cloud provider.
  assert.equal(existsSync(join(dataDir, PROVIDERS_FILE)), false);
  const again = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: fake.baseUrl });
  t.after(() => again.close());
  assert.deepEqual(providerIn((await again.get('/api/providers/config')).body, 'openai'), { provider: 'openai', configured: true, source: 'vault', persistent: true });

  const removed = await again.post('/api/providers/config/remove', { provider: 'openai' });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(providerIn(removed.body, 'openai'), { provider: 'openai', configured: false, source: null, persistent: false });
  assert.equal(vault.files.has('openai'), false, 'the encrypted key is gone');
  assert.equal(DiagnosticsSchema.parse((await again.get('/api/diagnostics')).body).providers.find(provider => provider.engine === 'openai')?.configured, false);

  // The Bot stays pinned: its next call is refused, nothing leaves, no other engine answers.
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
  assert.deepEqual(JSON.parse(written), { local: { baseUrl: ollama.baseUrl, model: 'qwen2.5:14b', keyed: true } });
  assert.equal(written.includes(LOCAL_KEY), false, 'providers.json holds no key');
  assert.ok(vault.files.has('local'));
  await app.close();
  closed = true;

  const again = await startApp(dataDir, { keyStore: createIpcKeyStore(vault.channel()), cloudBaseUrl: 'http://127.0.0.1:9/v1' });
  t.after(() => again.close());
  assert.deepEqual(providerIn((await again.get('/api/providers/config')).body, 'local'), { provider: 'local', configured: true, source: 'vault', persistent: true, baseUrl: ollama.baseUrl, model: 'qwen2.5:14b' });

  // Without a key the address is kept as a plain setting and the old key leaves the vault.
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
