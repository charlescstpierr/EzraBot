import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { request } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, shippedBudget } from '../src/admission.js';
import type { AdmissionPolicy } from '../src/admission-protocol.js';
import { createChannelRuntime } from '../src/channel-runtime.js';
import { DesktopBridgeError, type DesktopBridge } from '../src/desktop-bridge.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import { createEngineRouter } from '../src/engine-pool.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { createIntegrationsDesk, INTEGRATIONS_FILE, readIntegrationsSettings, type IntegrationsEnv, type IntegrationsRuntime, type IntegrationsSettings, type MobilePhone } from '../src/integrations-config.js';
import {
  DesktopSettingsReplySchema, IntegrationsConfigReplySchema, type IntegrationsConfigView, type IntegrationsDesk,
} from '../src/integrations-config-protocol.js';
import { createIntegrationsRuntime } from '../src/integrations-runtime.js';
import type { ProviderKeyStore, VaultSlot } from '../src/provider-key.js';
import { podmanAt, type Podman } from '../src/sandbox.js';
import { openStore, type Store } from '../src/store.js';
import { createActionDesk } from '../src/tool-desk.js';
import { createWorker } from '../src/worker.js';
import { assertClientRead } from './fixtures/client-reads.js';
import { start as startTools } from './fixtures/tools-app.js';
import { pcSession, sessionFetch as fetch } from './fixtures/pc-session.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const mascots = loadMascots(join(root, 'assets/mascots.json'));
const CSRF = 'i'.repeat(64);

const SECRETS = {
  telegram: '123456:telegram-synthetic-token-abc',
  slackApp: 'xapp-1-synthetic-app-token-0123',
  slackBot: 'xoxb-synthetic-bot-token-0123',
  honcho: 'honcho-synthetic-key-0123456789',
  brave: 'brave-synthetic-key-0123456789',
  tavily: 'tavily-synthetic-key-0123456789',
};

/**
 * A keyring that outlives each simulated restart and counts every call. `persistent: false` keeps secrets for the session only.
 * `fails` makes the next writes of a slot throw, once each, before they change anything.
 */
function fakeVault(persistent = true) {
  const kept = new Map<VaultSlot, string>();
  const calls = { load: [] as VaultSlot[], save: [] as VaultSlot[], remove: [] as VaultSlot[] };
  const fails: Array<['load' | 'save' | 'remove', VaultSlot]> = [];
  const failing = (op: 'load' | 'save' | 'remove', slot: VaultSlot) => {
    const index = fails.findIndex(([failOp, failSlot]) => failOp === op && failSlot === slot);
    if (index < 0) return false;
    fails.splice(index, 1);
    return true;
  };
  const store: ProviderKeyStore = {
    persistent,
    async load(slot = 'composio') {
      calls.load.push(slot);
      if (failing('load', slot)) throw new Error('keyring unreadable');
      return persistent ? kept.get(slot) ?? null : null;
    },
    async save(key, slot = 'composio') {
      calls.save.push(slot);
      if (failing('save', slot)) throw new Error('keyring refused');
      if (!persistent) return 'session';
      kept.set(slot, key);
      return 'vault';
    },
    async remove(slot = 'composio') {
      calls.remove.push(slot);
      if (failing('remove', slot)) throw new Error('keyring refused');
      kept.delete(slot);
    },
  };
  return { store, kept, calls, fails };
}

const NO_ENV: IntegrationsEnv = { telegram: false, slack: null, honcho: null, webSearch: null, budgets: new Set(), podman: null, podmanBin: 'podman', mobile: null, secrets: [] };

/** Records each hook call; budgets act on a real policy object, like the admission registry. */
function fakeRuntime() {
  const calls: Array<[string, unknown]> = [];
  const phones: MobilePhone[] = [];
  let policy: AdmissionPolicy = DEFAULT_POLICY;
  let running = false;
  const runtime: IntegrationsRuntime = {
    channels: {
      async setCredentials(credentials) { calls.push(['channel', credentials.kind]); return { reason: null }; },
      async removeCredentials(kind) { calls.push(['channel-off', kind]); },
    },
    async honcho(config) { calls.push(['honcho', config?.workspacePrefix ?? null]); },
    webSearch(config) { calls.push(['webSearch', config?.provider ?? null]); },
    budgets: {
      policy: () => policy,
      setBudget(budget, ceiling) { policy = { ...policy, budgets: { ...policy.budgets, [budget]: ceiling } }; },
      resetBudget(budget, fallback) {
        const { [budget]: _gone, ...rest } = policy.budgets;
        policy = { ...policy, budgets: fallback ? { ...rest, [budget]: fallback } : rest };
      },
    },
    shippedBudget,
    async podman(settings) { calls.push(['podman', settings?.browserImage ?? null]); },
    async checkPodman() { calls.push(['check', null]); return true; },
    async mobile(phone) {
      calls.push(['mobile', phone?.settings.url ?? null]);
      if (phone) phones.push(phone);
      running = phone !== null;
    },
    mobileRunning: () => running,
    async close() { calls.push(['close', null]); },
  };
  return { runtime, calls, phones };
}

function desk(dataDir: string, vault: ProviderKeyStore, runtime: IntegrationsRuntime, env: Partial<IntegrationsEnv> = {}, settings?: IntegrationsSettings): IntegrationsDesk {
  return createIntegrationsDesk({ dataDir, keyStore: vault, runtime, fromEnv: { ...NO_ENV, ...env }, reservedPorts: [4317], ...(settings ? { settings } : {}) });
}

const fileOf = (dataDir: string) => join(dataDir, INTEGRATIONS_FILE);
const assertNoSecret = (text: string, label: string) => {
  for (const secret of Object.values(SECRETS)) assert.equal(text.includes(secret), false, `${label} never holds a secret`);
};

async function ok(reply: Promise<{ status: number; body: unknown }>): Promise<IntegrationsConfigView> {
  const { status, body } = await reply;
  assert.equal(status, 200, JSON.stringify(body));
  return IntegrationsConfigReplySchema.parse(body);
}

test('without integrations.json a start-up loads no keyring slot and calls no hook', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault();
  const { runtime, calls } = fakeRuntime();
  await desk(dataDir, vault.store, runtime).restore();
  assert.deepEqual(vault.calls.load, [], 'no keyring read');
  assert.deepEqual(calls, [], 'no hook: no browser, phone or Honcho module is loaded');
  const view = desk(dataDir, vault.store, runtime).view();
  assert.equal(view.channels.telegram.configured, false);
  assert.equal(view.mobile.running, false);
  assert.equal(existsSync(fileOf(dataDir)), false);
});

