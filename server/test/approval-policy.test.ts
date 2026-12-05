import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { UNDO_V19 } from './fixtures/undo-v19.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { classifyToolAction, evaluateApprovalPolicy, type ActionClass, type ApprovalRule, type AuditEntry } from '../src/approval-policy.js';
import { openStore } from '../src/store.js';
import { schemaSha256 } from '../src/tool-ledger.js';
import { ACCOUNT_A, FETCH_EMAILS, SEND_EMAIL, createFakeProvider } from './fixtures/fake-composio.js';
import { find, mascots, rid, start } from './fixtures/tools-app.js';

const tempPath = () => join(mkdtempSync(join(tmpdir(), 'mino-policy-')), 'mino.sqlite');

test('the classifier calls an action a read only when a read verb opens it and nothing sensitive or ambiguous is named', () => {
  const cases: [string, ActionClass, string?, string[]?][] = [
    ['GMAIL_LIST_MESSAGES', 'read'],
    ['GITHUB_GET_ISSUE', 'read'],
    ['DRIVE_SEARCH_FILES', 'read'],
    ['GMAIL_FETCH_EMAILS', 'read', 'Fetches a list of email messages, supporting filtering and pagination.'],
    ['LIST_CALENDARS', 'read'],
    ['GMAIL_SEND_EMAIL', 'send'],
    ['SLACK_POST_MESSAGE', 'send'],
    ['GITHUB_DELETE_REPO', 'delete'],
    ['GET_AND_DELETE_ITEM', 'delete'],
    ['GITHUB_CREATE_AN_ISSUE', 'write'],
    ['NOTION_UPDATE_PAGE', 'write'],
    ['STRIPE_CREATE_CHARGE', 'pay'],
    ['BANK_TRANSFER_FUNDS', 'pay'],
    ['GITHUB_GET_TOKEN', 'credentials'],
    ['VAULT_READ_SECRET', 'credentials'],
    ['DRIVE_GRANT_ACCESS', 'credentials'],
    ['UNKNOWN_OP', 'unknown'],
    ['SLACK_FIND_AND_KICK_USER', 'delete'],
    ['SLACK_FIND_THEN_PING_USER', 'unknown'],
    ['GITHUB_ISSUE_GET', 'unknown'],
    ['COMPOSIO_SEARCH_TOOLS', 'unknown'],
    ['lowercase_list', 'unknown'],
    ['GMAIL_LIST_MESSAGES', 'delete', 'Lists messages and can delete the oldest ones.'],
    ['GMAIL_LIST_MESSAGES', 'credentials', '', ['needs-auth']],
  ];
  for (const [slug, expected, description, tags] of cases) {
    assert.equal(classifyToolAction(slug, description, tags), expected, `${slug} ${description ?? ''} ${tags?.join(',') ?? ''}`);
  }
});

