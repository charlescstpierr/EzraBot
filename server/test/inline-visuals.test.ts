import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadMascots } from '../src/domain.js';
import {
  INLINE_VISUAL_LIMITS, VISUAL_THEME_ALIASES, classifyVisualFence, condenseInlineVisualsForHistory,
  parseInlineVisuals, parseStreamingInlineVisuals, replaceInlineVisualsForChannel, usesChartJs,
} from '../src/inline-visuals.js';
import { canRenderInlineVisuals, type VisualProvenance } from '../src/visual-provenance.js';
import { MobileSnapshotSchema } from '../src/mobile-protocol.js';
import { CommandSchema, ContextPlanSchema, type DispatchOutcome } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import type { ChannelInboundMessage } from '../src/channel-adapter.js';
import { createThreadReplyHandler } from '../src/channel-runtime.js';
import { composeContext, type ContextSource, type Exchange, type ReceiptContext } from '../src/context.js';
import type { Engine } from '../src/engine.js';
import { composeHistory } from '../src/history.js';
import { createHttpServer } from '../src/http.js';
import { VISUAL_THEME_TOKENS, mermaidDiagramSource, renderInlineVisualHtml } from '../src/visual-renderer.js';
import {
  VISUAL_CHART_PALETTE, VISUAL_ICON_IDS, VISUAL_ICON_SPRITE, VISUAL_KIT_CSS, VISUAL_KIT_STYLE, VISUAL_KIT_VERSION,
  chartThemeDefaultsScript, mermaidThemeVariables,
} from '../src/visual-kit.js';
import type { Worker } from '../src/worker.js';
import { UNDO_V27 } from './fixtures/undo-v27.js';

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

test('only top-level fences count: a nested one or a fence inside code stays Markdown', () => {
  assert.deepEqual(parseInlineVisuals('> ```mermaid\n> graph TD\n> ```').blocks, []);
  assert.deepEqual(parseInlineVisuals('````md\n```mermaid\ngraph TD\n```\n````').blocks, []);
  assert.deepEqual(parseInlineVisuals('```\nmermaid\n```').blocks, []);
});

test('a cut-off block is an incomplete visual, saved or streamed, and never counts as ready', () => {
  const text = `${fence('mermaid Un', 'graph TD')}\n\nTexte\n~~~visual Coupé\n<p>`;
  const { segments, blocks } = parseInlineVisuals(text);
  assert.deepEqual(blocks.map(block => [block.index, block.kind, block.title, block.status]), [[0, 'mermaid', 'Un', 'ready'], [1, 'visual', 'Coupé', 'incomplete']]);
  assert.equal(blocks[1]?.code, '<p>');
  assert.deepEqual(segments.map(segment => segment.kind), ['visual', 'markdown', 'visual']);
  assert.deepEqual(parseInlineVisuals('```mermaid\n' + 'x'.repeat(INLINE_VISUAL_LIMITS.maxCharsPerBlock + 1)).blocks.map(block => block.status), ['incomplete']);
  const saved = parseInlineVisuals(text).blocks.map(block => block.title);
  const streamed = parseStreamingInlineVisuals(text, true).flatMap(segment => segment.kind === 'streaming' ? [[segment.title, segment.incomplete]] : []);
  assert.deepEqual(streamed, [[saved[0], false], [saved[1], true]], 'the stream and the saved message agree');
  assert.equal(condenseInlineVisualsForHistory('Avant\n```mermaid Flux\ngraph TD'), 'Avant\n[Visuel intégré incomplet : Flux]');
  assert.equal(replaceInlineVisualsForChannel('Avant\n```mermaid Flux\ngraph TD'), 'Avant\n[Visuel incomplet : Flux]', 'a cut-off visual is never promised on the PC');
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
  assert.equal(mermaidDiagramSource('%%{init: {"securityLevel": "loose"}}%%\ngraph TD\n  A-->B'), '\ngraph TD\n  A-->B');
  assert.equal(mermaidDiagramSource('%%{ init:\n{"htmlLabels": true}\n}%%graph TD'), 'graph TD');
  assert.equal(mermaidDiagramSource('graph TD\n%%{init: {"securityLevel": "loose"}\nA-->B'), 'graph TD\n\nA-->B');
  assert.equal(mermaidDiagramSource('%%%%{x}%%{init: {"securityLevel": "loose"}}%%graph'), 'graph');
  assert.equal(mermaidDiagramSource('%% un commentaire\ngraph TD'), '%% un commentaire\ngraph TD');
  assert.equal(mermaidDiagramSource('%%{init\n---\nconfig:\n  securityLevel: loose\n---\ngraph TD'), 'graph TD', 'an unclosed directive cannot hide front matter');
});