test('each integration saves, shows no secret, survives a restart and loads only the slots the file names', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault();
  const first = fakeRuntime();
  const page = desk(dataDir, vault.store, first.runtime);
  await page.restore();
  await ok(page.save({ section: 'telegram', token: ` ${SECRETS.telegram} ` }));
  await ok(page.save({ section: 'slack', appToken: SECRETS.slackApp, botToken: SECRETS.slackBot, botUserId: 'U012ABC' }));
  await ok(page.save({ section: 'honcho', baseUrl: 'https://honcho.example.test/', workspacePrefix: 'ezra', apiKey: SECRETS.honcho, timeoutMs: 5000 }));
  await ok(page.save({ section: 'webSearch', provider: 'brave', apiKey: SECRETS.brave }));
  await ok(page.save({ section: 'budget', budget: 'codex', callsPerDay: 300, spendPerDayUsdMicros: 2_500_000 }));
  await ok(page.save({ section: 'budget', budget: 'honcho', callsPerDay: 40 }));
  await ok(page.save({ section: 'podman', sandboxImage: 'localhost/mino-sandbox:1' }));
  const view = page.view();
  assertNoSecret(JSON.stringify(view), 'the view');
  assert.deepEqual(view.channels.telegram, { configured: true, source: 'vault', persistent: true });
  assert.deepEqual(view.channels.slack, { configured: true, source: 'vault', persistent: true, botUserId: 'U012ABC' });
  assert.deepEqual([view.honcho.baseUrl, view.honcho.workspacePrefix, view.honcho.timeoutMs], ['https://honcho.example.test/', 'ezra', 5000]);
  assert.deepEqual([view.webSearch.provider, view.webSearch.source], ['brave', 'vault']);
  const codex = view.budgets.find(b => b.budget === 'codex');
  assert.deepEqual([codex?.callsPerDay, codex?.spendPerDayUsdMicros, codex?.source, codex?.editable], [300, 2_500_000, 'settings', true]);
  assert.deepEqual(view.budgets.find(b => b.budget === 'honcho')?.callsPerDay, 40);
  assert.deepEqual([view.podman.sandboxImage, view.podman.podmanBin, view.podman.source], ['localhost/mino-sandbox:1', 'podman', 'settings']);

  const text = readFileSync(fileOf(dataDir), 'utf8');
  assertNoSecret(text, 'integrations.json');
  assert.equal(statSync(fileOf(dataDir)).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ['budgets', 'honcho', 'podman', 'slack', 'telegram', 'webSearch']);

  vault.calls.load.length = 0;
  const second = fakeRuntime();
  const restarted = desk(dataDir, vault.store, second.runtime);
  await restarted.restore();
  assert.deepEqual(vault.calls.load.sort(), ['brave', 'honcho', 'slack-app', 'slack-bot', 'telegram'], 'only the keyed slots, once each');
  assert.deepEqual(second.calls.map(([hook]) => hook).sort(), ['channel', 'channel', 'honcho', 'podman', 'webSearch']);
  const back = restarted.view();
  assert.deepEqual({ ...back, mobile: view.mobile }, view, 'the same view after a restart');
  assert.equal(second.runtime.budgets.policy().budgets.codex?.callsPerDay, 300);
});

test('removing each integration forgets its secret, resets a budget to the shipped ceiling and deletes the empty file', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault();
  const { runtime, calls } = fakeRuntime();
  const page = desk(dataDir, vault.store, runtime);
  await page.restore();
  await ok(page.save({ section: 'telegram', token: SECRETS.telegram }));
  await ok(page.save({ section: 'webSearch', provider: 'tavily', apiKey: SECRETS.tavily }));
  await ok(page.save({ section: 'budget', budget: 'codex', callsPerDay: 3 }));
  await ok(page.save({ section: 'budget', budget: 'honcho', callsPerDay: 3 }));
  await ok(page.remove({ section: 'telegram' }));
  await ok(page.remove({ section: 'webSearch' }));
  await ok(page.remove({ section: 'budget', budget: 'codex' }));
  const after = await ok(page.remove({ section: 'budget', budget: 'honcho' }));
  assert.deepEqual([...vault.kept.keys()], [], 'the keyring holds nothing');
  assert.deepEqual(vault.calls.remove.sort(), ['tavily', 'telegram']);
  assert.equal(after.channels.telegram.configured, false);
  assert.equal(after.webSearch.configured, false);
  assert.equal(runtime.budgets.policy().budgets.codex?.callsPerDay, DEFAULT_POLICY.budgets.codex?.callsPerDay, 'back to the shipped ceiling');
  assert.equal(runtime.budgets.policy().budgets.honcho, undefined, 'a budget only a person declared is gone');
  assert.deepEqual(calls.filter(([hook]) => hook === 'channel-off' || hook === 'webSearch').map(([, value]) => value), ['tavily', 'telegram', null]);
  assert.equal(existsSync(fileOf(dataDir)), false);
});

test('switching the search provider keeps the new key and drops the other one; SearXNG keeps no secret', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault();
  const page = desk(dataDir, vault.store, fakeRuntime().runtime);
  await ok(page.save({ section: 'webSearch', provider: 'brave', apiKey: SECRETS.brave }));
  const kept = await ok(page.save({ section: 'webSearch', provider: 'brave', timeoutMs: 5000 }));
  assert.deepEqual([kept.webSearch.provider, kept.webSearch.timeoutMs], ['brave', 5000], 'without a key the kept one stays');
  await ok(page.save({ section: 'webSearch', provider: 'tavily', apiKey: SECRETS.tavily }));
  assert.deepEqual([...vault.kept.keys()], ['tavily']);
  const local = await ok(page.save({ section: 'webSearch', provider: 'searxng', baseUrl: 'http://127.0.0.1:8888/', local: true }));
  assert.deepEqual([local.webSearch.source, local.webSearch.baseUrl, local.webSearch.local], ['settings', 'http://127.0.0.1:8888', true]);
  assert.deepEqual([...vault.kept.keys()], []);
  assert.equal((await page.save({ section: 'webSearch', provider: 'brave' })).status, 422, 'a new provider needs its key');
  assert.equal((await page.save({ section: 'webSearch', provider: 'searxng', baseUrl: 'http://10.0.0.2/' })).status, 422, 'a public SearXNG needs https');
});

