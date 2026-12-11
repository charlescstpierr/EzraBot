import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadMascots } from '../src/domain.js';
import {
  INLINE_VISUAL_LIMITS, canRenderInlineVisuals, classifyVisualFence, condenseInlineVisualsForHistory, neutralizeMermaidDirectives,
  parseInlineVisuals, parseStreamingInlineVisuals, replaceInlineVisualsForChannel, usesChartJs, type VisualProvenance,
} from '../src/inline-visuals.js';
import { MobileSnapshotSchema } from '../src/mobile-protocol.js';
import { CommandSchema, ContextPlanSchema, type DispatchOutcome } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const mascots = loadMascots(join(root, 'assets/mascots.json'));

const fence = (info: string, code: string, marker = '```') => `${marker}${info}\n${code}\n${marker}`;

test('a mermaid or visual fence is classified by its first word, and its title comes from the info, then the HTML', () => {
  assert.equal(classifyVisualFence('python', 'print()'), null);
  assert.equal(classifyVisualFence('', 'graph TD'), null);
  assert.equal(classifyVisualFence('mermaidx', 'graph TD'), null);
  assert.deepEqual(classifyVisualFence('  Mermaid   Flux   des\tcommandes ', 'graph TD'), { kind: 'mermaid', title: 'Flux des commandes' });
  assert.deepEqual(classifyVisualFence('mermaid', '<title>ignoré</title>'), { kind: 'mermaid', title: 'Diagramme' });
  assert.deepEqual(classifyVisualFence('VISUAL', '<title>Ventes &amp; <b>marges</b>&#33;</title><h1>Autre</h1>'), { kind: 'visual', title: 'Ventes & marges !' });
  assert.deepEqual(classifyVisualFence('visual', '<TITLE>  </TITLE><h1 class="x">Le <em>plan</em></h1>'), { kind: 'visual', title: 'Le plan' });
  assert.deepEqual(classifyVisualFence('visual', '<div>rien</div>'), { kind: 'visual', title: 'Visuel intégré' });
  assert.deepEqual(classifyVisualFence('visual Titre donné', '<title>Autre</title>'), { kind: 'visual', title: 'Titre donné' });
  const long = classifyVisualFence(`mermaid ${'é'.repeat(300)}`, '');
  assert.equal(Array.from(long?.title ?? '').length, INLINE_VISUAL_LIMITS.titleMaxChars);
});

test('a reply splits into verbatim Markdown and visual blocks, in order, with CRLF lines kept', () => {
  const text = `Avant **gras**\r\n\r\n${fence('mermaid Flux', 'graph TD\n  A-->B').replaceAll('\n', '\r\n')}\r\nEntre\n\n~~~~visual\n<h1>Carte</h1>\n~~~~\n\nAprès\n`;
  const { segments, blocks } = parseInlineVisuals(text);
  assert.deepEqual(segments.map(segment => segment.kind), ['markdown', 'visual', 'markdown', 'visual', 'markdown']);
  assert.deepEqual(blocks.map(block => [block.index, block.kind, block.title, block.status]), [[0, 'mermaid', 'Flux', 'ready'], [1, 'visual', 'Carte', 'ready']]);
  assert.equal(blocks[0]?.code, 'graph TD\n  A-->B\n');
  assert.equal(blocks[0]?.charCount, blocks[0]?.code.length);
  const rebuilt = segments.map(segment => segment.kind === 'markdown' ? segment.text : `<${segment.kind === 'visual' ? segment.block.index : ''}>`).join('');
  assert.equal(rebuilt, 'Avant **gras**\r\n\r\n<0>\r\nEntre\n\n<1>\n\nAprès\n');
  assert.deepEqual(parseInlineVisuals('Rien à dessiner.').segments, [{ kind: 'markdown', text: 'Rien à dessiner.' }]);
});

