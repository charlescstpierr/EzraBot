import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, WEB_SEARCH, withApiCapabilities, withReadCapabilities } from '../src/admission.js';
import { createApiEngine } from '../src/api-engine.js';
import type { BuiltinRead } from '../src/builtin-reads.js';
import { createClaudeEngine } from '../src/claude-engine.js';
import { createComposioProvider, type SdkPort } from '../src/composio.js';
import { loadMascots } from '../src/domain.js';
import { createCodexEngine, type Engine } from '../src/engine.js';
import { openStore, type Store } from '../src/store.js';
import { createActionDesk } from '../src/tool-desk.js';
import type { LiveFacts } from '../src/tool-ledger.js';
import { providerOnFirstCall, type Provider } from '../src/tool-provider.js';
import { createWorker } from '../src/worker.js';
import { closeServer, listen, until } from './fixtures/channel-fakes.js';
import { ACCOUNT_A, FETCH_EMAILS, SEND_EMAIL, createFakeProvider, type FakeProvider } from './fixtures/fake-composio.js';
import { sse } from './fixtures/fake-provider.js';
import { mkdtempSync } from './fixtures/temp.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const freshPath = () => join(mkdtempSync(join(tmpdir(), 'mino-retrait-')), 'mino.sqlite');

const BOT = 'nova';
const READ = FETCH_EMAILS.slug;
const MARK = 'EXTRAIT_BRUT_H99';
const LIVE: LiveFacts = { account: ACCOUNT_A, tools: [FETCH_EMAILS, SEND_EMAIL] };
const SENDER = { kind: 'direct', accountId: 'T0RETRAIT', senderId: 'U0RETRAIT' } as const;

const HTTP_ENGINES = ['openai', 'anthropic', 'gemini', 'local'] as const;
type HttpEngine = (typeof HTTP_ENGINES)[number];
type EngineName = HttpEngine | 'codex' | 'claude';

type ModelAnswer = { tools: string[] } | { reply: string } | { status: number };