test('an inflected sensitive verb in a description, a tag or a slug is never a read', () => {
  const sensitive: [string, ActionClass][] = [
    ['Deletes the item.', 'delete'], ['Deleted items are gone.', 'delete'], ['Deleting the item.', 'delete'], ['Item deletion.', 'delete'],
    ['Removes entry', 'delete'], ['Purges the cache', 'delete'], ['Destroys it', 'delete'], ['Drops the table', 'delete'], ['Dropped rows', 'delete'],
    ['Erases the disk', 'delete'], ['Archives the thread', 'delete'], ['Truncates the log', 'delete'],
    ['Sends email', 'send'], ['Sent to every contact', 'send'], ['Posts a comment', 'send'], ['Publishes the page', 'send'], ['Shares the file', 'send'],
    ['Updates record', 'write'], ['Modifies settings', 'write'], ['Modified on read', 'write'], ['Creates a file', 'write'], ['Creation of a file', 'write'],
    ['Writes the file', 'write'], ['Wrote the file', 'write'], ['Written to disk', 'write'], ['Overwrites the file', 'write'], ['Executes the script', 'write'],
    ['Execution of a job', 'write'], ['Runs the job', 'write'], ['Ran the job', 'write'], ['Running jobs', 'write'], ['Patches the record', 'write'],
    ['Puts the object', 'write'], ['Closes the issue', 'write'], ['Merges the branch', 'write'], ['Resets the counter', 'write'],
    ['Charges card', 'pay'], ['Pays the invoice', 'pay'], ['Paid invoices', 'pay'], ['Transfers funds', 'pay'],
    ['Revokes token', 'credentials'], ['Grants access', 'credentials'],
  ];
  for (const [description, expected] of sensitive) assert.equal(classifyToolAction('GET_ITEM', description), expected, description);
  assert.equal(classifyToolAction('GET_ITEM', '', ['Deletes']), 'delete');
  assert.equal(classifyToolAction('GMAIL_SENDS_EMAIL'), 'send');
  for (const description of ['Lists unread messages', 'Gets issue details', 'Searches files', 'Fetches a list of email messages, supporting filtering and pagination.']) {
    assert.equal(classifyToolAction('GET_ITEM', description), 'read', description);
  }
});

