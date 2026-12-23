// Les mesures d’un tour qui a agi sur le bureau : docs/desktop.md#trace-des-gestes. Lecture seule, sur ce PC, EzraBot fermé.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { readDesktopTurns } from '../dist/src/desktop-trace.js';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, json: { type: 'boolean' } } });
const root = process.env.EZRABOT_DESKTOP_DATA_DIR ?? join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'ezrabot');
const path = join(values.data ?? join(root, 'server'), 'mino.sqlite');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function read() {
  if (!existsSync(path)) fail(`Aucune base ici : ${path}`);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return readDesktopTurns({ all: (sql, ...params) => db.prepare(sql).all(...params) });
  } catch (error) {
    if (error.errcode === 5) fail('La base est ouverte par EzraBot. Quittez EzraBot, puis relancez cette commande.');
    if (/no such (table|column)/.test(error.message)) fail('Cette base est d’une version plus ancienne. Ouvrez-la une fois avec cette version d’EzraBot.');
    throw error;
  } finally {
    db.close();
  }
}

const turns = read();
const [wanted] = positionals;
const turn = wanted ? turns.find(({ attemptId }) => attemptId === wanted) : turns.at(-1);
if (!turn) fail(wanted ? `Aucun tour « ${wanted} » sur le bureau.` : 'Aucun tour n’a utilisé le bureau.');

const { attemptId, measures, steps } = turn;
const STOPS = { person: '1', closed: '0 connu, contrôle du bureau arrêté pendant le tour' };
const ms = value => (value === null ? null : `${value} ms`);
const LINES = [
  ['Tour', attemptId],
  ['Temps total', ms(measures.totalMs) ?? 'incomplet'],
  ['Attente de la personne', ms(measures.waitedMs)],
  ['Temps par geste, p50', ms(measures.p50Ms) ?? 'non mesuré'],
  ['Temps par geste, p95', ms(measures.p95Ms) ?? 'non mesuré'],
  ['Gestes', `${measures.gestures}, dont ${measures.done} faits`],
  ['Gestes sans durée complète', steps.filter(step => step.ms === null).length],
  ['Étapes non gardées', measures.missing],
  ['Images préparées pour le modèle', measures.images],
  ['Questions', measures.questions],
  ['Arrêts par la personne', STOPS[measures.stop] ?? '0'],
  ['Cause de l’arrêt', measures.stopCause ?? (measures.stop ? 'inconnue' : 'aucun arrêt')],
  ['Jetons', measures.tokens ?? 'non fourni'],
  ['Coût (USD)', measures.costUsdMicros === null ? 'non fourni' : measures.costUsdMicros / 1e6],
];
console.log(values.json ? JSON.stringify(turn, null, 2) : LINES.map(([name, value]) => `${name} : ${value}`).join('\n'));