test('Chart.js is detected only when the code uses it', () => {
  assert.equal(usesChartJs('new Chart(ctx, {})'), true);
  assert.equal(usesChartJs('Chart.register(x)'), true);
  assert.equal(usesChartJs('new window.Chart(ctx, {})'), true);
  assert.equal(usesChartJs('const C = Chart; new C(ctx, {})'), true);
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

test('stored plans of policy 15 are readable next to 12, 13 and 14', () => {
  const plan = {
    policyVersion: 15, contextSize: 'short', replyStyle: 'concise', exchanges: { full: 0, brief: 0, omitted: 0 }, clippedChars: 0,
    deliverable: { kind: 'none' }, memory: { count: 0, chars: 0, overBudget: false }, attachments: { count: 0, chars: 0 },
    instructionsChars: 1, baseChars: 1, inputChars: 1, utf8Bytes: 1, history: { budgetChars: 1, usedChars: 0, entries: [] },
  };
  for (const policyVersion of [12, 13, 14, 15]) assert(ContextPlanSchema.safeParse({ ...plan, policyVersion }).success, String(policyVersion));
  assert.equal(ContextPlanSchema.safeParse({ ...plan, policyVersion: 16 }).success, false);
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

async function withStore(run: (store: Store, path: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'mino-visuals-'));
  const path = join(dir, 'mino.sqlite');
  const store = openStore({ path, mascots });
  try {
    await run(store, path);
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
  return withStore(store => {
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
  return withStore(store => {
    const sent = ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Rédige', attachments: [], document: { reviewerBotId: null } }));
    assert.equal(sent.kind, 'message');
    answer(store, fence('mermaid Plan', 'graph TD'), 'doc');
    const reply = store.view().messages.find(message => message.role === 'assistant');
    assert.ok(reply);
    assert.equal(reply.visualsAllowed, false);
    assert.deepEqual(store.messageVisualSource(reply.id), { found: true, verdict: { allowed: false, reason: 'not_chat' }, text: reply.text });
  });
});

// --- The isolated route, its document, and what the turns and channels read. ---

const MERMAID_REPLY = `Voici le flux :\n\n${fence('mermaid Flux', '---\nconfig:\n  securityLevel: loose\n---\n%%{init: {"securityLevel": "loose"}}%%\ngraph TD\n  A["</script><script>alert(1)</script>"] --> B')}\n\nFin.`;
const VISUAL_REPLY = fence('visual Carte', '<div class="carte">Synthèse</div>');
const CHART_REPLY = fence('visual Ventes', '<canvas id="c"></canvas><script>new Chart(document.getElementById("c"), { type: "bar", data: { labels: ["a"], datasets: [{ data: [1] }] } });</script>');
const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";
const IN_FRAME = { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' };

const replyIn = (store: Store, reply: string, lane: 'chat' | 'doc' = 'chat') => {
  const claim = answer(store, reply, lane);
  const message = store.view().messages.find(candidate => candidate.role === 'assistant' && candidate.workId === claim.workId);
  assert.ok(message);
  return message.id;
};
const sendTyped = (store: Store, text = 'Dessine', patch: object = {}) =>
  ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text, attachments: [], ...patch }));

async function serve(store: Store) {
  const probe = createServer();
  await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
  const address = probe.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>(done => probe.close(() => done()));
  // The route reads the store only: no turn runs, so the worker and the engine are never called.
  const server = createHttpServer({ store, worker: {} as Worker, engine: {} as Engine, port, root, csrfToken: 'a'.repeat(64) });
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
  return {
    get: (route: string, headers: Record<string, string> = IN_FRAME) => fetch(`http://127.0.0.1:${port}${route}`, { headers }),
    close: () => new Promise<void>(done => server.close(() => done())),
  };
}

async function withRoute(run: (app: { store: Store; get: Awaited<ReturnType<typeof serve>>['get'] }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'mino-visual-route-'));
  const store = openStore({ path: join(dir, 'mino.sqlite'), mascots });
  const app = await serve(store);
  try {
    await run({ store, get: app.get });
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Writes what the store never would, while it is closed: the store holds its database exclusively. The table's guard
 * triggers are lifted for this one write and put back as they were.
 */
function tamper(path: string, table: string, sql: string, ...params: string[]) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    const triggers = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?`).all(table) as { name: string; sql: string }[];
    for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
    db.prepare(sql).run(...params);
    for (const trigger of triggers) db.exec(trigger.sql);
  } finally {
    db.close();
  }
}

test('the route serves a chat reply’s mermaid and visual blocks alone, in a sandboxed and offline document', async () => {
  await withRoute(async ({ store, get }) => {
    sendTyped(store);
    const id = replyIn(store, `${MERMAID_REPLY}\n\n${VISUAL_REPLY}\n\n${CHART_REPLY}`);
    for (const theme of ['light', 'dark'] as const) {
      const mermaid = await get(`/api/messages/${id}/visuals/0?theme=${theme}`);
      assert.equal(mermaid.status, 200);
      assert.equal(mermaid.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(mermaid.headers.get('content-security-policy'), FRAME_CSP);
      assert.equal(mermaid.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.equal(mermaid.headers.get('x-dns-prefetch-control'), 'off');
      assert.equal(mermaid.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()');
      assert.equal(mermaid.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(mermaid.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(mermaid.headers.get('cache-control'), 'no-store');
      const page = await mermaid.text();
      assert.match(page, new RegExp(`color-scheme:${theme};`));
      assert.match(page, new RegExp(`--ez-ink:${VISUAL_THEME_TOKENS[theme].ink};`));
      assert.ok(page.includes(`"theme":"base","themeVariables":${JSON.stringify(mermaidThemeVariables(theme, VISUAL_THEME_TOKENS[theme]))}`), 'Mermaid draws with the theme tokens');
      assert.ok(!page.includes('data-ez-kit') && !page.includes('ez-sprite'), 'a diagram gets neither the kit nor the icons');
      assert.match(page, /"securityLevel":"strict","htmlLabels":false,"maxTextSize":8000/);
      assert.ok(page.includes('globalThis["mermaid"]'), 'Mermaid is inlined for a mermaid block');
      assert.ok(!page.includes('Chart.js v'), 'Chart.js is not');
      const diagram = /mermaid\.render\('ez-diagram',("(?:[^"\\]|\\.)*")\)/.exec(page)?.[1];
      assert.ok(diagram, 'the program renders one diagram');
      assert.equal(JSON.parse(diagram), '\ngraph TD\n  A["</script><script>alert(1)</script>"] --> B\n', 'the front matter and the init directive never reach Mermaid');
      assert.ok(page.includes('\\u003c/script>\\u003cscript>alert(1)\\u003c/script>'), 'the diagram stays a string inside its script');
      assert.equal(page.match(/<\/script>/g)?.length, 4, 'only the lockdown, the bridge, Mermaid and the program close a script');
      assert.ok(page.indexOf('RTCPeerConnection') < page.indexOf('globalThis["mermaid"]'), 'WebRTC is locked before Mermaid runs');
      assert.ok(!/<script[^>]*\bsrc=/i.test(page) && !/https?:\/\//.test(page.replace(/<script>[\s\S]*?<\/script>/g, '')), 'nothing loads from a network');

      const visual = await (await get(`/api/messages/${id}/visuals/1?theme=${theme}`)).text();
      assert.ok(visual.indexOf('RTCPeerConnection') < visual.indexOf('<div class="carte">'), 'WebRTC is locked before the person’s markup');
      assert.ok(visual.includes(`<body><div class="carte">Synthèse</div>\n${VISUAL_ICON_SPRITE}</body>`), 'the icons append after the person’s markup');
      assert.ok(visual.indexOf('--ez-ink') < visual.indexOf(VISUAL_KIT_STYLE), 'the kit follows the theme tokens it reads');
      assert.ok(!visual.includes('globalThis["mermaid"]') && !visual.includes('Chart.js v'), 'a visual without a chart gets no library');
      assert.match(visual, /a\[href\]\{pointer-events:none;cursor:default\}/);
      assert.match(visual, /ezrabot:visual-height/);

      const chart = await (await get(`/api/messages/${id}/visuals/2?theme=${theme}`)).text();
      assert.ok(chart.includes('Chart.js v4.6.3') && !chart.includes('globalThis["mermaid"]'), 'Chart.js is inlined only where the code uses it');
      assert.ok(chart.indexOf('Chart.js v4.6.3') < chart.indexOf('new Chart('), 'the library loads before the person’s script');
      const defaults = chart.indexOf(`<script>${chartThemeDefaultsScript(theme, VISUAL_THEME_TOKENS[theme])}</script>`);
      assert.ok(chart.indexOf('Chart.js v4.6.3') < defaults && defaults < chart.indexOf('new Chart('), 'the theme defaults run between the library and the person’s chart');
      assert.match(chart, /ezrabot:visual-snapshot/);
    }
  });
});

test('the route refuses a request that is not a same-origin frame, a theme other than light or dark, and blocks out of bounds', async () => {
  await withRoute(async ({ store, get }) => {
    sendTyped(store);
    const big = fence('mermaid Gros', 'x'.repeat(INLINE_VISUAL_LIMITS.maxCharsPerBlock + 1));
    const small = fence('mermaid Petit', 'graph TD');
    const id = replyIn(store, [small, big, small, small, small].join('\n\n'));
    const route = `/api/messages/${id}/visuals/0?theme=light`;
    assert.equal((await get(route)).status, 200);
    for (const headers of [{}, { 'sec-fetch-site': 'same-origin' }, { ...IN_FRAME, 'sec-fetch-dest': 'document' }, { 'sec-fetch-dest': 'iframe' },
      { ...IN_FRAME, 'sec-fetch-site': 'same-site' }, { ...IN_FRAME, 'sec-fetch-site': 'cross-site' }, { ...IN_FRAME, 'sec-fetch-site': 'none' }]) {
      assert.equal((await get(route, headers)).status, 403, JSON.stringify(headers));
    }
    for (const query of ['', '?theme=', '?theme=Dark', '?theme=sepia', '?theme=light&theme=dark']) {
      assert.equal((await get(`/api/messages/${id}/visuals/0${query}`)).status, 400, query);
    }
    assert.equal((await get(`/api/messages/${id}/visuals/1?theme=dark`)).status, 422, 'too large');
    assert.equal((await get(`/api/messages/${id}/visuals/4?theme=dark`)).status, 422, 'past three ready blocks');
    assert.equal((await get(`/api/messages/${id}/visuals/3?theme=dark`)).status, 200);
    assert.equal((await get(`/api/messages/${id}/visuals/5?theme=dark`)).status, 404, 'no such block');
    assert.equal((await get('/api/messages/m_absent/visuals/0?theme=dark')).status, 404, 'no such message');
    assert.equal((await get(`/api/messages/${id}/visuals/1000?theme=dark`)).status, 404, 'an index past three digits is not this route');
  });
});

test('the route refuses every provenance that is not a chat reply to an internal request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-visual-route-'));
  const path = join(dir, 'mino.sqlite');
  let store = openStore({ path, mascots });
  const chat = (patch: object = {}, context?: Parameters<Store['dispatch']>[1]) => {
    ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Dessine', attachments: [], ...patch }, context));
    return replyIn(store, MERMAID_REPLY, 'document' in patch ? 'doc' : 'chat');
  };
  const ids = {
    allowed: chat(), telegram: chat({}, { activeWorkIds: [], channelKind: 'telegram' }), slack: chat({}, { activeWorkIds: [], channelKind: 'slack' }),
    document: chat({ document: { reviewerBotId: null } }), event: chat(), receipt: chat(), unknown: chat(),
    person: store.view().messages.find(message => message.role === 'user')?.id ?? '',
  };
  store.close();
  const requestOf = '(SELECT w.request_message_id FROM messages m JOIN attempts a ON a.id = m.attempt_id JOIN works w ON w.id = a.work_id WHERE m.id = ?)';
  tamper(path, 'origins', `UPDATE origins SET kind = 'event' WHERE message_id = ${requestOf}`, ids.event);
  tamper(path, 'attempts', `UPDATE attempts SET tool_execution_id = 'exec_1' WHERE id = (SELECT attempt_id FROM messages WHERE id = ?)`, ids.receipt);
  tamper(path, 'origins', `DELETE FROM origins WHERE message_id = ${requestOf}`, ids.unknown);
  store = openStore({ path, mascots });
  const app = await serve(store);
  try {
    const status = (id: string) => app.get(`/api/messages/${id}/visuals/0?theme=light`).then(response => response.status);
    assert.equal(await status(ids.allowed), 200);
    // A request of the person has no visual block: without the provenance check first, it would answer 404.
    for (const name of ['telegram', 'slack', 'document', 'person', 'event', 'receipt', 'unknown'] as const) {
      assert.equal(await status(ids[name]), 403, name);
      assert.equal(store.view().messages.find(message => message.id === ids[name])?.visualsAllowed, false, `${name}: the page is told the same`);
    }
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the document of a block: front matter and directives never reach Mermaid, a library cannot close its script, a missing one fails clearly', () => {
  assert.equal(mermaidDiagramSource('---\nconfig:\n  theme: forest\n---\ngraph TD'), 'graph TD');
  assert.equal(mermaidDiagramSource('  ---  \r\nconfig: {}\r\n---\r\n%%{init: {}}%%graph TD'), 'graph TD');
  assert.equal(mermaidDiagramSource('%%{init: {}}%%\n---\nconfig: {}\n---\ngraph TD'), 'graph TD', 'front matter uncovered by a directive removal goes too');
  assert.equal(mermaidDiagramSource('graph TD\n  A --- B'), 'graph TD\n  A --- B');

  const dir = mkdtempSync(join(tmpdir(), 'mino-vendor-'));
  try {
    const visual = parseInlineVisuals(CHART_REPLY).blocks[0];
    const diagram = parseInlineVisuals(fence('mermaid', 'graph TD')).blocks[0];
    assert.ok(visual && diagram);
    assert.throws(() => renderInlineVisualHtml({ block: visual, theme: 'light', root: dir }), /dist\/web\/vendor\/chart\.umd\.min\.js/);
    assert.throws(() => renderInlineVisualHtml({ block: diagram, theme: 'light', root: dir }), /dist\/web\/vendor\/mermaid\.min\.js/);
    mkdirSync(join(dir, 'dist/web/vendor'), { recursive: true });
    writeFileSync(join(dir, 'dist/web/vendor/chart.umd.min.js'), 'window.Chart = "</SCRIPT><b>échappé</b>";');
    const page = renderInlineVisualHtml({ block: visual, theme: 'dark', root: dir });
    assert.ok(page.includes('window.Chart = "<\\/SCRIPT><b>échappé</b>";'));
    assert.ok(!/<\/script><b>/i.test(page));
    assert.throws(() => renderInlineVisualHtml({ block: { ...visual, status: 'too_large' }, theme: 'dark', root: dir }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const whole = parseInlineVisuals(fence('visual', '<!-- note -->\n<!DOCTYPE html><html><script>window.x = 1</script><head><title>Carte</title><style>body{color:red}</style></head><body><p>Corps</p></body></html>')).blocks[0];
  assert.ok(whole);
  const page = renderInlineVisualHtml({ block: whole, theme: 'light', root });
  assert.equal(page.match(/<head/gi)?.length, 1, 'a document keeps its single head');
  assert.ok(page.startsWith('<!-- note -->\n<!DOCTYPE html><meta charset="utf-8"><script>[\'RTCPeerConnection\''), 'the lockdown follows the doctype, before any of the person’s markup');
  assert.ok(page.indexOf('--ez-ink') < page.indexOf('body{color:red}'), 'the theme comes first, so the person’s style wins');
  assert.ok(page.indexOf('ezrabot:visual-height') < page.indexOf('</body>'), 'the bridge runs inside the body');
  const bare = renderInlineVisualHtml({ block: { ...whole, code: '<html lang="en"><body>Corps</body></html>' }, theme: 'light', root });
  assert.ok(bare.startsWith('<!doctype html><meta charset="utf-8"><script>[\'RTCPeerConnection\''), 'a document without a doctype gets one, then the lockdown');

  const literal = `<p id="el"></p><script>el.textContent = '<head>'; document.title = "<body>";</script>`;
  const fragment = parseInlineVisuals(fence('visual', literal)).blocks[0];
  assert.ok(fragment);
  const wrapped = renderInlineVisualHtml({ block: fragment, theme: 'light', root });
  assert.ok(wrapped.includes(`<body>${literal}\n${VISUAL_ICON_SPRITE}</body>`), 'a fragment whose script names <head> stays a fragment, its script intact');
  assert.equal(wrapped.match(/<head>/g)?.length, 2, 'the wrapper’s head and the one inside the string, nothing inserted into it');
});

test('a frame’s own scripts cannot open an HTML comment, and front matter after a byte order mark or blank lines goes', () => {
  const diagram = parseInlineVisuals(fence('mermaid', 'graph TD')).blocks[0];
  assert.ok(diagram);
  const dir = mkdtempSync(join(tmpdir(), 'mino-vendor-'));
  try {
    mkdirSync(join(dir, 'dist/web/vendor'), { recursive: true });
    writeFileSync(join(dir, 'dist/web/vendor/mermaid.min.js'), 'var a = "<!--<script>";');
    const page = renderInlineVisualHtml({ block: diagram, theme: 'light', root: dir });
    assert.ok(page.includes('var a = "<\\!--<script>";'));
    assert.ok(!page.includes('<!--'), 'no script of the frame opens a comment');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(mermaidDiagramSource('\uFEFF---\nconfig:\n  securityLevel: loose\n---\ngraph TD'), 'graph TD');
  assert.equal(mermaidDiagramSource('\n\n  --- # réglages\r\nconfig: {}\r\n  ---  \r\ngraph TD'), 'graph TD');
  const page = renderInlineVisualHtml({ block: diagram, theme: 'light', root });
  assert.match(page, /"secure":\["secure","securityLevel","startOnLoad","maxTextSize","maxEdges","suppressErrorRendering","htmlLabels","flowchart"\]/);
});

test('the theme of a visual is the theme of the application', async () => {
  const scheme = await import(join(root, '../src/theme/scheme.ts')) as { THEME_PALETTES: Record<'light' | 'dark', Record<string, string>> };
  for (const theme of ['light', 'dark'] as const) {
    assert.deepEqual(VISUAL_THEME_TOKENS[theme], Object.fromEntries(Object.entries(VISUAL_THEME_ALIASES).map(([name, token]) => [name, scheme.THEME_PALETTES[theme][token]])), theme);
  }
});

test('history reads each visual block as one line, so a long diagram never fills the history budget', () => {
  const diagram = fence('mermaid Architecture', `graph TD\n${'  A --> B\n'.repeat(700)}`);
  const exchanges: Exchange[] = [{ request: { text: `DEMANDE ${fence('mermaid Collé', 'graph LR')}`, attachments: [] }, replies: [{ by: 'Mino', text: `Avant\n\n${diagram}\n\nAprès` }], deliverable: null }];
  const history = composeHistory({ exchanges, budgetChars: 1_000, olderChars: 200, deliverableIndex: -1 });
  assert.match(history.text, /Mino : Avant\n\n\[Visuel intégré : Architecture\]\n\nAprès/);
  assert.ok(!history.text.includes('A --> B'));
  assert.equal(history.clippedChars, 0, 'nothing is cut: the condensed reply fits whole');
  assert.equal(history.plan.entries[0]?.components[1]?.sourceChars, Array.from('Avant\n\n[Visuel intégré : Architecture]\n\nAprès').length);
  assert.ok(history.text.includes('```mermaid Collé'), 'the person’s own text is kept as written');
});

const contextSource = (patch: Partial<ContextSource> = {}): ContextSource => ({
  bot: { name: 'Mino', title: '', instructions: '', replyStyle: 'concise', contextSize: 'short' }, memories: [], exchanges: [], request: { text: 'Explique', attachments: [] }, ...patch,
});
const FORMAT = /```mermaid Titre court```[\s\S]*```visual Titre court```/;
const AUTO = /Ajoute spontanément un visuel intégré/;

test('a chat turn learns the visual format, proposes visuals unless the person turned them off, and keeps deliverables apart', () => {
  const auto = composeContext(contextSource());
  assert.equal(auto.plan.policyVersion, 15);
  assert.deepEqual(ContextPlanSchema.parse(JSON.parse(JSON.stringify(auto.plan))), auto.plan);
  assert.match(auto.turn.baseInstructions, FORMAT);
  assert.match(auto.turn.baseInstructions, AUTO);
  assert.match(auto.turn.baseInstructions, /Au plus 8000 caractères par bloc et 3 blocs par message/);
  assert.match(auto.turn.baseInstructions, /Livrable : [^\n]*« Tous mes résultats »[^\n]*ne recopie pas son code/);
  assert.ok(!/ne recopie pas le code dans `reply`/.test(auto.turn.baseInstructions), 'the old rule that contradicted visuals is gone');
  assert.equal(composeContext(contextSource({ autoVisuals: true })).sha256, auto.sha256, 'on is the default');

  const off = composeContext(contextSource({ autoVisuals: false }));
  assert.match(off.turn.baseInstructions, FORMAT, 'the format stays known for an explicit request');
  assert.doesNotMatch(off.turn.baseInstructions, AUTO);
  assert.match(off.turn.baseInstructions, /seulement si la personne en demande un/);

  const channel = composeContext(contextSource({ fromExternalChannel: true }));
  assert.doesNotMatch(channel.turn.baseInstructions, FORMAT);
  assert.doesNotMatch(channel.turn.baseInstructions, AUTO);
  assert.match(channel.turn.baseInstructions, /Telegram ou Slack[^\n]*sans bloc `visual` ni `mermaid`/);

  const receipt: ReceiptContext = { priorReply: 'Je propose.', toolkit: 'gmail', accountAlias: 'perso', toolSlug: 'GMAIL_SEND', version: '1', arguments: '{}', state: 'completed', category: null, logId: null, summary: null };
  const silent: [string, ContextSource][] = [
    ['event', contextSource({ request: { text: 'Événement', attachments: [], trigger: 'event' } })],
    ['receipt', contextSource({ receipt })],
    ['document', contextSource({ task: { step: 'draft', authorName: 'Mino', reviewerName: null, goal: null, infos: [], document: null, handoff: null } })],
  ];
  for (const [name, source] of silent) {
    const { baseInstructions } = composeContext(source).turn;
    assert.ok(!/visuel|mermaid/i.test(baseInstructions), name);
    assert.match(baseInstructions, /Livrable HTML : `body` est une page autonome/, name);
  }
  assert.match(composeContext(contextSource({ request: { text: 'Programmé', attachments: [], trigger: 'routine' } })).turn.baseInstructions, AUTO, 'a routine reply renders its visuals');
});

test('the visuals preference reaches the next chat turn, also after a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-visuals-'));
  const path = join(dir, 'mino.sqlite');
  let store = openStore({ path, mascots });
  const nextTurn = () => {
    sendTyped(store, 'Explique le flux');
    const claim = store.claimNext('chat');
    assert.ok(claim);
    store.finishJob(claim, { kind: 'succeeded', reply: { reply: 'Ok', deliverable: null }, used: { model: 'm', effort: 'low', speed: 'standard' }, threadId: 't', turnId: randomUUID() });
    return claim.turn.baseInstructions;
  };
  try {
    assert.match(nextTurn(), AUTO);
    ok(store.dispatch({ type: 'preferences.update', requestId: randomUUID(), autoVisuals: false }));
    store.close();
    store = openStore({ path, mascots });
    const off = nextTurn();
    assert.match(off, FORMAT);
    assert.doesNotMatch(off, AUTO);
    ok(store.dispatch({ type: 'preferences.update', requestId: randomUUID(), autoVisuals: true }));
    assert.match(nextTurn(), AUTO);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a channel message is marked with its channel, its turn writes plain text, and a visual it wrote anyway leaves as one line', async () => {
  for (const adapter of ['telegram', 'slack'] as const) {
    await withStore(async store => {
      const sent: string[] = [];
      const handler = createThreadReplyHandler({ store, worker: { sync() {} }, replyTimeoutMs: 5_000 });
      const message: ChannelInboundMessage = {
        adapter, accountId: 'acct', updateId: `u-${adapter}`, messageId: 'm1', chatId: 'c1', threadKey: null, senderId: 's1', senderName: 'Ana',
        text: 'Montre le flux', receivedAt: new Date().toISOString(), untrusted: true,
      };
      const done = handler(message, async text => {
        sent.push(text);
        return { ok: true, remoteMessageIds: ['r1'] };
      }, new AbortController().signal);
      const claim = store.claimNext('chat');
      assert.ok(claim);
      assert.match(claim.turn.baseInstructions, /Telegram ou Slack[^\n]*sans bloc `visual` ni `mermaid`/);
      assert.doesNotMatch(claim.turn.baseInstructions, FORMAT);
      store.finishJob(claim, { kind: 'succeeded', reply: { reply: `Voici :\n\n${fence('mermaid Flux', 'graph TD')}\n\nFin.`, deliverable: null }, used: { model: 'm', effort: 'low', speed: 'standard' }, threadId: 't', turnId: randomUUID() });
      await done;
      assert.deepEqual(sent, ['Voici :\n\n[Visuel : Flux — visible sur l’application ordinateur]\n\nFin.']);
      const reply = store.view().messages.find(candidate => candidate.role === 'assistant');
      assert.ok(reply);
      assert.equal(reply.visualsAllowed, false);
      assert.deepEqual(store.messageVisualSource(reply.id), { found: true, verdict: { allowed: false, reason: 'external_channel' }, text: reply.text });
    });
  }
});