test('the policy approves only a read covered by an active rule of the right scope; anything else waits for the PC', () => {
  const rule = (patch: Partial<ApprovalRule>): ApprovalRule => ({
    id: 'tr_1', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS', botId: null, scope: 'always', allowedClass: 'read', createdAt: '2026-01-01T00:00:00.000Z', revokedAt: null, ...patch,
  });
  const target = { toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS', botId: 'nova' };
  const decide = (actionClass: ActionClass, rules: ApprovalRule[]) => evaluateApprovalPolicy({ ...target, actionClass, rules }).decision;

  assert.deepEqual(evaluateApprovalPolicy({ ...target, actionClass: 'read', rules: [rule({})] }), { decision: 'auto_approve', ruleId: 'tr_1', actionClass: 'read' });
  assert.equal(decide('read', [rule({ scope: 'conversation', botId: 'nova' })]), 'auto_approve');
  assert.equal(decide('read', []), 'require_pc_approval');
  assert.equal(decide('read', [rule({ revokedAt: '2026-01-02T00:00:00.000Z' })]), 'require_pc_approval');
  assert.equal(decide('read', [rule({ scope: 'conversation', botId: 'pixel' })]), 'require_pc_approval');
  assert.equal(decide('read', [rule({ toolSlug: 'GMAIL_LIST_LABELS' })]), 'require_pc_approval');
  assert.equal(decide('read', [rule({ toolkit: 'outlook' })]), 'require_pc_approval');
  for (const actionClass of ['write', 'delete', 'send', 'pay', 'credentials', 'unknown'] as const) {
    assert.equal(decide(actionClass, [rule({})]), 'require_pc_approval', actionClass);
  }
});

test('SQLite refuses a rule for anything but a read, a scope that does not match its bot, a second change, and every audit edit', () => {
  const path = tempPath();
  openStore({ path, mascots, serviceTools: true }).close();
  const db = new DatabaseSync(path);
  try {
    const insert = (id: string, botId: string | null, scope: string, allowed = 'read', slug = 'GMAIL_FETCH_EMAILS') => db.prepare(
      `INSERT INTO tool_approval_rules(id, toolkit, tool_slug, bot_id, scope, allowed_class, after_proposal_seq, created_at) VALUES (?, 'gmail', ?, ?, ?, ?, 0, '2026-01-01T00:00:00.000Z')`,
    ).run(id, slug, botId, scope, allowed);
    assert.throws(() => insert('tr_write', null, 'always', 'write'), /CHECK constraint/);
    assert.throws(() => insert('tr_scope', null, 'conversation'), /CHECK constraint/);
    assert.throws(() => insert('tr_scope', 'nova', 'always'), /CHECK constraint/);
    assert.throws(() => insert('tr_meta', null, 'always', 'read', 'COMPOSIO_SEARCH_TOOLS'), /CHECK constraint/);
    insert('tr_ok', 'nova', 'conversation');
    assert.throws(() => insert('tr_twin', 'nova', 'conversation'), /starts active, new/);
    assert.throws(() => db.prepare(`UPDATE tool_approval_rules SET allowed_class = 'write' WHERE id = 'tr_ok'`).run(), /revoked, once|CHECK constraint/);
    assert.throws(() => db.prepare(`UPDATE tool_approval_rules SET tool_slug = 'GMAIL_SEND_EMAIL', revoked_at = 'x' WHERE id = 'tr_ok'`).run(), /revoked, once/);
    db.prepare(`UPDATE tool_approval_rules SET revoked_at = '2026-01-02T00:00:00.000Z' WHERE id = 'tr_ok'`).run();
    assert.throws(() => db.prepare(`UPDATE tool_approval_rules SET revoked_at = NULL WHERE id = 'tr_ok'`).run(), /revoked, once/);
    assert.throws(() => db.prepare(`DELETE FROM tool_approval_rules WHERE id = 'tr_ok'`).run(), /rules are kept/);
    assert.throws(() => db.prepare(`INSERT INTO tool_audit_log(id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, created_at)
      VALUES ('ta_1', 'tp_absent', NULL, 'gmail', 'GMAIL_FETCH_EMAILS', 'read', 'blocked_policy', 'policy', NULL, 'x', 'now')`).run(), /real decision|FOREIGN KEY/);
  } finally {
    db.close();
  }
});

test('a database at version 14 migrates to the current version and keeps its rights; a reopen changes nothing', () => {
  const path = tempPath();
  const seeded = openStore({ path, mascots, serviceTools: true });
  assert.equal(seeded.tools.apply({ type: 'tools.grant', requestId: rid(), botId: 'nova', accountId: ACCOUNT_A.id, toolSlugs: ['GMAIL_FETCH_EMAILS'] }, { account: ACCOUNT_A, tools: [FETCH_EMAILS] }).ok, true);
  seeded.close();
  const raw = new DatabaseSync(path);
  raw.exec(UNDO_V19 + 'DROP TABLE tool_audit_log; DROP TABLE tool_approval_rules; DROP TRIGGER tool_proposals_ordered; DROP TRIGGER tool_proposals_unordered; DROP TABLE tool_proposal_order; PRAGMA user_version = 14;');
  raw.close();
  for (let reopen = 0; reopen < 2; reopen += 1) {
    const store = openStore({ path, mascots, serviceTools: true });
    try {
      assert.deepEqual(store.tools.grantsFor('nova').map(g => g.toolSlug), ['GMAIL_FETCH_EMAILS']);
      if (reopen === 0) assert.equal(store.tools.createRule({ scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' }).ok, true);
      assert.deepEqual(store.tools.listRules().map(r => [r.toolSlug, r.scope, r.revokedAt]), [['GMAIL_FETCH_EMAILS', 'always', null]]);
    } finally {
      store.close();
    }
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 21);
    } finally {
      db.close();
    }
  }
});

type Json = { ok: boolean; code?: string; message?: string; rule?: ApprovalRule; rules?: ApprovalRule[]; entries?: AuditEntry[] };
const json = async (response: Response): Promise<[number, Json]> => [response.status, (await response.json()) as Json];

test('with no rule a read waits for the PC; an active rule approves the next one with the same pin and budget, once; revoked, the PC decides again', async () => {
  const app = await start();
  assert(app.provider);
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    const audit = async () => (await json(await app.read('audit')))[1].entries ?? [];
    const calls = () => app.store.admission.usage().find(entry => entry.budget === 'composio')?.calls ?? 0;

    const waiting = await app.proposal('Cherche les factures');
    await app.desk.idle();
    assert.deepEqual([find(await app.view(), waiting.id).state, app.provider.sent.length, await audit()], ['open', 0, []], 'no rule, no change: the read waits for the PC');

    const [status, created] = await json(await app.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' }));
    assert.equal(status, 200, created.message);
    const rule = created.rule;
    assert(rule);
    assert.deepEqual([rule.scope, rule.botId, rule.allowedClass, rule.revokedAt], ['always', null, 'read', null]);
    const [, twice] = await json(await app.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' }));
    assert.equal(twice.rule?.id, rule.id, 'the same rule asked twice is the first one');
    await app.desk.idle();
    assert.equal(find(await app.view(), waiting.id).state, 'open', 'a rule never approves an action that was already waiting');

    const budgetBefore = calls();
    const covered = await app.proposal('Cherche les relevés');
    const done = await app.until(v => find(v, covered.id).execution?.report === 'done', 'the rule-approved read is sent and reported');
    assert.equal(app.provider.sent.length, 1);
    assert.deepEqual(app.provider.sent[0]?.args, covered.arguments);
    assert.deepEqual([app.provider.sent[0]?.pin.toolSlug, app.provider.sent[0]?.pin.version, app.provider.sent[0]?.pin.schemaSha256],
      ['GMAIL_FETCH_EMAILS', FETCH_EMAILS.version, schemaSha256(FETCH_EMAILS.inputSchema)]);
    assert.equal(calls(), budgetBefore + 1, 'the rule path takes the same admission permit as a PC click');
    const execution = find(done, covered.id).execution;
    const [entry, ...others] = await audit();
    assert.equal(others.length, 0);
    assert.deepEqual([entry?.decision, entry?.actor, entry?.actionClass, entry?.ruleId, entry?.executionId, entry?.proposalId],
      ['approved_rule', 'policy', 'read', rule.id, execution?.id, covered.id]);
    assert.deepEqual([(await app.approve(covered)).status, app.provider.sent.length], [409, 1], 'a PC click after the rule sends nothing more');

    const [revokedStatus, revoked] = await json(await app.post('/api/tools/rules/revoke', { ruleId: rule.id }));
    assert.equal(revokedStatus, 200);
    assert.notEqual(revoked.rule?.revokedAt, null);
    assert.equal((await app.post('/api/tools/rules/revoke', { ruleId: rule.id })).status, 409);
    const after = await app.proposal('Cherche les contrats');
    await app.desk.idle();
    assert.deepEqual([find(await app.view(), after.id).state, app.provider.sent.length, (await audit()).length], ['open', 1, 1], 'revoked: the next read waits for the PC');

    assert.equal((await app.approve(after)).status, 200);
    await app.until(v => find(v, after.id).execution?.report === 'done', 'the manual approval is sent');
    assert.equal((await app.command({ type: 'tools.refuse', proposalId: waiting.id })).status, 200);
    assert.deepEqual((await audit()).map(e => [e.decision, e.actor, e.proposalId, e.ruleId]), [
      ['refused_manual', 'pc', waiting.id, null],
      ['approved_manual', 'pc', after.id, null],
      ['approved_rule', 'policy', covered.id, rule.id],
    ]);
  } finally {
    await app.stop();
  }
  const db = new DatabaseSync(app.path);
  try {
    assert.throws(() => db.prepare(`UPDATE tool_audit_log SET decision = 'approved_manual'`).run(), /append-only/);
    assert.throws(() => db.prepare(`UPDATE tool_audit_log SET reason = 'autre'`).run(), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM tool_audit_log').run(), /append-only/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_audit_log').get()?.n, 3);
  } finally {
    db.close();
  }
});

test('a write in a toolkit with a read rule still waits for the PC, and a rule smuggled into SQLite for it is blocked by the policy', async () => {
  const provider = createFakeProvider();
  const first = await start({ provider });
  const path = first.path;
  let firstWrite = '';
  try {
    await first.connect('nova', ['GMAIL_SEND_EMAIL']);
    const [status, refused] = await json(await first.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_SEND_EMAIL' }));
    assert.deepEqual([status, refused.code], [400, 'invalid_command']);
    assert.match(refused.message ?? '', /send/);
    assert.equal((await first.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' })).status, 200);
    const write = await first.proposal('Envoie le bilan');
    firstWrite = write.id;
    await first.desk.idle();
    assert.deepEqual([find(await first.view(), write.id).state, provider.sent.length], ['open', 0]);
    assert.deepEqual((await json(await first.read('audit')))[1].entries, []);
  } finally {
    await first.stop();
  }
  const raw = new DatabaseSync(path);
  assert.throws(() => raw.prepare(`INSERT INTO tool_approval_rules(id, toolkit, tool_slug, bot_id, scope, allowed_class, after_proposal_seq, created_at)
    VALUES ('tr_backdated', 'gmail', 'GMAIL_SEND_EMAIL', NULL, 'always', 'read', 0, '2000-01-01T00:00:00.000Z')`).run(), /later proposals/, 'a rule cannot reach back to a waiting action');
  raw.prepare(`INSERT INTO tool_approval_rules(id, toolkit, tool_slug, bot_id, scope, allowed_class, after_proposal_seq, created_at)
    VALUES ('tr_smuggled', 'gmail', 'GMAIL_SEND_EMAIL', NULL, 'always', 'read', (SELECT seq FROM sqlite_sequence WHERE name = 'tool_proposal_order'), '2000-01-01T00:00:00.000Z')`).run();
  raw.close();
  const app = await start({ path, provider });
  try {
    const write = await app.proposal('Envoie le rapport');
    await app.until(v => find(v, write.id).state === 'open', 'the proposal opens');
    let entries: AuditEntry[] = [];
    for (let i = 0; i < 200 && !entries.length; i += 1) {
      await app.desk.idle();
      entries = (await json(await app.read('audit')))[1].entries ?? [];
    }
    assert.deepEqual(entries.map(e => [e.decision, e.actionClass, e.ruleId, e.executionId, e.proposalId]), [
      ['blocked_policy', 'send', 'tr_smuggled', null, write.id],
    ], 'the write proposed after the rule is judged once and not approved; the one already waiting is left to the PC');
    const view = await app.view();
    assert.deepEqual([find(view, write.id).state, find(view, firstWrite).state, provider.sent.length], ['open', 'open', 0]);
  } finally {
    await app.stop();
  }
});

test('a rule that cannot re-read the provider blocks once and leaves the action to the PC; a conversation rule covers only its bot', async () => {
  const app = await start();
  assert(app.provider);
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    await app.connect('pixel', ['GMAIL_FETCH_EMAILS']);
    const [, created] = await json(await app.post('/api/tools/rules', { scope: 'conversation', botId: 'nova', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' }));
    assert.deepEqual([created.rule?.scope, created.rule?.botId], ['conversation', 'nova']);

    app.provider.failing = 'unavailable';
    const unreachable = await app.proposal('Cherche les factures');
    await app.until(v => find(v, unreachable.id).state === 'open', 'the proposal opens');
    let entries: AuditEntry[] = [];
    for (let i = 0; i < 200 && !entries.length; i += 1) {
      await app.desk.idle();
      entries = (await json(await app.read('audit')))[1].entries ?? [];
    }
    assert.deepEqual(entries.map(e => [e.decision, e.ruleId, e.proposalId]), [['blocked_policy', created.rule?.id, unreachable.id]]);
    assert.match(entries[0]?.reason ?? '', /fournisseur/);
    app.provider.failing = null;
    await app.desk.idle();
    assert.deepEqual([find(await app.view(), unreachable.id).state, app.provider.sent.length], ['open', 0], 'judged once: no retry behind the PC');

    const before = (await app.view()).tools.proposals.length;
    await app.say('Cherche les relevés', 'pixel');
    const other = (await app.until(v => v.tools.proposals.length > before, 'a proposal for pixel')).tools.proposals.at(-1);
    assert.equal(other?.botId, 'pixel');
    await app.desk.idle();
    assert.equal(find(await app.view(), other?.id ?? '').state, 'open', 'a conversation rule of nova does not cover pixel');

    const covered = await app.proposal('Cherche les contrats');
    await app.until(v => find(v, covered.id).execution?.report === 'done', 'nova’s read is approved by its rule');
    assert.equal(app.provider.sent.length, 1);

    const [alwaysStatus] = await json(await app.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_LIST_MESSAGES' }));
    assert.equal(alwaysStatus, 200);
    const bot = (await app.view()).bots.find(b => b.id === 'nova');
    assert(bot);
    const removed = await app.post('/api/commands', { type: 'bot.delete', requestId: rid(), botId: 'nova', confirmName: bot.name, expected: bot.deletion });
    assert.equal(removed.status, 200, await removed.clone().text());
    const rules = (await json(await app.read('rules')))[1].rules ?? [];
    assert.deepEqual(rules.map(r => [r.toolSlug, r.scope]), [['GMAIL_LIST_MESSAGES', 'always']], 'the bot’s rules leave with it; a rule for every bot stays');
    assert.deepEqual((await json(await app.read('audit')))[1].entries, [], 'audit rows leave only with their erased proposals');
  } finally {
    await app.stop();
  }
  const db = new DatabaseSync(app.path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});

test('a rule judges the live description and tags: a read the provider now calls a delete waits for the PC and nothing is sent', async () => {
  const app = await start();
  const provider = app.provider;
  assert(provider);
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    const [, created] = await json(await app.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' }));
    const relive = (patch: Partial<typeof FETCH_EMAILS>) => {
      provider.tools = provider.tools.map(tool => tool.slug === FETCH_EMAILS.slug ? { ...FETCH_EMAILS, ...patch } : tool);
    };
    const blocked = async (text: string): Promise<AuditEntry | undefined> => {
      const proposal = await app.proposal(text);
      let entries: AuditEntry[] = [];
      for (let i = 0; i < 200 && !entries.some(e => e.proposalId === proposal.id); i += 1) {
        await app.desk.idle();
        entries = (await json(await app.read('audit')))[1].entries ?? [];
      }
      assert.equal(find(await app.view(), proposal.id).state, 'open', text);
      return entries.find(e => e.proposalId === proposal.id);
    };

    relive({ description: 'Delete messages before returning the list.' });
    const described = await blocked('Cherche les factures');
    assert.deepEqual([described?.decision, described?.actionClass, described?.ruleId], ['blocked_policy', 'delete', created.rule?.id]);
    relive({ tags: ['delete'] });
    const tagged = await blocked('Cherche les relevés');
    assert.deepEqual([tagged?.decision, tagged?.actionClass], ['blocked_policy', 'delete']);
    assert.equal(provider.sent.length, 0, 'unchanged version and schema, yet nothing reaches the provider');
  } finally {
    await app.stop();
  }
});

test('a rule created in the same millisecond as a proposal does not cover it; the next proposal in that millisecond is covered', async () => {
  const frozen = new Date().toISOString();
  const app = await start({ now: () => frozen });
  assert(app.provider);
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    const earlier = await app.proposal('Cherche les factures');
    const [, created] = await json(await app.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' }));
    assert.equal(created.rule?.createdAt, earlier.createdAt, 'the rule and the proposal share one timestamp');
    await app.desk.idle();
    assert.deepEqual([find(await app.view(), earlier.id).state, app.provider.sent.length], ['open', 0]);
    const later = await app.proposal('Cherche les relevés');
    assert.equal(later.createdAt, frozen);
    await app.until(v => find(v, later.id).execution?.report === 'done', 'the later read is approved by the rule');
    assert.deepEqual([find(await app.view(), earlier.id).state, app.provider.sent.length], ['open', 1]);
  } finally {
    await app.stop();
  }
});

test('INSERT OR REPLACE cannot rewrite an audit entry or bring back a revoked rule', async () => {
  const app = await start();
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    assert.equal((await app.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' })).status, 200);
    const covered = await app.proposal('Cherche les factures');
    await app.until(v => find(v, covered.id).execution?.report === 'done', 'the read is approved by the rule');
  } finally {
    await app.stop();
  }
  const db = new DatabaseSync(app.path);
  try {
    const audit = db.prepare('SELECT * FROM tool_audit_log').get();
    assert(audit);
    const columns = Object.keys(audit);
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO tool_audit_log(${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(...columns.map(c => (c === 'reason' ? 'réécrite' : audit[c]) as string | number | null)), /append-only/);
    db.prepare('UPDATE tool_approval_rules SET revoked_at = ?').run(new Date().toISOString());
    const rule = db.prepare('SELECT * FROM tool_approval_rules').get();
    assert(rule);
    const ruleColumns = Object.keys(rule);
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO tool_approval_rules(${ruleColumns.join(', ')}) VALUES (${ruleColumns.map(() => '?').join(', ')})`)
      .run(...ruleColumns.map(c => (c === 'revoked_at' ? null : rule[c]) as string | number | null)), /rules are kept|starts active/);
    assert.deepEqual([db.prepare('SELECT reason FROM tool_audit_log').get()?.reason, db.prepare('SELECT revoked_at FROM tool_approval_rules').get()?.revoked_at],
      [audit.reason, rule.revoked_at]);
  } finally {
    db.close();
  }
});

test('rule and audit routes are PC-only and refuse what is not a read, a bad scope or a bad limit', async () => {
  const app = await start();
  try {
    const post = (body: unknown, headers: Record<string, string> = {}) => app.post('/api/tools/rules', body, headers);
    const read = { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' };
    for (const route of ['rules', 'audit']) assert.equal((await fetch(`${app.base}/api/tools/${route}`)).status, 403, `${route} needs the session token`);
    assert.equal((await post(read, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await post(read, { 'x-mino-csrf': 'x'.repeat(64) })).status, 403);
    assert.equal((await app.post('/api/tools/rules/revoke', { ruleId: 'tr_1' }, { origin: 'http://evil.example' })).status, 403);
    for (const body of [
      { ...read, scope: 'forever' }, { ...read, scope: 'conversation' }, { ...read, botId: 'nova' }, { ...read, allowedClass: 'write' },
      { ...read, toolSlug: 'GMAIL_SEND_EMAIL' }, { ...read, toolSlug: 'GITHUB_DELETE_REPO' }, { ...read, toolSlug: 'UNKNOWN_OP' }, { ...read, toolSlug: 'COMPOSIO_SEARCH_TOOLS' },
    ]) {
      const [status, reply] = await json(await post(body));
      assert.deepEqual([status, reply.ok], [400, false], JSON.stringify(body));
    }
    assert.equal((await post({ scope: 'conversation', botId: 'absent', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' })).status, 404);
    assert.equal((await app.post('/api/tools/rules/revoke', { ruleId: 'tr_absent' })).status, 404);
    assert.equal((await app.post('/api/tools/rules/revoke', {})).status, 400);
    for (const limit of ['0', '501', 'abc']) assert.equal((await app.read(`audit?limit=${limit}`)).status, 400, limit);
    assert.deepEqual(await json(await app.read('rules')), [200, { ok: true, kind: 'rules', rules: [] }]);
    assert.deepEqual(await json(await app.read('audit?limit=5')), [200, { ok: true, kind: 'audit', entries: [] }]);
  } finally {
    await app.stop();
  }
});

test('a prefixed or irregular participle of a sensitive verb is never a read', () => {
  const sensitive: [string, ActionClass][] = [
    ['Overwritten before return.', 'write'], ['Overwrote the file.', 'write'], ['Rewritten on read.', 'write'], ['Rewrote the record.', 'write'],
    ['Resent to every contact.', 'send'], ['Unsent drafts.', 'send'], ['Withdrawn funds.', 'pay'], ['Withdrew the money.', 'pay'],
    ['Undone changes.', 'write'], ['Forbidden items.', 'write'], ['Repaid loans.', 'pay'], ['Prepaid balance.', 'pay'],
    ['Overridden settings.', 'write'], ['Overrode the flag.', 'write'], ['Rebuilt the index.', 'write'], ['Unlinked accounts.', 'delete'],
    ['Deactivated users.', 'write'], ['Reposted the message.', 'send'], ['Undeleted rows.', 'delete'],
  ];
  for (const [description, expected] of sensitive) assert.equal(classifyToolAction('GET_ITEM', description), expected, description);
  for (const description of ['Gets the link to a file', 'Returns the build status', 'Reads the record if present', 'Lists recent reports']) {
    assert.equal(classifyToolAction('GET_ITEM', description), 'read', description);
  }
});

test('INSERT OR REPLACE on a taken rowid cannot delete a rule or an audit entry, even with recursive triggers off', async () => {
  const app = await start();
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    assert.equal((await app.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' })).status, 200);
    const covered = await app.proposal('Cherche les factures');
    await app.until(v => find(v, covered.id).execution?.report === 'done', 'the read is approved by the rule');
  } finally {
    await app.stop();
  }
  const db = new DatabaseSync(app.path);
  try {
    assert.equal(db.prepare('PRAGMA recursive_triggers').get()?.recursive_triggers, 0);
    const snapshot = () => [db.prepare('SELECT rowid, * FROM tool_approval_rules').all(), db.prepare('SELECT rowid, * FROM tool_audit_log').all()];
    const before = snapshot();
    const audit = db.prepare('SELECT rowid, * FROM tool_audit_log').get();
    assert(audit);
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO tool_audit_log(rowid, id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, created_at)
      VALUES (?, 'ta_usurper', ?, NULL, 'gmail', 'GMAIL_FETCH_EMAILS', 'read', 'blocked_policy', 'policy', NULL, 'réécrite', 'now')`).run(audit.rowid as number, audit.proposal_id as string), /append-only/);
    const rule = db.prepare('SELECT rowid, * FROM tool_approval_rules').get();
    assert(rule);
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO tool_approval_rules(rowid, id, toolkit, tool_slug, bot_id, scope, allowed_class, after_proposal_seq, created_at)
      VALUES (?, 'tr_usurper', 'gmail', 'GMAIL_LIST_LABELS', NULL, 'always', 'read', ?, 'now')`).run(rule.rowid as number, rule.after_proposal_seq as number), /starts active, new/);
    assert.deepEqual(snapshot(), before);
  } finally {
    db.close();
  }
});

test('a rule still covers the next proposal after a bot erasure frees the newest proposal', async () => {
  const app = await start();
  assert(app.provider);
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    await app.connect('pixel', ['GMAIL_FETCH_EMAILS']);
    await app.proposal('Cherche les factures');
    assert.equal((await app.post('/api/tools/rules', { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS' })).status, 200);
    const bot = (await app.view()).bots.find(b => b.id === 'nova');
    assert(bot);
    const removed = await app.post('/api/commands', { type: 'bot.delete', requestId: rid(), botId: 'nova', confirmName: bot.name, expected: bot.deletion });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.equal((await app.view()).tools.proposals.length, 0);
    await app.say('Cherche les relevés', 'pixel');
    const later = (await app.until(v => v.tools.proposals.length > 0, 'a proposal for pixel')).tools.proposals.at(-1);
    assert.equal(later?.botId, 'pixel');
    await app.until(v => find(v, later?.id ?? '').execution?.report === 'done', 'the rule approves the proposal made after it');
    assert.equal(app.provider.sent.length, 1);
  } finally {
    await app.stop();
  }
});