let calls = 0;
const chatEvents = (step: Exclude<ModelAnswer, { status: number }>) => [
  sse({ choices: [{ index: 0, delta: 'reply' in step ? { content: JSON.stringify({ reply: step.reply, deliverable: null }) }
    : { tool_calls: step.tools.map((name, index) => ({ index, id: `appel_${++calls}`, type: 'function', function: { name, arguments: '{"query":"boite"}' } })) } }] }),
  sse({ choices: [{ index: 0, delta: {}, finish_reason: 'reply' in step ? 'stop' : 'tool_calls' }] }),
  sse('[DONE]'),
];
const EVENTS: Record<HttpEngine, (step: Exclude<ModelAnswer, { status: number }>) => string[]> = {
  openai: chatEvents,
  local: chatEvents,
  anthropic: step => {
    const typed = (type: string, rest: object) => sse({ type, ...rest }, type);
    const blocks = 'reply' in step
      ? [{ block: { type: 'text', text: '' }, delta: { type: 'text_delta', text: JSON.stringify({ reply: step.reply, deliverable: null }) } }]
      : step.tools.map(name => ({ block: { type: 'tool_use', id: `appel_${++calls}`, name, input: {} }, delta: { type: 'input_json_delta', partial_json: '{"query":"boite"}' } }));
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
    candidates: [{ content: { role: 'model', parts: 'reply' in step ? [{ text: JSON.stringify({ reply: step.reply, deliverable: null }) }]
      : step.tools.map(name => ({ functionCall: { name, args: { query: 'boite' } } })) }, finishReason: 'STOP' }],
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

function gate() {
  let open = () => {};
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

type LabOptions = { engine?: EngineName; path?: string; steps?: ModelAnswer[]; provider?: Provider };

async function openLab(t: TestContext, options: LabOptions = {}) {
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
    prepare: () => ({
      ok: true,
      async run() {
        seen.searches += 1;
        await hold.search;
        return { kind: 'answered', reply: { success: true, text: 'résultat public' } };
      },
    }),
  };
  const store: Store = openStore({
    path, mascots, serviceTools: true, readTools: () => desk.readTools(),
    policy: withReadCapabilities(withApiCapabilities(DEFAULT_POLICY, http ? [http] : []), { webSearch: true, browser: false }),
    engines: { default: name, configured: () => [name], tools: () => [name] },
  });
  const desk = createActionDesk({
    store, provider: options.provider ?? fake, reads: [search], port: 4317, closeGraceMs: 50,
    wake: () => { if (hold.wake !== false) worker.kick(); },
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
type Lab = Awaited<ReturnType<typeof openLab>>;

const apply = (store: Store, command: Record<string, unknown> & { type: string }) => {
  const outcome = store.tools.apply({ requestId: randomUUID(), ...command } as Parameters<Store['tools']['apply']>[0], LIVE);
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
};
const grantsOf = (store: Store, botId = BOT) => store.tools.view({ state: 'ready' }).grants[botId] ?? [];
const grant = (store: Store, toolSlugs: string[], botId = BOT) => apply(store, { type: 'tools.grant', botId, accountId: ACCOUNT_A.id, toolSlugs });
const revoke = (store: Store, toolSlug = READ, botId = BOT) =>
  apply(store, { type: 'tools.revoke', botId, grantId: grantsOf(store, botId).find(candidate => candidate.toolSlug === toolSlug)?.id });
const allowByRule = (store: Store) => {
  const pin = grantsOf(store).find(candidate => candidate.toolSlug === READ);
  assert(pin);
  const outcome = store.tools.createRule({ scope: 'always', toolkit: pin.toolkit, toolSlug: READ, accountId: pin.accountId, toolVersion: pin.version, schemaSha256: pin.schemaSha256 });
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
};

const WITHDRAWALS = {
  'retrait': (store: Store) => revoke(store),
  'autre sélection': (store: Store) => grant(store, [SEND_EMAIL.slug]),
  'retrait puis nouveau droit identique': (store: Store) => { revoke(store); grant(store, [READ]); },
};
const WITHDRAWAL_NAMES = Object.keys(WITHDRAWALS) as (keyof typeof WITHDRAWALS)[];

function ask(lab: Lab, text: string): string {
  const sent = lab.store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: BOT, text, attachments: [] }, { activeWorkIds: [], entry: 'pc' });
  assert(sent.ok && sent.result.kind === 'message');
  lab.worker.kick();
  return sent.result.workId;
}
const settled = async (lab: Lab) => {
  await lab.worker.idle();
  await lab.desk.idle();
  await lab.worker.idle();
};
const workState = (store: Store, workId: string) => store.view().works.find(work => work.id === workId)?.state;
const repliesOf = (store: Store, workId: string) => store.view().messages.filter(message => message.role === 'assistant' && message.workId === workId).map(message => message.text);
const executionOf = (store: Store, workId: string) => {
  const found = store.tools.view({ state: 'ready' }).proposals.find(proposal => proposal.workId === workId)?.execution;
  assert(found, 'the call left a receipt');
  return found;
};
const WITHDRAWN_TEXT = /droit[^.]*retiré/;

function assertReceiptKept(lab: Lab, workId: string) {
  const execution = executionOf(lab.store, workId);
  assert.deepEqual([execution.state, execution.logId, execution.summary?.includes(MARK)], ['completed', 'log_retrait', true], 'the receipt of the call already gone stays readable');
  assert.equal(lab.provider.sent.length, 1, 'one call reached the service');
  assert.equal(lab.store.admission.usage().find(entry => entry.budget === 'composio')?.calls, 1, 'one call is counted');
}

async function assertNextTurnRuns(lab: Lab) {
  const before = lab.model.requests.length;
  const next = ask(lab, 'Question suivante appels : ');
  await settled(lab);
  assert.equal(workState(lab.store, next), 'done', 'the following work is not blocked');
  assert.ok(!lab.model.requests.slice(before).join().includes(MARK), 'the next turn does not carry the withdrawn result');
}

const inFlight = [
  ...WITHDRAWAL_NAMES.map(withdrawal => ['openai', withdrawal] as const),
  ...(['anthropic', 'gemini', 'local', 'codex', 'claude'] as const).map(engine => [engine, 'retrait puis nouveau droit identique'] as const),
];
for (const [engine, withdrawal] of inFlight) {
  test(`lecture automatique, ${engine} : ${withdrawal} pendant l’appel, le résultat brut ne part pas`, async (t) => {
    const lab = await openLab(t, { engine, steps: [{ tools: [READ] }] });
    grant(lab.store, [READ]);
    allowByRule(lab.store);
    const { wait, open } = gate();
    lab.provider.outcome = async () => {
      await wait;
      return { kind: 'completed', data: { extrait: MARK }, error: null, logId: 'log_retrait' };
    };
    const workId = ask(lab, `Lis mes courriels appels : ${READ}`);
    await until(() => lab.provider.sent.length === 1, 'lecture partie');
    WITHDRAWALS[withdrawal](lab.store);
    open();
    await settled(lab);
    const received = [...lab.model.requests.slice(1), ...repliesOf(lab.store, workId)].join('\n');
    assert.ok(!received.includes(MARK), 'the raw result never reached the model');
    assert.match(received, WITHDRAWN_TEXT);
    assert.partialDeepStrictEqual(executionOf(lab.store, workId), { grantWithdrawn: true });
    assert.doesNotMatch(received, /réessa|relance/i, 'nothing invites the model to read again');
    assert.equal(workState(lab.store, workId), 'done');
    assertReceiptKept(lab, workId);
    if (engine !== 'claude') await assertNextTurnRuns(lab);
  });
}

const UNRELATED = {
  'aucun retrait': () => {},
  'retrait d’un autre droit': (store: Store) => revoke(store, SEND_EMAIL.slug),
  'retrait chez un autre Bot': (store: Store) => revoke(store, READ, 'mino'),
};
const legitimate = [
  ...(Object.keys(UNRELATED) as (keyof typeof UNRELATED)[]).map(change => ['openai', change] as const),
  ...(['anthropic', 'gemini', 'local', 'codex', 'claude'] as const).map(engine => [engine, 'aucun retrait'] as const),
];
for (const [engine, change] of legitimate) {
  test(`lecture automatique, ${engine} : ${change}, le résultat arrive au modèle`, async (t) => {
    const lab = await openLab(t, { engine, steps: [{ tools: [READ] }] });
    grant(lab.store, [READ, SEND_EMAIL.slug]);
    grant(lab.store, [READ], 'mino');
    allowByRule(lab.store);
    const { wait, open } = gate();
    lab.provider.outcome = async () => {
      await wait;
      return { kind: 'completed', data: { extrait: MARK }, error: null, logId: 'log_retrait' };
    };
    const workId = ask(lab, `Lis mes courriels appels : ${READ}`);
    await until(() => lab.provider.sent.length === 1, 'lecture partie');
    UNRELATED[change](lab.store);
    open();
    await settled(lab);
    assert(!Object.hasOwn(executionOf(lab.store, workId), 'grantWithdrawn'));
    assert.ok([...lab.model.requests.slice(1), ...repliesOf(lab.store, workId)].join('\n').includes(MARK));
    assertReceiptKept(lab, workId);
  });
}

for (const engine of HTTP_ENGINES) {
  test(`${engine} : une seconde lecture lente du même groupe laisse le temps d’un retrait, le premier résultat ne part pas`, async (t) => {
    const lab = await openLab(t, { engine, steps: [{ tools: [READ, 'web_search'] }] });
    grant(lab.store, [READ]);
    allowByRule(lab.store);
    const { wait, open } = gate();
    lab.hold.search = wait;
    const workId = ask(lab, 'Lis puis cherche');
    await until(() => lab.seen.searches === 1, 'seconde lecture en cours');
    WITHDRAWALS['retrait puis nouveau droit identique'](lab.store);
    open();
    await settled(lab);
    assert.equal(lab.model.requests.length, 2);
    assert.ok(!lab.model.requests[1]?.includes(MARK), 'the raw result does not leave after the withdrawal');
    assert.match(lab.model.requests[1] ?? '', WITHDRAWN_TEXT);
    assert.match(lab.model.requests[1] ?? '', /résultat public/, 'the unrelated read still reaches the model');
    assert.equal(workState(lab.store, workId), 'done');
    assertReceiptKept(lab, workId);
  });

  test(`${engine} : un retrait pendant le renouvellement de la clé retient le résultat déjà rendu au moteur`, async (t) => {
    const lab = await openLab(t, { engine, steps: [{ tools: [READ] }] });
    grant(lab.store, [READ]);
    allowByRule(lab.store);
    const { wait, open } = gate();
    lab.provider.outcome = () => {
      lab.hold.key = wait;
      return { kind: 'completed', data: { extrait: MARK }, error: null, logId: 'log_retrait' };
    };
    const workId = ask(lab, 'Lis mes courriels');
    await until(() => lab.seen.keys === 1, 'clé en renouvellement');
    WITHDRAWALS['retrait puis nouveau droit identique'](lab.store);
    open();
    await settled(lab);
    assert.equal(lab.model.requests.length, 2);
    assert.ok(!lab.model.requests[1]?.includes(MARK), 'the raw result does not leave after the withdrawal');
    assert.equal(workState(lab.store, workId), 'done');
    assertReceiptKept(lab, workId);
  });

  test(`${engine} : un résultat déjà transmis ne repart pas dans la requête suivante du tour après un retrait`, async (t) => {
    const lab = await openLab(t, { engine, steps: [{ tools: [READ] }, { tools: ['web_search'] }] });
    grant(lab.store, [READ]);
    allowByRule(lab.store);
    const { wait, open } = gate();
    lab.hold.search = wait;
    const workId = ask(lab, 'Lis puis cherche');
    await until(() => lab.seen.searches === 1, 'deuxième tour d’outils en cours');
    assert.ok(lab.model.requests[1]?.includes(MARK), 'the right was still active when the second request left');
    WITHDRAWALS['retrait puis nouveau droit identique'](lab.store);
    open();
    await settled(lab);
    assert.equal(lab.model.requests.length, 3);
    assert.ok(!lab.model.requests[2]?.includes(MARK), 'the raw result does not leave after the withdrawal');
    assert.match(lab.model.requests[2] ?? '', WITHDRAWN_TEXT);
    assert.equal(workState(lab.store, workId), 'done');
    assertReceiptKept(lab, workId);
  });
}

async function proposeReadForApproval(lab: Lab): Promise<{ workId: string; approve(): void }> {
  grant(lab.store, [READ, SEND_EMAIL.slug]);
  const workId = ask(lab, 'Lis mes courriels');
  await settled(lab);
  const proposal = lab.store.tools.view({ state: 'ready' }).proposals.find(candidate => candidate.workId === workId);
  assert(proposal);
  return {
    workId,
    approve() {
      apply(lab.store, { type: 'tools.approve', proposalId: proposal.id, fingerprint: proposal.fingerprint });
      lab.desk.kick();
    },
  };
}
const PROPOSES: ModelAnswer[] = [{ tools: [READ] }, { reply: 'Je propose cette lecture.' }];

function assertReportClosed(lab: Lab, workId: string, transmitted = 0) {
  assert.equal(lab.model.requests.filter(request => request.includes(MARK)).length, transmitted, 'the result went out no more');
  assertReceiptKept(lab, workId);
  const execution = executionOf(lab.store, workId);
  assert.partialDeepStrictEqual(execution, { report: 'suppressed', reportBlocked: 'grant_withdrawn' }, 'the PC knows why no report comes');
  assert.equal(workState(lab.store, workId), 'done', 'the answered work keeps its state');
  const retry = lab.store.tools.apply({ type: 'tools.report.retry', requestId: randomUUID(), executionId: execution.id }, null);
  assert(!retry.ok);
  assert.match(retry.message, WITHDRAWN_TEXT);
}

for (const withdrawal of WITHDRAWAL_NAMES) {
  test(`lecture approuvée à la main : ${withdrawal} pendant l’appel, aucun compte rendu ne transmet le résultat`, async (t) => {
    const lab = await openLab(t, { steps: [...PROPOSES] });
    const { workId, approve } = await proposeReadForApproval(lab);
    const { wait, open } = gate();
    lab.provider.outcome = async () => {
      await wait;
      return { kind: 'completed', data: { extrait: MARK }, error: null, logId: 'log_retrait' };
    };
    approve();
    await until(() => lab.provider.sent.length === 1, 'lecture partie');
    WITHDRAWALS[withdrawal](lab.store);
    open();
    await settled(lab);
    assertReportClosed(lab, workId);
    await assertNextTurnRuns(lab);
  });

  test(`reçu en file : ${withdrawal}, le compte rendu ne part pas et la suite avance`, async (t) => {
    const lab = await openLab(t, { steps: [...PROPOSES] });
    const { workId, approve } = await proposeReadForApproval(lab);
    lab.hold.wake = false;
    approve();
    await lab.desk.idle();
    assert.equal(executionOf(lab.store, workId).report, 'queued');
    WITHDRAWALS[withdrawal](lab.store);
    lab.hold.wake = true;
    await assertNextTurnRuns(lab);
    assertReportClosed(lab, workId);
  });

  test(`compte rendu qui attend la clé : ${withdrawal}, la requête ne part pas et ne reste pas en échec`, async (t) => {
    const lab = await openLab(t, { steps: [...PROPOSES] });
    const { workId, approve } = await proposeReadForApproval(lab);
    const { wait, open } = gate();
    lab.hold.key = wait;
    approve();
    await until(() => lab.seen.keys === 1, 'clé en renouvellement');
    assert.equal(executionOf(lab.store, workId).report, 'running');
    WITHDRAWALS[withdrawal](lab.store);
    const pending = executionOf(lab.store, workId);
    open();
    assert.partialDeepStrictEqual(pending, { grantWithdrawn: true });
    await settled(lab);
    assertReportClosed(lab, workId);
    await assertNextTurnRuns(lab);
  });
}

test('la carte distingue un compte rendu déjà annulé du droit retiré ensuite', async (t) => {
  const lab = await openLab(t, { steps: [...PROPOSES] });
  const { workId, approve } = await proposeReadForApproval(lab);
  const { wait, open } = gate();
  lab.model.hold.answer = wait;
  approve();
  await until(() => lab.model.requests.some(request => request.includes(MARK)), 'compte rendu parti');
  const command = { type: 'work.cancel', requestId: randomUUID(), workId } as const;
  const cancelled = lab.store.dispatch(command, { activeWorkIds: lab.worker.activeWorkIds, entry: 'pc' });
  lab.worker.sync();
  open();
  await settled(lab);
  assert(cancelled.ok);
  const before = executionOf(lab.store, workId);
  assert.equal(before.report, 'suppressed');
  revoke(lab.store);
  const after = executionOf(lab.store, workId);
  assert.deepEqual(after, { ...before, grantWithdrawn: true });
  assert.equal(lab.model.requests.filter(request => request.includes(MARK)).length, 1);
});

test('un compte rendu en échec se ferme au retrait, et sa relance est refusée avec la raison', async (t) => {
  const lab = await openLab(t, { steps: [...PROPOSES, { status: 500 }] });
  const { workId, approve } = await proposeReadForApproval(lab);
  approve();
  await until(() => executionOf(lab.store, workId).report === 'failed', 'compte rendu en échec');
  WITHDRAWALS['retrait puis nouveau droit identique'](lab.store);
  assertReportClosed(lab, workId, 1);
  await assertNextTurnRuns(lab);
});

test('un compte rendu relancé puis retiré avant son départ ne transmet rien de plus', async (t) => {
  const lab = await openLab(t, { steps: [...PROPOSES, { status: 500 }] });
  const { workId, approve } = await proposeReadForApproval(lab);
  approve();
  await until(() => executionOf(lab.store, workId).report === 'failed', 'compte rendu en échec');
  await settled(lab);
  const { wait, open } = gate();
  lab.hold.key = wait;
  apply(lab.store, { type: 'tools.report.retry', executionId: executionOf(lab.store, workId).id });
  lab.worker.kick();
  await until(() => lab.seen.keys === 1, 'clé en renouvellement');
  revoke(lab.store);
  open();
  await settled(lab);
  assertReportClosed(lab, workId, 1);
});

for (const [moment, sql] of [
  ['laissé en file par une version antérieure', `UPDATE tool_executions SET report = 'queued'`],
  ['laissé en échec par une version antérieure', `UPDATE tool_executions SET report = 'failed'`],
  ['interrompu pendant son tour', `UPDATE tool_executions SET report = 'running', report_from = 'done'`],
] as const) {
  test(`après fermeture et réouverture, un compte rendu ${moment} ne ressuscite pas un droit retiré`, async (t) => {
    const first = await openLab(t, { steps: [...PROPOSES] });
    const { workId, approve } = await proposeReadForApproval(first);
    first.hold.wake = false;
    approve();
    await first.desk.idle();
    WITHDRAWALS['retrait puis nouveau droit identique'](first.store);
    await first.close();
    const raw = new DatabaseSync(first.path);
    raw.exec(sql);
    raw.close();
    const lab = await openLab(t, { path: first.path });
    lab.store.recoverInterrupted();
    lab.worker.kick();
    await settled(lab);
    assert.deepEqual(lab.model.requests, [], 'nothing leaves at the restart');
    assert.partialDeepStrictEqual(executionOf(lab.store, workId), { state: 'completed', report: 'suppressed', reportBlocked: 'grant_withdrawn' });
    await assertNextTurnRuns(lab);
  });
}

test('un compte rendu en file sans retrait part après la réouverture, même si un autre droit est retiré', async (t) => {
  const first = await openLab(t, { steps: [...PROPOSES] });
  const { workId, approve } = await proposeReadForApproval(first);
  first.hold.wake = false;
  approve();
  await first.desk.idle();
  revoke(first.store, SEND_EMAIL.slug);
  await first.close();
  const lab = await openLab(t, { path: first.path, steps: [{ reply: 'Voici le compte rendu.' }] });
  lab.store.recoverInterrupted();
  lab.worker.kick();
  await settled(lab);
  assert.ok(lab.model.requests[0]?.includes(MARK));
  assert.equal(executionOf(lab.store, workId).report, 'done');
  assert.equal(repliesOf(lab.store, workId).at(-1), 'Voici le compte rendu.');
});

test('un retrait après le départ du compte rendu garde la réponse déjà demandée', async (t) => {
  const lab = await openLab(t, { steps: [...PROPOSES, { reply: 'Voici le compte rendu.' }] });
  const { workId, approve } = await proposeReadForApproval(lab);
  const { wait, open } = gate();
  lab.model.hold.answer = wait;
  approve();
  await until(() => lab.model.requests.some(request => request.includes(MARK)), 'compte rendu parti');
  revoke(lab.store);
  open();
  await settled(lab);
  assertReceiptKept(lab, workId);
  assert.equal(executionOf(lab.store, workId).report, 'done');
  assert.equal(repliesOf(lab.store, workId).at(-1), 'Voici le compte rendu.');
});

function composioWithStepTrace(onStep: (step: string) => void) {
  const steps: string[] = [];
  const counts = new Map<string, number>();
  const step = (name: string) => {
    const n = (counts.get(name) ?? 0) + 1;
    counts.set(name, n);
    steps.push(`${name} ${n}`);
    onStep(`${name} ${n}`);
  };
  type Accounts = Awaited<ReturnType<SdkPort['connectedAccounts']['list']>>;
  const account: Accounts['items'][number] = {
    id: ACCOUNT_A.id, alias: ACCOUNT_A.alias, status: 'ACTIVE', statusReason: null, isDisabled: false, toolkit: { slug: 'gmail' },
    authConfig: { id: 'ac_1', isComposioManaged: true, isDisabled: false }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', data: {},
  };
  const sdk: SdkPort = {
    authConfigs: { list: async () => ({ items: [], nextCursor: null, totalPages: 1 }) },
    connectedAccounts: { list: async ({ cursor } = {}) => {
      step('comptes');
      return cursor ? { items: [account], nextCursor: null, totalPages: 2 } : { items: [], nextCursor: 'page-2', totalPages: 2 };
    } },
    sessions: { create: async () => {
      step('session');
      return {
        sessionId: 'session-synthetique',
        authorize: async () => { throw new Error('non prévu'); },
        execute: async () => {
          step('exécution');
          return { data: { extrait: MARK }, error: null, logId: 'log_retrait', resultType: 'completed' };
        },
      };
    } },
    tools: { getRawToolRouterSessionTools: async () => {
      step('catalogue');
      return [{
        slug: READ, name: FETCH_EMAILS.name, version: FETCH_EMAILS.version ?? '', description: FETCH_EMAILS.description,
        toolkit: { slug: 'gmail', name: 'Gmail' }, inputParameters: FETCH_EMAILS.inputSchema as { type: 'object' },
      }];
    } },
  };
  const provider = providerOnFirstCall(async () => {
    step('chargement');
    return createComposioProvider({ sdk, ownerId: 'proprietaire-synthetique' });
  });
  return { provider, steps };
}

const INLINE_STEPS = ['chargement 1', 'comptes 1', 'comptes 2', 'session 1', 'catalogue 1', 'session 2', 'catalogue 2', 'exécution 1'];
for (const right of ['droit', 'désignation'] as const) {
  for (const moment of [...INLINE_STEPS.slice(0, -1), 'aucun']) {
    test(`lecture automatique : retrait (${right}) pendant « ${moment} », aucune consultation suivante`, async (t) => {
      const { provider, steps } = composioWithStepTrace(step => {
        if (step !== moment) return;
        if (right === 'droit') WITHDRAWALS['retrait puis nouveau droit identique'](lab.store);
        else lab.store.channels.replaceDesignations('slack', SENDER.accountId, []);
      });
      const lab = await openLab(t, { provider });
      grant(lab.store, [READ]);
      allowByRule(lab.store);
      lab.store.channels.replaceDesignations('slack', SENDER.accountId, [SENDER.senderId]);
      const sent = lab.store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: BOT, text: 'Lis mes courriels', attachments: [] },
        { activeWorkIds: [], channelKind: 'slack', channelConversation: SENDER, entry: 'channel', transport: randomUUID() });
      assert(sent.ok);
      const claim = lab.store.claimNext('chat');
      assert(claim && lab.store.depart(claim).ok);
      const reply = await lab.desk.forClaim(claim)!.call({ callId: 'lecture', tool: READ, arguments: { query: 'boite' } }, new AbortController().signal);
      assert.deepEqual(steps, moment === 'aucun' ? INLINE_STEPS : INLINE_STEPS.slice(0, INLINE_STEPS.indexOf(moment) + 1));
      assert.deepEqual([reply.success, reply.text.includes(MARK)], moment === 'aucun' ? [true, true] : [false, false]);
      if (moment !== 'aucun') assert.match(reply.text, /retiré/);
    });
  }
}

const MANUAL_STEPS = ['chargement 1', 'comptes 1', 'comptes 2', 'session 1', 'catalogue 1', 'exécution 1'];
for (const moment of [...MANUAL_STEPS.slice(0, -1), 'aucun']) {
  test(`lecture approuvée à la main : retrait pendant « ${moment} », la lecture ne part pas`, async (t) => {
    const { provider, steps } = composioWithStepTrace(step => {
      if (step === moment) WITHDRAWALS['retrait puis nouveau droit identique'](lab.store);
    });
    const lab = await openLab(t, { provider, steps: [...PROPOSES] });
    const { workId, approve } = await proposeReadForApproval(lab);
    approve();
    await settled(lab);
    assert.deepEqual(steps, moment === 'aucun' ? MANUAL_STEPS : MANUAL_STEPS.slice(0, MANUAL_STEPS.indexOf(moment) + 1));
    const execution = executionOf(lab.store, workId);
    assert.deepEqual([execution.state, execution.category, execution.report],
      moment === 'aucun' ? ['completed', null, 'done'] : ['voided', 'grant_changed', 'none']);
    await assertNextTurnRuns(lab);
  });
}

test('après un retrait, les réglages du PC consultent encore le compte et son catalogue', async (t) => {
  const { provider, steps } = composioWithStepTrace(() => {});
  const lab = await openLab(t, { provider });
  grant(lab.store, [READ]);
  revoke(lab.store);
  const listed = await lab.desk.route({ method: 'GET', route: 'available', query: new URLSearchParams({ accountId: ACCOUNT_A.id }), body: null });
  assert.equal(listed?.status, 200, JSON.stringify(listed));
  const granted = await lab.desk.route({
    method: 'POST', route: 'commands', query: new URLSearchParams(),
    body: { type: 'tools.grant', requestId: randomUUID(), botId: BOT, accountId: ACCOUNT_A.id, toolSlugs: [READ] },
  });
  assert.equal(granted?.status, 200, JSON.stringify(granted));
  assert.deepEqual(steps, ['chargement 1', 'session 1', 'catalogue 1', 'comptes 1', 'comptes 2', 'session 2', 'catalogue 2']);
  assert.equal(grantsOf(lab.store).length, 1);
});