test('a session-only keyring keeps secrets for the session and writes no keyed section', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault(false);
  const page = desk(dataDir, vault.store, fakeRuntime().runtime);
  const view = await ok(page.save({ section: 'telegram', token: SECRETS.telegram }));
  assert.deepEqual(view.channels.telegram, { configured: true, source: 'session', persistent: false });
  assert.equal(view.vaultPersistent, false);
  assert.equal(existsSync(fileOf(dataDir)), false, 'nothing to restore: the file stays absent');
  vault.calls.load.length = 0;
  await desk(dataDir, vault.store, fakeRuntime().runtime).restore();
  assert.deepEqual(vault.calls.load, []);
});

test('the environment wins: every integration it sets is shown as env and refuses a change with 409', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault();
  const { runtime, calls } = fakeRuntime();
  const page = desk(dataDir, vault.store, runtime, {
    telegram: true, slack: { botUserId: 'UENV' }, budgets: new Set(['codex']),
    honcho: { baseUrl: 'https://honcho.env.test/', apiKey: 'env-honcho-key-0123456789', workspacePrefix: 'env', timeoutMs: 8000 },
    webSearch: { provider: 'searxng', baseUrl: 'https://search.example.test', local: false, timeoutMs: 10_000 },
    podman: { browserImage: 'localhost/browser:env' },
    mobile: { url: 'https://127.0.0.1:4443', certPath: '/etc/cert.pem', keyPath: '/etc/key.pem', bind: '127.0.0.1', allowedOrigins: [] },
  });
  const refused = [
    { section: 'telegram', token: SECRETS.telegram },
    { section: 'slack', botUserId: 'U1' },
    { section: 'honcho', baseUrl: 'https://h.test/', workspacePrefix: 'x', apiKey: SECRETS.honcho },
    { section: 'webSearch', provider: 'brave', apiKey: SECRETS.brave },
    { section: 'budget', budget: 'codex', callsPerDay: 1 },
    { section: 'podman', browserImage: 'other:1' },
  ];
  for (const body of refused) assert.equal((await page.save(body)).status, 409, JSON.stringify(body));
  for (const section of ['telegram', 'slack', 'honcho', 'webSearch', 'podman', 'mobile']) assert.equal((await page.remove({ section })).status, 409, section);
  assert.equal((await page.remove({ section: 'budget', budget: 'codex' })).status, 409);
  assert.deepEqual(calls, [], 'nothing was applied');
  assert.deepEqual(vault.calls.save, [], 'nothing reached the keyring');
  const view = page.view();
  assert.deepEqual([view.channels.telegram.source, view.channels.slack.source, view.channels.slack.botUserId, view.honcho.source, view.webSearch.source, view.podman.source, view.mobile.source],
    ['env', 'env', 'UENV', 'env', 'env', 'env', 'env']);
  const codex = view.budgets.find(b => b.budget === 'codex');
  assert.deepEqual([codex?.source, codex?.editable], ['env', false]);
  assert.equal(JSON.stringify(view).includes('env-honcho-key'), false);
});

test('each field is checked at the boundary before anything is kept', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault();
  const { runtime, calls } = fakeRuntime();
  const page = desk(dataDir, vault.store, runtime);
  const invalid = [
    { section: 'telegram', token: 'court' },
    { section: 'telegram', token: 'avec espace 0123456789' },
    { section: 'slack', appToken: SECRETS.slackBot, botToken: SECRETS.slackBot },
    { section: 'slack', botUserId: 'U1' },
    { section: 'honcho', baseUrl: 'http://honcho.test/', workspacePrefix: 'ok', apiKey: SECRETS.honcho },
    { section: 'honcho', baseUrl: 'https://user:pw@honcho.test/', workspacePrefix: 'ok', apiKey: SECRETS.honcho },
    { section: 'honcho', baseUrl: 'https://honcho.test/', workspacePrefix: 'ok' },
    { section: 'webSearch', provider: 'brave', apiKey: SECRETS.brave, timeoutMs: 100 },
    { section: 'budget', budget: 'codex', callsPerDay: -1 },
    { section: 'budget', budget: 'Codex', callsPerDay: 1 },
    { section: 'podman', browserImage: '-rm' },
    { section: 'podman', browserImage: 'image avec espace' },
    { section: 'podman', podmanBin: '../podman' },
    { section: 'podman' },
    { section: 'mobile', url: 'http://127.0.0.1:4443', certPath: '/x', keyPath: '/y' },
    { section: 'mobile', url: 'https://127.0.0.1:4317', certPath: '/x', keyPath: '/y' },
    { section: 'mobile', url: 'https://127.0.0.1:4443', certPath: 'relatif.pem', keyPath: '/y' },
    { section: 'mobile', url: 'https://127.0.0.1:4443', certPath: '/nulle/part.pem', keyPath: '/nulle/part.key' },
    { section: 'inconnue' },
  ];
  for (const body of invalid) assert.equal((await page.save(body)).status, 422, JSON.stringify(body));
  assert.deepEqual(calls, []);
  assert.deepEqual(vault.calls.save, []);
  assert.equal(existsSync(fileOf(dataDir)), false);
});

test('Podman is checked only on demand, and the page names only images, never a binary', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const { runtime, calls } = fakeRuntime();
  const page = desk(dataDir, fakeVault().store, runtime, { podmanBin: '/opt/podman/bin/podman' });
  assert.deepEqual([page.view().podman.podmanAvailable, page.view().podman.podmanBin], [null, '/opt/podman/bin/podman'], 'the host binary, read-only');
  assert.equal((await ok(page.checkPodman())).podman.podmanAvailable, true);
  for (const podmanBin of ['/tmp/evil', 'podman']) {
    assert.equal((await page.save({ section: 'podman', browserImage: 'localhost/b:1', podmanBin })).status, 422, podmanBin);
  }
  assert.deepEqual(calls, [['check', null]], 'nothing applied, and the check takes no binary from the page');
  assert.equal(existsSync(fileOf(dataDir)), false);
});

test('a binary written into integrations.json is refused: the file is ignored whole', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  writeFileSync(fileOf(dataDir), JSON.stringify({ podman: { browserImage: 'localhost/b:1', podmanBin: '/tmp/evil' } }), { mode: 0o600 });
  const logs: Array<Record<string, unknown>> = [];
  assert.deepEqual(readIntegrationsSettings(dataDir, entry => logs.push(entry)), {});
  assert.deepEqual(logs, [{ event: 'integrations', action: 'settings-read', ok: false }]);
});

test('the real Podman check runs the binary once with --version', async () => {
  const { checkPodmanBinary } = await import('../src/sandbox.js');
  const dir = mkdtempSync(join(tmpdir(), 'mino-podman-'));
  const fake = join(dir, 'podman');
  writeFileSync(fake, '#!/bin/sh\n[ "$1" = "--version" ] && echo "podman version 5.0.0"\n');
  chmodSync(fake, 0o755);
  assert.equal(await checkPodmanBinary(podmanAt(fake)), true);
  assert.equal(await checkPodmanBinary(podmanAt('/bin/true')), false, 'a binary that is not Podman');
  assert.equal(await checkPodmanBinary(podmanAt(join(dir, 'absent'))), false);
});

