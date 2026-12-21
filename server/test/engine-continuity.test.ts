import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, withApiCapabilities } from '../src/admission.js';
import { createApiEngine } from '../src/api-engine.js';
import { loadMascots } from '../src/domain.js';
import { claudeSlots, codexSlots, createEnginePool, createEngineRouter } from '../src/engine-pool.js';
import type { AttemptView, Command, DispatchOutcome, EngineKind } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import { createActionDesk, type ActionDesk } from '../src/tool-desk.js';
import { createWorker } from '../src/worker.js';
import { createFakeProvider } from './fixtures/fake-composio.js';
import { sse, startFakeProvider } from './fixtures/fake-provider.js';
import { mkdtempSync } from './fixtures/temp.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const appServer = fileURLToPath(new URL('./fixtures/fake-app-server.js', import.meta.url));
const claudeCli = fileURLToPath(new URL('./fixtures/fake-claude.js', import.meta.url));
const BOT = 'nova';
const KEY = 'sk-synthetic-continuity-key';
const GRANTED = 'GMAIL_FETCH_EMAILS';

const MARK = {
  oldRule: 'CONSIGNE_C1_TUTOIE',
  newRule: 'CONSIGNE_C2_VOUVOIE',
  oldMemory: 'MEMOIRE_M1_VELO',
  newMemory: 'MEMOIRE_M2_TRAIN',
  otherQuestion: 'AUTRE_FIL_QUESTION_X9',
  otherReply: 'AUTRE_FIL_REPONSE_Y7',
} as const;
const QUESTION = ['QUESTION_Q1_CODEX', 'QUESTION_Q2_CLAUDE', 'QUESTION_Q3_API', 'QUESTION_Q4_RETOUR', 'QUESTION_Q5_SANS_MOTEUR'] as const;
const REPLY = { codex: 'Bonjour depuis le faux moteur.', claude: 'Bonjour, voici la réponse.', api: 'REPONSE_R3_API' } as const;

const openaiReply = (reply: string) => {
  const json = JSON.stringify({ reply, deliverable: null });
  return { events: [
    sse({ choices: [{ index: 0, delta: { content: json } }] }),
    sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    sse({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10 } }),
    sse('[DONE]'),
  ] };
};

type Delivery = { engine: 'codex' | 'claude' | 'openai'; text: string; tools: string[] };

