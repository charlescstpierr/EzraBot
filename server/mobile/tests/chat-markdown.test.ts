import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseChatMarkdown, safeChatLink, visualFallbackLabel, type ChatBlock, type ChatInline } from '../src/chat-markdown';
import { parseInlineVisuals } from '../src/generated/inline-visuals';

function inlineText(nodes: ChatInline[]): string {
  return nodes.map((node): string => {
    switch (node.kind) {
      case 'text':
      case 'code': return node.text;
      case 'break': return '\n';
      case 'image': return `${node.label} ${node.source}`;
      default: return inlineText(node.children);
    }
  }).join('');
}

function textOf(blocks: ChatBlock[]): string {
  return blocks.map((block): string => {
    switch (block.kind) {
      case 'paragraph':
      case 'heading': return inlineText(block.children);
      case 'quote': return textOf(block.children);
      case 'list': return block.items.map(textOf).join('\n');
      case 'code': return block.text;
      case 'visual': return visualFallbackLabel(block.title, block.incomplete);
      case 'table': return block.rows.map((row) => row.map((cell) => inlineText(cell.children)).join('\t')).join('\n');
      case 'rule': return '';
    }
  }).join('\n');
}

test('assistant prose retains accents, line breaks, headings and inline formatting', () => {
  const blocks = parseChatMarkdown('# Réponse\n\nBonjour **Marie** et *Zoé*.\n`x + 1` reste ~~barré~~.');
  assert.equal(textOf(blocks), 'Réponse\nBonjour Marie et Zoé.\nx + 1 reste barré.');
  assert.deepEqual(blocks[0], { kind: 'heading', level: 1, children: [{ kind: 'text', text: 'Réponse' }] });
  const paragraph = blocks[1];
  assert.ok(paragraph?.kind === 'paragraph');
  assert.ok(paragraph.children.some((node) => node.kind === 'strong'));
  assert.ok(paragraph.children.some((node) => node.kind === 'emphasis'));
  assert.ok(paragraph.children.some((node) => node.kind === 'strike'));
});

test('nested ordered lists and quotes retain every item and the starting number', () => {
  const blocks = parseChatMarkdown('3. Premier\n   - Enfant **complet**\n     > Citation avec détail\n4. Dernier');
  const list = blocks[0];
  assert.ok(list?.kind === 'list');
  assert.equal(list.start, 3);
  assert.equal(list.items.length, 2);
  const nested = list.items[0]?.[1];
  assert.ok(nested?.kind === 'list');
  assert.equal(nested.start, null);
  assert.ok(nested.items[0]?.some((block) => block.kind === 'quote'));
  assert.equal(textOf(blocks), 'Premier\nEnfant complet\nCitation avec détail\nDernier');
});

test('fenced and indented code retain whitespace, markup, and the final newline', () => {
  const source = '  <script>danger()</script>\n\tconst value = "**literal**";  \n\n';
  const blocks = parseChatMarkdown(`\`\`\`typescript\n${source}\`\`\`\n\n    exact **code**\n`);
  assert.deepEqual(blocks[0], { kind: 'code', language: 'typescript', text: source });
  assert.deepEqual(blocks[1], { kind: 'code', language: '', text: 'exact **code**\n' });
});

test('only explicit http, https and mailto destinations become interactive links', () => {
  for (const url of ['https://example.com/path?q=oui', 'http://localhost:4319', 'mailto:bonjour@example.com']) {
    assert.equal(safeChatLink(url), url);
    const [block] = parseChatMarkdown(`[Ouvrir](${url})`);
    assert.ok(block?.kind === 'paragraph');
    assert.deepEqual(block.children, [{ kind: 'link', url, children: [{ kind: 'text', text: 'Ouvrir' }] }]);
  }
  const [plain] = parseChatMarkdown('https://example.com');
  assert.ok(plain?.kind === 'paragraph');
  assert.deepEqual(plain.children, [{ kind: 'text', text: 'https://example.com' }]);
});

test('unsafe and relative destinations remain visible and cannot become interactive links', () => {
  const destinations = ['javascript:alert(1)', 'data:text/html,hello', 'file:///etc/passwd', 'ftp://example.com/file', 'intent://example.com', '/relative', '//example.com', 'https://exa\nmple.com'];
  for (const destination of destinations) assert.equal(safeChatLink(destination), null, destination);
  for (const destination of destinations.slice(0, -1)) {
    const blocks = parseChatMarkdown(`[Visible](<${destination}>)`);
    assert.ok(textOf(blocks).includes('Visible'));
    assert.ok(textOf(blocks).includes(destination), destination);
    const [paragraph] = blocks;
    assert.ok(paragraph?.kind === 'paragraph');
    assert.ok(paragraph.children.every((node) => node.kind !== 'link'), destination);
  }
});

test('HTML stays literal text and images retain their labels and source without becoming links', () => {
  const html = '<script>alert("bonjour")</script>\n<iframe src="https://example.com"></iframe>';
  assert.equal(textOf(parseChatMarkdown(html)), html);
  const [image] = parseChatMarkdown('![Plan de la pièce](https://example.com/private.png)');
  assert.ok(image?.kind === 'paragraph');
  assert.deepEqual(image.children, [{ kind: 'image', label: 'Plan de la pièce', source: 'https://example.com/private.png' }]);
});

test('tables retain every cell, formatted contents, header status and alignment', () => {
  const [table] = parseChatMarkdown('| Nom | Mesure |\n| :--- | ---: |\n| **Largeur** | `180 px` |\n| Pièce | Très longue valeur complète |');
  assert.ok(table?.kind === 'table');
  assert.equal(table.rows.length, 3);
  assert.ok(table.rows[0]?.every((cell) => cell.header));
  assert.deepEqual(table.rows[1]?.map((cell) => cell.align), ['left', 'right']);
  assert.equal(textOf([table]), 'Nom\tMesure\nLargeur\t180 px\nPièce\tTrès longue valeur complète');
});

