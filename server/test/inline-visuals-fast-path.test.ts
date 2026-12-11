import assert from 'node:assert/strict';
import { test } from 'node:test';
import MarkdownIt from 'markdown-it';
import { classifyVisualFence, parseInlineVisuals } from '../src/inline-visuals.js';

/** The oracle: markdown-it itself says whether a top-level fence names `mermaid` or `visual`. */
const markdown = new MarkdownIt({ html: false, linkify: false });
const hasVisual = (text: string) =>
  markdown.parse(text, {}).some(token => token.type === 'fence' && token.level === 0 && classifyVisualFence(token.info, token.content) !== null);

/** A reply without a visual comes back whole as one Markdown segment, as before the fast path. */
function assertSameAsFullParse(text: string) {
  const parsed = parseInlineVisuals(text);
  if (hasVisual(text)) {
    assert.ok(parsed.blocks.length > 0, `visual missed: ${JSON.stringify(text)}`);
    const rebuilt = parsed.segments.map(s => s.kind === 'markdown' ? s.text : '').join('');
    assert.ok(rebuilt.length < text.length, `visual kept as Markdown: ${JSON.stringify(text)}`);
  } else {
    assert.deepEqual(parsed, { segments: text ? [{ kind: 'markdown', text }] : [], blocks: [] }, JSON.stringify(text));
  }
}

const PLAIN = [
  '',
  'Bonjour, voici la réponse.',
  '# Titre\n\nUn paragraphe avec `mermaid` en code et le mot visual.',
  '```ts\nconst mermaid = 1;\n```',
  '```json\n{"visual": true}\n```',
  '~~~html\n<div>visual</div>\n~~~',
  '    ```mermaid\n    graph TD; A-->B\n    ```',
  '\t```mermaid\ngraph TD; A-->B\n```',
  ' \t```mermaid\ngraph TD; A-->B\n```',
  '> ```mermaid\n> graph TD; A-->B\n> ```',
  '- élément\n\n  ```mermaid\n  graph TD; A-->B\n  ```',
  '1. étape\n   ```visual\n   <p>x</p>\n   ```',
  '```\\mermaid\ngraph TD\n```',
  '```&#109;ermaid\ngraph TD\n```',
  '```mermaidx\ngraph TD\n```',
  '```visualize\n<p></p>\n```',
  '```merm aid\ngraph\n```',
  '``mermaid\ngraph\n``',
  '```\nmermaid\n```',
  '﻿```mermaid\ngraph\n```',
  ' ```mermaid\ngraph\n```',
  'texte ```mermaid\ngraph\n```',
  '``` `mermaid\ngraph\n```',
];

const VISUAL = [
  '```mermaid\ngraph TD; A-->B\n```',
  '~~~mermaid\ngraph TD; A-->B\n~~~',
  '```Mermaid\ngraph TD\n```',
  '```MERMAID\ngraph TD\n```',
  '```VisUal Mon tableau\n<p>x</p>\n```',
  '```visual\n<title>Titre</title>\n```',
  '   ```mermaid\ngraph TD\n   ```',
  '````mermaid\ngraph TD\n````',
  '```  \tmermaid   Titre long\ngraph\n```',
  '``` mermaid\ngraph\n```',
  '```mermaid Titre\ngraph\n```',
  '```mermaid\ngraph TD; A-->B',
  'Avant\r\n```mermaid\r\ngraph TD\r\n```\r\nAprès',
  'Avant\r```visual\r<p></p>\r```\rAprès',
  'Un paragraphe\n```mermaid\ngraph\n```',
  '> citation\n```mermaid\ngraph\n```',
  '```ts\nconst a = 1;\n```\n\n```visual Carte\n<p>x</p>\n```\n\nFin.',
];

test('a reply without a top-level visual fence comes back as one Markdown segment', () => {
  for (const text of PLAIN) {
    assert.equal(hasVisual(text), false, JSON.stringify(text));
    assertSameAsFullParse(text);
  }
});

test('every top-level mermaid or visual fence is still found: backticks, tildes, any case, titled, untitled, open', () => {
  for (const text of VISUAL) {
    assert.equal(hasVisual(text), true, JSON.stringify(text));
    assertSameAsFullParse(text);
  }
  assert.deepEqual(parseInlineVisuals('```VisUal Mon tableau\n<p>x</p>\n```').blocks.map(b => [b.kind, b.title, b.status]), [['visual', 'Mon tableau', 'ready']]);
  assert.deepEqual(parseInlineVisuals('~~~MERMAID\ngraph TD').blocks.map(b => [b.kind, b.title, b.status]), [['mermaid', 'Diagramme', 'incomplete']]);
  assert.deepEqual(parseInlineVisuals('```visual\n<title>Titre</title>\n```').blocks.map(b => b.title), ['Titre']);
});

test('mixed fragments in random order never make the fast path disagree with markdown-it', () => {
  const pieces = [
    ...PLAIN, ...VISUAL, '\n', '\n\n', 'texte', '> ', '- ', '  ', '    ', '\t', '```', '~~~', '````', 'mermaid', 'visual', 'MerMaid',
    ' Titre', ' ', '\r\n', '\r', '`', '\\', '&#118;isual', 'ts', '<p>x</p>',
  ];
  let seed = 186;
  const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
  for (let round = 0; round < 4_000; round++) {
    const length = 1 + Math.floor(next() * 8);
    const text = Array.from({ length }, () => pieces[Math.floor(next() * pieces.length)]).join('');
    assertSameAsFullParse(text);
  }
});