function transportProbes(dir: string, api: { requests: { body: Record<string, unknown> }[] }) {
  const codexProbe = join(dir, 'codex-turn.json');
  const claudeProbe = join(dir, 'claude-turn.json');
  const previous = {
    MINO_TEST_BOUNDARY_PROBE: process.env.MINO_TEST_BOUNDARY_PROBE,
    MINO_TEST_CLAUDE_PROBE: process.env.MINO_TEST_CLAUDE_PROBE,
  };
  process.env.MINO_TEST_BOUNDARY_PROBE = codexProbe;
  process.env.MINO_TEST_CLAUDE_PROBE = claudeProbe;
  let apiSeen = 0;
  return {
    reset() {
      rmSync(codexProbe, { force: true });
      rmSync(claudeProbe, { force: true });
      apiSeen = api.requests.length;
    },
    deliveries(): Delivery[] {
      const found: Delivery[] = [];
      if (existsSync(codexProbe)) {
        const probe = JSON.parse(readFileSync(codexProbe, 'utf8')) as { thread: { dynamicTools?: { tools: { name: string }[] }[] }; turn: unknown };
        found.push({ engine: 'codex', text: JSON.stringify([probe.thread, probe.turn]), tools: (probe.thread.dynamicTools ?? []).flatMap(space => space.tools.map(tool => tool.name)) });
      }
      if (existsSync(claudeProbe)) {
        const probe = JSON.parse(readFileSync(claudeProbe, 'utf8')) as { args: string[]; stdin: string };
        const allowed = probe.args.indexOf('--allowedTools');
        found.push({ engine: 'claude', text: JSON.stringify([probe.args, probe.stdin]), tools: allowed < 0 ? [] : [probe.args[allowed + 1] ?? ''] });
      }
      for (const request of api.requests.slice(apiSeen)) {
        const tools = (request.body.tools ?? []) as { function: { name: string } }[];
        found.push({ engine: 'openai', text: JSON.stringify(request.body.messages), tools: tools.map(tool => tool.function.name) });
      }
      return found;
    },
    close() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

function carries(delivery: Delivery | undefined, present: readonly string[], absent: readonly string[]): void {
  assert(delivery, 'the turn reached a transport');
  for (const marker of present) assert.ok(delivery.text.includes(marker), `${delivery.engine} received ${marker}`);
  for (const marker of absent) assert.ok(!delivery.text.includes(marker), `${delivery.engine} never received ${marker}`);
}

function ok(outcome: DispatchOutcome) {
  if (!outcome.ok) assert.fail(`${outcome.code}: ${outcome.message}`);
  return outcome.result;
}

type ChatSetup = {
  dir: string;
  path: string;
  apiBaseUrl: string;
  provider: ReturnType<typeof createFakeProvider>;
  transports: ReturnType<typeof transportProbes>;
  withoutClaude?: boolean;
};

type Chat = {
  store: Store;
  desk: ActionDesk;
  ask(text: string, threadId?: string): Promise<{ attempt: AttemptView | null; deliveries: Delivery[] }>;
};

async function withChat(setup: ChatSetup, body: (chat: Chat) => Promise<void>) {
  const timing = { workDir: setup.dir, turnTimeoutMs: 10_000, interruptGraceMs: 300 };
  const router = createEngineRouter({
    defaultKind: 'codex', capacity: 1,
    engines: {
      codex: createEnginePool(codexSlots({
        command: process.execPath, args: [appServer, 'reply'], clientVersion: 'test', requestTimeoutMs: 5000, dynamicTools: true, ...timing,
      }, 1)),
      ...(setup.withoutClaude ? {} : {
        claude: createEnginePool(claudeSlots({ command: process.execPath, args: [claudeCli, 'reply'], ...timing }, 1)),
      }),
      openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: setup.apiBaseUrl }),
    },
  });
  const store: Store = openStore({
    path: setup.path, mascots, policy: withApiCapabilities(DEFAULT_POLICY, ['openai']),
    serviceTools: () => desk.hasProvider(), readTools: () => desk.readTools(),
    engines: { default: 'codex', configured: () => router.kinds, tools: () => router.kinds },
  });
  const desk = createActionDesk({ store, provider: setup.provider, port: 4317, wake: () => worker.kick(), closeGraceMs: 50 });
  const worker = createWorker({ store, engines: { chat: router, doc: router }, tools: desk });
  const ask = async (text: string, threadId?: string) => {
    setup.transports.reset();
    const sent = ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: BOT, text, attachments: [], ...(threadId ? { threadId } : {}) }));
    assert(sent.kind === 'message');
    worker.kick();
    await worker.idle();
    const work = store.view().works.find(candidate => candidate.id === sent.workId);
    return { attempt: work?.attempt ?? null, deliveries: setup.transports.deliveries() };
  };
  try {
    await body({ store, desk, ask });
  } finally {
    await worker.close();
    await desk.close();
    await router.close();
    store.close();
  }
}

const command = (store: Store, value: Command) => ok(store.dispatch(value));
const pin = (store: Store, engine: EngineKind) =>
  command(store, { type: 'bot.configure', requestId: randomUUID(), botId: BOT, model: null, effort: null, speed: 'standard', engine });
async function deskPost({ desk }: Chat, route: string, body: unknown) {
  const response = await desk.route({ method: 'POST', route, query: new URLSearchParams(), body });
  assert(response, 'the desk knows the route');
  assert.equal(response.status, 200, JSON.stringify(response));
  return response;
}