test('bounds: a block over 8 000 characters is too large, and past three ready blocks the rest wait', () => {
  const big = fence('mermaid Gros', 'x'.repeat(INLINE_VISUAL_LIMITS.maxCharsPerBlock + 1));
  const small = (n: number) => fence(`mermaid N${n}`, 'graph TD');
  const { blocks } = parseInlineVisuals([big, small(1), small(2), small(3), small(4)].join('\n\n'));
  assert.deepEqual(blocks.map(block => [block.index, block.status]), [[0, 'too_large'], [1, 'ready'], [2, 'ready'], [3, 'ready'], [4, 'limit_reached']]);
});

test('only closed top-level fences count: a cut-off block, a nested one or a fence inside code stays Markdown', () => {
  assert.deepEqual(parseInlineVisuals('Texte\n```mermaid\ngraph TD').blocks, []);
  assert.deepEqual(parseInlineVisuals('> ```mermaid\n> graph TD\n> ```').blocks, []);
  assert.deepEqual(parseInlineVisuals('````md\n```mermaid\ngraph TD\n```\n````').blocks, []);
  assert.deepEqual(parseInlineVisuals('```\nmermaid\n```').blocks, []);
});

test('while streaming, every visual is a placeholder, and only a trailing open fence is incomplete', () => {
  const done = `Intro\n\n${fence('mermaid Fini', 'graph TD')}\n\nSuite\n`;
  assert.deepEqual(parseStreamingInlineVisuals(done, false), [
    { kind: 'markdown', text: 'Intro\n\n' },
    { kind: 'streaming', visualKind: 'mermaid', title: 'Fini', incomplete: false },
    { kind: 'markdown', text: '\n\nSuite\n' },
  ]);
  const open = `${done}\n~~~visual\n<title>En cours</title>\n<p>`;
  assert.deepEqual(parseStreamingInlineVisuals(open, false).at(-1), { kind: 'streaming', visualKind: 'visual', title: 'En cours', incomplete: false });
  assert.deepEqual(parseStreamingInlineVisuals(open, true).at(-1), { kind: 'streaming', visualKind: 'visual', title: 'En cours', incomplete: true });
  assert.equal(parseStreamingInlineVisuals(open, true).filter(segment => segment.kind === 'streaming').length, 2);
  assert.deepEqual(parseStreamingInlineVisuals('```python\nx = "```mermaid"\n', false), [{ kind: 'markdown', text: '```python\nx = "```mermaid"\n' }]);
  assert.deepEqual(parseStreamingInlineVisuals('', true), []);
});

test('history and channels read one line per visual block, with the text around it intact', () => {
  const text = `Voici :\n\n${fence('mermaid Étapes', 'graph TD')}\n\n${fence('visual', '<title>Tableau</title>')}\nFin.`;
  assert.equal(condenseInlineVisualsForHistory(text), 'Voici :\n\n[Visuel intégré : Étapes]\n\n[Visuel intégré : Tableau]\nFin.');
  assert.equal(replaceInlineVisualsForChannel(text), 'Voici :\n\n[Visuel : Étapes — visible sur l’application ordinateur]\n\n[Visuel : Tableau — visible sur l’application ordinateur]\nFin.');
  assert.equal(condenseInlineVisualsForHistory('Sans visuel\n```js\n1\n```'), 'Sans visuel\n```js\n1\n```');
});

test('mermaid directives are removed, including unclosed ones and ones formed by a removal', () => {
  assert.equal(neutralizeMermaidDirectives('%%{init: {"securityLevel": "loose"}}%%\ngraph TD\n  A-->B'), '\ngraph TD\n  A-->B');
  assert.equal(neutralizeMermaidDirectives('%%{ init:\n{"htmlLabels": true}\n}%%graph TD'), 'graph TD');
  assert.equal(neutralizeMermaidDirectives('graph TD\n%%{init: {"securityLevel": "loose"}\nA-->B'), 'graph TD\n\nA-->B');
  assert.equal(neutralizeMermaidDirectives('%%%%{x}%%{init: {"securityLevel": "loose"}}%%graph'), 'graph');
  assert.equal(neutralizeMermaidDirectives('%% un commentaire\ngraph TD'), '%% un commentaire\ngraph TD');
});

