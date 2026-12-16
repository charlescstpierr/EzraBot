import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DEFAULT_POLICY, withReadCapabilities } from '../src/admission.js';
import { builtinReads } from '../src/builtin-reads.js';
import type { McpHub, McpTool } from '../src/mcp-client.js';
import { openStore, type Claim } from '../src/store.js';
import { createActionDesk } from '../src/tool-desk.js';
import { createWebSearch } from '../src/web-search.js';
import { mkdtempSync } from './fixtures/temp.js';
import { mascots } from './fixtures/tools-app.js';

// Every read here is synthetic: a scripted web search, a browser that never starts, and an MCP hub stub.

const NOTES: McpTool = {
  name: 'notes__list_notes', serverId: 'notes', toolName: 'list_notes', description: 'Lists notes.', inputSchema: { type: 'object', properties: {} },
  schemaSha256: 'e'.repeat(64), actionClass: 'read',
};

const mcp: McpHub = {
  start: async () => [],
  tools: () => [NOTES],
  async call(_name, _args, _signal, depart) {
    const departure = depart?.();
    return departure?.ok ? { kind: 'answered', reply: { success: true, text: 'Notes synthétiques.' } } : { kind: 'unsent', reply: { success: false, text: 'Refusée.' } };
  },
  close: async () => {},
};

const webSearch = createWebSearch({ provider: 'brave', apiKey: 'cle-synthetique', timeoutMs: 5_000 }, {
  now: () => '2026-12-06T10:00:00.000Z',
  fetch: async () => new Response(JSON.stringify({ web: { results: [{ url: 'https://exemple.org/', title: 'Exemple', description: 'Texte.' }] } }), { status: 200 }),
});
const reads = builtinReads({ webSearch, browser: { snapshot: async input => ({ kind: 'done', value: { url: input.url, text: 'Page synthétique.', truncated: false } }) } });

const claimFor = (workId: string): Claim => ({
  lane: 'chat', workId, attemptId: 'a_test', n: 1, botId: 'nova', threadBotId: 'nova', chatThreadId: 'nova', choice: { model: null, effort: null, speed: 'standard' }, engine: 'codex',
  turn: { baseInstructions: '', input: '', outputSchema: {} as Claim['turn']['outputSchema'] }, toolGrants: [], readTools: [NOTES.name, 'web_search'], purpose: { kind: 'request' },
});

test('a read asked by a routine is reserved and audited under the routine, one asked by the person under the person', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'mino-origin-')), 'mino.sqlite');
  const store = openStore({ path, mascots, serviceTools: false, policy: withReadCapabilities(DEFAULT_POLICY, { webSearch: true, browser: false }) });
  const desk = createActionDesk({ store, provider: null, mcp, reads, port: 0, wake: () => {} });
  const works = { routine: '', human: '' };
  try {
    const routine = store.admit({ botId: 'nova', text: 'Routine du matin', origin: { kind: 'routine', routineId: 'r_matin', occurrence: '2026-12-06' } });
    assert(routine.ok);
    works.routine = routine.workId;
    assert.equal(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Cherche mes notes', attachments: [] }).ok, true);
    works.human = store.view().messages.find(m => m.role === 'user' && m.text === 'Cherche mes notes')?.workId ?? '';
    for (const workId of [works.routine, works.human]) {
      const turn = desk.forClaim(claimFor(workId));
      assert(turn, 'the turn is offered its announced reads');
      assert.equal((await turn.call({ callId: 'c1', tool: NOTES.name, arguments: {} }, new AbortController().signal)).success, true);
      assert.equal((await turn.call({ callId: 'c2', tool: 'web_search', arguments: { query: 'météo' } }, new AbortController().signal)).success, true);
    }
    assert.deepEqual(store.tools.listAudit(10).reverse().map(entry => [entry.toolkit, entry.decision, entry.sourceKind]), [
      ['mcp:notes', 'approved_rule', 'routine'],
      ['builtin:web', 'approved_rule', 'routine'],
      ['mcp:notes', 'approved_rule', 'human'],
      ['builtin:web', 'approved_rule', 'human'],
    ]);
  } finally {
    await desk.close();
    store.close();
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare(`SELECT capability, source_kind, source_id FROM reservations WHERE capability IN ('mcp.read','web.search') ORDER BY rowid`).all().map(row => ({ ...row })), [
      { capability: 'mcp.read', source_kind: 'routine', source_id: works.routine },
      { capability: 'web.search', source_kind: 'routine', source_id: works.routine },
      { capability: 'mcp.read', source_kind: 'human', source_id: works.human },
      { capability: 'web.search', source_kind: 'human', source_id: works.human },
    ], 'a routine read is accounted to the routine, never to the person');
  } finally {
    db.close();
  }
});