test('incomplete streaming Markdown retains the unfinished reply', () => {
  assert.equal(textOf(parseChatMarkdown('Une réponse **encore')), 'Une réponse **encore');
  assert.deepEqual(parseChatMarkdown('```js\nconst unfinished = 1'), [{ kind: 'code', language: 'js', text: 'const unfinished = 1' }]);
  assert.deepEqual(parseChatMarkdown(''), []);
});

test('the parser nesting limit cannot silently remove deeply nested source text', () => {
  const text = `${'> '.repeat(25)}Le détail complet doit rester visible.\n\nFin de la réponse.`;
  assert.equal(textOf(parseChatMarkdown(text)), text);
});

const allowed = { visualsAllowed: true };

test('a mermaid block becomes a titled visual card and its code never reaches the phone', () => {
  const blocks = parseChatMarkdown('```mermaid Architecture réseau\ngraph TD\n  Routeur --> Serveur\n```', allowed);
  assert.deepEqual(blocks, [{ kind: 'visual', visualKind: 'mermaid', title: 'Architecture réseau', incomplete: false }]);
  assert.equal(textOf(blocks), 'Visuel : Architecture réseau (visible sur l’application ordinateur)');
  assert.ok(!textOf(blocks).includes('Routeur'));
});

test('a cut-off block is named incomplete and never promised on the PC', () => {
  const blocks = parseChatMarkdown('Voici\n\n```mermaid Flux\ngraph TD\n  A -->', allowed);
  assert.deepEqual(blocks[1], { kind: 'visual', visualKind: 'mermaid', title: 'Flux', incomplete: true });
  assert.equal(textOf(blocks), 'Voici\nVisuel incomplet : Flux');
  assert.equal(parseInlineVisuals('Voici\n\n```mermaid Flux\ngraph TD\n  A -->').blocks[0]?.status, 'incomplete', 'the PC agrees');
});

test('like the PC, only a top-level fence of a reply whose visuals render becomes a card', () => {
  const reply = '```mermaid Flux\ngraph TD\n```';
  for (const options of [{}, { visualsAllowed: false }]) {
    assert.deepEqual(parseChatMarkdown(reply, options), [{ kind: 'code', language: 'mermaid Flux', text: 'graph TD\n' }], JSON.stringify(options));
  }
  const quote = parseChatMarkdown('> ```mermaid Cité\n> graph TD\n> ```', allowed);
  assert.deepEqual(quote, [{ kind: 'quote', children: [{ kind: 'code', language: 'mermaid Cité', text: 'graph TD\n' }] }]);
  const list = parseChatMarkdown('- Étape\n\n  ```visual Liste\n  <p>x</p>\n  ```', allowed);
  assert.ok(list[0]?.kind === 'list');
  assert.deepEqual(list[0].items[0]?.[1], { kind: 'code', language: 'visual Liste', text: '<p>x</p>\n' });
  const mixed = parseChatMarkdown(`> \`\`\`mermaid Cité\n> graph TD\n> \`\`\`\n\n${reply}`, allowed);
  assert.deepEqual(mixed[1], { kind: 'visual', visualKind: 'mermaid', title: 'Flux', incomplete: false }, 'a nested fence does not shift the blocks');
});

test('visual titles match the shared parser, with the same fallbacks', () => {
  const cases: [string, string][] = [
    ['```visual\n<html><head><title>Budget mensuel</title></head><body><script>new Chart()</script></body></html>\n```', 'Budget mensuel'],
    ['```visual\n<section><h1>Synthèse</h1><p>Détail</p></section>\n```', 'Synthèse'],
    ['```visual\n<div>Sans titre</div>\n```', 'Visuel intégré'],
    ['```mermaid\ngraph LR\n  A --> B\n```', 'Diagramme'],
  ];
  for (const [source, title] of cases) {
    const [block] = parseChatMarkdown(source, allowed);
    assert.ok(block?.kind === 'visual', source);
    assert.equal(block.title, title);
    assert.equal(block.title, parseInlineVisuals(source).blocks[0]?.title);
    assert.ok(!textOf([block]).includes('<'), source);
  }
});

test('Markdown before and after a visual block stays intact', () => {
  const blocks = parseChatMarkdown('Voici le **plan** :\n\n```visual Plan\n<p>secret</p>\n```\n\n- Étape 1\n- Étape 2', allowed);
  assert.equal(blocks.length, 3);
  assert.ok(blocks[0]?.kind === 'paragraph');
  assert.ok(blocks[0].children.some((node) => node.kind === 'strong'));
  assert.deepEqual(blocks[1], { kind: 'visual', visualKind: 'visual', title: 'Plan', incomplete: false });
  assert.ok(blocks[2]?.kind === 'list');
  assert.ok(!textOf(blocks).includes('secret'));
  assert.equal(textOf(blocks), 'Voici le plan :\nVisuel : Plan (visible sur l’application ordinateur)\nÉtape 1\nÉtape 2');
});

test('other code fences stay code blocks with their language and text', () => {
  for (const language of ['ts', 'json', 'html', '']) {
    const code = '<b>{"mermaid": true}</b>\n';
    assert.deepEqual(parseChatMarkdown(`\`\`\`${language}\n${code}\`\`\``), [{ kind: 'code', language, text: code }], language);
  }
  assert.deepEqual(parseChatMarkdown('    graph TD\n'), [{ kind: 'code', language: '', text: 'graph TD\n' }]);
});
