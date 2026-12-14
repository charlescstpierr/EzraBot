import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkMentions } from '../src/domain.js';
import type { ReplyPartial } from '../src/live-protocol.js';
import type { AppView, AttemptView, MessageView, WorkView } from '../src/protocol.js';
import { mergeReply, pruneReplies, stillWriting, type LiveReplies } from '../web/live-replies.js';
import { renderMarkdownHtml } from '../web/markdown.js';
import { insertMention, mentionQuery, rebase, trimForSend } from '../web/mentions.js';
import { searchThread } from '../web/search.js';
import { looksLikeDocumentRequest } from '../web/tasks.js';

// --- Markdown rendering and thread search. ---

const decode = (html: string) => html.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const hrefs = (html: string) => [...html.matchAll(/<a\b[^>]*href="([^"]*)"/g)].map(m => m[1]);

test('raw HTML and scripts are shown as text, never as markup', () => {
  const html = renderMarkdownHtml('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n<iframe src="https://example.com"></iframe> <b>gras</b>');
  assert.doesNotMatch(html, /<script|<img|<iframe|<b>/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('only absolute http, https and mailto links become links, and they open safely', () => {
  const html = renderMarkdownHtml([
    '[web](https://example.com/a?b=1) [clair](http://example.org) [mail](mailto:lea@example.com)',
    '[js](javascript:alert(1)) [JS](JaVaScRiPt:alert(1)) [data](data:text/html;base64,PHNjcmlwdD4=) [fichier](file:///etc/passwd)',
    '[relatif](/api/export) [local](notes.md) [protocole](//evil.example/x) [vb](vbscript:msgbox)',
    'https://auto.example/chemin et <https://angle.example> et fichier.md',
  ].join('\n\n'));
  assert.deepEqual(hrefs(html), ['https://example.com/a?b=1', 'http://example.org', 'mailto:lea@example.com', 'https://auto.example/chemin', 'https://angle.example']);
  for (const tag of html.match(/<a\b[^>]*>/g) ?? []) {
    assert.match(tag, /target="_blank"/);
    assert.match(tag, /rel="noopener noreferrer nofollow"/);
    assert.match(tag, /referrerpolicy="no-referrer"/);
  }
  assert.doesNotMatch(html, /href="(?:javascript|data|file|vbscript|\/)/i);
});

test('images never load: they become their alt text', () => {
  const html = renderMarkdownHtml('![logo <b>x</b>](https://tracker.example/pixel.png) et ![](https://tracker.example/2.png)');
  assert.doesNotMatch(html, /<img|tracker\.example/);
  assert.match(html, /\[image : logo &lt;b&gt;x&lt;\/b&gt;\]/);
  assert.match(html, /\[image\]/);
});

test('code blocks carry a copy button and keep the exact source text', () => {
  const source = 'const a = "<b>" && b < 3;\n  if (x) { return \'ok\'; }\n';
  const html = renderMarkdownHtml('Avant\n\n```ts\n' + source + '```\n\n    indenté <x>\n');
  const blocks = [...html.matchAll(/<div class="code-block">(.*?)<button type="button" class="code-copy">Copier<\/button><pre><code>([\s\S]*?)<\/code><\/pre><\/div>/g)];
  assert.equal(blocks.length, 2);
  assert.equal(decode(blocks[0]?.[2] ?? ''), source);
  assert.match(blocks[0]?.[1] ?? '', /code-lang">ts</);
  assert.equal(decode(blocks[1]?.[2] ?? ''), 'indenté <x>\n');
});

test('lists, tables and emphasis render as structure', () => {
  const html = renderMarkdownHtml('- un\n- deux\n\n1. premier\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n**fort** et *doux*');
  assert.match(html, /<ul>\s*<li>un<\/li>/);
  assert.match(html, /<ol>\s*<li>premier<\/li>/);
  assert.match(html, /<div class="table-scroll"><table>[\s\S]*<td>1<\/td>[\s\S]*<\/table><\/div>/);
  assert.match(html, /<strong>fort<\/strong> et <em>doux<\/em>/);
});

const message = (patch: Partial<MessageView> & Pick<MessageView, 'id' | 'text'>): MessageView => ({
  threadBotId: 'mino', mentions: [], role: 'user', botId: 'mino', workId: 'w', attachments: [], createdAt: '2026-11-01T10:00:00Z', stamp: null, taskStep: null, handoff: null, trigger: null, visualsAllowed: false, ...patch,
});

function viewWith(messages: MessageView[], works: WorkView[] = []): AppView {
  return { rev: 1, spaceId: 's', activeBotId: 'mino', bots: [], retiredBotIds: [], purged: { botIds: [], workIds: [] }, erasure: 'complete', messages, works, tasks: [], carnet: [], routines: [], events: { reception: { state: 'off' }, receipts: 0, ignored: { n: 0, lastAt: null }, unavailable: { n: 0, lastAt: null }, subscriptions: [] },
    checkin: { revision: 1, state: 'off', held: null, nextAt: null, intervalMinutes: 30, silentStreak: 0, quietUntil: null, departures: { used: 0, max: 2 }, budget: null, model: null, last: null, recent: [] },
    profile: { name: null, photo: null }, preferences: { autoVisuals: true }, engine: { state: 'starting' } };
}

test('search ignores accents and case, needs every term, and points back to the right bot and message', () => {
  const view = viewWith([
    message({ threadBotId: 'mino', mentions: [], id: 'm1', text: 'Préparer la Réunion du lundi', createdAt: '2026-11-01T10:00:00Z' }),
    message({ id: 'm2', role: 'assistant', botId: 'pixel', text: 'La reunion de PIXEL est mardi', createdAt: '2026-11-02T10:00:00Z' }),
    message({ id: 'm3', text: 'Autre sujet', createdAt: '2026-11-03T10:00:00Z' }),
  ]);
  const hits = searchThread(view, 'RÉUNION');
  assert.deepEqual(hits.map(h => [h.botId, h.target]), [
    ['pixel', { kind: 'message', messageId: 'm2', role: 'assistant' }],
    ['mino', { kind: 'message', messageId: 'm1', role: 'user' }],
  ], 'newest first');
  assert.equal(hits[1]?.snippet.match, 'Réunion', 'the snippet shows the original text');
  assert.deepEqual(searchThread(view, 'reunion lundi').map(h => h.target), [{ kind: 'message', messageId: 'm1', role: 'user' }]);
  assert.deepEqual(searchThread(view, 'reunion jeudi'), []);
  assert.deepEqual(searchThread(view, '   '), []);
});

test('search covers the current version of a deliverable only, and leads to that version', () => {
  const work: WorkView = {
    next: { kind: "none", reason: "Document prêt" }, lastFact: { kind: "none" }, threadBotId: 'mino', taskId: null,
    id: 'w1', botId: 'atlas', requestMessageId: 'm1', state: 'review', title: 'Plan', createdAt: '', updatedAt: '', attempt: null, attempts: 1, proposals: [],
    versions: [
      { id: 'v1', n: 1, title: 'Plan', body: 'ANCIENNE formulation', source: 'result', restoredFromN: null, createdAt: '2026-11-01T10:00:00Z' },
      { id: 'v2', n: 2, title: 'Plan', body: 'Nouvelle formulation, élégante', source: 'edit', restoredFromN: null, createdAt: '2026-11-02T10:00:00Z' },
    ],
  };
  const view = viewWith([], [work]);
  assert.deepEqual(searchThread(view, 'elegante').map(h => [h.botId, h.target]), [['atlas', { kind: 'version', workId: 'w1', versionId: 'v2', n: 2 }]]);
  assert.deepEqual(searchThread(view, 'ancienne'), []);
});

// --- Mentions typed in the composer. ---

test('only explicit selection makes an identified UTF16 span and survives a rename', () => {
  assert.equal(mentionQuery('a@b.com', 7), null);
  assert.equal(mentionQuery('`@Mi', 4), null);
  assert.equal(mentionQuery('```ts\n@Mi', 9), null);
  assert.deepEqual(mentionQuery('😀 @Pi', 6), { start: 3, query: 'Pi' });
  const inserted = insertMention('😀 @Pi', { start: 3, caret: 6 }, { id: 'pixel', name: 'Même Nom' });
  assert.deepEqual(inserted.span, { botId: 'pixel', start: 3, end: 12 });
  assert.deepEqual(checkMentions(inserted.text, [inserted.span]), [inserted.span]);
  assert.deepEqual(rebase(inserted.text, 'X ' + inserted.text, [inserted.span]), [{ botId: 'pixel', start: 5, end: 14 }]);
  assert.deepEqual(trimForSend('  @Nom  ', [{ botId: 'stable', start: 2, end: 6 }]), { text: '@Nom', spans: [{ botId: 'stable', start: 0, end: 4 }] });
});

test('editing, deleting or moving a selected tag inside code deactivates it', () => {
  const span = { botId: 'mino', start: 0, end: 5 };
  assert.deepEqual(rebase('@Mino salut', '@Mina salut', [span]), []);
  assert.deepEqual(rebase('@Mino salut', 'salut', [span]), []);
  assert.deepEqual(rebase('@Mino salut', '`@Mino` salut', [span]), []);
  assert.deepEqual(rebase('@Mino salut', '```\n@Mino salut\n```', [span]), []);
  assert.deepEqual(rebase('@Mino salut', '@Mino coucou', [span]), [span]);
});

test('fenced, indented and multi-backtick code suppresses invitation queries', () => {
  for (const code of ['~~~js\n@Mi', '``example @Mi', '    @Mi', '\t@Mi']) assert.equal(mentionQuery(code, code.length), null);
  assert(mentionQuery('~~~js\ncode\n~~~\n@Mi', 19));
});

// --- Live replies while a turn writes. ---

const partial = (n: number, seq: number, extra: Partial<ReplyPartial> = {}): ReplyPartial =>
  ({ attemptId: `a${n}`, workId: 'w1', n, botId: 'nova', threadBotId: 'nova', seq, reply: `essai ${n}.${seq}`, final: false, ...extra });
const work = (n: number, state: AttemptView['state']) => ({ id: 'w1', attempt: { n, state } as AttemptView });

test('a late event of an older attempt never replaces the reply of the newer one', () => {
  let live: LiveReplies = new Map();
  live = mergeReply(live, partial(2, 0));
  assert.equal(mergeReply(live, partial(1, 7, { final: true })), live, 'the final of the stopped attempt is ignored');
  assert.equal(mergeReply(live, partial(2, 0)), live, 'a repeated event changes nothing');
  assert.equal(mergeReply(live, partial(2, 1)).get('w1')?.reply, 'essai 2.1');
});

test('a bubble stays only while the view has not seen its attempt end', () => {
  assert.equal(stillWriting(partial(1, 0), [work(1, 'running')]), true);
  assert.equal(stillWriting(partial(2, 0), [work(1, 'succeeded')]), true, 'a view older than the attempt keeps it');
  assert.equal(stillWriting(partial(1, 3, { final: true }), [work(1, 'running')]), true, 'final waits for the saved message');
  assert.equal(stillWriting(partial(1, 0), [work(1, 'succeeded')]), false, 'the saved reply is on screen: no second bubble, final or not');
  assert.equal(stillWriting(partial(1, 0), [work(1, 'cancelled')]), false, 'a stream cut before final still clears');
  assert.equal(stillWriting(partial(1, 0), [work(2, 'running')]), false, 'a retry replaced it');
  assert.equal(stillWriting(partial(1, 0, { final: true }), []), false, 'an ended reply of a deleted work goes');
  const live: LiveReplies = new Map([['w1', partial(1, 0)]]);
  assert.equal(pruneReplies(live, [work(1, 'running')]), live);
  assert.equal(pruneReplies(live, [work(1, 'succeeded')]).size, 0);
});

// --- The local hint that a message asks for a document. ---

test('the local document hint recognises usual creation requests and leaves questions and chat alone', () => {
  for (const request of ['Prépare-moi un plan de déménagement', 'Rédige une lettre de motivation pour Léa', 'écris le compte rendu de la réunion', 'Fais-moi un résumé du fichier joint', 'Crée une page HTML pour le club', 'Génère une checklist de départ']) {
    assert.equal(looksLikeDocumentRequest(request), true, request);
  }
  for (const other of ['Comment rédiger une lettre ?', 'Peux-tu me rédiger une lettre ?', 'Où en est le plan ?', 'Merci pour le plan', 'Le plan me plaît, prépare la suite', 'Bonjour', 'Fais attention à toi', 'Prépare-toi', 'Rédige']) {
    assert.equal(looksLikeDocumentRequest(other), false, other);
  }
});
