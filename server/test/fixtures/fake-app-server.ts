import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';

// Test-only stand-in for `codex app-server`, driven by a scenario name.
// Mino spawns it as `node fake-app-server.js <scenario> app-server --listen stdio:// --disable …`.
const named = process.argv[2] ?? 'reply';
const oneRead = named.startsWith('one-read:');
let late = /^late-reply:(initialize|thread\/start|turn\/start):(\d{1,4})$/.exec(named);
const scenario = late ? 'reply' : oneRead ? named.slice('one-read:'.length) : named;
const args = process.argv.slice(3);
const disabled = new Set<string>();
args.forEach((arg, i) => {
  const next = args[i + 1];
  if (arg === '--disable' && next) disabled.add(next);
});

// `mcp-helper`: the unmasked start leaves a process that ignores SIGTERM; the masked start notes in the RPC probe if it still runs.
// `mcp-immortal`: the unmasked start lists, under MINO_TEST_PROC_DIR, a child that never ends.
const helperFile = process.env.MINO_TEST_HELPER_PID;
const unmasked = !args.includes('mcp_servers.paper.enabled=false');
if (scenario === 'mcp-helper' && helperFile && unmasked) {
  const helper = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(helperFile, String(helper.pid));
}
if (scenario === 'mcp-helper' && helperFile && !unmasked && process.env.MINO_TEST_RPC_PROBE) {
  let state = 'gone';
  try { state = readFileSync(`/proc/${readFileSync(helperFile, 'utf8')}/stat`, 'utf8').split(') ')[1]?.[0] ?? 'gone'; } catch { /* gone */ }
  if (state !== 'Z' && state !== 'gone') appendFileSync(process.env.MINO_TEST_RPC_PROBE, 'helper-alive\n');
}
const procDir = process.env.MINO_TEST_PROC_DIR;
if (scenario === 'mcp-immortal' && procDir && unmasked) {
  mkdirSync(join(procDir, '4194999'), { recursive: true });
  writeFileSync(join(procDir, '4194999', 'stat'), `4194999 (mcp) S ${process.pid} ${Array<string>(17).fill('0').join(' ')} 12345 0 0\n`);
}

const slowExit = process.env.MINO_TEST_SLOW_EXIT;
if (slowExit) {
  appendFileSync(slowExit, `${process.pid}\n`);
  process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200));
}

const envProbe = process.env.MINO_TEST_ENV_PROBE;
if (envProbe) writeFileSync(envProbe, JSON.stringify(Object.keys(process.env).filter(name => /composio|honcho|web_search|brave|tavily|^(?:OPENAI|ANTHROPIC|GEMINI)_API_KEY$|^MINO_(?:OPENAI|ANTHROPIC|GEMINI)_BASE_URL$/i.test(name))));

let turnLines: string[] | null = null;
const send = (value: unknown) => {
  const line = JSON.stringify(value) + '\n';
  if (turnLines) turnLines.push(line);
  else process.stdout.write(line);
};
const notify = (method: string, params: unknown) => send({ method, params });
let serverRequestId = 1000;
let activeTurn: { threadId: string; turnId: string } | null = null;
let lastCompleted: { threadId: string; turnId: string } | null = null;
let experimentalApi = false;
/** Tools registered on each thread, as the real App Server keeps them. */
const threadTools = new Map<string, string[]>();
/** Requests this fake sent to Mino and the answers it got back, so a scenario can wait for the real answer. */
const answers = new Map<string | number, { count: number; settle: (answer: Record<string, unknown>) => void }>();
/** Report turns already failed once, for a request that asks for a fragile report. */
const fragileReports = new Set<string>();
const unsubscribed = new Set<string>();
const NO_ANSWER = Symbol('no answer');
let lastTurnStartId: unknown = null;

/** What the default model takes as input, such as `["text","image"]`. Unset, it says nothing, like an older Codex. */
const modalities = process.env.MINO_TEST_MODALITIES;
const MODELS = [
  { id: 'fake-sol', displayName: 'Fake Sol', hidden: false, isDefault: true, ...(modalities ? { inputModalities: JSON.parse(modalities) as string[] } : {}), supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'low', serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x' }] },
  { id: 'fake-hidden', displayName: 'Hidden', hidden: true, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }], defaultReasoningEffort: 'low', serviceTiers: [] },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function complete(threadId: string, turnId: string, status: string, error: unknown = null) {
  lastCompleted = { threadId, turnId };
  notify('turn/completed', { threadId, turn: { id: turnId, status, error, items: [] } });
  if (turnLines) process.stdout.write(turnLines.join(''));
  turnLines = null;
  activeTurn = null;
}

function agentMessage(threadId: string, turnId: string, text: string) {
  notify('item/started', { threadId, turnId, item: { type: 'reasoning', id: 'r1', summary: [], content: [] } });
  notify('item/completed', { threadId, turnId, item: { type: 'reasoning', id: 'r1', summary: [], content: [] } });
  notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id: 'm1', text: '' } });
  notify('item/agentMessage/delta', { threadId, turnId, itemId: 'm1', delta: text.slice(0, 5) });
  notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'm1', text } });
}

function counts(base: number) {
  return { inputTokens: base, cachedInputTokens: base / 2, cacheWriteInputTokens: 0, outputTokens: base / 10, reasoningOutputTokens: base / 20, totalTokens: base + base / 10 };
}

