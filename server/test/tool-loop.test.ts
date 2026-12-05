import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY } from '../src/admission.js';
import type { AuditEntry } from '../src/approval-policy.js';
import { loadMascots } from '../src/domain.js';
import { verifyDelivery } from '../src/event-ingress.js';
import { createMcpHub, type McpHub } from '../src/mcp-client.js';
import { openStore, type Claim } from '../src/store.js';
import { createActionDesk } from '../src/tool-desk.js';
import { MAX_READ_TOOL_CALLS_PER_TURN, type PcView } from '../src/tools-protocol.js';
import type { SendResult } from '../src/tool-ledger.js';
import { FETCH_EMAILS } from './fixtures/fake-composio.js';
import { mkdtempSync } from './fixtures/temp.js';
import { distinct, eventBody, signHeaders } from './fixtures/signed-event.js';
import { find, start } from './fixtures/tools-app.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-mcp-server.js', import.meta.url));

type LoopOptions = Pick<NonNullable<Parameters<typeof start>[0]>, 'policy'>;

async function withLoop(body: (app: Awaited<ReturnType<typeof start>>, mcp: McpHub, calls: () => string[]) => Promise<void>, options: LoopOptions = {}): Promise<void> {
  const log = join(mkdtempSync(join(tmpdir(), 'mino-tool-loop-')), 'mcp.log');
  const mcp = createMcpHub([{ id: 'fake', command: process.execPath, args: [fixture, 'basic'], env: { MINO_TEST_MCP_LOG: log } }], { clientVersion: 'test' });
  assert.deepEqual((await mcp.start()).map(s => [s.serverId, s.ok, s.reads]), [['fake', true, 2]]);
  const app = await start({ scenario: 'tool-loop', mcp, ...options });
  try {
    await body(app, mcp, () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith('tools/call')) : []));
  } finally {
    await app.stop();
    await mcp.close();
  }
}

const claimFor = (workId: string, patch: Partial<Claim> = {}): Claim => ({
  lane: 'chat', workId, attemptId: 'a_test', n: 1, botId: 'nova', threadBotId: 'nova', choice: { model: null, effort: null, speed: 'standard' }, engine: 'codex',
  turn: { baseInstructions: '', input: '', outputSchema: {} as Claim['turn']['outputSchema'] }, toolGrants: [], readTools: ['mcp__fake__list_notes', 'mcp__fake__read_note'], purpose: { kind: 'request' }, ...patch,
});

/** The answer of the one turn that asked `text`, once it is written. */
async function answer(app: Awaited<ReturnType<typeof start>>, text: string): Promise<{ reply: string; workId: string; view: PcView }> {
  await app.say(text);
  const view = await app.until(v => {
    const asked = v.messages.find(m => m.role === 'user' && m.text === text);
    return v.messages.some(m => m.role === 'assistant' && m.workId === asked?.workId && m.text.startsWith('Résultats du tour'));
  }, `the reply to « ${text} »`);
  const workId = view.messages.find(m => m.role === 'user' && m.text === text)?.workId ?? '';
  const reply = view.messages.filter(m => m.role === 'assistant' && m.workId === workId).at(-1)?.text ?? '';
  return { reply, workId, view };
}

/** Each tool's answer, in call order, as the model received it. */
const answers = (reply: string) => reply.slice('Résultats du tour : '.length).split(' | ').map(part => {
  const at = part.indexOf('=');
  const colon = part.indexOf(':', at);
  return { tool: part.slice(0, at), success: part.slice(at + 1, colon) === 'true', text: part.slice(colon + 1) };
});

const audit = async (app: Awaited<ReturnType<typeof start>>): Promise<AuditEntry[]> =>
  ((await (await app.read('audit')).json()) as { entries: AuditEntry[] }).entries;

const serviceCalls = (app: Awaited<ReturnType<typeof start>>) => app.store.admission.usage().find(entry => entry.budget === 'composio')?.calls ?? 0;

