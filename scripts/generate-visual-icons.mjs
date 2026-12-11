#!/usr/bin/env node
// Copies the official 24 × 24 geometries of the visual kit's icons from the installed `lucide-react` into
// `server/src/visual-kit.ts`, between its GENERATED ICONS markers. Nothing is drawn by hand.
// Usage: node scripts/generate-visual-icons.mjs [--check]
//   --check  writes nothing; exits 1 when the file differs from what `lucide-react` gives.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ICONS_DIR = join(root, 'node_modules/lucide-react/dist/esm/icons');
const TARGET = join(root, 'server/src/visual-kit.ts');
const BEGIN = '// BEGIN GENERATED ICONS: node scripts/generate-visual-icons.mjs';
const END = '// END GENERATED ICONS';

/** Kit id → Lucide icon name. The order is the order of the registry. */
const ICON_SOURCES = {
  user: 'user', cpu: 'cpu', memory: 'memory-stick', disk: 'hard-drive', gpu: 'microchip', server: 'server',
  database: 'database', cloud: 'cloud', lock: 'lock', key: 'key-round', app: 'app-window', phone: 'smartphone',
  laptop: 'laptop', network: 'network', file: 'file-text', folder: 'folder', gear: 'settings', bolt: 'zap',
  clock: 'clock', chart: 'bar-chart-3', check: 'check', warn: 'triangle-alert', arrow: 'arrow-right', bot: 'bot',
};

/** The `[tag, attributes]` list of one Lucide icon module, following a re-export to the icon it aliases. */
function lucideNodes(name, seen = new Set()) {
  if (seen.has(name)) throw new Error(`Alias circulaire dans lucide-react : ${name}`);
  seen.add(name);
  const source = readFileSync(join(ICONS_DIR, `${name}.js`), 'utf8');
  const alias = /export\s*\{\s*default\s*\}\s*from\s*'\.\/([a-z0-9-]+)\.js'/.exec(source);
  if (alias) return lucideNodes(alias[1], seen);
  const body = /createLucideIcon\(\s*"[^"]+"\s*,\s*(\[[\s\S]*\])\s*\);/.exec(source);
  if (!body) throw new Error(`Géométrie introuvable dans lucide-react/dist/esm/icons/${name}.js`);
  return runInNewContext(`(${body[1]})`, Object.create(null), { timeout: 1000 });
}

const escapeAttribute = value => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function shapeMarkup(nodes) {
  return nodes.map(([tag, attributes]) => {
    if (!/^[a-z]+$/.test(tag)) throw new Error(`Élément SVG inattendu : ${tag}`);
    const attrs = Object.entries(attributes)
      .filter(([name]) => name !== 'key')
      .map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`)
      .join('');
    return `<${tag}${attrs}/>`;
  }).join('');
}

function generatedBlock() {
  const version = JSON.parse(readFileSync(join(root, 'node_modules/lucide-react/package.json'), 'utf8')).version;
  const ids = Object.keys(ICON_SOURCES);
  const lines = [
    BEGIN,
    `/** Ids of the kit's icons, each the Lucide icon named beside it. A visual draws one with \`<use href="#i-<id>"/>\`. */`,
    `export const VISUAL_ICON_IDS = [${ids.map(id => `'${id}'`).join(', ')}] as const;`,
    'export type VisualIconId = (typeof VISUAL_ICON_IDS)[number];',
    '',
    `/** Lucide v${version} (ISC licence, © Lucide Contributors), 24 × 24, copied from \`lucide-react\`. */`,
    'const ICON_SHAPES: Record<VisualIconId, string> = {',
    ...ids.map(id => `  ${/^[a-z]+$/.test(id) ? id : `'${id}'`}: '${shapeMarkup(lucideNodes(ICON_SOURCES[id]))}', // ${ICON_SOURCES[id]}`),
    '};',
    END,
  ];
  return lines.join('\n');
}

function withBlock(text) {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (start === -1 || end === -1 || end < start) throw new Error(`Repères GENERATED ICONS absents de ${TARGET}`);
  return text.slice(0, start) + generatedBlock() + text.slice(end + END.length);
}

const count = Object.keys(ICON_SOURCES).length;
const current = readFileSync(TARGET, 'utf8');
const next = withBlock(current);
if (process.argv.includes('--check')) {
  if (next !== current) {
    process.stderr.write('Les icônes du kit visuel diffèrent de lucide-react. Lancez : node scripts/generate-visual-icons.mjs\n');
    process.exit(1);
  }
  process.stdout.write(`Icônes du kit visuel conformes à lucide-react (${count}).\n`);
} else if (next !== current) {
  writeFileSync(TARGET, next);
  process.stdout.write(`server/src/visual-kit.ts mis à jour (${count} icônes).\n`);
} else {
  process.stdout.write(`server/src/visual-kit.ts déjà à jour (${count} icônes).\n`);
}