function usage(threadId: string, turnId: string, total: number, last = total) {
  notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last: counts(last), total: counts(total), modelContextWindow: 258400 } });
}

function streamed(threadId: string, turnId: string, text: string, pieces: number, everyMs: number, done: () => void, mayEnd = () => true) {
  notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id: 'm-stream', text: '' } });
  const size = Math.ceil(text.length / pieces);
  let at = 0;
  const tick = () => {
    if (activeTurn?.turnId !== turnId) return;
    if (at + size >= text.length && !mayEnd()) {
      setTimeout(tick, everyMs).unref();
      return;
    }
    notify('item/agentMessage/delta', { threadId, turnId: 'turn-elsewhere', itemId: 'm-stream', delta: 'BRUIT' });
    notify('item/agentMessage/delta', { threadId: 'thread-elsewhere', turnId, itemId: 'm-stream', delta: 'BRUIT' });
    notify('item/agentMessage/delta', { threadId, turnId, itemId: 'm-stream', delta: text.slice(at, at + size) });
    at += size;
    if (at < text.length) {
      setTimeout(tick, everyMs);
      return;
    }
    notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'm-stream', text } });
    done();
  };
  tick();
}

const STREAMED = JSON.stringify({ reply: 'Plan prêt 🌱.', deliverable: { title: 'Plan « été »', body: '# Plan\n\n' + Array.from({ length: 12 }, (_, i) => `- Étape ${i + 1} : préparer \"la suite\" \\ ${'é'.repeat(i)}`).join('\n') } });

const REPLY = JSON.stringify({ reply: 'Bonjour depuis le faux moteur.', deliverable: null });

const STALE_TURN = 'turn-stale';
const MAIL = { to: 'personne@exemple.invalid', subject: 'Bonjour', body: 'Texte synthétique du faux moteur.' };

function emitStaleTurnBeforeReply(threadId: string, ends: boolean) {
  notify('turn/started', { threadId, turn: { id: STALE_TURN, status: 'inProgress', items: [] } });
  agentMessage(threadId, STALE_TURN, JSON.stringify({ reply: 'RÉPONSE_PÉRIMÉE', deliverable: null }));
  usage(threadId, STALE_TURN, 9000);
  if (ends) notify('turn/completed', { threadId, turn: { id: STALE_TURN, status: 'completed', error: null, items: [] } });
}

const foreignError = (threadId: string) =>
  notify('error', { threadId, turnId: STALE_TURN, willRetry: false, error: { message: 'raw upstream text', codexErrorInfo: 'usageLimitExceeded' } });
const reroute = (threadId: string, turnId?: string) =>
  notify('model/rerouted', { threadId, ...(turnId === undefined ? {} : { turnId }), fromModel: 'fake-sol', toModel: 'fake-other', reason: 'highRiskCyberActivity' });

function replyBeforeStandardTurn(threadId: string, turnId: string): { turn: { id: string; status: string; items: [] } } | null {
  const answer = (id: string) => ({ turn: { id, status: 'inProgress', items: [] as [] } });
  switch (scenario) {
    case 'after-end':
      agentMessage(threadId, turnId, JSON.stringify({ reply: 'AVANT_FIN', deliverable: null }));
      complete(threadId, turnId, 'completed');
      agentMessage(threadId, turnId, JSON.stringify({ reply: 'APRES_FIN', deliverable: null }));
      foreignError(threadId);
      usage(threadId, turnId, 800);
      return answer(turnId);
    case 'malformed-end-early':
      agentMessage(threadId, turnId, REPLY);
      notify('turn/completed', { threadId, turn: { id: turnId } });
      return answer(turnId);
    case 'malformed-end-then-text':
      agentMessage(threadId, turnId, REPLY);
      notify('turn/completed', { threadId, turn: { id: turnId } });
      agentMessage(threadId, turnId, JSON.stringify({ reply: 'APRES_FIN_ILLISIBLE', deliverable: null }));
      return answer(turnId);
    case 'malformed-end-early-usage':
      agentMessage(threadId, turnId, REPLY);
      usage(threadId, turnId, 700);
      notify('turn/completed', { threadId, turn: { id: turnId } });
      return answer(turnId);
    case 'blocked-then-malformed-end':
      notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'c1', command: 'ls' } });
      notify('turn/completed', { threadId, turn: { id: turnId } });
      return answer(turnId);
    case 'reroute-then-malformed-end':
      reroute(threadId, turnId);
      notify('turn/completed', { threadId, turn: { id: turnId } });
      return answer(turnId);
    case 'blocked-then-end':
      notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'c1', command: 'ls' } });
      complete(threadId, turnId, 'completed');
      return answer(turnId);
    case 'blank-end-then-end':
      agentMessage(threadId, turnId, REPLY);
      notify('turn/completed', { threadId, turn: { id: '   ' } });
      complete(threadId, turnId, 'completed');
      return answer(turnId);
    case 'malformed-end-after-end':
      agentMessage(threadId, turnId, REPLY);
      complete(threadId, turnId, 'completed');
      notify('turn/completed', { threadId, turn: { id: turnId } });
      return answer(turnId);
    case 'malformed-foreign-end-early':
      notify('turn/completed', { threadId, turn: { id: STALE_TURN } });
      return null;
    case 'blocked-then-text':
      notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'c1', command: 'ls' } });
      agentMessage(threadId, turnId, REPLY);
      return answer(turnId);
    case 'blank-turn-usage':
      usage(threadId, '  ', 9000);
      return answer('  ');
    case 'foreign-error':
      foreignError(threadId);
      return null;
    case 'foreign-reroute':
      reroute(threadId, STALE_TURN);
      return null;
    case 'foreign-end-deaf':
      emitStaleTurnBeforeReply(threadId, true);
      return null;
    default:
      return null;
  }
}