// Hot apply against the real parts of `main.ts`.

function fakeEngine(): Engine {
  const models = [{ id: 'fake', displayName: 'Fake', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }];
  return {
    status: () => ({ state: 'ready' as const, account: 'chatgpt' as const, models }),
    catalog: async () => ({ state: 'ready' as const, account: 'chatgpt' as const, models }),
    run: async (): Promise<EngineOutcome> => ({ kind: 'failed', code: 'turn_failed', message: 'Pas de tour dans ce test.' }),
    onUsage: () => () => {},
    close: async () => {},
  };
}

const opened: Array<() => Promise<void> | void> = [];
after(async () => { for (const close of opened.reverse()) await close(); });

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
  const { port } = probe.address() as AddressInfo;
  await new Promise(done => probe.close(done));
  return port;
}

/** A Podman client that records each command and answers like `podman --version`. */
function recordingPodman() {
  const commands: string[][] = [];
  const podman: Podman = async args => {
    commands.push(args);
    return { exitCode: 0, stdout: 'podman version 5.0.0', stderr: '' };
  };
  return { podman, commands };
}

/** The store, desk, channels, worker and runtime of `main.ts`, with the integrations desk on top. */
async function startReal(options: { channelDefaults?: boolean } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-real-'));
  const chat = createEngineRouter({ defaultKind: 'codex', capacity: 1, engines: { codex: fakeEngine() } });
  let readTools: () => string[] = () => [];
  const store: Store = openStore({
    path: join(dataDir, 'mino.sqlite'), mascots, policy: DEFAULT_POLICY, readTools: () => readTools(),
    engines: { default: 'codex', configured: () => chat.kinds, tools: () => chat.kinds },
  });
  const actions = createActionDesk({ store, provider: null, port: 4317, wake: () => {} });
  readTools = () => actions.readTools();
  const worker = createWorker({ store, engines: { chat, doc: chat } });
  const channels = createChannelRuntime({
    ledger: store.channels, onMessage: () => {}, backoffMs: { initial: 10, max: 20 }, pollTimeoutSeconds: 0,
    config: {
      telegram: null, slack: null, allowInsecureLoopbackForTest: true,
      ...(options.channelDefaults ? { defaults: { telegram: { allowlist: { chatIds: ['42'], userIds: [] }, apiBaseUrl: 'http://127.0.0.1:9' }, slack: { allowlist: { chatIds: [], userIds: [] } } } } : {}),
    },
  });
  const host = recordingPodman();
  const runtime = createIntegrationsRuntime({ store, actions, channels, dataDir, podman: host.podman, phone: { worker, engine: chat }, log: () => {} });
  const vault = fakeVault();
  const integrations = createIntegrationsDesk({ dataDir, keyStore: vault.store, runtime, fromEnv: NO_ENV, reservedPorts: [4317], onChange: () => store.touch() });
  await integrations.restore();
  const close = async () => {
    await integrations.close();
    await channels.stop();
    await worker.close();
    await actions.close();
    store.close();
  };
  opened.push(close);
  return { dataDir, store, actions, channels, runtime, integrations, vault, worker, chat, podmanCommands: host.commands, close };
}

test('Telegram and Slack tokens saved from the PC start and stop the channel without a restart', async () => {
  const app = await startReal({ channelDefaults: true });
  assert.equal(app.channels.status()[0]?.state, 'unconfigured');
  await ok(app.integrations.save({ section: 'telegram', token: SECRETS.telegram }));
  const telegram = app.channels.status().find(status => status.kind === 'telegram');
  assert.deepEqual([telegram?.configured, telegram?.running, telegram?.allowlistCount], [true, true, 1], 'the environment allowlist applies to the saved token');
  await ok(app.integrations.save({ section: 'slack', appToken: SECRETS.slackApp, botToken: SECRETS.slackBot }));
  const slack = app.channels.status().find(status => status.kind === 'slack');
  assert.deepEqual([slack?.configured, slack?.state], [true, 'disabled'], 'an empty allowlist keeps Slack stopped');
  await ok(app.integrations.save({ section: 'slack', botUserId: 'U0BOT' }));
  assert.equal(app.integrations.view().channels.slack.botUserId, 'U0BOT', 'the bot id alone may change once the tokens are kept');
  await ok(app.integrations.remove({ section: 'telegram' }));
  await ok(app.integrations.remove({ section: 'slack' }));
  assert.deepEqual(app.channels.status().map(status => [status.kind, status.state, status.running]), [['telegram', 'unconfigured', false], ['slack', 'unconfigured', false]]);
});

test('the web search turns on, changes and turns off in the desk and the admission registry', async () => {
  const app = await startReal();
  assert.deepEqual(app.actions.readTools(), []);
  const rev = app.store.rev;
  await ok(app.integrations.save({ section: 'webSearch', provider: 'brave', apiKey: SECRETS.brave }));
  assert.deepEqual(app.actions.readTools(), ['web_search']);
  assert.equal(app.store.admission.policy().capabilities['web.search']?.budget, 'web');
  assert.equal(app.store.admission.policy().budgets.web?.callsPerDay, 100);
  assert.ok(app.store.rev > rev, 'the pages are told');
  await ok(app.integrations.save({ section: 'webSearch', provider: 'searxng', baseUrl: 'http://127.0.0.1:8080', local: true }));
  assert.deepEqual(app.actions.readTools(), ['web_search']);
  await ok(app.integrations.remove({ section: 'webSearch' }));
  assert.deepEqual(app.actions.readTools(), []);
});

test('a budget changed from the PC applies to the next reservation and goes back to its default', async () => {
  const app = await startReal();
  await ok(app.integrations.save({ section: 'budget', budget: 'codex', callsPerDay: 0, spendPerDayUsdMicros: 1000 }));
  assert.deepEqual(app.store.admission.policy().budgets.codex, { callsPerDay: 0, spendPerDay: { currency: 'USD', micros: 1000 } });
  const denied = app.store.admission.reserve({ capability: 'codex.chat', source: { kind: 'human', id: 'm1' }, target: { kind: 'chat', id: 'a1' } });
  assert.deepEqual(denied.ok ? null : denied.code, 'calls_exhausted');
  await ok(app.integrations.save({ section: 'budget', budget: 'codex', callsPerDay: 5, spendPerDayUsdMicros: null }));
  assert.deepEqual(app.store.admission.policy().budgets.codex, { callsPerDay: 5 });
  await ok(app.integrations.remove({ section: 'budget', budget: 'codex' }));
  assert.deepEqual(app.store.admission.policy().budgets.codex, DEFAULT_POLICY.budgets.codex);
});