test('Chart.js is detected only when the code uses it', () => {
  assert.equal(usesChartJs('new Chart(ctx, {})'), true);
  assert.equal(usesChartJs('Chart.register(x)'), true);
  assert.equal(usesChartJs('<canvas id="Charts"></canvas> NewChart()'), false);
});

test('only a chat reply to a known, internal request may render visuals', () => {
  const allowed: VisualProvenance = { role: 'assistant', lane: 'chat', taskId: null, toolExecutionId: null, originKind: 'human', channelKind: null };
  for (const originKind of ['human', 'voice', 'routine', 'checkin']) assert.deepEqual(canRenderInlineVisuals({ ...allowed, originKind }), { allowed: true });
  const refused: [Partial<VisualProvenance>, string][] = [
    [{ role: 'user' }, 'not_assistant'],
    [{ lane: 'doc' }, 'not_chat'],
    [{ lane: null }, 'not_chat'],
    [{ taskId: 'task_1' }, 'not_chat'],
    [{ toolExecutionId: 'exec_1' }, 'receipt'],
    [{ channelKind: 'telegram' }, 'external_channel'],
    [{ originKind: 'event' }, 'event'],
    [{ originKind: null }, 'unknown_origin'],
    [{ originKind: 'lead' }, 'unknown_origin'],
  ];
  for (const [patch, reason] of refused) assert.deepEqual(canRenderInlineVisuals({ ...allowed, ...patch }), { allowed: false, reason }, reason);
});

test('stored plans of policy 14 are readable next to 12 and 13', () => {
  const plan = {
    policyVersion: 14, contextSize: 'short', replyStyle: 'concise', exchanges: { full: 0, brief: 0, omitted: 0 }, clippedChars: 0,
    deliverable: { kind: 'none' }, memory: { count: 0, chars: 0, overBudget: false }, attachments: { count: 0, chars: 0 },
    instructionsChars: 1, baseChars: 1, inputChars: 1, utf8Bytes: 1, history: { budgetChars: 1, usedChars: 0, entries: [] },
  };
  for (const policyVersion of [12, 13, 14]) assert(ContextPlanSchema.safeParse({ ...plan, policyVersion }).success, String(policyVersion));
  assert.equal(ContextPlanSchema.safeParse({ ...plan, policyVersion: 15 }).success, false);
});

function ok(outcome: DispatchOutcome) {
  assert.ok(outcome.ok, outcome.ok ? '' : outcome.message);
  return outcome.result;
}

function answer(store: Store, reply: string, lane: 'chat' | 'doc' = 'chat') {
  const claim = store.claimNext(lane);
  assert.ok(claim);
  const deliverable = lane === 'doc' ? { title: 'Plan', body: 'Corps' } : null;
  store.finishJob(claim, { kind: 'succeeded', reply: { reply, deliverable }, used: { model: 'm', effort: 'low', speed: 'standard' }, threadId: 't', turnId: randomUUID() });
  return claim;
}

