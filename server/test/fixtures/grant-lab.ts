import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, WEB_SEARCH, withApiCapabilities, withReadCapabilities } from '../../src/admission.js';
import { createApiEngine } from '../../src/api-engine.js';
import type { BuiltinRead } from '../../src/builtin-reads.js';
import { createClaudeEngine } from '../../src/claude-engine.js';
import { loadMascots } from '../../src/domain.js';
import { createCodexEngine, type Engine } from '../../src/engine.js';
import { openStore, type Store } from '../../src/store.js';
import { createActionDesk } from '../../src/tool-desk.js';
import type { LiveFacts } from '../../src/tool-ledger.js';
import type { Provider } from '../../src/tool-provider.js';
import { createWorker } from '../../src/worker.js';
import { closeServer, listen } from './channel-fakes.js';
import { ACCOUNT_A, FETCH_EMAILS, SEND_EMAIL, createFakeProvider } from './fake-composio.js';
import { sse } from './fake-provider.js';
import { mkdtempSync } from './temp.js';

const mascots = loadMascots(new URL('../../../assets/mascots.json', import.meta.url));
const fixture = (name: string) => fileURLToPath(new URL(`./${name}`, import.meta.url));
export const freshPath = () => join(mkdtempSync(join(tmpdir(), 'mino-retrait-')), 'mino.sqlite');

export const BOT = 'nova';
export const READ = FETCH_EMAILS.slug;
export const MARK = 'EXTRAIT_BRUT_H99';
export const LIVE: LiveFacts = { account: ACCOUNT_A, tools: [FETCH_EMAILS, SEND_EMAIL] };
export const SENDER = { kind: 'direct', accountId: 'T0RETRAIT', senderId: 'U0RETRAIT' } as const;

export const HTTP_ENGINES = ['openai', 'anthropic', 'gemini', 'local'] as const;
type HttpEngine = (typeof HTTP_ENGINES)[number];
export type EngineName = HttpEngine | 'codex' | 'claude';

type Deliverable = { title: string; body: string };
type ToolRound = { tools: string[]; query?: string; text?: string };
type FinalReply = { reply: string; deliverable?: Deliverable };
export type ModelAnswer = ToolRound | FinalReply | { status: number };
type Streamed = ToolRound | FinalReply;

const replyJson = (step: FinalReply) => JSON.stringify({ reply: step.reply, deliverable: step.deliverable ?? null });
const argumentsOf = (step: ToolRound) => ({ query: step.query ?? 'boite' });

let calls = 0;
const chatEvents = (step: Streamed) => [
  sse({ choices: [{ index: 0, delta: 'reply' in step ? { content: replyJson(step) }
    : { ...(step.text ? { content: step.text } : {}), tool_calls: step.tools.map((name, index) => ({ index, id: `appel_${++calls}`, type: 'function', function: { name, arguments: JSON.stringify(argumentsOf(step)) } })) } }] }),
  sse({ choices: [{ index: 0, delta: {}, finish_reason: 'reply' in step ? 'stop' : 'tool_calls' }] }),
  sse('[DONE]'),
];
const EVENTS: Record<HttpEngine, (step: Streamed) => string[]> = {
  openai: chatEvents,
  local: chatEvents,
  anthropic: step => {
    const typed = (type: string, rest: object) => sse({ type, ...rest }, type);
    const said = (text: string) => ({ block: { type: 'text', text: '' }, delta: { type: 'text_delta', text } });
    const blocks = 'reply' in step ? [said(replyJson(step))] : [
      ...(step.text ? [said(step.text)] : []),
      ...step.tools.map(name => ({ block: { type: 'tool_use', id: `appel_${++calls}`, name, input: {} }, delta: { type: 'input_json_delta', partial_json: JSON.stringify(argumentsOf(step)) } })),
    ];
    return [
      typed('message_start', { message: { id: 'msg', model: 'claude-sonnet-5-5', usage: { input_tokens: 1, output_tokens: 1 } } }),
      ...blocks.flatMap(({ block, delta }, index) => [
        typed('content_block_start', { index, content_block: block }), typed('content_block_delta', { index, delta }), typed('content_block_stop', { index }),
      ]),
      typed('message_delta', { delta: { stop_reason: 'reply' in step ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 1 } }),
      typed('message_stop', {}),
    ];
  },
  gemini: step => [sse({
    candidates: [{ content: { role: 'model', parts: 'reply' in step ? [{ text: replyJson(step) }]
      : [...(step.text ? [{ text: step.text }] : []), ...step.tools.map(name => ({ functionCall: { name, args: argumentsOf(step) } }))] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
  })],
};

async function startModel(engine: HttpEngine, steps: ModelAnswer[]) {
  const requests: string[] = [];
  const hold: { answer?: Promise<void> } = {};
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += String(chunk); });
    req.on('end', () => void (async () => {
      if (req.method === 'GET') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'modele-synthetique' }] }));
      requests.push(body);
      const step = steps.shift() ?? { reply: 'Terminé.' };
      await hold.answer;
      if ('status' in step) return void res.writeHead(step.status, { 'content-type': 'application/json' }).end('{}');
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(EVENTS[engine](step).join(''));
    })());
  });
  return { requests, hold, baseUrl: await listen(server), close: () => closeServer(server) };
}