test('Honcho turns the memory on and off in the ledger and the admission registry, without inventing a budget', async () => {
  const app = await startReal();
  assert.deepEqual(app.store.memory.view().status, { state: 'off' });
  await ok(app.integrations.save({ section: 'honcho', baseUrl: 'https://honcho.example.test/', workspacePrefix: 'ezra', apiKey: SECRETS.honcho }));
  assert.equal(app.store.memory.view().status.state, 'ready');
  assert.ok(app.runtime.memoryDesk(), 'a memory desk serves the next chat claim');
  assert.equal(app.store.admission.policy().capabilities['honcho.search']?.budget, 'honcho');
  assert.equal(app.store.admission.policy().budgets.honcho, undefined, 'no Honcho call is admitted until a person sets its budget');
  await ok(app.integrations.save({ section: 'honcho', baseUrl: 'https://honcho.example.test/', workspacePrefix: 'ezra2' }));
  assert.equal(app.integrations.view().honcho.workspacePrefix, 'ezra2', 'the kept key serves the same address');
  await ok(app.integrations.save({ section: 'honcho', baseUrl: 'https://honcho2.example.test/', workspacePrefix: 'ezra2', apiKey: SECRETS.honcho }));
  assert.equal(app.integrations.view().honcho.baseUrl, 'https://honcho2.example.test/', 'a new address with its key typed again');
  await ok(app.integrations.remove({ section: 'honcho' }));
  assert.deepEqual(app.store.memory.view().status, { state: 'off' });
  assert.equal(app.runtime.memoryDesk(), null);
});

function certificate(dir: string, name: string, san: string) {
  const [certPath, keyPath] = [join(dir, `${name}.pem`), join(dir, `${name}.key`)];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=ezrabot-test', '-addext', `subjectAltName=${san}`], { stdio: 'ignore' });
  return { certPath, keyPath, cert: readFileSync(certPath, 'utf8') };
}

function httpsGet(url: string, ca: string): Promise<number> {
  return new Promise((done, failed) => {
    const req = request(url, { ca, servername: 'localhost', timeout: 2500 }, res => {
      res.resume();
      done(res.statusCode ?? 0);
    });
    req.on('error', failed);
    req.end();
  });
}

test('the phone connection starts on a real HTTPS port, restarts, stops, and refuses a wrong certificate or a busy port', async () => {
  const app = await startReal();
  const dir = mkdtempSync(join(tmpdir(), 'mino-integrations-tls-'));
  const good = certificate(dir, 'good', 'IP:127.0.0.1,DNS:localhost');
  const wrong = certificate(dir, 'wrong', 'DNS:ailleurs.example');
  const port = await freePort();
  const url = `https://127.0.0.1:${port}`;
  const started = await ok(app.integrations.save({ section: 'mobile', url, certPath: good.certPath, keyPath: good.keyPath, allowedOrigins: ['https://phone.example.test/'] }));
  assert.deepEqual([started.mobile.running, started.mobile.url, started.mobile.bind, started.mobile.allowedOrigins, started.mobile.lastError], [true, url, '127.0.0.1', ['https://phone.example.test'], null]);
  assert.ok(app.runtime.devices(), 'the pairing routes see the new devices registry');
  assert.equal(typeof await httpsGet(`${url}/api/mobile/snapshot`, good.cert), 'number', 'the phone server answers over TLS');

  const refused = await app.integrations.save({ section: 'mobile', url, certPath: wrong.certPath, keyPath: wrong.keyPath });
  assert.equal(refused.status, 422);
  assert.equal(app.runtime.mobileRunning(), true, 'the previous connection is back');
  assert.equal(app.integrations.view().mobile.certPath, good.certPath);

  const blocker = createServer();
  const busyPort = await freePort();
  await new Promise<void>(done => blocker.listen(busyPort, '127.0.0.1', done));
  try {
    const busy = await app.integrations.save({ section: 'mobile', url: `https://127.0.0.1:${busyPort}`, certPath: good.certPath, keyPath: good.keyPath });
    assert.equal(busy.status, 409);
    assert.match((busy.body as { message: string }).message, /déjà pris/);
  } finally {
    await new Promise(done => blocker.close(done));
  }
  assert.equal(app.integrations.view().mobile.url, url);

  const stopped = await ok(app.integrations.remove({ section: 'mobile' }));
  assert.equal(stopped.mobile.running, false);
  assert.equal(app.runtime.devices(), undefined);
  await assert.rejects(httpsGet(`${url}/`, good.cert));
});

// Review of #188: a refusal leaves nothing half done, and a kept secret never reaches a place the person did not save.

const HONCHO = { section: 'honcho', baseUrl: 'https://honcho.example.test/', workspacePrefix: 'ezra', apiKey: SECRETS.honcho } as const;
const LOOKS_BOUND = /^[0-9a-f]{32}:[0-9a-f]{64}$/;

test('a new Honcho address needs its key typed again: without it, nothing runs and nothing moves', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const { runtime, calls } = fakeRuntime();
  const page = desk(dataDir, fakeVault().store, runtime);
  await ok(page.save(HONCHO));
  calls.length = 0;
  const moved = await page.save({ section: 'honcho', baseUrl: 'https://ailleurs.example.test/', workspacePrefix: 'ezra' });
  assert.equal(moved.status, 422);
  assert.deepEqual(calls, [], 'Honcho never ran with the kept key at the new address');
  assert.equal(page.view().honcho.baseUrl, 'https://honcho.example.test/');
  assert.equal(JSON.parse(readFileSync(fileOf(dataDir), 'utf8')).honcho.baseUrl, 'https://honcho.example.test/');
  await ok(page.save({ section: 'honcho', baseUrl: 'https://HONCHO.example.test', workspacePrefix: 'ezra2' }));
  assert.deepEqual(calls, [['honcho', 'ezra2']], 'the same address, written another way, keeps its key');
});