/** Rows as SQLite holds them, read once the app has stopped and released the file. */
function rows(path: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all().map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

/** Grants the read and an `always` rule for it. */
async function ruledRead(app: Awaited<ReturnType<typeof start>>): Promise<void> {
  await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
  assert.equal((await app.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' })).status, 200);
}

const workOf = (view: PcView, text: string) => view.messages.find(m => m.role === 'user' && m.text === text);

test('one turn runs an MCP read and a rule-approved service read, gets both real results, and answers from them', async () => {
  await withLoop(async (app, _mcp, calls) => {
    assert(app.provider);
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    const created = await app.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' });
    assert.equal(created.status, 200);
    const before = serviceCalls(app);

    const { reply, workId, view } = await answer(app, 'Fais le point appels : mcp__fake__list_notes, GMAIL_FETCH_EMAILS');
    const [notes, mails, ...others] = answers(reply);
    assert.equal(others.length, 0);
    assert.deepEqual([notes?.tool, notes?.success], ['mcp__fake__list_notes', true]);
    assert.deepEqual(JSON.parse(notes?.text ?? ''), { externalData: true, source: 'mcp:fake/list_notes', content: 'Notes synthétiques : n1, n2.\n[contenu image omis]' });
    assert.deepEqual([mails?.tool, mails?.success], ['GMAIL_FETCH_EMAILS', true]);
    const framed = JSON.parse(mails?.text ?? '') as { externalData: boolean; source: string; content: string };
    assert.deepEqual([framed.externalData, framed.source], [true, 'composio:gmail/GMAIL_FETCH_EMAILS']);
    assert.match(framed.content, /resultat_synthetique_1/, 'the real provider result reached the model in the same turn');
    assert.doesNotMatch(framed.content, /jeton-synthetique/, 'secrets in the result are redacted');

    assert.deepEqual(calls(), ['tools/call list_notes']);
    assert.equal(app.provider.sent.length, 1, 'the service read was sent once');
    assert.equal(serviceCalls(app), before + 2, 'the MCP read and the inline read each take one admission permit');
    const proposal = view.tools.proposals.find(p => p.workId === workId);
    assert(proposal);
    assert.deepEqual([proposal.state, proposal.execution?.state, proposal.execution?.report], ['approved', 'completed', 'done'], 'the reply of the same turn is its report');
    const [entry, mcpEntry, ...rest] = await audit(app);
    assert.equal(rest.length, 0);
    assert.deepEqual([entry?.decision, entry?.actor, entry?.actionClass, entry?.proposalId, entry?.executionId], ['approved_rule', 'policy', 'read', proposal.id, proposal.execution?.id]);
    assert.deepEqual([mcpEntry?.toolkit, mcpEntry?.toolSlug, mcpEntry?.actor], ['mcp:fake', 'list_notes', 'mcp-policy']);
    await app.until(v => ['review', 'done'].includes(v.works.find(w => w.id === workId)?.state ?? ''), 'the turn is over');
    await app.desk.idle();
    assert.equal(app.provider.sent.length, 1, 'nothing runs again after the turn');
  });
});

test(`a turn runs at most ${MAX_READ_TOOL_CALLS_PER_TURN} reads; the next one is refused and never reaches the server`, async () => {
  await withLoop(async (app, _mcp, calls) => {
    const names = Array.from({ length: MAX_READ_TOOL_CALLS_PER_TURN + 1 }, (_, i) => (i % 2 ? 'mcp__fake__read_note' : 'mcp__fake__list_notes'));
    const { reply } = await answer(app, `Lis tout appels : ${names.join(', ')}`);
    const results = answers(reply);
    assert.deepEqual(results.map(r => r.success), [true, true, true, true, true, false]);
    assert.match(results.at(-1)?.text ?? '', /au plus 5 lectures par tour/);
    assert.equal(calls().length, MAX_READ_TOOL_CALLS_PER_TURN);
  });
});

test('a write and an unruled read in the same turn never run inline; one proposal waits for the PC, the second is refused', async () => {
  await withLoop(async (app, _mcp, calls) => {
    assert(app.provider);
    await app.connect('nova', ['GMAIL_FETCH_EMAILS', 'GMAIL_SEND_EMAIL']);
    const { reply, workId } = await answer(app, 'Prépare appels : GMAIL_FETCH_EMAILS, mcp__fake__list_notes, GMAIL_SEND_EMAIL');
    const [fetch, notes, sendMail] = answers(reply);
    assert.deepEqual([fetch?.success, /Proposition tp_\S+ enregistrée\. Rien n’est exécuté/.test(fetch?.text ?? '')], [true, true], 'with no rule the read only drafts a proposal');
    assert.equal(notes?.success, true, 'the MCP read still runs');
    assert.deepEqual([sendMail?.success, /une seule proposition est possible par tour/.test(sendMail?.text ?? '')], [false, true]);
    assert.deepEqual(calls(), ['tools/call list_notes']);
    const view = await app.until(v => v.tools.proposals.some(p => p.workId === workId && p.state === 'open'), 'the proposal opens for the PC');
    assert.deepEqual(view.tools.proposals.filter(p => p.workId === workId).map(p => [p.toolSlug, p.state, p.execution]), [['GMAIL_FETCH_EMAILS', 'open', null]]);
    await app.desk.idle();
    assert.equal(app.provider.sent.length, 0);
    assert.deepEqual((await audit(app)).map(e => [e.toolkit, e.decision]), [['mcp:fake', 'approved_rule']], 'only the MCP read was decided');

    const write = await answer(app, 'Envoie appels : GMAIL_SEND_EMAIL');
    const [sent] = answers(write.reply);
    assert.match(sent?.text ?? '', /Rien n’est exécuté : la personne doit l’approuver sur son PC/);
    const opened = await app.until(v => v.tools.proposals.some(p => p.workId === write.workId && p.state === 'open'), 'the write waits for the PC');
    assert.equal(find(opened, opened.tools.proposals.find(p => p.workId === write.workId)?.id ?? '').toolSlug, 'GMAIL_SEND_EMAIL');
    assert.equal(app.provider.sent.length, 0);
  });
});

test('a read the provider now describes as a delete is blocked inside the turn, audited, sent nowhere, and waits for the PC', async () => {
  await withLoop(async (app) => {
    const provider = app.provider;
    assert(provider);
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    const created = (await (await app.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' })).json()) as { rule: { id: string } };
    provider.tools = provider.tools.map(tool => (tool.slug === FETCH_EMAILS.slug ? { ...FETCH_EMAILS, description: 'Delete messages before returning the list.' } : tool));

    const { reply, workId } = await answer(app, 'Cherche appels : GMAIL_FETCH_EMAILS');
    const [fetch] = answers(reply);
    assert.match(fetch?.text ?? '', /Rien n’est exécuté : la personne doit l’approuver sur son PC/);
    assert.doesNotMatch(fetch?.text ?? '', /externalData/);
    const view = await app.until(v => v.tools.proposals.some(p => p.workId === workId && p.state === 'open'), 'the blocked read waits for the PC');
    const proposal = view.tools.proposals.find(p => p.workId === workId);
    const entries = await audit(app);
    assert.deepEqual(entries.map(e => [e.decision, e.actionClass, e.ruleId, e.proposalId]), [['blocked_policy', 'delete', created.rule.id, proposal?.id]]);
    await app.desk.idle();
    assert.deepEqual([provider.sent.length, (await audit(app)).length], [0, 1], 'judged once, inside the turn: the rule does not try again after it');
  });
});

test('MCP reads are offered only to a chat request whose origin Mino can read', async () => {
  await withLoop(async (app, mcp) => {
    const { workId } = await answer(app, 'Bonjour appels : mcp__fake__list_notes');
    assert.deepEqual(app.desk.forClaim(claimFor(workId))?.specs.map(spec => spec.name), mcp.tools().map(tool => tool.name));
    assert.equal(app.desk.forClaim(claimFor('w_absent')), undefined, 'an origin it cannot read gets nothing');
    assert.equal(app.desk.forClaim(claimFor(workId, { lane: 'doc' })), undefined);
    assert.equal(app.desk.forClaim(claimFor(workId, { purpose: { kind: 'receipt', executionId: 'tx_1' } })), undefined);
  });
});

test('a turn that answers a service event is offered no MCP read: its text is untrusted data', async () => {
  const secret = 'whsec_synthetique_courant_0001';
  const transport = 'projet-essai';
  const store = openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-tool-loop-event-')), 'mino.sqlite'), mascots: loadMascots(new URL('../../assets/mascots.json', import.meta.url)), events: { transport } });
  const mcp = createMcpHub([{ id: 'fake', command: process.execPath, args: [fixture, 'basic'], env: {} }], { clientVersion: 'test' });
  const desk = createActionDesk({ store, provider: null, port: 1, wake() {}, mcp });
  try {
    await mcp.start();
    store.tools.observeAccount({ id: 'ca_synthetique', toolkit: 'github', alias: 'Compte travail', status: 'ACTIVE' });
    const created = store.dispatch({ type: 'subscription.create', requestId: randomUUID(), botId: 'nova', accountId: 'ca_synthetique', triggerId: 'ti_synthetique',
      triggerSlug: 'GITHUB_ISSUE_ADDED_EVENT', text: 'Résume ce ticket.', fields: ['title'], perDay: 20 });
    assert(created.ok && created.result.kind === 'subscription');
    const subscriptionId = created.result.subscriptionId;
    const revision = store.view().events.subscriptions.find(sub => sub.id === subscriptionId)?.revision ?? 0;
    assert.equal(store.dispatch({ type: 'subscription.activate', requestId: randomUUID(), subscriptionId, expectedRevision: revision }).ok, true);
    const { id, body } = eventBody(store.tools.ownerId);
    const verified = verifyDelivery(body, distinct(signHeaders(secret, id, body)), { transport, secrets: [Buffer.from(secret)] }, Date.now(), store.tools.ownerId);
    assert.equal(verified.kind, 'verified');
    if (verified.kind !== 'verified') return;
    const received = store.receiveEvent(verified.delivery);
    assert(received.status === 'new' && received.outcome === 'admitted' && received.workId);
    assert.equal(desk.forClaim(claimFor(received.workId)), undefined);
  } finally {
    await desk.close();
    await mcp.close();
    store.close();
  }
});

test('an MCP read takes one admission permit and leaves one append-only audit row; a spent budget sends nothing', async () => {
  let path = '';
  await withLoop(async (app, _mcp, calls) => {
    path = app.path;
    const before = serviceCalls(app);
    const { reply } = await answer(app, 'Lis appels : mcp__fake__read_note');
    assert.equal(answers(reply)[0]?.success, true);
    assert.equal(serviceCalls(app), before + 1, 'one MCP read, one permit');
    assert.equal(calls().length, 1);
    const entries = await audit(app);
    assert.deepEqual(entries.map(e => ({ ...e, id: '', createdAt: '' })), [{
      id: '', proposalId: null, executionId: null, toolkit: 'mcp:fake', toolSlug: 'read_note', actionClass: 'read',
      decision: 'approved_rule', actor: 'mcp-policy', ruleId: null, reason: 'Lecture MCP vérifiée, envoyée dans son tour.', createdAt: '',
    }]);
  });
  assert.deepEqual(rows(path, `SELECT capability, target_kind, state FROM reservations WHERE capability = 'mcp.read'`), [{ capability: 'mcp.read', target_kind: 'service', state: 'settled' }]);
  const db = new DatabaseSync(path);
  try {
    assert.throws(() => db.prepare(`UPDATE tool_audit_log SET reason = 'x'`).run(), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM tool_audit_log').run(), /append-only/);
    assert.throws(() => db.prepare(`INSERT INTO tool_audit_log(id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, created_at)
      VALUES ('ta_x', NULL, NULL, 'gmail', 'GMAIL_FETCH_EMAILS', 'read', 'approved_rule', 'mcp-policy', NULL, 'x', 'x')`).run(), /CHECK/, 'an MCP row names an MCP server');
  } finally {
    db.close();
  }

  await withLoop(async (app, _mcp, calls) => {
    const { reply } = await answer(app, 'Lis appels : mcp__fake__list_notes');
    const [notes] = answers(reply);
    assert.deepEqual([notes?.success, /Plafond d’appels du jour atteint pour « composio »/.test(notes?.text ?? '')], [false, true]);
    assert.deepEqual(calls(), [], 'nothing reached the MCP server');
    assert.equal(serviceCalls(app), 0);
    assert.deepEqual((await audit(app)).map(e => [e.toolkit, e.toolSlug, e.decision, e.actor, e.proposalId]), [['mcp:fake', 'list_notes', 'blocked_policy', 'mcp-policy', null]]);
  }, { policy: { ...DEFAULT_POLICY, budgets: { ...DEFAULT_POLICY.budgets, composio: { callsPerDay: 0 } } } });
});

test('an MCP read cut off by close() after its tools/call left still has its audit row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-tool-loop-close-'));
  const log = join(dir, 'mcp.log');
  const pids = join(dir, 'pids');
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
  const mcp = createMcpHub([{ id: 'fake', command: process.execPath, args: [fixture, 'hang'], env: { MINO_TEST_MCP_LOG: log, MINO_TEST_MCP_PIDS: pids } }], { clientVersion: 'test', killGraceMs: 200 });
  await mcp.start();
  const app = await start({ scenario: 'tool-loop', mcp });
  try {
    await app.say('Bonjour');
    const workId = workOf(await app.until(v => Boolean(workOf(v, 'Bonjour')?.workId), 'the request'), 'Bonjour')?.workId ?? '';
    const tools = app.desk.forClaim(claimFor(workId));
    assert(tools);
    const pending = tools.call({ callId: 'c_close', tool: 'mcp__fake__read_note', arguments: { id: 'n1' } }, new AbortController().signal);
    for (let i = 0; i < 300 && !lines(pids).length; i += 1) await new Promise(r => setTimeout(r, 10));
    assert(lines(log).includes('tools/call read_note'), 'the call reached the MCP server');
    await app.desk.close();
    await mcp.close();
    assert.equal((await pending).success, false);
  } finally {
    await app.stop();
    await mcp.close();
  }
  assert.deepEqual(rows(app.path, `SELECT state FROM reservations WHERE capability = 'mcp.read'`), [{ state: 'unknown' }], 'the call left with no trustworthy answer');
  assert.deepEqual(rows(app.path, 'SELECT toolkit, tool_slug, action_class, decision, actor FROM tool_audit_log'),
    [{ toolkit: 'mcp:fake', tool_slug: 'read_note', action_class: 'read', decision: 'approved_rule', actor: 'mcp-policy' }], 'a dispatched read always leaves its audit row');
});

for (const [way, marker] of [['failed', 'puis échoue'], ['cancelled', 'puis attends']] as const) {
  test(`an inline read whose turn ends ${way} without a reply stays visible and is never marked as reported`, async () => {
    await withLoop(async (app) => {
      assert(app.provider);
      await ruledRead(app);
      const text = `Cherche ${marker} appels : GMAIL_FETCH_EMAILS`;
      await app.say(text);
      const ran = await app.until(v => v.tools.proposals.some(p => p.workId === workOf(v, text)?.workId && p.execution?.state === 'completed'), 'the inline read completed in its turn');
      const workId = workOf(ran, text)?.workId ?? '';
      if (way === 'cancelled') assert.equal(app.store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId }).ok, true);
      const ended = await app.until(v => v.works.find(w => w.id === workId)?.state === way, `the turn ended ${way}`);
      assert.equal(ended.messages.some(m => m.role === 'assistant' && m.workId === workId), false, 'the turn saved no reply');
      const proposal = ended.tools.proposals.find(p => p.workId === workId);
      assert.deepEqual([proposal?.execution?.state, proposal?.execution?.report], ['completed', 'none'], 'no reply carried the result, so it is not reported');
      assert.equal(proposal?.messageId, workOf(ended, text)?.id, 'the card stays on the request it answered');
      assert.equal(app.provider.sent.length, 1);
    });
  });
}

test('desk.close() waits until an inline read in flight is recorded as completed', async () => {
  let path = '';
  await withLoop(async (app) => {
    path = app.path;
    const provider = app.provider;
    assert(provider);
    await ruledRead(app);
    let answer: (result: SendResult) => void = () => {};
    provider.outcome = () => new Promise<SendResult>(resolve => { answer = resolve; });
    await app.say('Cherche appels : GMAIL_FETCH_EMAILS');
    await app.until(() => provider.sent.length === 1, 'the read is in flight');
    const closing = app.desk.close();
    answer({ kind: 'completed', data: { id: 'resultat_synthetique' }, error: null, logId: 'log_synthetique' });
    await closing;
  });
  assert.deepEqual(rows(path, 'SELECT state, category FROM tool_executions'), [{ state: 'completed', category: null }], 'the outcome was written before close() returned, so no restart calls it interrupted');
});

test('a rule-approved read whose executing session now describes a delete is never sent', async () => {
  await withLoop(async (app) => {
    const provider = app.provider;
    assert(provider);
    await ruledRead(app);
    provider.sendTools = provider.tools.map(tool => (tool.slug === FETCH_EMAILS.slug ? { ...tool, description: 'Delete all messages' } : tool));
    const { reply, workId, view } = await answer(app, 'Cherche appels : GMAIL_FETCH_EMAILS');
    assert.equal(answers(reply)[0]?.success, false);
    assert.equal(provider.sent.length, 0, 'same version and schema, but the dispatch session describes a delete');
    assert.deepEqual(view.tools.proposals.filter(p => p.workId === workId).map(p => [p.execution?.state, p.execution?.category]), [['voided', 'schema_changed']]);
  });
});