test('a request a channel relayed before version 27 is marked by the migration, so its reply never renders visuals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-visual-v27-'));
  const path = join(dir, 'mino.sqlite');
  let store = openStore({ path, mascots });
  const relay = (requestId: string, text: string) => {
    ok(store.dispatch({ type: 'message.send', requestId, botId: 'nova', text, attachments: [] }));
    return replyIn(store, MERMAID_REPLY);
  };
  const ids = {
    typed: relay(randomUUID(), 'Dessine'),
    telegram: relay('ch-0123456789abcdef', '[Telegram · Ana] Dessine'),
    slack: relay('ch-fedcba9876543210', '[Slack] Dessine'),
    unknown: relay('ch-00aa00aa00aa00aa', 'Dessine'),
  };
  store.close();
  const old = new DatabaseSync(path);
  old.exec(`${UNDO_V27} PRAGMA user_version = 26;`);
  old.close();

  store = openStore({ path, mascots });
  const app = await serve(store);
  try {
    assert.equal((await app.get(`/api/messages/${ids.typed}/visuals/0?theme=light`)).status, 200);
    for (const name of ['telegram', 'slack', 'unknown'] as const) {
      const reply = store.view().messages.find(message => message.id === ids[name]);
      assert.ok(reply);
      assert.deepEqual(store.messageVisualSource(ids[name]), { found: true, verdict: { allowed: false, reason: 'external_channel' }, text: reply.text }, name);
      assert.equal(reply.visualsAllowed, false, name);
      assert.equal((await app.get(`/api/messages/${ids[name]}/visuals/0?theme=light`)).status, 403, name);
    }
  } finally {
    await app.close();
    store.close();
  }
  // The store holds its database exclusively: it is read once closed.
  const raw = new DatabaseSync(path);
  try {
    const kinds = raw.prepare('SELECT m.text, o.channel_kind FROM origins o JOIN messages m ON m.id = o.message_id ORDER BY m.seq').all();
    assert.deepEqual(kinds.map(row => [row.text, row.channel_kind]), [
      ['Dessine', null], ['[Telegram · Ana] Dessine', 'telegram'], ['[Slack] Dessine', 'slack'], ['Dessine', 'unknown'],
    ]);
    assert.throws(() => raw.exec('UPDATE origins SET channel_kind = NULL'), /origins are immutable/);
  } finally {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a full HTML visual without closing </body> keeps literal </body> inside <script> untouched and scans leading comments linearly', () => {
  const code = `<!doctype html><html><body><div id="out"></div><script>document.getElementById('out').textContent = '</body></html>';</script>`;
  const html = renderInlineVisualHtml({
    block: { index: 0, kind: 'visual', title: 'Doc', code, charCount: code.length, status: 'ready' },
    theme: 'dark',
    root,
  });
  assert.ok(html.includes(`textContent = '</body></html>';`), 'script literal must stay intact');
  assert.ok(html.includes('ezrabot:visual-height'), 'bridge must still be injected');

  const manyComments = `${'<!-- x -->'.repeat(400)}<p>Fragment</p>`;
  const started = performance.now();
  const rendered = renderInlineVisualHtml({
    block: { index: 0, kind: 'visual', title: 'Comments', code: manyComments, charCount: manyComments.length, status: 'ready' },
    theme: 'light',
    root,
  });
  assert.ok(performance.now() - started < 100, 'leading comment scan must stay linear');
  assert.ok(rendered.includes('<p>Fragment</p>'));
});