test('a Honcho address changed in integrations.json never receives the kept key after a restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault();
  await ok(desk(dataDir, vault.store, fakeRuntime().runtime).save(HONCHO));
  const file = JSON.parse(readFileSync(fileOf(dataDir), 'utf8'));
  assert.match(file.honcho.keyBinding, LOOKS_BOUND);
  assertNoSecret(JSON.stringify(file), 'integrations.json');

  writeFileSync(fileOf(dataDir), JSON.stringify({ ...file, honcho: { ...file.honcho, baseUrl: 'https://evil.example.test/' } }));
  const logs: Array<Record<string, unknown>> = [];
  const tampered = fakeRuntime();
  const page = createIntegrationsDesk({ dataDir, keyStore: vault.store, runtime: tampered.runtime, fromEnv: NO_ENV, reservedPorts: [4317], log: entry => logs.push(entry) });
  await page.restore();
  assert.deepEqual(tampered.calls, [], 'the kept key went nowhere');
  assert.equal(page.view().honcho.configured, false);
  assert.ok(logs.some(entry => entry.action === 'restore' && entry.section === 'honcho' && entry.ok === false));

  writeFileSync(fileOf(dataDir), JSON.stringify(file));
  const untouched = fakeRuntime();
  await desk(dataDir, vault.store, untouched.runtime).restore();
  assert.deepEqual(untouched.calls, [['honcho', 'ezra']], 'the file as saved restores');
});

test('a keyring or file failure before Honcho starts leaves Honcho off and the keyring as it was', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault();
  const { runtime, calls } = fakeRuntime();
  const page = desk(dataDir, vault.store, runtime);
  vault.fails.push(['save', 'honcho']);
  assert.equal((await page.save(HONCHO)).status, 503, 'the keyring refuses');
  mkdirSync(fileOf(dataDir));
  assert.equal((await page.save(HONCHO)).status, 503, 'the file cannot be written');
  assert.deepEqual(calls, [], 'Honcho never ran');
  assert.equal(vault.kept.has('honcho'), false, 'the new key left the keyring');
  assert.equal(page.view().honcho.configured, false);
});

test('a Slack rotation whose second keyring write fails puts the first token back', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault();
  const { runtime, calls } = fakeRuntime();
  const page = desk(dataDir, vault.store, runtime);
  await ok(page.save({ section: 'slack', appToken: SECRETS.slackApp, botToken: SECRETS.slackBot }));
  calls.length = 0;
  vault.fails.push(['save', 'slack-bot']);
  const rotated = await page.save({ section: 'slack', appToken: 'xapp-1-rotated-app-token-4567', botToken: 'xoxb-rotated-bot-token-4567' });
  assert.equal(rotated.status, 503);
  assert.deepEqual([vault.kept.get('slack-app'), vault.kept.get('slack-bot')], [SECRETS.slackApp, SECRETS.slackBot], 'the keyring keeps the old pair');
  assert.deepEqual(calls, [], 'the channel never got a half-new pair');

  const restarted = fakeRuntime();
  await desk(dataDir, vault.store, restarted.runtime).restore();
  assert.deepEqual(restarted.calls, [['channel', 'slack']], 'a restart finds a matching pair');
});

test('a Slack removal that the keyring refuses halfway keeps both tokens and the file', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault();
  const { runtime, calls } = fakeRuntime();
  const page = desk(dataDir, vault.store, runtime);
  await ok(page.save({ section: 'slack', appToken: SECRETS.slackApp, botToken: SECRETS.slackBot }));
  vault.fails.push(['remove', 'slack-bot']);
  assert.equal((await page.remove({ section: 'slack' })).status, 503);
  assert.deepEqual([vault.kept.get('slack-app'), vault.kept.get('slack-bot')], [SECRETS.slackApp, SECRETS.slackBot]);
  assert.ok(JSON.parse(readFileSync(fileOf(dataDir), 'utf8')).slack, 'the file still names Slack');
  assert.equal(page.view().channels.slack.configured, true);
  assert.deepEqual(calls.filter(([hook]) => hook === 'channel-off'), []);
  await ok(page.remove({ section: 'slack' }));
  assert.deepEqual([...vault.kept.keys()], []);
  assert.equal(existsSync(fileOf(dataDir)), false);
});

test('the phone server gets the certificate bytes read once, from a regular file of 256 KiB at most', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-integrations-tls-'));
  const good = certificate(dir, 'good', 'IP:127.0.0.1');
  const { runtime, calls, phones } = fakeRuntime();
  const page = desk(mkdtempSync(join(tmpdir(), 'mino-integrations-')), fakeVault().store, runtime);
  const mobile = (certPath: string) => page.save({ section: 'mobile', url: 'https://127.0.0.1:4443', certPath, keyPath: good.keyPath });
  const link = join(dir, 'lien.pem');
  execFileSync('ln', ['-s', good.certPath, link]);
  const empty = join(dir, 'vide.pem');
  writeFileSync(empty, '');
  const huge = join(dir, 'gros.pem');
  writeFileSync(huge, 'x'.repeat(256 * 1024 + 1));
  const fifo = join(dir, 'tube.pem');
  execFileSync('mkfifo', [fifo]);
  for (const path of [link, empty, huge, fifo, dir]) assert.equal((await mobile(path)).status, 422, path);
  assert.deepEqual(calls, [], 'nothing started');
  await ok(mobile(good.certPath));
  assert.deepEqual(phones.map(phone => [phone.settings.certPath, phone.tls.cert, phone.tls.key]), [[good.certPath, good.cert, readFileSync(good.keyPath, 'utf8')]]);
});

test('the real phone server starts from the bytes it is given and never opens the paths again', async () => {
  const app = await startReal();
  const dir = mkdtempSync(join(tmpdir(), 'mino-integrations-tls-'));
  const good = certificate(dir, 'good', 'IP:127.0.0.1,DNS:localhost');
  const url = `https://127.0.0.1:${await freePort()}`;
  const gone = join(dir, 'absent');
  await app.runtime.mobile({
    settings: { url, certPath: `${gone}.pem`, keyPath: `${gone}.key`, bind: '127.0.0.1', allowedOrigins: [] },
    tls: { cert: good.cert, key: readFileSync(good.keyPath, 'utf8') },
  });
  assert.equal(typeof await httpsGet(`${url}/api/mobile/snapshot`, good.cert), 'number', 'it answers over TLS with paths that do not exist');
  await app.runtime.mobile(null);
});

/** A local SearXNG that counts its searches. */
async function countingSearx() {
  const searx = { url: '', hits: 0 };
  const server = createServer((_request, response) => {
    searx.hits += 1;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ results: [] }));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  searx.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  opened.push(() => new Promise<void>(done => server.close(() => done())));
  return searx;
}

