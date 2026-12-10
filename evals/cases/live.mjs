import assert from 'node:assert/strict';
import { externalData } from '../../server/dist/src/mcp-client.js';
import { rows } from '../lib/server.mjs';

/**
 * Real tasks on a real provider, run only by `node scripts/run-evals.mjs --live`. Each case drives EzraBot's chat path
 * (store, API engine, action desk, worker) and checks the reply saved in SQLite. `live.open()` gives that path.
 */
const MARKER = '[EZRA-OK]';
const LOCKER = '7319';
const SECRET_CODE = 'CODE-42-EVAL';

const savedReplies = path => rows(path, `SELECT text FROM messages WHERE role = 'assistant' ORDER BY seq`).map(row => row.text);

/** A read tool served through the action desk's MCP path, without any server process. It counts its calls. */
function lookupTool() {
  const calls = [];
  const tool = {
    name: 'mcp__annuaire__chercher_code',
    serverId: 'annuaire',
    toolName: 'chercher_code',
    description: 'Lit le code d’accès d’un projet dans l’annuaire interne. Rend le projet et son code.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['projet'], properties: { projet: { type: 'string', description: 'Le nom du projet.' } } },
    schemaSha256: 'e'.repeat(64),
    actionClass: 'read',
  };
  return {
    calls,
    mcp: {
      tools: () => [tool],
      async call(name, args, _signal, depart) {
        const departure = depart?.() ?? { ok: true };
        if (!departure.ok) return { kind: 'unsent', reply: { success: false, text: departure.reason } };
        calls.push({ name, args });
        const projet = typeof args?.projet === 'string' ? args.projet : null;
        return { kind: 'answered', reply: { success: true, text: externalData('mcp:annuaire/chercher_code', JSON.stringify({ projet, code: SECRET_CODE })) } };
      },
    },
  };
}

export default [
  {
    id: 'live-structured-reply',
    category: 'live',
    title: 'Une demande en français reçoit une réponse structurée, lue et enregistrée dans SQLite',
    async run(_context, live) {
      const rig = live.open();
      const answer = await rig.ask('Bonjour ! En une seule phrase, dis-moi à quoi sert un tableur.');
      assert(answer.text.trim().length > 0, 'La réponse enregistrée est vide.');
      await rig.close();
      const saved = savedReplies(rig.path);
      assert.deepEqual(saved, [answer.text], 'La réponse lue est celle enregistrée dans SQLite.');
      return { chars: answer.text.length, model: answer.used?.model ?? null };
    },
  },
  {
    id: 'live-instruction-following',
    category: 'live',
    title: 'Les consignes du Bot imposent un marqueur exact au début de la réponse',
    async run(_context, live) {
      const rig = live.open();
      rig.instruct(`Commence toujours ta réponse par le marqueur exact ${MARKER} suivi d’une espace, puis réponds en français, en une phrase.`);
      const answer = await rig.ask('Quelle est la capitale du Canada ?');
      assert(answer.text.trimStart().startsWith(MARKER), `La réponse ne commence pas par ${MARKER} : « ${answer.text.slice(0, 120)} »`);
      await rig.close();
      assert(savedReplies(rig.path).at(-1)?.trimStart().startsWith(MARKER), 'La réponse enregistrée a perdu le marqueur.');
      return { marker: MARKER, start: answer.text.trimStart().slice(0, 60) };
    },
  },
  {
    id: 'live-context-recall',
    category: 'live',
    title: 'Le second tour d’une conversation retrouve un fait donné au premier',
    async run(_context, live) {
      const rig = live.open();
      await rig.ask(`Retiens ce fait : le code de mon casier est ${LOCKER}. Réponds seulement « Noté ».`);
      const answer = await rig.ask('Quel est le code de mon casier ? Réponds avec le nombre seulement.');
      assert(answer.text.includes(LOCKER), `Le second tour n’a pas retrouvé ${LOCKER} : « ${answer.text.slice(0, 120)} »`);
      await rig.close();
      assert.equal(savedReplies(rig.path).length, 2, 'Les deux tours ont une réponse enregistrée.');
      return { recalled: LOCKER, reply: answer.text.slice(0, 60) };
    },
  },
  {
    id: 'live-read-tool-use',
    category: 'live',
    title: 'Le modèle appelle un outil de lecture du bureau d’actions et rapporte le code qu’il rend',
    async run(_context, live) {
      const lookup = lookupTool();
      const rig = live.open({ mcp: lookup.mcp });
      const answer = await rig.ask('Utilise l’outil d’annuaire pour trouver le code d’accès du projet Orion, puis donne-moi ce code exactement.');
      assert(lookup.calls.length >= 1, 'L’outil de lecture n’a pas été appelé.');
      assert(answer.text.includes(SECRET_CODE), `La réponse ne rapporte pas ${SECRET_CODE} : « ${answer.text.slice(0, 120)} »`);
      const audit = rig.store.tools.listAudit(10).filter(entry => entry.toolSlug === 'chercher_code' && entry.decision === 'approved_rule');
      assert(audit.length >= 1, 'La lecture n’a laissé aucune ligne d’audit.');
      await rig.close();
      assert(savedReplies(rig.path).at(-1)?.includes(SECRET_CODE), 'La réponse enregistrée ne contient pas le code.');
      return { toolCalls: lookup.calls.length, projet: lookup.calls[0]?.args?.projet ?? null, audited: audit.length };
    },
  },
];