export function gate() {
  let open = () => {};
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

type LabOptions = { engine?: EngineName; path?: string; steps?: ModelAnswer[]; provider?: Provider; missions?: Parameters<typeof openStore>[0]['missionContext']; now?: () => string };

export async function openLab(t: TestContext, options: LabOptions = {}) {
  const name = options.engine ?? 'openai';
  const http = HTTP_ENGINES.find(candidate => candidate === name);
  const path = options.path ?? freshPath();
  const workDir = mkdtempSync(join(tmpdir(), 'mino-retrait-moteur-'));
  const model = await startModel(http ?? 'openai', options.steps ?? []);
  const fake = createFakeProvider();
  fake.accounts.set(ACCOUNT_A.id, { ...ACCOUNT_A });
  fake.outcome = () => ({ kind: 'completed', data: { extrait: MARK }, error: null, logId: 'log_retrait' });
  const hold: { key?: Promise<void>; search?: Promise<void>; wake?: boolean } = {};
  const seen = { keys: 0, searches: 0 };
  const timing = { workDir, turnTimeoutMs: 10_000, interruptGraceMs: 300 };
  const engine: Engine = http
    ? createApiEngine({
      provider: http, apiKey: 'cle-synthetique', baseUrl: model.baseUrl,
      getApiKey: async () => {
        if (hold.key) seen.keys += 1;
        await hold.key;
        return 'cle-synthetique';
      },
    })
    : name === 'claude'
      ? createClaudeEngine({ command: process.execPath, args: [fixture('fake-claude.js'), 'mcp'], ...timing })
      : createCodexEngine({ command: process.execPath, args: [fixture('fake-app-server.js'), 'tool-loop'], clientVersion: 'test', requestTimeoutMs: 5000, dynamicTools: true, ...timing });
  const search: BuiltinRead = {
    toolkit: 'builtin:web', capability: WEB_SEARCH, revision: 'web_search:synthetique',
    spec: { name: 'web_search', description: 'Recherche synthétique.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
    prepare: args => ({
      ok: true,
      async run() {
        seen.searches += 1;
        await hold.search;
        return { kind: 'answered', reply: { success: true, text: JSON.stringify({ args, result: 'résultat public' }) } };
      },
    }),
  };
  const store: Store = openStore({
    path, mascots, serviceTools: true, ...(options.missions ? { missionContext: options.missions } : {}), ...(options.now ? { now: options.now } : {}), readTools: () => desk.readTools(),
    policy: withReadCapabilities(withApiCapabilities(DEFAULT_POLICY, http ? [http] : []), { webSearch: true, browser: false }),
    engines: { default: name, configured: () => [name], tools: () => [name] },
  });
  const desk = createActionDesk({
    store, provider: options.provider ?? fake, reads: [search], port: 4317, closeGraceMs: 50,
    wake: () => { if (hold.wake !== false) worker.sync(); },
  });
  const worker = createWorker({ store, engines: { chat: engine, doc: engine }, tools: desk });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await worker.close();
    await desk.close();
    await engine.close();
    store.close();
    await model.close();
  };
  t.after(close);
  return { path, store, desk, worker, model, provider: fake, hold, seen, close };
}
export type Lab = Awaited<ReturnType<typeof openLab>>;

export const apply = (store: Store, command: Record<string, unknown> & { type: string }) => {
  const outcome = store.tools.apply({ requestId: randomUUID(), ...command } as Parameters<Store['tools']['apply']>[0], LIVE);
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
};
export const grantsOf = (store: Store, botId = BOT) => store.tools.view({ state: 'ready' }).grants[botId] ?? [];
export const grant = (store: Store, toolSlugs: string[], botId = BOT) => apply(store, { type: 'tools.grant', botId, accountId: ACCOUNT_A.id, toolSlugs });
export const revoke = (store: Store, toolSlug = READ, botId = BOT) =>
  apply(store, { type: 'tools.revoke', botId, grantId: grantsOf(store, botId).find(candidate => candidate.toolSlug === toolSlug)?.id });
export const allowByRule = (store: Store, botId = BOT) => {
  const pin = grantsOf(store, botId).find(candidate => candidate.toolSlug === READ);
  assert(pin);
  const outcome = store.tools.createRule({ scope: 'always', toolkit: pin.toolkit, toolSlug: READ, accountId: pin.accountId, toolVersion: pin.version, schemaSha256: pin.schemaSha256 });
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
};

type Asked = { botId?: string; threadId?: string; source?: { workId: string; versionId: string } };
export function ask(lab: Lab, text: string, asked: Asked = {}): string {
  const sent = lab.store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: BOT, text, attachments: [], ...asked }, { activeWorkIds: [], entry: 'pc' });
  assert(sent.ok && sent.result.kind === 'message', JSON.stringify(sent));
  lab.worker.kick();
  return sent.result.workId;
}
export const settled = async (lab: Lab) => {
  await lab.worker.idle();
  await lab.desk.idle();
  await lab.worker.idle();
};
export const workState = (store: Store, workId: string) => store.view().works.find(work => work.id === workId)?.state;
export const repliesOf = (store: Store, workId: string) => store.view().messages.filter(message => message.role === 'assistant' && message.workId === workId).map(message => message.text);