test('a Bot that moves from Codex to Claude Code to an OpenAI API and back keeps its thread, current settings and current rights, and is never moved to another engine', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-engine-continuity-'));
  const path = join(dir, 'mino.sqlite');
  const api = await startFakeProvider([openaiReply(MARK.otherReply), openaiReply(REPLY.api)]);
  const seen = transportProbes(dir, api);
  const setup = { dir, path, apiBaseUrl: api.baseUrl, provider: createFakeProvider(), transports: seen };
  try {
    await withChat(setup, async server => {
      command(server.store, { type: 'bot.update', requestId: randomUUID(), botId: BOT, instructions: MARK.oldRule });
      command(server.store, { type: 'memory.create', requestId: randomUUID(), botId: BOT, text: MARK.oldMemory });
      pin(server.store, 'codex');
      const { attempt, deliveries } = await server.ask(QUESTION[0]);
      assert.deepEqual([attempt?.engine, attempt?.state], ['codex', 'succeeded'], attempt?.error ?? '');
      assert.deepEqual(deliveries.map(delivery => [delivery.engine, delivery.tools]), [['codex', []]]);
      carries(deliveries[0], [QUESTION[0], MARK.oldRule, MARK.oldMemory], []);
      pin(server.store, 'claude');
    });

    await withChat(setup, async server => {
      const { attempt, deliveries } = await server.ask(QUESTION[1]);
      assert.deepEqual([attempt?.engine, attempt?.state], ['claude', 'succeeded'], attempt?.error ?? '');
      assert.deepEqual(deliveries.map(delivery => [delivery.engine, delivery.tools]), [['claude', []]]);
      carries(deliveries[0], [QUESTION[0], REPLY.codex, QUESTION[1], MARK.oldRule, MARK.oldMemory], []);

      command(server.store, { type: 'bot.update', requestId: randomUUID(), botId: BOT, instructions: MARK.newRule });
      const memoryId = server.store.view().bots.find(bot => bot.id === BOT)?.memories.find(memory => memory.text === MARK.oldMemory)?.id ?? '';
      command(server.store, { type: 'memory.update', requestId: randomUUID(), botId: BOT, memoryId, text: MARK.newMemory });
      const link = await deskPost(server, 'link', { serviceId: 'ac_synthetique_gmail', alias: 'Courriel synthétique' });
      assert('body' in link && 'linkId' in link.body);
      await deskPost(server, `links/${link.body.linkId}/check`, {});
      const accountId = server.desk.view().accounts.find(account => account.status === 'ACTIVE')?.id;
      await deskPost(server, 'commands', { type: 'tools.grant', requestId: randomUUID(), botId: BOT, accountId, toolSlugs: [GRANTED] });
      pin(server.store, 'openai');
    });

    await withChat(setup, async server => {
      const other = command(server.store, { type: 'thread.create', requestId: randomUUID(), botId: BOT });
      assert(other.kind === 'thread');
      const elsewhere = await server.ask(MARK.otherQuestion, other.threadId);
      assert.deepEqual([elsewhere.attempt?.engine, elsewhere.attempt?.state], ['openai', 'succeeded'], elsewhere.attempt?.error ?? '');

      assert.deepEqual(elsewhere.deliveries.map(delivery => [delivery.engine, delivery.tools]), [['openai', [GRANTED]]]);
      carries(elsewhere.deliveries[0], [MARK.otherQuestion, MARK.newMemory, MARK.newRule],
        [QUESTION[0], REPLY.codex, QUESTION[1], REPLY.claude, MARK.oldMemory, MARK.oldRule]);

      const { attempt, deliveries } = await server.ask(QUESTION[2]);
      assert.deepEqual([attempt?.engine, attempt?.state], ['openai', 'succeeded'], attempt?.error ?? '');
      assert.deepEqual(deliveries.map(delivery => [delivery.engine, delivery.tools]), [['openai', [GRANTED]]], 'the read granted since is offered');
      carries(deliveries[0], [QUESTION[0], REPLY.codex, QUESTION[1], REPLY.claude, QUESTION[2], MARK.newRule, MARK.newMemory],
        [MARK.oldRule, MARK.oldMemory, MARK.otherQuestion, MARK.otherReply]);

      const grantId = server.desk.view().grants[BOT]?.find(grant => grant.toolSlug === GRANTED)?.id;
      await deskPost(server, 'commands', { type: 'tools.revoke', requestId: randomUUID(), botId: BOT, grantId });
      pin(server.store, 'codex');
    });

    await withChat(setup, async server => {
      const { attempt, deliveries } = await server.ask(QUESTION[3]);
      assert.deepEqual([attempt?.engine, attempt?.state], ['codex', 'succeeded'], attempt?.error ?? '');
      assert.deepEqual(deliveries.map(delivery => [delivery.engine, delivery.tools]), [['codex', []]], 'the revoked read is no longer offered');
      carries(deliveries[0], [QUESTION[0], REPLY.codex, QUESTION[1], REPLY.claude, QUESTION[2], REPLY.api, QUESTION[3], MARK.newRule, MARK.newMemory],
        [MARK.oldRule, MARK.oldMemory, MARK.otherQuestion, MARK.otherReply]);
      pin(server.store, 'claude');
    });

    await withChat({ ...setup, withoutClaude: true }, async server => {
      const { attempt, deliveries } = await server.ask(QUESTION[4]);
      assert.deepEqual([attempt?.engine, attempt?.state], ['claude', 'failed']);
      assert.deepEqual(deliveries, [], 'no transport received anything');
    });
  } finally {
    seen.close();
    await api.close();
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const failures = db.prepare("SELECT engine, error_code FROM attempts WHERE state = 'failed'").all();
    assert.deepEqual(failures.map(row => ({ ...row })), [{ engine: 'claude', error_code: 'provider_unavailable' }]);
  } finally {
    db.close();
  }
});