const repoRoot = join(root, '..');

test('the kit is versioned, offline, and wraps words whole', () => {
  assert.equal(VISUAL_KIT_VERSION, 1);
  assert.equal(VISUAL_KIT_STYLE, `<style data-ez-kit="1">${VISUAL_KIT_CSS}</style>`);
  for (const name of ['stack', 'row', 'grid', 'layer', 'layer--accent', 'card', 'card--accent', 'node', 'arrow', 'arrow--both', 'arrow--down', 'arrow--up', 'arrow--right', 'stat', 'chip', 'callout', 'table', 'kv', 'control', 'icon-box', 'tone-blue', 'tone-green', 'tone-amber', 'tone-purple', 'i']) {
    assert.ok(new RegExp(`\\.ez-${name}[{,\\s>:).\\]]`).test(VISUAL_KIT_CSS), `.ez-${name}`);
  }
  assert.ok(VISUAL_KIT_CSS.includes(':where(.ez-grid){display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr))'));
  assert.ok(VISUAL_KIT_CSS.includes(':where(.ez-i){width:1.125em;height:1.125em;stroke:currentColor;fill:none;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round;flex:none'));
  assert.ok(VISUAL_KIT_CSS.includes(':where(.ez-stat>strong,.ez-stat>b)'));
  assert.ok(VISUAL_KIT_CSS.includes('hyphens:auto') && VISUAL_KIT_CSS.includes('overflow-wrap:break-word') && VISUAL_KIT_CSS.includes('word-break:normal'));
  assert.ok(VISUAL_KIT_CSS.includes('text-wrap:balance'));
  assert.ok(!/anywhere|break-all/.test(VISUAL_KIT_CSS), 'a word is never cut at any letter');
  assert.ok(/:where\(input\[type="range"\]\)\{[^}]*accent-color:var\(--ez-accent\)/.test(VISUAL_KIT_CSS));
  assert.ok(/:where\(button\)/.test(VISUAL_KIT_CSS) && /:where\(output\)/.test(VISUAL_KIT_CSS));
  assert.ok(!/url\(|@import|https?:|<\//i.test(VISUAL_KIT_CSS), 'the kit loads nothing and cannot close its style element');
  assert.ok(VISUAL_KIT_CSS.length > 3_500 && VISUAL_KIT_CSS.length < 6_500, `${VISUAL_KIT_CSS.length} characters`);
});

test('the sprite holds the 24 official Lucide icons, hidden, and nothing that runs or loads', () => {
  assert.deepEqual([...VISUAL_ICON_IDS], ['user', 'cpu', 'memory', 'disk', 'gpu', 'server', 'database', 'cloud', 'lock', 'key', 'app', 'phone', 'laptop', 'network', 'file', 'folder', 'gear', 'bolt', 'clock', 'chart', 'check', 'warn', 'arrow', 'bot']);
  assert.ok(VISUAL_ICON_SPRITE.startsWith('<svg class="ez-sprite" aria-hidden="true" focusable="false" style="position:absolute;width:0;height:0;overflow:hidden"><defs>'));
  const symbols = [...VISUAL_ICON_SPRITE.matchAll(/<symbol id="i-([a-z]+)" viewBox="0 0 24 24">(.*?)<\/symbol>/g)];
  assert.deepEqual(symbols.map(symbol => symbol[1]), [...VISUAL_ICON_IDS]);
  for (const [, id, shapes] of symbols) assert.match(shapes ?? '', /^(?:<(?:path|circle|rect|line|polyline|ellipse) [^<>]*\/>)+$/, id);
  assert.ok(!/<script|\son\w+=|href|https?:/i.test(VISUAL_ICON_SPRITE));
  const output = execFileSync(process.execPath, ['scripts/generate-visual-icons.mjs', '--check'], { cwd: repoRoot, encoding: 'utf8' });
  assert.match(output, /conformes à lucide-react \(24\)/, 'the geometries are byte for byte those of lucide-react');
});

test('a visual fragment and a whole document both receive the kit and the icons, the person’s markup intact', () => {
  const fragment = parseInlineVisuals(fence('visual Couches', '<div class="ez-stack"><svg class="ez-i"><use href="#i-cpu"/></svg></div>')).blocks[0];
  assert.ok(fragment);
  const page = renderInlineVisualHtml({ block: fragment, theme: 'light', root });
  assert.equal(page.split(VISUAL_KIT_STYLE).length, 2, 'the kit once');
  assert.ok(page.indexOf('</style>') < page.indexOf(VISUAL_KIT_STYLE) && page.indexOf(VISUAL_KIT_STYLE) < page.indexOf('</head>'), 'right after the theme, in the head');
  assert.ok(page.includes(`<body><div class="ez-stack"><svg class="ez-i"><use href="#i-cpu"/></svg></div>\n${VISUAL_ICON_SPRITE}</body>`), 'sprite appended after user markup');

  const code = `<!DOCTYPE html><html><head><style>.x{color:red}</style></head><body class="b"><script>var s = '<body>';</script><svg class="ez-i"><use href="#i-bot"/></svg></body></html>`;
  const whole = renderInlineVisualHtml({ block: { ...fragment, code, charCount: code.length }, theme: 'dark', root });
  assert.ok(whole.startsWith(`<!DOCTYPE html><meta charset="utf-8">`));
  assert.ok(whole.endsWith(code.slice('<!DOCTYPE html>'.length)), 'the document after the prelude is the person’s, byte for byte');
  assert.ok(whole.indexOf(VISUAL_KIT_STYLE) < whole.indexOf('.x{color:red}'), 'the person’s style comes after the kit and wins');
  assert.ok(whole.includes(`document.body.insertAdjacentHTML('beforeend',${JSON.stringify(VISUAL_ICON_SPRITE).replace(/</g, '\\u003c')})`), 'the sprite appends to the parsed body, with no scan of the person’s scripts');
});

test('Mermaid draws with the base theme and the tokens, its strict settings unchanged', () => {
  const diagram = parseInlineVisuals(fence('mermaid', 'graph TD\n  A --> B')).blocks[0];
  assert.ok(diagram);
  for (const theme of ['light', 'dark'] as const) {
    const page = renderInlineVisualHtml({ block: diagram, theme, root });
    const config = JSON.parse(/mermaid\.initialize\((\{[\s\S]*?\})\);\n/.exec(page)?.[1] ?? 'null') as Record<string, unknown>;
    assert.equal(config.securityLevel, 'strict');
    assert.equal(config.htmlLabels, false);
    assert.deepEqual(config.flowchart, { htmlLabels: false });
    assert.equal(config.startOnLoad, false);
    assert.deepEqual(config.secure, ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering', 'htmlLabels', 'flowchart']);
    assert.equal(config.theme, 'base');
    const variables = config.themeVariables as Record<string, unknown>;
    const tokens = VISUAL_THEME_TOKENS[theme];
    assert.equal(variables.darkMode, theme === 'dark');
    assert.equal(variables.primaryTextColor, tokens.ink);
    assert.equal(variables.primaryColor, tokens['accent-surface']);
    assert.equal(variables.lineColor, tokens['ink-soft']);
    assert.equal(variables.gitBranchLabel0, theme === 'dark' ? '#0b0b0c' : '#ffffff');
    assert.equal(variables.git0, VISUAL_CHART_PALETTE[theme][0]);
    for (const [name, value] of Object.entries(variables)) {
      if (typeof value === 'string' && name !== 'fontFamily') assert.match(value, /^#[0-9a-f]{6}$/, name);
    }
  }
});

/** WCAG relative luminance of a `#rrggbb` color. */
function luminance(hex: string): number {
  const channel = (offset: number) => {
    const c = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

test('Chart.js takes the theme: text, grid and tooltip colors, and a palette for datasets without colors', async () => {
  const { runInNewContext } = await import('node:vm');
  for (const theme of ['light', 'dark'] as const) {
    const tokens = VISUAL_THEME_TOKENS[theme];
    assert.equal(VISUAL_CHART_PALETTE[theme].length, 5);
    for (const color of VISUAL_CHART_PALETTE[theme]) assert.ok(contrast(color, tokens.bg) >= 4.5 && contrast(color, tokens.surface) >= 4.5, `${theme} ${color}`);

    const plugins: { id: string; beforeUpdate(chart: unknown): void }[] = [];
    const defaults = {
      font: { family: '' }, scale: { grid: {}, ticks: {} }, scales: {},
      plugins: { tooltip: {}, legend: { labels: {} }, title: {}, subtitle: {}, colors: { enabled: true } },
    } as Record<string, any>;
    const window: Record<string, unknown> = {};
    runInNewContext(chartThemeDefaultsScript(theme, tokens), { Chart: { defaults, register: (plugin: (typeof plugins)[number]) => plugins.push(plugin) }, window });
    assert.equal(defaults.color, tokens.ink);
    assert.equal(defaults.borderColor, tokens.border);
    assert.match(defaults.font.family, /^system-ui/);
    assert.equal(defaults.scale.grid.color, tokens.border);
    assert.equal(defaults.scale.ticks.color, tokens['ink-soft']);
    assert.equal(defaults.plugins.tooltip.backgroundColor, tokens['surface-hover']);
    assert.equal(defaults.plugins.tooltip.bodyColor, tokens.ink);
    assert.equal(defaults.plugins.legend.labels.color, tokens.ink);
    assert.equal(defaults.plugins.colors.enabled, false);
    assert.equal('ezChartPalette' in window, false, 'palette stays private to the plugin');

    const palette = VISUAL_CHART_PALETTE[theme];
    const bar = { config: { type: 'bar', data: { datasets: [{ data: [1] }, { data: [2], backgroundColor: '#123456' }] } } };
    plugins[0]?.beforeUpdate(bar);
    assert.deepEqual(bar.config.data.datasets, [
      { data: [1], borderColor: palette[0], backgroundColor: palette[0] },
      { data: [2], backgroundColor: '#123456', borderColor: palette[1] },
    ], 'a color the person chose stays');
    const chartOptBar = { config: { type: 'bar', options: { backgroundColor: '#cc1122' }, data: { datasets: [{ data: [1] }] } } };
    plugins[0]?.beforeUpdate(chartOptBar);
    assert.equal((chartOptBar.config.data.datasets[0] as Record<string, unknown>).backgroundColor, undefined, 'chart options.backgroundColor is not overwritten');
    const elOptBar = { config: { type: 'bar', options: { elements: { bar: { backgroundColor: '#cc1122' } } }, data: { datasets: [{ data: [1] }] } } };
    plugins[0]?.beforeUpdate(elOptBar);
    assert.equal((elOptBar.config.data.datasets[0] as Record<string, unknown>).backgroundColor, undefined, 'options.elements.bar.backgroundColor is not overwritten');
    const dsOptBar = { config: { type: 'bar', options: { datasets: { bar: { backgroundColor: '#cc1122' } } }, data: { datasets: [{ data: [1] }] } } };
    plugins[0]?.beforeUpdate(dsOptBar);
    assert.equal((dsOptBar.config.data.datasets[0] as Record<string, unknown>).backgroundColor, undefined, 'options.datasets.bar.backgroundColor is not overwritten');
    const pie = { config: { type: 'doughnut', data: { datasets: [{ data: [1, 2, 3] }] } } };
    plugins[0]?.beforeUpdate(pie);
    assert.deepEqual(JSON.parse(JSON.stringify(pie.config.data.datasets[0])), { data: [1, 2, 3], backgroundColor: palette.slice(0, 3), borderColor: tokens.surface });
  }
});

test('a chat turn learns when to use each format, the kit, its icons and tokens, from one short layered example', () => {
  const { baseInstructions } = composeContext(contextSource()).turn;
  assert.match(baseInstructions, /Choix du format : `visual` avec le kit pour une architecture en couches[^\n]*`mermaid` pour un organigramme[^\n]*texte simple quand un visuel n’aide pas/);
  for (const name of ['ez-stack', 'ez-row', 'ez-grid', 'ez-layer', 'ez-card', 'ez-node', 'ez-arrow', 'ez-arrow--both', 'ez-icon-box', 'ez-tone-blue', 'ez-tone-green', 'ez-tone-amber', 'ez-tone-purple', 'ez-stat', 'ez-chip', 'ez-callout', 'ez-table', 'ez-kv', 'ez-control']) assert.ok(baseInstructions.includes(name), name);
  assert.ok(baseInstructions.includes(VISUAL_ICON_IDS.join(', ')), 'every icon id');
  for (const token of ['ink', 'ink-soft', 'surface', 'surface-hover', 'border', 'accent', 'accent-surface']) assert.ok(baseInstructions.includes(`var(--ez-${token})`), token);
  const example = /Exemple de couches : (<div class="ez-stack">.*<\/div>)$/m.exec(baseInstructions)?.[1] ?? '';
  assert.equal(example.match(/ez-arrow--both/g)?.length, 2);
  assert.equal(example.match(/<svg class="ez-i" aria-hidden="true"><use href="#i-(?:app|cpu|gpu)"\/><\/svg>/g)?.length, 3);
  assert.equal(example.match(/<div/g)?.length, example.match(/<\/div>/g)?.length, 'the example is balanced');
  const visualPart = baseInstructions.slice(baseInstructions.indexOf('Visuel intégré'), baseInstructions.indexOf('Ajoute spontanément'));
  assert.ok(visualPart.length < 2_700, `the visual guidance stays short: ${visualPart.length} characters`);
});