/** With MINO_TEST_TOOL_ANSWERS, each tool answer is appended to that file with its call id, as Mino sent it. */
const answersProbe = process.env.MINO_TEST_TOOL_ANSWERS;

function ask(id: string | number, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise(resolve => {
    const settle = (answer: Record<string, unknown>) => {
      if (answersProbe && method === 'item/tool/call') appendFileSync(answersProbe, JSON.stringify({ callId: params.callId, result: answer.result }) + '\n');
      resolve(answer);
    };
    answers.set(id, { count: 0, settle });
    send({ id, method, params });
  });
}

const sourceText = (input: string): string | null => /Texte complet :\n([\s\S]*?)\n--- fin de la version source ---/.exec(input)?.[1] ?? null;

function toolArguments(tool: string, request: string, input: string): Record<string, unknown> {
  if (tool === 'GMAIL_SEND_EMAIL') return { to: 'personne@exemple.invalid', subject: request, body: sourceText(input) ?? 'Texte synthétique du faux moteur.' };
  if (tool === 'SLACK_SEND_MESSAGE') return { channel: '#synthetique', text: request };
  if (tool === 'GMAIL_FETCH_EMAILS') return { query: request };
  if (tool.endsWith('__read_note')) return { id: 'n1' };
  if (tool === 'web_search') return { query: request.replace(/ appels : .*$/, ''), limit: 3 };
  if (tool === 'browser_read') return { url: /(\S+:\/\/\S+)/.exec(request)?.[1] ?? 'https://exemple.org/', ...(request.includes('instantané') ? { mode: 'snapshot' } : {}) };
  return {};
}

/** With MINO_TEST_TOOL_CALLS, `tool-call` makes these calls one after the other, each once the last one is answered, then replies. */
const chain = JSON.parse(process.env.MINO_TEST_TOOL_CALLS ?? '[]') as { tool: string; arguments: unknown }[];
const EARLY_ID = 'outil-précoce';
const TOOL_SCENARIOS = new Set(['tool-call', 'tool-call-number-id', 'tool-call-early', 'tool-call-twice', 'tool-call-then-fail', 'tool-call-hang',
  'tool-call-owned-namespace', 'tool-call-no-namespace', 'tool-item-foreign-namespace', 'tool-item-no-namespace', 'tool-call-wrong-turn', 'tool-call-wrong-thread', 'tool-call-namespace', 'tool-call-unknown-tool', 'tool-item-foreign', 'tool-then-approval',
  /** Calls a service tool even though Mino registered none on this thread. */
  'tool-call-unoffered',
  'stale-tool-call', 'stale-tool-call-with-end', 'tool-call-with-end',
  /**
   * Calls, one after the other in the same turn, the tools the request names after « appels : », then quotes every answer.
   * « puis échoue » before them ends the turn failed instead, and « puis attends » leaves it running.
   */
  'tool-loop']);

/**
 * A turn that calls one registered tool, waits for Mino's real answer, and only then writes its reply.
 * The reply quotes the answer and how many answers arrived, so a test sees what the round trip carried.
 */