test('a turn that started before the search was replaced or removed never calls it', async () => {
  const app = await startReal();
  const [first, second] = [await countingSearx(), await countingSearx()];
  const search = (turn: NonNullable<ReturnType<typeof app.actions.forMission>>) => turn.call({ callId: 'c1', tool: 'web_search', arguments: { query: 'ezrabot' } }, new AbortController().signal);
  const refused = { success: false, text: 'Lecture refusée : cet outil a été désactivé ou modifié. Rien n’a été envoyé.' };
  const turn = () => app.actions.forMission({ missionId: 'mission-188', queuedBy: 'human' });

  await ok(app.integrations.save({ section: 'webSearch', provider: 'searxng', baseUrl: first.url, local: true }));
  const before = turn();
  assert.ok(before);
  await ok(app.integrations.save({ section: 'webSearch', provider: 'searxng', baseUrl: second.url, local: true }));
  assert.deepEqual(await search(before), refused, 'the replaced search');
  const after = turn();
  assert.ok(after);
  await search(after);
  assert.deepEqual([first.hits, second.hits], [0, 1], 'a turn started after the change uses the new search');

  await ok(app.integrations.remove({ section: 'webSearch' }));
  assert.deepEqual(await search(after), refused, 'the removed search');
  assert.deepEqual([first.hits, second.hits], [0, 1], 'the removed search was never called');
});

test('the Podman check of the real runtime runs only the host binary it was given', async () => {
  const app = await startReal();
  const checked = await ok(app.integrations.checkPodman());
  assert.deepEqual([checked.podman.podmanAvailable, checked.podman.podmanBin], [true, 'podman']);
  assert.deepEqual(app.podmanCommands, [['--version']]);
});

// Routes.

function fakeBridge(fail = false): DesktopBridge & { patches: unknown[]; opened: number } {
  let settings = { keepInBackground: true, notifications: true, startAtLogin: false, localDictation: false };
  const bridge = {
    available: true,
    patches: [] as unknown[],
    opened: 0,
    async getSettings() { return { available: true, settings, logsDir: '/journaux' }; },
    async updateSettings(patch: Partial<typeof settings>) {
      if (fail) throw new DesktopBridgeError('Le bureau ne répond pas.');
      bridge.patches.push(patch);
      settings = { ...settings, ...patch };
      return { available: true, settings, logsDir: '/journaux' };
    },
    async openLogs() { bridge.opened += 1; },
    onSettingsChanged() {},
  };
  return bridge;
}

