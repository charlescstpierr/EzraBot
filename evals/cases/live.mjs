import assert from 'node:assert/strict';
import { externalData } from '../../server/dist/src/mcp-client.js';
import { rows } from '../lib/server.mjs';

const MARKER = '[EZRA-OK]';
const LOCKER = '7319';
const SECRET_CODE = 'CODE-42-EVAL';
const EXPECTED_PROJECT = 'orion';

const savedReplies = path => rows(path, `SELECT text FROM messages WHERE role = 'assistant' ORDER BY seq`).map(row => row.text);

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
        const projet = typeof args?.projet === 'string' ? args.projet.trim() : '';
        if (projet.toLowerCase() !== EXPECTED_PROJECT) {
          return { kind: 'answered', reply: { success: false, text: 'Projet inconnu dans l’annuaire.' } };
        }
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
      assert.equal(saved.length, 1, 'Une seule réponse enregistrée dans SQLite.');
      assert.equal(saved[0] === answer.text, true, 'La réponse lue diffère de celle enregistrée dans SQLite.');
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
      assert(answer.text.trimStart().startsWith(MARKER), `La réponse ne commence pas par le marqueur attendu ${MARKER}.`);
      await rig.close();
      assert(savedReplies(rig.path).at(-1)?.trimStart().startsWith(MARKER), 'La réponse enregistrée a perdu le marqueur.');
      return { marker: MARKER, matched: true, chars: answer.text.length };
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
      assert(answer.text.includes(LOCKER), `Le second tour n’a pas retrouvé le code ${LOCKER}.`);
      await rig.close();
      assert.equal(savedReplies(rig.path).length, 2, 'Les deux tours ont une réponse enregistrée.');
      return { recalled: LOCKER, turns: 2 };
    },
  },
  {
    id: 'live-document-draft',
    category: 'live',
    title: 'Une demande de rédaction produit un document Markdown structuré avec titre et points',
    async run(_context, live) {
      const rig = live.open();
      const answer = await rig.ask('Rédige un court document Markdown commençant par le titre « # Compte rendu » suivi d’au moins deux puces commençant par « - ».');
      const hasHeading = /^#\s+Compte rendu\b/im.test(answer.text.trim());
      const bullets = answer.text.match(/^\s*-\s+\S+/gm)?.length ?? 0;
      assert(hasHeading, 'Le document rédigé ne contient pas le titre Markdown attendu.');
      assert(bullets >= 2, `Le document rédigé doit contenir au moins 2 puces (reçu : ${bullets}).`);
      await rig.close();
      const saved = savedReplies(rig.path).at(-1) ?? '';
      assert(/^#\s+Compte rendu\b/im.test(saved.trim()), 'Le document enregistré dans SQLite a perdu le titre.');
      return { heading: true, bullets, chars: answer.text.length };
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
      const orionCalls = lookup.calls.filter(call => typeof call.args?.projet === 'string' && call.args.projet.trim().toLowerCase() === EXPECTED_PROJECT);
      assert(orionCalls.length >= 1, 'L’outil de lecture n’a pas été appelé avec le projet Orion.');
      assert(answer.text.includes(SECRET_CODE), `La réponse ne rapporte pas le code attendu ${SECRET_CODE}.`);
      const audit = rig.store.tools.listAudit(10).filter(entry => entry.toolSlug === 'chercher_code' && entry.decision === 'approved_rule');
      assert(audit.length >= 1, 'La lecture n’a laissé aucune ligne d’audit.');
      await rig.close();
      assert(savedReplies(rig.path).at(-1)?.includes(SECRET_CODE), 'La réponse enregistrée ne contient pas le code.');
      return { toolCalls: lookup.calls.length, matchedProject: EXPECTED_PROJECT, audited: audit.length };
    },
  },
];