async function toolTurn(threadId: string, turnId: string, input: string, early: Promise<Record<string, unknown>> | null) {
  const registered = threadTools.get(threadId) ?? [];
  if (scenario === 'tool-call' && chain.length) {
    for (const [n, call] of chain.entries()) {
      const params = { threadId, turnId, callId: `call-${n + 1}`, namespace: 'ezrabot_services', ...call };
      if (isRecord((await ask(`outil-${serverRequestId++}`, 'item/tool/call', params)).error)) return;
    }
    agentMessage(threadId, turnId, JSON.stringify({ reply: 'Fait.', deliverable: null }));
    return complete(threadId, turnId, 'completed');
  }
  const request = input.split('\n').at(-1) ?? '';
  const tool = scenario === 'tool-call-unknown-tool' ? 'COMPOSIO_MULTI_EXECUTE_TOOL' : scenario === 'tool-call-unoffered' ? 'GITHUB_CREATE_AN_ISSUE' : registered[0] ?? 'AUCUN_OUTIL';
  const params = {
    threadId: scenario === 'tool-call-wrong-thread' ? 'thread-elsewhere' : threadId,
    turnId: scenario === 'tool-call-wrong-turn' ? 'turn-elsewhere' : turnId,
    callId: 'call-1', namespace: scenario === 'tool-call-namespace' ? 'autre' : scenario === 'tool-call-no-namespace' ? null : 'ezrabot_services', tool, arguments: toolArguments(tool, request, input),
  };
  const item = { type: 'dynamicToolCall', id: 'tool-1', namespace: scenario === 'tool-item-foreign-namespace' ? 'autre' : scenario === 'tool-item-no-namespace' ? null : 'ezrabot_services', tool: scenario === 'tool-item-foreign' ? 'shell' : registered[0] ?? tool, arguments: params.arguments, status: 'inProgress', contentItems: null, success: null, durationMs: null };
  notify('item/started', { threadId, turnId, item });
  if (scenario === 'tool-item-foreign' || scenario === 'tool-item-foreign-namespace' || scenario === 'tool-item-no-namespace') return;
  const id = scenario === 'tool-call-number-id' ? serverRequestId++ : `outil-${serverRequestId++}`;
  const answer = await (early ?? ask(id, 'item/tool/call', params));
  const answered = early ? EARLY_ID : id;
  if (isRecord(answer.error)) return;
  const result = isRecord(answer.result) ? answer.result : {};
  const items = Array.isArray(result.contentItems) ? result.contentItems : [];
  const text = isRecord(items[0]) ? String(items[0].text) : '';
  let second = '';
  if (scenario === 'tool-call-twice') {
    const again = await ask(`outil-${serverRequestId++}`, 'item/tool/call', { ...params, callId: 'call-2', arguments: { ...params.arguments, subject: 'Autre objet' } });
    second = ` | deuxième appel : ${isRecord(again.result) ? String(again.result.success) : 'refusé'}`;
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  notify('item/completed', { threadId, turnId, item: { ...item, status: 'completed', contentItems: items, success: result.success === true } });
  if (scenario === 'tool-then-approval') {
    send({ id: serverRequestId++, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'c1' } });
    return;
  }
  if (scenario === 'tool-call-hang') return;
  if (scenario === 'tool-call-then-fail' || request.includes('puis échoue')) {
    notify('error', { threadId, turnId, willRetry: false, error: { message: 'raw upstream text', codexErrorInfo: 'serverOverloaded' } });
    return complete(threadId, turnId, 'failed', { message: 'raw upstream text', codexErrorInfo: 'serverOverloaded' });
  }
  const count = answers.get(answered)?.count ?? 0;
  agentMessage(threadId, turnId, JSON.stringify({ reply: `Je propose ${tool}. Réponse de l’outil (${String(result.success)}, ${count} réponse) : ${text}${second}`, deliverable: null }));
  complete(threadId, turnId, 'completed');
}

/**
 * A multi-step turn: each named tool is called once, in order, and its real answer awaited before the next call.
 * The reply quotes each answer, so a test sees that every result reached the model inside this one turn.
 */
async function loopTurn(threadId: string, turnId: string, input: string) {
  const request = input.split('\n').at(-1) ?? '';
  const names = (/appels : (.*)$/.exec(request)?.[1] ?? '').split(',').map(name => name.trim()).filter(Boolean);
  const results: string[] = [];
  for (const [index, tool] of names.entries()) {
    const item = { type: 'dynamicToolCall', id: `tool-${index + 1}`, namespace: 'ezrabot_services', tool, arguments: toolArguments(tool, request, input), status: 'inProgress', contentItems: null, success: null, durationMs: null };
    notify('item/started', { threadId, turnId, item });
    const answer = await ask(`outil-${serverRequestId++}`, 'item/tool/call', { threadId, turnId, callId: `call-${index + 1}`, namespace: 'ezrabot_services', tool, arguments: item.arguments });
    const result = isRecord(answer.result) ? answer.result : {};
    const items = Array.isArray(result.contentItems) ? result.contentItems : [];
    const text = isRecord(items[0]) ? String(items[0].text) : '';
    notify('item/completed', { threadId, turnId, item: { ...item, status: 'completed', contentItems: items, success: result.success === true } });
    results.push(`${tool}=${String(result.success)}:${text}`);
  }
  if (request.includes('puis attends')) return;
  if (request.includes('puis échoue')) return complete(threadId, turnId, 'failed', { message: 'raw upstream text', codexErrorInfo: 'serverOverloaded' });
  agentMessage(threadId, turnId, JSON.stringify({ reply: `Résultats du tour : ${results.join(' | ')}`, deliverable: null }));
  complete(threadId, turnId, 'completed');
}