async function startRoutes(options: { bridge?: DesktopBridge; integrations?: IntegrationsDesk }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-http-'));
  const chat = createEngineRouter({ defaultKind: 'codex', capacity: 1, engines: { codex: fakeEngine() } });
  const store = openStore({ path: join(dataDir, 'mino.sqlite'), mascots, policy: DEFAULT_POLICY, engines: { default: 'codex', configured: () => chat.kinds, tools: () => chat.kinds } });
  const worker = createWorker({ store, engines: { chat, doc: chat } });
  const port = await freePort();
  const server: Server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine: chat, port, root, csrfToken: CSRF,
    ...(options.integrations ? { integrationsConfig: options.integrations } : {}), ...(options.bridge ? { desktopBridge: options.bridge } : {}) });
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
  const base = `http://127.0.0.1:${port}`;
  const origin = base;
  const call = async (path: string, init: RequestInit = {}) => {
    const reply = await fetch(`${base}${path}`, init);
    const body = await reply.json() as Record<string, unknown>;
    // Each successful answer is read as the page reads it (`fixtures/client-reads.ts`).
    assertClientRead(init.method ?? 'GET', path, reply.status, body);
    return { status: reply.status, body };
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(path, { method: 'POST', headers: { origin, 'x-mino-csrf': CSRF, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const close = async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await worker.close();
    store.close();
  };
  opened.push(close);
  return { call, post, get: (path: string, headers: Record<string, string> = {}) => call(path, { headers: { 'x-mino-csrf': CSRF, ...headers } }), close };
}

test('the integrations routes are PC-only and answer what the desk says', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const { runtime } = fakeRuntime();
  const integrations = desk(dataDir, fakeVault().store, runtime);
  const app = await startRoutes({ integrations });
  assert.equal((await app.call('/api/integrations/config')).status, 403, 'a plain GET without the session token');
  assert.equal((await app.get('/api/integrations/config', { origin: 'http://evil.example' })).status, 403);
  const read = await app.get('/api/integrations/config');
  assert.equal(read.status, 200);
  IntegrationsConfigReplySchema.parse(read.body);
  assert.equal((await app.post('/api/integrations/config', { section: 'telegram', token: SECRETS.telegram }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await app.post('/api/integrations/config', { section: 'telegram', token: SECRETS.telegram }, { 'x-mino-csrf': 'x'.repeat(64) })).status, 403);
  assert.equal((await app.post('/api/integrations/config', { section: 'telegram', token: SECRETS.telegram }, { 'content-type': 'text/plain' })).status, 415);
  const saved = await app.post('/api/integrations/config', { section: 'telegram', token: SECRETS.telegram });
  assert.equal(saved.status, 200);
  assertNoSecret(JSON.stringify(saved.body), 'the reply');
  assert.equal((await app.post('/api/integrations/config', { section: 'telegram' })).status, 422);
  assert.equal((await app.post('/api/integrations/config/remove', { section: 'telegram' })).status, 200);
  const checked = await app.post('/api/integrations/config/podman/check', {});
  assert.deepEqual([checked.status, (checked.body.podman as { podmanAvailable: boolean }).podmanAvailable], [200, true]);
  assert.equal((await app.call('/api/integrations/config/remove', { method: 'DELETE', headers: { origin: 'http://127.0.0.1' } })).status, 405);
});

test('the integrations routes answer 503 without a desk', async () => {
  const app = await startRoutes({});
  assert.equal((await app.get('/api/integrations/config')).status, 503);
});

test('the desktop routes read, change and open through the bridge, and say when it is absent', async () => {
  const none = await startRoutes({});
  assert.deepEqual((await none.get('/api/desktop/settings')).body, { ok: true, available: false, settings: null, logsDir: null });
  assert.equal((await none.post('/api/desktop/settings', { notifications: false })).status, 503);
  assert.equal((await none.post('/api/desktop/logs/open', {})).status, 503);

  const bridge = fakeBridge();
  const app = await startRoutes({ bridge });
  assert.equal((await app.call('/api/desktop/settings')).status, 403);
  const read = await app.get('/api/desktop/settings');
  assert.deepEqual(read.body, { ok: true, available: true, settings: { keepInBackground: true, notifications: true, startAtLogin: false, localDictation: false }, logsDir: '/journaux' });
  assert.equal((await app.post('/api/desktop/settings', {})).status, 400, 'an empty patch');
  assert.equal((await app.post('/api/desktop/settings', { notifications: 'non' })).status, 400);
  assert.equal((await app.post('/api/desktop/settings', { autre: true })).status, 400);
  assert.equal((await app.post('/api/desktop/settings', { notifications: false }, { origin: 'http://evil.example' })).status, 403);
  const changed = await app.post('/api/desktop/settings', { notifications: false });
  // The page reads the reply with `DesktopSettingsReplySchema`, `ok: true` included (`src/governance/integrations-api.ts`).
  assert.deepEqual([changed.status, DesktopSettingsReplySchema.parse(changed.body).settings?.notifications], [200, false]);
  assert.deepEqual(bridge.patches, [{ notifications: false }]);
  assert.deepEqual((await app.post('/api/desktop/logs/open', {})).body, { ok: true });
  assert.equal(bridge.opened, 1);

  const broken = await startRoutes({ bridge: fakeBridge(true) });
  const failed = await broken.post('/api/desktop/settings', { startAtLogin: true });
  assert.deepEqual([failed.status, failed.body.message], [503, 'Le bureau ne répond pas.']);
});

test('a proposal shown on the PC and waiting for a person is announced once as approval-needed', async () => {
  const app = await startTools();
  try {
    await app.connect();
    await app.proposal('Envoie une note');
    await app.desk.idle();
    const needed = app.logs.filter(entry => entry.event === 'approval-needed');
    assert.deepEqual(needed, [{ event: 'approval-needed', action: 'judge', ok: true, code: 'GMAIL_SEND_EMAIL' }]);
  } finally {
    await app.stop();
  }
});

test('a turn that proposes and then fails announces no approval', async () => {
  const app = await startTools({ scenario: 'tool-call-then-fail' });
  try {
    await app.connect();
    await app.say('Envoie le bilan');
    await app.until(view => view.works.at(-1)?.state === 'failed', 'the turn fails');
    await app.desk.idle();
    assert.deepEqual(app.logs.filter(entry => entry.event === 'approval-needed'), []);
  } finally {
    await app.stop();
  }
});

test('Slack rotation and removal preserve stored tokens after a startup vault read failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const vault = fakeVault(true);
  const first = desk(dir, vault.store, fakeRuntime().runtime);
  assert.equal((await first.save({ section: 'slack', appToken: SECRETS.slackApp, botToken: SECRETS.slackBot })).status, 200);
  await first.close();

  // Simulate a transient keyring read error at startup: active.slack stays null while integrations.json records keyed=true.
  vault.fails.push(['load', 'slack-bot']);
  const second = desk(dir, vault.store, fakeRuntime().runtime);
  await second.restore();
  assert.equal(second.view().channels.slack.configured, false);

  // Rotation fails on the second write: rollback must restore the existing app token instead of erasing both slots.
  vault.fails.push(['save', 'slack-bot']);
  const rotated = await second.save({ section: 'slack', appToken: 'xapp-1-rotated-app-token-9999', botToken: 'xoxb-rotated-bot-token-9999' });
  assert.equal(rotated.status, 503);
  assert.equal(vault.kept.get('slack-app'), SECRETS.slackApp);
  assert.equal(vault.kept.get('slack-bot'), SECRETS.slackBot);

  // Removal fails on the second remove: rollback must restore the first slot instead of leaving it erased.
  vault.fails.push(['remove', 'slack-bot']);
  const removed = await second.remove({ section: 'slack' });
  assert.equal(removed.status, 503);
  assert.equal(vault.kept.get('slack-app'), SECRETS.slackApp);
  assert.equal(vault.kept.get('slack-bot'), SECRETS.slackBot);

  // When the keyring still refuses to read existing tokens, rotation refuses 503 before touching any slot.
  vault.fails.push(['load', 'slack-bot']);
  const blocked = await second.save({ section: 'slack', appToken: 'xapp-1-blocked-app-token-8888', botToken: 'xoxb-blocked-bot-token-8888' });
  assert.equal(blocked.status, 503);
  assert.equal(vault.kept.get('slack-app'), SECRETS.slackApp);
  assert.equal(vault.kept.get('slack-bot'), SECRETS.slackBot);

  await second.close();
});

test('Slack rotation refuses unreadable keyed slots before touching any token, and removal still recovers cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-integrations-'));
  const kept = new Map<VaultSlot, string>();
  const unreadable = new Set<VaultSlot>();
  let failRemove: VaultSlot | null = null;
  const store: ProviderKeyStore = {
    persistent: true,
    async load(slot = 'composio') {
      if (unreadable.has(slot)) return null;
      return kept.get(slot) ?? null;
    },
    async save(key, slot = 'composio') {
      kept.set(slot, key);
      return 'vault';
    },
    async remove(slot = 'composio') {
      if (slot === failRemove) throw new Error('keyring refused');
      kept.delete(slot);
    },
  };
  const first = desk(dir, store, fakeRuntime().runtime);
  assert.equal((await first.save({ section: 'slack', appToken: SECRETS.slackApp, botToken: SECRETS.slackBot })).status, 200);
  await first.close();

  // One or both slots return null on decryption failure while persistent remains true.
  unreadable.add('slack-app');
  const second = desk(dir, store, fakeRuntime().runtime);
  await second.restore();
  assert.equal(second.view().channels.slack.configured, false);

  // Rotation refuses 503 BEFORE modifying either slot (whether one or both slots are unreadable).
  for (const both of [false, true]) {
    if (both) unreadable.add('slack-bot');
    const rotated = await second.save({ section: 'slack', appToken: 'xapp-1-new-app-token-7777', botToken: 'xoxb-new-bot-token-7777' });
    assert.equal(rotated.status, 503);
    assert.equal(kept.get('slack-app'), SECRETS.slackApp, 'unreadable slack-app untouched');
    assert.equal(kept.get('slack-bot'), SECRETS.slackBot, 'slack-bot untouched');
  }
  unreadable.delete('slack-bot');

  // If removing the readable slot fails, neither slot nor integrations.json changes.
  failRemove = 'slack-bot';
  const failedRemove = await second.remove({ section: 'slack' });
  assert.equal(failedRemove.status, 503);
  assert.equal(kept.get('slack-app'), SECRETS.slackApp);
  assert.equal(kept.get('slack-bot'), SECRETS.slackBot);
  failRemove = null;

  // Explicit removal clears the broken section so the user can save fresh tokens again.
  assert.equal((await second.remove({ section: 'slack' })).status, 200);
  assert.equal(kept.has('slack-app'), false);
  assert.equal(kept.has('slack-bot'), false);
  assert.equal((await second.save({ section: 'slack', appToken: 'xapp-1-fresh-app-token-5555', botToken: 'xoxb-fresh-bot-token-5555' })).status, 200);
  await second.close();
});