function withStore(run: (store: Store, path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'mino-visuals-'));
  const path = join(dir, 'mino.sqlite');
  const store = openStore({ path, mascots });
  try {
    run(store, path);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('preferences default to automatic visuals, change by command and stay after a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-visuals-'));
  const path = join(dir, 'mino.sqlite');
  let store = openStore({ path, mascots });
  try {
    assert.deepEqual(store.view().preferences, { autoVisuals: true });
    assert.deepEqual(store.preferences(), { autoVisuals: true });
    const before = store.rev;
    const requestId = randomUUID();
    assert.deepEqual(ok(store.dispatch({ type: 'preferences.update', requestId, autoVisuals: false })), { kind: 'preferences', preferences: { autoVisuals: false } });
    assert.ok(store.rev > before);
    const replay = store.dispatch({ type: 'preferences.update', requestId, autoVisuals: false });
    assert.ok(replay.ok && replay.replayed);
    assert.equal(store.dispatch({ type: 'preferences.update', requestId: randomUUID(), autoVisuals: 'non' }).ok, false);
    store.close();
    store = openStore({ path, mascots });
    assert.deepEqual(store.view().preferences, { autoVisuals: false });
    assert.equal(MobileSnapshotSchema.parse({ ...store.view(), engine: { state: 'starting' }, schemaVersion: 1 }).preferences?.autoVisuals, false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the channel of a request is set by the server only and keeps the reply from rendering visuals', () => {
  assert.equal(CommandSchema.safeParse({ type: 'message.send', requestId: 'r', botId: 'nova', text: 'x', attachments: [], channelKind: 'telegram' }).success, false);
  withStore(store => {
    const typed = ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Dessine', attachments: [] }));
    assert.equal(typed.kind, 'message');
    answer(store, `Voici\n\n${fence('mermaid Flux', 'graph TD')}`);
    const channelRequest = { type: 'message.send', requestId: 'ch-0123456789', botId: 'nova', text: '[Telegram] Dessine', attachments: [] };
    const relayed = ok(store.dispatch(channelRequest, { activeWorkIds: [], channelKind: 'telegram' }));
    const replayed = store.dispatch(channelRequest, { activeWorkIds: [], channelKind: 'telegram' });
    assert.ok(replayed.ok && replayed.replayed, 'a replayed channel request keeps its first result');
    answer(store, `Voici\n\n${fence('mermaid Flux', 'graph TD')}`);
    const routine = store.admit({ botId: 'nova', text: 'Programmé', origin: { kind: 'routine', routineId: 'matin', occurrence: '2026-12-01' } });
    assert.ok(routine.ok);
    answer(store, 'Routine faite');

    const view = store.view();
    const replyTo = (messageId: string) => {
      const workId = view.messages.find(message => message.id === messageId)?.workId;
      const reply = view.messages.find(message => message.role === 'assistant' && message.workId === workId);
      assert.ok(reply);
      return reply;
    };
    assert.equal(typed.kind === 'message' && relayed.kind === 'message', true);
    if (typed.kind !== 'message' || relayed.kind !== 'message' || !routine.ok) return;
    const typedReply = replyTo(typed.messageId);
    const relayedReply = replyTo(relayed.messageId);
    assert.equal(typedReply.visualsAllowed, true);
    assert.equal(relayedReply.visualsAllowed, false);
    assert.equal(replyTo(routine.messageId).visualsAllowed, true);
    assert.equal(view.messages.find(message => message.id === typed.messageId)?.visualsAllowed, false);

    assert.deepEqual(store.messageVisualSource(typedReply.id), { found: true, verdict: { allowed: true }, text: typedReply.text });
    assert.deepEqual(store.messageVisualSource(relayedReply.id), { found: true, verdict: { allowed: false, reason: 'external_channel' }, text: relayedReply.text });
    assert.deepEqual(store.messageVisualSource(typed.messageId), { found: true, verdict: { allowed: false, reason: 'not_assistant' }, text: 'Dessine' });
    assert.deepEqual(store.messageVisualSource('m_absent'), { found: false });
    const mobile = MobileSnapshotSchema.parse({ ...view, engine: { state: 'starting' }, schemaVersion: 1 });
    assert.equal(mobile.messages.find(message => message.id === relayedReply.id)?.visualsAllowed, false);
  });
});

test('a document reply never renders visuals', () => {
  withStore(store => {
    const sent = ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Rédige', attachments: [], document: { reviewerBotId: null } }));
    assert.equal(sent.kind, 'message');
    answer(store, fence('mermaid Plan', 'graph TD'), 'doc');
    const reply = store.view().messages.find(message => message.role === 'assistant');
    assert.ok(reply);
    assert.equal(reply.visualsAllowed, false);
    assert.deepEqual(store.messageVisualSource(reply.id), { found: true, verdict: { allowed: false, reason: 'not_chat' }, text: reply.text });
  });
});