const HELD_REPLY_SUFFIX = / tenue (?<holdId>[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const HELD_REPLY_TIMEOUT_MS = 30_000;

const namedService = (asked: string): string | null => /\b(gmail|slack|notion|agenda)\b/i.exec(asked)?.[1] ?? null;

function plainTurn(threadId: string, turnId: string, input: string, offered: boolean) {
  const state = /état : ([a-z_]+)/.exec(input)?.[1];
  const request = /Demande initiale de la personne :\n([^\n]*)/.exec(input)?.[1] ?? '';
  if (state && request.includes('rapport fragile') && !fragileReports.has(request)) {
    fragileReports.add(request);
    notify('error', { threadId, turnId, willRetry: false, error: { message: 'raw upstream text', codexErrorInfo: 'serverOverloaded' } });
    return complete(threadId, turnId, 'failed', { message: 'raw upstream text', codexErrorInfo: 'serverOverloaded' });
  }
  const asked = input.split('\n').at(-1) ?? '';
  if (!state && asked.includes('réponse lente')) {
    const reply = `Réponse lente à « ${asked} ». ` + Array.from({ length: 8 }, (_, i) => `Phrase ${i + 1} écrite pas à pas.`).join(' ');
    const id = HELD_REPLY_SUFFIX.exec(asked)?.groups?.holdId;
    const holdFile = id && join(tmpdir(), `mino-qa-hold-${id}`);
    if (holdFile) {
      setTimeout(() => {
        if (activeTurn?.turnId === turnId) complete(threadId, turnId, 'failed', { message: 'reply never released', codexErrorInfo: 'other' });
      }, HELD_REPLY_TIMEOUT_MS).unref();
    }
    const mayEnd = holdFile ? () => !existsSync(holdFile) : undefined;
    return streamed(threadId, turnId, JSON.stringify({ reply, deliverable: null }), 16, 200, () => complete(threadId, turnId, 'completed'), mayEnd);
  }
  const service = offered && !state ? namedService(asked) : null;
  agentMessage(threadId, turnId, state
    ? JSON.stringify({ reply: `Compte rendu : l’action est dans l’état ${state}.`, deliverable: null })
    : service
      ? JSON.stringify({ reply: `Je ne peux pas utiliser ${service} pour le moment. Je vous propose de relier ce service sur votre PC. Cela ne me donne aucun droit : vous les choisirez ensuite dans ma page.`, deliverable: null, connection: { service } })
      : asked.includes('note synthétique')
        ? JSON.stringify({ reply: 'Voici la note.', deliverable: { title: 'Note synthétique', body: 'Première version de la note synthétique.' } })
        : REPLY);
  complete(threadId, turnId, 'completed');
}

function startTurn(params: Record<string, unknown>, turnId: string) {
  const threadId = String(params.threadId);
  activeTurn = { threadId, turnId };
  if (oneRead) turnLines = [];
  const first = Array.isArray(params.input) && isRecord(params.input[0]) ? String(params.input[0].text) : '';
  const withTools = TOOL_SCENARIOS.has(scenario) && ((threadTools.get(threadId)?.length ?? 0) > 0 || scenario === 'tool-call-unoffered');
  // Sent before this function returns, so it reaches Mino before the answer to turn/start.
  const early = scenario === 'tool-call-early' && withTools
    ? ask(EARLY_ID, 'item/tool/call', { threadId, turnId, callId: 'call-1', namespace: 'ezrabot_services', tool: threadTools.get(threadId)?.[0], arguments: toolArguments(threadTools.get(threadId)?.[0] ?? '', first.split('\n').at(-1) ?? '', first) })
    : null;
  if (scenario === 'usage-before-wrong-turn') usage(threadId, 'turn-elsewhere', 9000);
  if (scenario === 'early-item') agentMessage(threadId, turnId, REPLY);
  if (scenario.startsWith('stale-')) emitStaleTurnBeforeReply(threadId, scenario === 'stale-turn' || scenario === 'stale-turn-refused');
  if (scenario === 'stale-tool-call' || scenario === 'stale-tool-call-with-end' || scenario === 'tool-call-with-end')
    void ask('tool', 'item/tool/call', { threadId, turnId: scenario === 'tool-call-with-end' ? turnId : STALE_TURN, callId: 'call-stale', namespace: 'ezrabot_services', tool: threadTools.get(threadId)?.[0], arguments: MAIL });
  if (scenario === 'stale-turn-refused') throw new Error('turn refused');
  const decided = replyBeforeStandardTurn(threadId, turnId);
  if (decided) return decided;
  if (scenario === 'early-end' || scenario === 'blank-turn' || scenario === 'stale-tool-call-with-end' || scenario === 'tool-call-with-end') {
    const answered = scenario === 'blank-turn' ? '  ' : turnId;
    notify('turn/started', { threadId, turn: { id: answered, status: 'inProgress', items: [] } });
    agentMessage(threadId, answered, REPLY);
    complete(threadId, answered, 'completed');
    return { turn: { id: answered, status: 'inProgress', items: [] } };
  }
  setTimeout(() => {
    notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
    if (TOOL_SCENARIOS.has(scenario)) {
      if (withTools) void (scenario === 'tool-loop' ? loopTurn(threadId, turnId, first) : toolTurn(threadId, turnId, first, early));
      else plainTurn(threadId, turnId, first, isRecord(params.outputSchema) && isRecord(params.outputSchema.properties) && 'connection' in params.outputSchema.properties);
      return;
    }
    switch (scenario) {
      case 'early-item':
        return complete(threadId, turnId, 'completed');
      case 'wrong-item-turn':
        agentMessage(threadId, turnId, REPLY);
        agentMessage(threadId, 'turn-elsewhere', JSON.stringify({ reply: 'WRONG_TURN_ACCEPTED', deliverable: { title: 'Foreign', body: 'OTHER_TURN_BODY' } }));
        notify('item/completed', { threadId, item: { type: 'agentMessage', id: 'missing-turn', text: 'MISSING_TURN' } });
        return complete(threadId, turnId, 'completed');
      case 'foreign-error':
        foreignError(threadId);
        return complete(threadId, turnId, 'failed');
      case 'foreign-reroute':
        reroute(threadId, STALE_TURN);
        agentMessage(threadId, turnId, REPLY);
        return complete(threadId, turnId, 'completed');
      case 'reroute-own':
        return reroute(threadId, turnId);
      case 'reroute-unscoped':
        return reroute(threadId);
      case 'malformed-foreign-end-midturn':
        notify('turn/completed', { threadId, turn: { id: STALE_TURN } });
        agentMessage(threadId, turnId, REPLY);
        return complete(threadId, turnId, 'completed');
      case 'malformed-foreign-end-early':
      case 'stale-turn':
      case 'blank-thread':
      case 'reply':
        agentMessage(threadId, turnId, JSON.stringify({ reply: 'Bonjour depuis le faux moteur.', deliverable: null }));
        return complete(threadId, turnId, 'completed');
      case 'deliverable':
        agentMessage(threadId, turnId, JSON.stringify({ reply: 'Voici le texte.', deliverable: { title: 'Invitation', body: 'Viens samedi.' } }));
        return complete(threadId, turnId, 'completed');
      case 'invalid-output':
        agentMessage(threadId, turnId, JSON.stringify({ reply: 'Sans livrable', extra: true }));
        return complete(threadId, turnId, 'completed');
      case 'tool':
        notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'c1', command: 'ls' } });
        return;
      case 'approval':
        send({ id: serverRequestId++, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'c1' } });
        return;
      case 'token-refresh':
        send({ id: serverRequestId++, method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized' } });
        return;
      case 'turn-failed':
        notify('error', { threadId, turnId, willRetry: false, error: { message: 'raw upstream text', codexErrorInfo: 'usageLimitExceeded' } });
        return complete(threadId, turnId, 'failed', { message: 'raw upstream text', codexErrorInfo: 'usageLimitExceeded' });
      case 'exit-mid-turn':
        process.exit(3);
        return;
      case 'usage-before-wrong-turn':
      case 'usage-before':
        usage(threadId, turnId, 1000);
        agentMessage(threadId, turnId, REPLY);
        usage(threadId, turnId, 1200, 200);
        return complete(threadId, turnId, 'completed');
      case 'usage-after': {
        const [usageGate] = args;
        if (!usageGate || !isAbsolute(usageGate)) throw new Error('usage-after needs an absolute signal path');
        agentMessage(threadId, turnId, REPLY);
        complete(threadId, turnId, 'completed');
        const timer = setInterval(() => {
          if (!existsSync(usageGate)) return;
          clearInterval(timer);
          usage(threadId, turnId, 2000, 600);
        }, 10);
        timer.unref();
        return;
      }
      case 'usage-noise': {
        const { cacheWriteInputTokens: _omitted, ...withoutCacheWrite } = counts(3000);
        notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last: withoutCacheWrite, total: withoutCacheWrite } });
        notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last: counts(-5), total: counts(-5), modelContextWindow: null } });
        notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: counts(1) } });
        usage('thread-elsewhere', turnId, 9000);
        usage(threadId, 'turn-elsewhere', 9000);
        agentMessage(threadId, turnId, REPLY);
        return complete(threadId, turnId, 'completed');
      }
      case 'usage-failed':
        usage(threadId, turnId, 500);
        notify('error', { threadId, turnId, willRetry: false, error: { message: 'raw upstream text', codexErrorInfo: 'serverOverloaded' } });
        return complete(threadId, turnId, 'failed', { message: 'raw upstream text', codexErrorInfo: 'serverOverloaded' });
      case 'no-usage':
        agentMessage(threadId, turnId, REPLY);
        return complete(threadId, turnId, 'completed');
      case 'stream':
        return streamed(threadId, turnId, STREAMED, 12, 25, () => complete(threadId, turnId, 'completed'));
      case 'stream-gated': {
        const [endGate] = args;
        if (oneRead || !endGate || !isAbsolute(endGate)) throw new Error('stream-gated needs a live stream and an absolute signal path');
        return streamed(threadId, turnId, STREAMED, 12, 25, () => complete(threadId, turnId, 'completed'), () => existsSync(endGate));
      }
      case 'stream-cut':
        return streamed(threadId, turnId, STREAMED.slice(0, 80) + '"}', 6, 10, () => complete(threadId, turnId, 'completed'));
      case 'gated': {
        const gate = process.env.MINO_TEST_GATE ?? '';
        const timer = setInterval(() => {
          if (activeTurn?.turnId !== turnId) return clearInterval(timer);
          if (!existsSync(gate)) return;
          clearInterval(timer);
          agentMessage(threadId, turnId, REPLY);
          complete(threadId, turnId, 'completed');
        }, 10);
        return;
      }
      case 'reroute-blank':
        return reroute(threadId, '  ');
      case 'blank-turn-item':
        notify('item/started', { threadId, turnId: '  ', item: { type: 'commandExecution', id: 'c1', command: 'ls' } });
        agentMessage(threadId, turnId, REPLY);
        return complete(threadId, turnId, 'completed');
      case 'malformed-end-midturn':
      case 'end-in-progress':
      case 'end-unknown-status': {
        agentMessage(threadId, turnId, REPLY);
        const status = { 'malformed-end-midturn': {}, 'end-in-progress': { status: 'inProgress' }, 'end-unknown-status': { status: 'paused' } }[scenario];
        notify('turn/completed', { threadId, turn: { id: turnId, ...status } });
        return;
      }
      case 'end-in-progress-on-interrupt':
      case 'malformed-end-on-interrupt':
      case 'malformed-foreign-end-on-interrupt':
      case 'stale-turn-hang':
      case 'foreign-end-deaf':
      case 'foreign-end-on-interrupt':
      case 'hang':
      case 'slow':
        return;
      default:
        // `item:<type>`: Codex starts an item of that type, as it would for a shell command, a file change or a web search.
        if (scenario.startsWith('item:')) notify('item/started', { threadId, turnId, item: { type: scenario.slice(5), id: 'x1' } });
        return;
    }
  }, 5);
  return { turn: { id: turnId, status: 'inProgress', items: [] } };
}

let threadParams: Record<string, unknown> = {};

/** MCP servers of the user's config.toml, as `config/read` merges them with the `-c` overrides it was given. */
function userMcpServers(): Record<string, { enabled: boolean }> {
  const off = (name: string) => args.includes(`mcp_servers.${name}.enabled=false`);
  if (scenario === 'mcp-user') return { paper: { enabled: !off('paper') }, figma: { enabled: !off('figma') }, idle: { enabled: false } };
  if (scenario === 'mcp-stuck') return { paper: { enabled: true } };
  if (scenario === 'mcp-helper' || scenario === 'mcp-immortal') return { paper: { enabled: !off('paper') } };
  if (scenario === 'mcp-unmaskable') return { 'paper.app': { enabled: !off('paper.app') } };
  return {};
}

function handle(method: string, params: Record<string, unknown>): unknown {
  switch (method) {
    case 'initialize':
      experimentalApi = isRecord(params.capabilities) && params.capabilities.experimentalApi === true;
      if (process.env.MINO_TEST_INIT_PROBE) writeFileSync(process.env.MINO_TEST_INIT_PROBE, JSON.stringify(params.capabilities ?? null));
      return { userAgent: 'fake', codexHome: '/nonexistent', platformFamily: 'unix', platformOs: 'linux' };
    case 'config/read': {
      const features = Object.fromEntries([...disabled].map(name => [name, scenario === 'unsafe-config' ? true : false]));
      return { config: { features, skills: { max_context_tokens: scenario !== 'unsafe-skill-budget' && args.includes('skills.max_context_tokens=1') ? 1 : 10000, include_instructions: scenario === 'unsafe-context' || !args.includes('skills.include_instructions=false'), bundled: { enabled: scenario === 'unsafe-bundled-skills' || !args.includes('skills.bundled.enabled=false') } }, project_doc_max_bytes: scenario !== 'unsafe-project-docs' && args.includes('project_doc_max_bytes=0') ? 0 : 32768, mcp_servers: userMcpServers(), web_search: args.includes('web_search="disabled"') ? 'disabled' : 'live' }, origins: {}, layers: null };
    }
    case 'account/read':
      return { account: { type: scenario === 'api-key' ? 'apiKey' : 'chatgpt' }, requiresOpenaiAuth: true };
    case 'model/list':
      return { data: MODELS, nextCursor: null };
    case 'thread/start': {
      threadParams = params;
      const config = isRecord(params.config) ? params.config : {};
      if (params.ephemeral !== true || params.sandbox !== 'read-only' || config.web_search !== 'disabled') throw new Error('unsafe thread');
      const dynamicTools = Array.isArray(params.dynamicTools) ? params.dynamicTools : [];
      // Like the real App Server: tools are refused without the experimental capability, and no scenario outside the tool ones expects any.
      if (dynamicTools.length && (!experimentalApi || !TOOL_SCENARIOS.has(scenario))) throw new Error('dynamicTools refused');
      if (scenario === 'tool-call-owned-namespace' && (!process.argv.includes('features.code_mode={enabled=false,direct_only_tool_namespaces=["ezrabot_services"]}') || !dynamicTools.some(tool => isRecord(tool) && tool.type === 'namespace' && tool.name === 'ezrabot_services'))) throw new Error('service tools need their directly visible namespace');
      if (dynamicTools.some(tool => !isRecord(tool) || tool.type !== 'namespace' || tool.name !== 'ezrabot_services' || !Array.isArray(tool.tools))) throw new Error('bad tool namespace');
      const functions = dynamicTools.flatMap(tool => isRecord(tool) && Array.isArray(tool.tools) ? tool.tools : []);
      if (functions.some((tool: unknown) => !isRecord(tool) || tool.type !== 'function' || typeof tool.name !== 'string' || typeof tool.description !== 'string' || !isRecord(tool.inputSchema))) throw new Error('bad tool spec');
      const threadId = `thread-${Date.now()}-${serverRequestId++}`;
      threadTools.set(threadId, functions.map((tool: unknown) => isRecord(tool) ? String(tool.name) : ''));
      if (scenario === 'no-model') return { thread: { id: threadId } };
      if (scenario === 'blank-thread') return { thread: { id: '  ' }, model: params.model, modelProvider: 'openai', serviceTier: null };
      return { thread: { id: threadId }, model: scenario === 'model-swap' ? 'fake-other' : params.model, modelProvider: 'openai', serviceTier: null };
    }
    case 'thread/unsubscribe': {
      const threadId = String(params.threadId);
      const answer = process.env.MINO_TEST_UNSUBSCRIBE;
      const status = !threadTools.has(threadId) ? 'notLoaded' : unsubscribed.has(threadId) ? 'notSubscribed' : 'unsubscribed';
      if (process.env.MINO_TEST_RPC_PROBE) appendFileSync(process.env.MINO_TEST_RPC_PROBE, `${answer === 'refuse' ? 'refused' : status} ${threadId}\n`);
      if (answer === 'refuse') throw new Error('unknown method');
      unsubscribed.add(threadId);
      if (answer === 'late-usage' && lastCompleted?.threadId === threadId) usage(threadId, lastCompleted.turnId, 3000);
      return answer === 'silent' ? NO_ANSWER : { status };
    }
    case 'turn/start': {
      const assignedId = `turn-${Date.now()}-${serverRequestId++}`;
      if (process.env.MINO_TEST_BOUNDARY_PROBE) writeFileSync(process.env.MINO_TEST_BOUNDARY_PROBE, JSON.stringify({ argv: args, thread: threadParams, turn: params, turnId: assignedId }));
      if (scenario === 'usage-then-refuse' || scenario === 'usage-then-exit') usage(String(params.threadId), 'turn-unanswered', 400);
      if (scenario === 'usage-then-exit') process.exit(3);
      if (scenario === 'reject-turn' || scenario === 'usage-then-refuse') throw new Error('turn refused');
      if (scenario === 'usage-then-silent') {
        usage(String(params.threadId), 'turn-unanswered', 400);
        return NO_ANSWER;
      }
      if (scenario === 'approval-after-end' || scenario === 'approval-after-foreign-end') {
        const threadId = String(params.threadId);
        const turnId = 'turn-current';
        const rpcId = lastTurnStartId;
        agentMessage(threadId, turnId, REPLY);
        complete(threadId, scenario === 'approval-after-end' ? turnId : STALE_TURN, 'completed');
        void ask('approval', 'item/commandExecution/requestApproval', { threadId, turnId }).then(reply => {
          if (!isRecord(reply.error) || reply.error.code !== -32000) throw new Error('expected an immediate refusal');
          if (scenario === 'approval-after-foreign-end') complete(threadId, turnId, 'completed');
          send({ id: rpcId, result: { turn: { id: turnId } } });
        });
        return NO_ANSWER;
      }
      if (scenario === 'late-turn-answer') {
        const threadId = String(params.threadId);
        const held = lastTurnStartId;
        setInterval(() => {}, 1000);
        process.on('SIGTERM', () => {
          send({ id: held, result: { turn: { id: 'turn-late', status: 'inProgress', items: [] } } });
          agentMessage(threadId, 'turn-late', REPLY);
          complete(threadId, 'turn-late', 'completed');
          setTimeout(() => process.exit(0), 100);
        });
        return NO_ANSWER;
      }
      if (scenario === 'turn-start-silent') {
        if (process.env.MINO_TEST_PID_PROBE) writeFileSync(process.env.MINO_TEST_PID_PROBE, String(process.pid));
        return NO_ANSWER;
      }
      const sandbox = isRecord(params.sandboxPolicy) ? params.sandboxPolicy : {};
      if (sandbox.type !== 'readOnly' || sandbox.networkAccess !== false || !isRecord(params.outputSchema)) throw new Error('unsafe turn');
      return startTurn(params, assignedId);
    }
    case 'turn/interrupt': {
      if (process.env.MINO_TEST_INTERRUPT_PROBE) appendFileSync(process.env.MINO_TEST_INTERRUPT_PROBE, `${String(params.turnId)}\n`);
      if (scenario === 'foreign-end-on-interrupt') notify('turn/completed', { threadId: String(params.threadId), turn: { id: STALE_TURN, status: 'completed', error: null, items: [] } });
      if (scenario === 'foreign-end-deaf' || scenario === 'foreign-end-on-interrupt') return {};
      if (scenario === 'end-in-progress-on-interrupt') {
        notify('turn/completed', { threadId: String(params.threadId), turn: { id: String(params.turnId), status: 'inProgress', error: null, items: [] } });
        return {};
      }
      if (scenario === 'malformed-end-on-interrupt' || scenario === 'malformed-foreign-end-on-interrupt') {
        notify('turn/completed', { threadId: String(params.threadId), turn: { id: scenario === 'malformed-end-on-interrupt' ? String(params.turnId) : STALE_TURN } });
        return {};
      }
      const turn = activeTurn;
      if (scenario === 'slow' && (turn?.threadId !== params.threadId || turn?.turnId !== params.turnId)) throw new Error('unknown turn');
      if (turn) {
        setTimeout(() => {
          complete(turn.threadId, turn.turnId, 'interrupted');
          if (scenario === 'slow') setTimeout(() => usage(turn.threadId, turn.turnId, 700), 20);
        }, 5);
      }
      return {};
    }
    default:
      throw new Error('unknown method');
  }
}

createInterface({ input: process.stdin }).on('line', line => {
  const message: unknown = JSON.parse(line);
  if (!isRecord(message)) return;
  if (typeof message.method !== 'string') {
    const waiting = typeof message.id === 'string' || typeof message.id === 'number' ? answers.get(message.id) : undefined;
    if (waiting) {
      if (process.env.MINO_TEST_INTERRUPT_PROBE && isRecord(message.error) && message.error.code === -32000)
        appendFileSync(process.env.MINO_TEST_INTERRUPT_PROBE, 'refused\n');
      waiting.count += 1;
      waiting.settle(message);
    }
    return;
  }
  if (message.id === undefined) return;
  if (message.method === 'turn/start') lastTurnStartId = message.id;
  if (process.env.MINO_TEST_RPC_PROBE) appendFileSync(process.env.MINO_TEST_RPC_PROBE, message.method + '\n');
  if (late && message.method === late[1]) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(late[2]));
    late = null;
  }
  try {
    const result = handle(message.method, isRecord(message.params) ? message.params : {});
    if (result !== NO_ANSWER) send({ id: message.id, result });
  } catch {
    send({ id: message.id, error: { code: -32600, message: 'refused' } });
  }
});
