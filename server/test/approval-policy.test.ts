import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { askFromRoom } from './fixtures/channel-fakes.js';
import { UNDO_V19 } from './fixtures/undo-v19.js';
import { UNDO_V22 } from './fixtures/undo-v22.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { classifyToolAction, evaluateApprovalPolicy, type ApprovalRule, type AuditEntry, type PolicyTarget, type WhatIf } from '../src/approval-policy.js';
import type { ActionClass } from '../src/tools-protocol.js';
import { openStore } from '../src/store.js';
import { schemaSha256 } from '../src/tool-ledger.js';
import { ACCOUNT_A, FETCH_EMAILS, SEND_EMAIL, createFakeProvider } from './fixtures/fake-composio.js';
import { find, mascots, rid, start } from './fixtures/tools-app.js';
import { sessionFetch as fetch } from './fixtures/pc-session.js';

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

test('an inflected sensitive verb in a description, a tag or a slug, or a prefixed or irregular participle of one, is never a read', () => {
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
  const participles: [string, ActionClass][] = [
    ['Overwritten before return.', 'write'], ['Overwrote the file.', 'write'], ['Rewritten on read.', 'write'], ['Rewrote the record.', 'write'],
    ['Resent to every contact.', 'send'], ['Unsent drafts.', 'send'], ['Withdrawn funds.', 'pay'], ['Withdrew the money.', 'pay'],
    ['Undone changes.', 'write'], ['Forbidden items.', 'write'], ['Repaid loans.', 'pay'], ['Prepaid balance.', 'pay'],
    ['Overridden settings.', 'write'], ['Overrode the flag.', 'write'], ['Rebuilt the index.', 'write'], ['Unlinked accounts.', 'delete'],
    ['Deactivated users.', 'write'], ['Reposted the message.', 'send'], ['Undeleted rows.', 'delete'],
  ];
  for (const [description, expected] of participles) assert.equal(classifyToolAction('GET_ITEM', description), expected, description);
  for (const description of ['Gets the link to a file', 'Returns the build status', 'Reads the record if present', 'Lists recent reports']) {
    assert.equal(classifyToolAction('GET_ITEM', description), 'read', description);
  }
});

test('the policy approves only a read whose pin, bot and thread a rule names; a thread rule wins over an always rule', () => {
  const sha = 'a'.repeat(64);
  const target: PolicyTarget = { toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS', botId: 'nova', threadId: 'th_1', accountId: 'ca_1', toolVersion: 'v1', schemaSha256: sha, seq: 5 };
  const pin = { toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS', accountId: 'ca_1', toolVersion: 'v1', schemaSha256: sha, allowedClass: 'read' as const,
    afterProposalSeq: 4, createdAt: '2026-01-01T00:00:00.000Z', revokedAt: null, legacyScope: null };
  const always: ApprovalRule = { ...pin, id: 'tr_always', scope: 'always', botId: null, threadId: null };
  const thread: ApprovalRule = { ...pin, id: 'tr_thread', scope: 'thread', botId: 'nova', threadId: 'th_1' };
  const legacy: ApprovalRule = { ...pin, id: 'tr_legacy', scope: 'legacy', botId: null, threadId: null, legacyScope: 'always', accountId: null, toolVersion: null, schemaSha256: null };
  const decide = (rules: ApprovalRule[], actionClass: ActionClass = 'read', at = target) => {
    const decision = evaluateApprovalPolicy({ target: at, actionClass, rules });
    return [decision.decision, decision.rule?.id ?? null];
  };

  assert.deepEqual(decide([always, thread]), ['auto_approve', 'tr_thread'], 'thread beats always, whatever the order');
  assert.deepEqual(decide([thread, always]), ['auto_approve', 'tr_thread']);
  assert.deepEqual(decide([always]), ['auto_approve', 'tr_always']);
  assert.deepEqual(decide([always], 'read', { ...target, threadId: 'th_2', botId: 'pixel' }), ['auto_approve', 'tr_always'], 'always covers every bot and thread');
  assert.deepEqual(decide([]), ['require_pc_approval', null]);
  assert.deepEqual(decide([legacy]), ['require_pc_approval', null], 'an archived v21 rule never approves');
  assert.deepEqual(decide([{ ...always, revokedAt: '2026-01-02T00:00:00.000Z' }]), ['require_pc_approval', null]);
  assert.deepEqual(decide([{ ...always, afterProposalSeq: 5 }]), ['require_pc_approval', null], 'a rule never reaches back to a proposal numbered before it');
  for (const [field, value] of [['accountId', 'ca_2'], ['toolVersion', 'v2'], ['schemaSha256', 'b'.repeat(64)], ['toolkit', 'outlook'], ['toolSlug', 'GMAIL_LIST_LABELS']] as const) {
    assert.deepEqual(decide([always, thread], 'read', { ...target, [field]: value }), ['require_pc_approval', null], `another ${field} is another action`);
  }
  assert.deepEqual(decide([thread], 'read', { ...target, threadId: 'th_2' }), ['require_pc_approval', null], 'a thread rule covers only its thread');
  assert.deepEqual(decide([thread], 'read', { ...target, botId: 'pixel' }), ['require_pc_approval', null], 'a thread rule covers only its bot');
  for (const actionClass of ['write', 'delete', 'send', 'pay', 'credentials', 'unknown'] as const) {
    assert.deepEqual(decide([always, thread], actionClass), ['require_pc_approval', 'tr_thread'], `a ${actionClass} is never approved by a rule`);
  }
});

test('SQLite refuses an unpinned rule, a write, a thread of another bot, a scope that does not match, a second change, and every audit edit', () => {
  const path = tempPath();
  openStore({ path, mascots, serviceTools: true }).close();
  const db = new DatabaseSync(path);
  try {
    db.prepare(`INSERT INTO tool_accounts(id, toolkit, alias, status, checked_at) VALUES ('ca_1', 'gmail', 'Compte', 'ACTIVE', '2026-01-01T00:00:00.000Z')`).run();
    const sha = 'a'.repeat(64);
    type Row = { id: string; scope?: string; botId?: string | null; threadId?: string | null; allowed?: string; slug?: string; account?: string | null; version?: string | null; schema?: string | null };
    const insert = (row: Row) => db.prepare(`INSERT INTO tool_approval_rules(id, toolkit, tool_slug, bot_id, thread_id, scope, allowed_class, account_id, tool_version, schema_sha256, after_proposal_seq, created_at)
      VALUES (?, 'gmail', ?, ?, ?, ?, ?, ?, ?, ?, 0, '2026-01-01T00:00:00.000Z')`).run(row.id, row.slug ?? 'GMAIL_FETCH_EMAILS', row.botId ?? null, row.threadId ?? null,
      row.scope ?? 'always', row.allowed ?? 'read', row.account === undefined ? 'ca_1' : row.account, row.version === undefined ? 'v1' : row.version, row.schema === undefined ? sha : row.schema);
    assert.throws(() => insert({ id: 'tr_write', allowed: 'write' }), /CHECK constraint/);
    assert.throws(() => insert({ id: 'tr_unpinned', version: null }), /CHECK constraint/);
    assert.throws(() => insert({ id: 'tr_short', schema: 'abc' }), /CHECK constraint/);
    assert.throws(() => insert({ id: 'tr_upper', schema: 'A'.repeat(64) }), /CHECK constraint/);
    assert.throws(() => insert({ id: 'tr_account', account: 'ca_absent' }), /starts active, new, pinned/);
    assert.throws(() => insert({ id: 'tr_always_bot', botId: 'nova' }), /CHECK constraint/);
    assert.throws(() => insert({ id: 'tr_thread_alone', scope: 'thread', threadId: 'nova' }), /CHECK constraint|its own thread/);
    assert.throws(() => insert({ id: 'tr_foreign_thread', scope: 'thread', botId: 'nova', threadId: 'pixel' }), /its own thread/);
    assert.throws(() => insert({ id: 'tr_legacy', scope: 'legacy', account: null, version: null, schema: null }), /starts active, new, pinned|CHECK constraint/);
    assert.throws(() => insert({ id: 'tr_meta', slug: 'COMPOSIO_SEARCH_TOOLS' }), /CHECK constraint/);
    insert({ id: 'tr_ok', scope: 'thread', botId: 'nova', threadId: 'nova' });
    insert({ id: 'tr_always' });
    assert.throws(() => insert({ id: 'tr_twin', scope: 'thread', botId: 'nova', threadId: 'nova' }), /starts active, new/);
    assert.throws(() => db.prepare(`UPDATE tool_approval_rules SET allowed_class = 'write' WHERE id = 'tr_ok'`).run(), /revoked, once|CHECK constraint/);
    assert.throws(() => db.prepare(`UPDATE tool_approval_rules SET tool_version = 'v2', revoked_at = 'x' WHERE id = 'tr_ok'`).run(), /revoked, once/);
    db.prepare(`UPDATE tool_approval_rules SET revoked_at = '2026-01-02T00:00:00.000Z' WHERE id = 'tr_ok'`).run();
    assert.throws(() => db.prepare(`UPDATE tool_approval_rules SET revoked_at = NULL WHERE id = 'tr_ok'`).run(), /revoked, once/);
    assert.throws(() => db.prepare(`DELETE FROM tool_approval_rules WHERE id = 'tr_ok'`).run(), /rules are kept/);
    assert.throws(() => db.prepare(`INSERT INTO tool_audit_log(id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, source_kind, created_at)
      VALUES ('ta_1', 'tp_absent', NULL, 'gmail', 'GMAIL_FETCH_EMAILS', 'read', 'blocked_policy', 'policy', NULL, 'x', 'human', 'now')`).run(), /real decision|FOREIGN KEY/);
    assert.throws(() => db.prepare(`INSERT INTO tool_audit_log(id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, created_at)
      VALUES ('ta_2', NULL, NULL, 'builtin:web', 'web_search', 'read', 'approved_rule', 'builtin-policy', NULL, 'x', 'now')`).run(), /origin of its request/, 'a new row states its origin');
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
  const pinned = { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS', accountId: ACCOUNT_A.id, toolVersion: FETCH_EMAILS.version ?? '', schemaSha256: schemaSha256(FETCH_EMAILS.inputSchema) } as const;
  for (let reopen = 0; reopen < 2; reopen += 1) {
    const store = openStore({ path, mascots, serviceTools: true });
    try {
      assert.deepEqual(store.tools.grantsFor('nova').map(g => g.toolSlug), ['GMAIL_FETCH_EMAILS']);
      if (reopen === 0) assert.equal(store.tools.createRule(pinned).ok, true);
      assert.deepEqual(store.tools.listRules().map(r => [r.toolSlug, r.scope, r.revokedAt]), [['GMAIL_FETCH_EMAILS', 'always', null]]);
    } finally {
      store.close();
    }
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 37);
    } finally {
      db.close();
    }
  }
});

/** Every field of `AuditEntry`, sorted: the page reads an entry of `/api/tools/audit` as this type, without a schema. */
const AUDIT_FIELDS = Object.keys({
  id: 1, proposalId: 1, executionId: 1, toolkit: 1, toolSlug: 1, actionClass: 1, decision: 1, actor: 1, ruleId: 1, reason: 1,
  sourceKind: 1, createdAt: 1,
} satisfies Record<keyof AuditEntry, 1>).sort();

/** Every field of `ApprovalRule`, sorted: the rules page reads `/api/tools/rules*` as this type and shows the pin. */
const RULE_FIELDS = Object.keys({
  id: 1, toolkit: 1, toolSlug: 1, allowedClass: 1, afterProposalSeq: 1, createdAt: 1, revokedAt: 1, scope: 1, botId: 1, threadId: 1,
  legacyScope: 1, accountId: 1, toolVersion: 1, schemaSha256: 1,
} satisfies Record<keyof ApprovalRule, 1>).sort();

/** Every field of `WhatIf`, sorted: the what-if panel reads `whatIf` as this type and shows its `reason`. */
const WHAT_IF_FIELDS = Object.keys({
  mode: 1, decision: 1, reason: 1, matchedRule: 1, pendingLiveChecks: 1,
} satisfies Record<keyof WhatIf, 1>).sort();

type Json = { ok: boolean; kind?: string; code?: string; message?: string; rule?: ApprovalRule; rules?: ApprovalRule[]; entries?: AuditEntry[] };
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

    const asked = await app.pinnedRule('GMAIL_FETCH_EMAILS');
    const [status, created] = await json(await app.post('/api/tools/rules', asked));
    assert.deepEqual([status, created.ok, created.kind], [200, true, 'rule'], created.message);
    const rule = created.rule;
    assert(rule);
    assert.deepEqual(Object.keys(rule).sort(), RULE_FIELDS, 'a rule has every field of ApprovalRule');
    assert.deepEqual([rule.scope, rule.botId, rule.allowedClass, rule.revokedAt], ['always', null, 'read', null]);
    assert.deepEqual([rule.toolkit, rule.toolSlug, rule.accountId, rule.toolVersion, rule.schemaSha256],
      [asked.toolkit, 'GMAIL_FETCH_EMAILS', asked.accountId, FETCH_EMAILS.version, schemaSha256(FETCH_EMAILS.inputSchema)],
      'the page shows this pin');
    assert(Number.isFinite(Date.parse(rule.createdAt)), `a date the page can read: ${rule.createdAt}`);
    assert.deepEqual((await json(await app.read('rules')))[1].rules, [rule], 'the PC reads the rule as it was created');
    const [, twice] = await json(await app.post('/api/tools/rules', await app.pinnedRule('GMAIL_FETCH_EMAILS')));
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
    // The page reads the entries without a schema (`src/api.ts`) and shows `createdAt` as a date (`src/governance/index.tsx`).
    assert.deepEqual(Object.keys(entry ?? {}).sort(), AUDIT_FIELDS, 'an audit entry has every field of AuditEntry');
    assert(Number.isFinite(Date.parse(entry?.createdAt ?? '')), `a date the page can read: ${entry?.createdAt}`);
    assert.deepEqual([entry?.decision, entry?.actor, entry?.actionClass, entry?.ruleId, entry?.executionId, entry?.proposalId],
      ['approved_rule', 'policy', 'read', rule.id, execution?.id, covered.id]);
    assert.deepEqual([(await app.approve(covered)).status, app.provider.sent.length], [409, 1], 'a PC click after the rule sends nothing more');
    // The account, the grant, the waiting proposal and the one the rule sent, with its execution, as the page reads them.
    assert.deepEqual((await app.toolsAsDesk()).proposals.map(p => p.id), [waiting.id, covered.id]);

    const [revokedStatus, revoked] = await json(await app.post('/api/tools/rules/revoke', { ruleId: rule.id }));
    assert.deepEqual([revokedStatus, revoked.ok, revoked.kind], [200, true, 'rule']);
    assert(revoked.rule, 'the PC reads the revoked rule');
    assert.deepEqual(revoked.rule, { ...rule, revokedAt: revoked.rule.revokedAt }, 'revoking changes only revokedAt');
    assert(Number.isFinite(Date.parse(revoked.rule.revokedAt ?? '')), `a date the page can read: ${revoked.rule.revokedAt}`);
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

    // INSERT OR REPLACE cannot rewrite an audit entry, bring back the revoked rule, or delete either through a taken rowid.
    assert.equal(db.prepare('PRAGMA recursive_triggers').get()?.recursive_triggers, 0);
    const snapshot = () => [db.prepare('SELECT rowid, * FROM tool_approval_rules').all(), db.prepare('SELECT rowid, * FROM tool_audit_log').all()];
    const before = snapshot();
    const audit = db.prepare('SELECT * FROM tool_audit_log').get();
    assert(audit);
    const columns = Object.keys(audit);
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO tool_audit_log(${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(...columns.map(c => (c === 'reason' ? 'réécrite' : audit[c]) as string | number | null)), /append-only/);
    const revokedRule = db.prepare('SELECT * FROM tool_approval_rules').get();
    assert(revokedRule);
    assert.notEqual(revokedRule.revoked_at, null);
    const ruleColumns = Object.keys(revokedRule);
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO tool_approval_rules(${ruleColumns.join(', ')}) VALUES (${ruleColumns.map(() => '?').join(', ')})`)
      .run(...ruleColumns.map(c => (c === 'revoked_at' ? null : revokedRule[c]) as string | number | null)), /rules are kept|starts active/);
    const taken = db.prepare('SELECT rowid, * FROM tool_audit_log').get();
    assert(taken);
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO tool_audit_log(rowid, id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, source_kind, created_at)
      VALUES (?, 'ta_usurper', ?, NULL, 'gmail', 'GMAIL_FETCH_EMAILS', 'read', 'blocked_policy', 'policy', NULL, 'réécrite', 'human', 'now')`).run(taken.rowid as number, taken.proposal_id as string), /append-only/);
    const takenRule = db.prepare('SELECT rowid, * FROM tool_approval_rules').get();
    assert(takenRule);
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO tool_approval_rules(rowid, id, toolkit, tool_slug, bot_id, scope, allowed_class, account_id, tool_version, schema_sha256, after_proposal_seq, created_at)
      VALUES (?, 'tr_usurper', 'gmail', 'GMAIL_LIST_LABELS', NULL, 'always', 'read', ?, ?, ?, ?, 'now')`)
      .run(takenRule.rowid as number, takenRule.account_id as string, takenRule.tool_version as string, takenRule.schema_sha256 as string, takenRule.after_proposal_seq as number), /starts active, new/);
    assert.deepEqual(snapshot(), before);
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
    await first.connect('pixel', ['GMAIL_FETCH_EMAILS']);
    const [status, refused] = await json(await first.post('/api/tools/rules', await first.pinnedRule('GMAIL_SEND_EMAIL')));
    assert.deepEqual([status, refused.code], [400, 'invalid_command']);
    assert.match(refused.message ?? '', /send/);
    const [threadStatus] = await json(await first.post('/api/tools/rules', await first.pinnedRule('GMAIL_SEND_EMAIL', 'nova')));
    assert.equal(threadStatus, 400, 'a thread rule cannot approve a write either: once stays the PC click');
    assert.equal((await first.post('/api/tools/rules', await first.pinnedRule('GMAIL_FETCH_EMAILS'))).status, 200);
    const write = await first.proposal('Envoie le bilan');
    firstWrite = write.id;
    await first.desk.idle();
    assert.deepEqual([find(await first.view(), write.id).state, provider.sent.length], ['open', 0]);
    assert.deepEqual((await json(await first.read('audit')))[1].entries, []);
  } finally {
    await first.stop();
  }
  const raw = new DatabaseSync(path);
  const smuggle = (id: string, after: string) => raw.prepare(`INSERT INTO tool_approval_rules(id, toolkit, tool_slug, bot_id, scope, allowed_class, account_id, tool_version, schema_sha256, after_proposal_seq, created_at)
    SELECT ?, 'gmail', 'GMAIL_SEND_EMAIL', NULL, 'always', 'read', account_id, version, schema_sha256, ${after}, '2000-01-01T00:00:00.000Z'
    FROM tool_grants WHERE tool_slug = 'GMAIL_SEND_EMAIL' AND revoked_at IS NULL`).run(id);
  assert.throws(() => smuggle('tr_backdated', '0'), /later proposals/, 'a rule cannot reach back to a waiting action');
  smuggle('tr_smuggled', `(SELECT seq FROM sqlite_sequence WHERE name = 'tool_proposal_order')`);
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

test('a rule that cannot re-read the provider blocks once and leaves the action to the PC; a thread rule covers only its bot', async () => {
  const app = await start();
  assert(app.provider);
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    await app.connect('pixel', ['GMAIL_FETCH_EMAILS']);
    const [, created] = await json(await app.post('/api/tools/rules', await app.pinnedRule('GMAIL_FETCH_EMAILS', 'nova')));
    assert.deepEqual([created.rule?.scope, created.rule?.botId, created.rule?.threadId], ['thread', 'nova', 'nova']);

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
    assert.equal(find(await app.view(), other?.id ?? '').state, 'open', 'a thread rule of nova does not cover pixel');

    const covered = await app.proposal('Cherche les contrats');
    await app.until(v => find(v, covered.id).execution?.report === 'done', 'nova’s read is approved by its rule');
    assert.equal(app.provider.sent.length, 1);

    const [alwaysStatus] = await json(await app.post('/api/tools/rules', await app.pinnedRule('GMAIL_FETCH_EMAILS')));
    assert.equal(alwaysStatus, 200);
    const bot = (await app.view()).bots.find(b => b.id === 'nova');
    assert(bot);
    const removed = await app.post('/api/commands', { type: 'bot.delete', requestId: rid(), botId: 'nova', confirmName: bot.name, expected: bot.deletion });
    assert.equal(removed.status, 200, await removed.clone().text());
    const rules = (await json(await app.read('rules')))[1].rules ?? [];
    assert.deepEqual(rules.map(r => [r.toolSlug, r.scope]), [['GMAIL_FETCH_EMAILS', 'always']], 'the bot’s rules leave with it; a rule for every bot stays');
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

test('the PC does not promise a read when the grant lacks the provider tags and no rule checked them', async () => {
  const app = await start();
  try {
    assert(app.provider);
    app.provider.tools = app.provider.tools.map(tool => tool.slug === FETCH_EMAILS.slug ? { ...tool, tags: ['delete'] } : tool);
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    const waiting = await app.proposal('Cherche les factures');
    await app.desk.idle();
    assert.equal(find(await app.view(), waiting.id).actionClass, 'unknown');
    assert.equal(app.provider.sent.length, 0);
  } finally {
    await app.stop();
  }
});

test('a rule judges the live description and tags: a read the provider now calls a delete waits for the PC and nothing is sent', async () => {
  const app = await start();
  const provider = app.provider;
  assert(provider);
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    const [, created] = await json(await app.post('/api/tools/rules', await app.pinnedRule('GMAIL_FETCH_EMAILS')));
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
    const view = await app.view();
    assert.deepEqual([described, tagged].map(entry => find(view, entry?.proposalId ?? '').actionClass), ['delete', 'delete'],
      'the PC shows the class the policy judged, not the one of the description stored with the grant');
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
    const [, created] = await json(await app.post('/api/tools/rules', await app.pinnedRule('GMAIL_FETCH_EMAILS')));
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

test('une règle personnelle de lecture ne peut pas cibler un salon', async () => {
  const app = await start();
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    const threadId = askFromRoom(app.store, 'nova');
    const rule = (id: string) => app.pinnedRule('GMAIL_FETCH_EMAILS', 'nova', id);
    assert.equal((await app.post('/api/tools/rules', await rule(threadId))).status, 404);
    assert.equal((await app.post('/api/tools/rules', await rule('nova'))).status, 200);
  } finally { await app.stop(); }
});

test('rule, what-if and audit routes are PC-only and refuse what is not a pinned read, a bad scope or a bad limit', async () => {
  const app = await start();
  try {
    const post = (body: unknown, headers: Record<string, string> = {}) => app.post('/api/tools/rules', body, headers);
    const read = { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS', accountId: 'ca_absent', toolVersion: '20260101_00', schemaSha256: 'a'.repeat(64) };
    const whatIf = { proposalId: 'tp_absent', fingerprint: 'b'.repeat(64), mode: 'as-is' };
    for (const route of ['rules', 'audit']) assert.equal((await fetch(`${app.base}/api/tools/${route}`)).status, 403, `${route} needs the session token`);
    assert.equal((await post(read, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await post(read, { 'x-mino-csrf': 'x'.repeat(64) })).status, 403);
    assert.equal((await app.post('/api/tools/rules/revoke', { ruleId: 'tr_1' }, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await app.post('/api/tools/rules/what-if', whatIf, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await app.post('/api/tools/rules/what-if', whatIf, { 'x-mino-csrf': 'x'.repeat(64) })).status, 403);
    const { accountId: _a, ...unpinned } = read;
    for (const body of [
      { ...read, scope: 'forever' }, { ...read, scope: 'conversation', botId: 'nova' }, { ...read, scope: 'thread', botId: 'nova' }, { ...read, scope: 'once' },
      { ...read, botId: 'nova' }, { ...read, allowedClass: 'write' }, unpinned, { ...read, schemaSha256: 'A'.repeat(64) }, { ...read, schemaSha256: 'abc' }, { ...read, toolVersion: '' },
      { ...read, toolSlug: 'GMAIL_SEND_EMAIL' }, { ...read, toolSlug: 'GITHUB_DELETE_REPO' }, { ...read, toolSlug: 'UNKNOWN_OP' }, { ...read, toolSlug: 'COMPOSIO_SEARCH_TOOLS' },
    ]) {
      const [status, reply] = await json(await post(body));
      assert.deepEqual([status, reply.ok], [400, false], JSON.stringify(body));
    }
    assert.equal((await post({ ...read, scope: 'thread', botId: 'absent', threadId: 'absent' })).status, 404);
    assert.equal((await post({ ...read, scope: 'thread', botId: 'nova', threadId: 'pixel' })).status, 404, 'a thread of another bot');
    assert.equal((await post(read)).status, 404, 'a pin no active grant names');
    assert.equal((await app.post('/api/tools/rules/revoke', { ruleId: 'tr_absent' })).status, 404);
    assert.equal((await app.post('/api/tools/rules/revoke', {})).status, 400);
    for (const body of [{}, { ...whatIf, mode: 'retroactive' }, { ...whatIf, fingerprint: 'x' }, { ...whatIf, draftRule: { ...read, scope: 'conversation' } }, { ...whatIf, extra: 1 }]) {
      assert.equal((await app.post('/api/tools/rules/what-if', body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await app.post('/api/tools/rules/what-if', whatIf)).status, 404);
    for (const limit of ['0', '501', 'abc']) assert.equal((await app.read(`audit?limit=${limit}`)).status, 400, limit);
    assert.deepEqual(await json(await app.read('rules')), [200, { ok: true, kind: 'rules', rules: [] }]);
    assert.deepEqual(await json(await app.read('audit?limit=5')), [200, { ok: true, kind: 'audit', entries: [] }]);
  } finally {
    await app.stop();
  }
});

test('a rule still covers the next proposal after a bot erasure frees the newest proposal', async () => {
  const app = await start();
  assert(app.provider);
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    await app.connect('pixel', ['GMAIL_FETCH_EMAILS']);
    await app.proposal('Cherche les factures');
    assert.equal((await app.post('/api/tools/rules', await app.pinnedRule('GMAIL_FETCH_EMAILS'))).status, 200);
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

test('a v21 database archives every rule as legacy, keeps each audit row and link, and no archived rule approves again', async () => {
  const first = await start();
  const path = first.path;
  try {
    await first.connect('nova', ['GMAIL_FETCH_EMAILS']);
    const [, active] = await json(await first.post('/api/tools/rules', await first.pinnedRule('GMAIL_FETCH_EMAILS', 'nova')));
    const covered = await first.proposal('Cherche les factures');
    await first.until(v => find(v, covered.id).execution?.report === 'done', 'the read is approved by the rule');
    const [, revoked] = await json(await first.post('/api/tools/rules', await first.pinnedRule('GMAIL_FETCH_EMAILS')));
    assert.equal((await first.post('/api/tools/rules/revoke', { ruleId: revoked.rule?.id })).status, 200);
    assert(active.rule && revoked.rule);
  } finally {
    await first.stop();
  }
  const raw = new DatabaseSync(path);
  raw.exec(`${UNDO_V22} PRAGMA user_version = 21;`);
  const plain = (rows: Record<string, unknown>[]) => rows.map(row => ({ ...row }));
  const rulesBefore = plain(raw.prepare('SELECT rowid, id, toolkit, tool_slug, bot_id, scope, after_proposal_seq, created_at, revoked_at FROM tool_approval_rules ORDER BY rowid').all());
  const auditBefore = plain(raw.prepare('SELECT rowid, * FROM tool_audit_log ORDER BY rowid').all());
  raw.close();
  assert.deepEqual(rulesBefore.map(r => [r.scope, r.bot_id, r.revoked_at === null]), [['conversation', 'nova', true], ['always', null, false]], 'a real v21 rule set: one active, one revoked');
  assert.equal(auditBefore.length, 1);

  const app = await start({ path });
  assert(app.provider);
  try {
    const rules = (await json(await app.read('rules')))[1].rules ?? [];
    assert.deepEqual(rules.map(r => [r.id, r.scope, r.legacyScope, r.botId, r.accountId, r.createdAt]),
      rulesBefore.map(r => [r.id, 'legacy', r.scope, r.bot_id, null, r.created_at]));
    assert(rules.every(r => r.revokedAt !== null), 'every archived rule is revoked');
    assert.equal(rules[1]?.revokedAt, rulesBefore[1]?.revoked_at, 'a revoked rule keeps its revocation time');
    const next = await app.proposal('Cherche les relevés');
    await app.desk.idle();
    assert.deepEqual([find(await app.view(), next.id).state, app.provider.sent.length], ['open', 0], 'an archived rule never approves a read');
  } finally {
    await app.stop();
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 37);
    assert.deepEqual(plain(db.prepare('SELECT rowid, id, toolkit, tool_slug, bot_id, legacy_scope AS scope, after_proposal_seq, created_at FROM tool_approval_rules ORDER BY rowid').all()),
      rulesBefore.map(({ revoked_at: _r, ...rule }) => rule), 'ids, rowids and timestamps are kept');
    const auditAfter = plain(db.prepare('SELECT rowid, * FROM tool_audit_log ORDER BY rowid').all());
    assert.deepEqual(auditAfter.map(({ source_kind: _s, ...row }) => row), auditBefore);
    assert.deepEqual(auditAfter.map(row => row.source_kind), [null], 'an old row keeps no invented origin');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(plain(db.prepare('PRAGMA integrity_check').all()), [{ integrity_check: 'ok' }]);
  } finally {
    db.close();
  }
});

test('a thread rule wins over an always rule; another thread of the same bot is covered only by the always rule', async () => {
  const app = await start();
  assert(app.provider);
  try {
    await app.connect('nova', ['GMAIL_FETCH_EMAILS']);
    const [, always] = await json(await app.post('/api/tools/rules', await app.pinnedRule('GMAIL_FETCH_EMAILS')));
    const [, thread] = await json(await app.post('/api/tools/rules', await app.pinnedRule('GMAIL_FETCH_EMAILS', 'nova')));
    assert.deepEqual([always.rule?.scope, thread.rule?.scope], ['always', 'thread']);
    const audit = async () => (await json(await app.read('audit')))[1].entries ?? [];

    const main = await app.proposal('Cherche les factures');
    assert.equal(main.threadId, 'nova');
    await app.until(v => find(v, main.id).execution?.report === 'done', 'the main-thread read is approved');
    assert.equal((await audit()).find(e => e.proposalId === main.id)?.ruleId, thread.rule?.id, 'the thread rule decides');

    const created = await app.post('/api/commands', { type: 'thread.create', requestId: rid(), botId: 'nova', title: 'Autre fil' });
    const threadId = ((await created.json()) as { result: { threadId: string } }).result.threadId;
    const before = (await app.view()).tools.proposals.length;
    assert.equal((await app.post('/api/commands', { type: 'message.send', requestId: rid(), botId: 'nova', threadId, text: 'Cherche les contrats', attachments: [] })).status, 200);
    const other = (await app.until(v => v.tools.proposals.length > before, 'a proposal in the other thread')).tools.proposals.at(-1);
    assert.equal(other?.threadId, threadId);
    await app.until(v => find(v, other?.id ?? '').execution?.report === 'done', 'the other thread is covered by the always rule');
    assert.equal((await audit()).find(e => e.proposalId === other?.id)?.ruleId, always.rule?.id);
    assert.equal(app.provider.sent.length, 2);
  } finally {
    await app.stop();
  }
});

test('a rule pinned to another version or schema covers nothing; the proposal waits for the PC', async () => {
  const provider = createFakeProvider();
  const first = await start({ provider });
  const path = first.path;
  let pinned: Awaited<ReturnType<typeof first.pinnedRule>>;
  try {
    await first.connect('nova', ['GMAIL_FETCH_EMAILS']);
    pinned = await first.pinnedRule('GMAIL_FETCH_EMAILS');
  } finally {
    await first.stop();
  }
  const raw = new DatabaseSync(path);
  try {
    raw.prepare(`INSERT INTO tool_approval_rules(id, toolkit, tool_slug, scope, allowed_class, account_id, tool_version, schema_sha256, after_proposal_seq, created_at)
      VALUES ('tr_other_version', 'gmail', 'GMAIL_FETCH_EMAILS', 'always', 'read', ?, '20250101_00', ?, 0, 'now')`).run(pinned.accountId, pinned.schemaSha256);
    raw.prepare(`INSERT INTO tool_approval_rules(id, toolkit, tool_slug, scope, allowed_class, account_id, tool_version, schema_sha256, after_proposal_seq, created_at)
      VALUES ('tr_other_schema', 'gmail', 'GMAIL_FETCH_EMAILS', 'always', 'read', ?, ?, ?, 0, 'now')`).run(pinned.accountId, pinned.toolVersion, 'c'.repeat(64));
  } finally {
    raw.close();
  }
  const app = await start({ path, provider });
  try {
    const waiting = await app.proposal('Cherche les factures');
    await app.desk.idle();
    assert.deepEqual([find(await app.view(), waiting.id).state, provider.sent.length, (await json(await app.read('audit')))[1].entries], ['open', 0, []],
      'no rule names this exact action: the policy does not even judge it');
  } finally {
    await app.stop();
  }
});

test('what-if answers with the dispatch evaluator, never retroactively, and writes nothing and calls no provider', async () => {
  const provider = createFakeProvider();
  const tables = ['tool_approval_rules', 'tool_audit_log', 'reservations', 'tool_executions', 'tool_proposals'];
  const dump = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return tables.map(table => db.prepare(`SELECT rowid, * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row })));
    } finally {
      db.close();
    }
  };
  type Ask = (body: Record<string, unknown>) => Promise<[number, WhatIf | undefined, Json]>;
  const asker = (app: Awaited<ReturnType<typeof start>>, proposal: { id: string; fingerprint: string }): Ask => async body => {
    const response = await app.post('/api/tools/rules/what-if', { proposalId: proposal.id, fingerprint: proposal.fingerprint, ...body });
    const reply = (await response.json()) as Json & { whatIf?: WhatIf };
    // The page reads `whatIf` only from a reply with `ok: true` and of kind `what-if` (`src/api.ts`), without a schema,
    // and shows its `reason` (`src/governance/what-if.tsx`).
    if (response.status === 200) {
      const whatIf = reply.whatIf;
      assert.deepEqual([reply.ok, reply.kind, Object.keys(whatIf ?? {}).sort()], [true, 'what-if', WHAT_IF_FIELDS]);
      assert.equal(whatIf?.mode, body.mode, 'the mode that was asked');
      assert(typeof whatIf?.reason === 'string' && whatIf.reason.trim() !== '', `a reason the page shows: ${whatIf?.reason}`);
      assert(Array.isArray(whatIf?.pendingLiveChecks));
      const matched = whatIf?.matchedRule;
      if (matched !== null) assert.deepEqual(Object.keys(matched ?? {}).sort(), RULE_FIELDS, 'a matched rule is a whole rule');
    }
    return [response.status, reply.whatIf, reply];
  };

  const first = await start({ provider });
  const path = first.path;
  let waiting: { id: string; fingerprint: string };
  try {
    await first.connect('nova', ['GMAIL_FETCH_EMAILS']);
    waiting = await first.proposal('Cherche les factures');
    await first.desk.idle();
  } finally {
    await first.stop();
  }
  const before = dump(path);

  const app = await start({ path, provider });
  try {
    const ask = asker(app, waiting);
    const draftThread = await app.pinnedRule('GMAIL_FETCH_EMAILS', 'nova');
    const draftAlways = await app.pinnedRule('GMAIL_FETCH_EMAILS');
    const rev = (await app.view()).rev;
    const reads = provider.reads;

    const [, asIs] = await ask({ mode: 'as-is' });
    assert.deepEqual([asIs?.decision, asIs?.matchedRule, asIs?.pendingLiveChecks], ['require_pc_approval', null, []]);
    const [, retro] = await ask({ mode: 'as-is', draftRule: draftThread });
    assert.deepEqual([retro?.decision, retro?.matchedRule], ['require_pc_approval', null], 'a draft never covers the proposal it was drafted from');
    const [, next] = await ask({ mode: 'next-equivalent', draftRule: draftThread });
    assert.deepEqual([next?.decision, next?.matchedRule?.scope, next?.matchedRule?.id], ['auto_approve', 'thread', 'draft']);
    assert.deepEqual(next?.pendingLiveChecks, ['account_active', 'tool_listed', 'version_and_schema', 'live_class']);
    const [, nothing] = await ask({ mode: 'next-equivalent' });
    assert.equal(nothing?.decision, 'require_pc_approval');
    const [otherPin, , otherReply] = await ask({ mode: 'next-equivalent', draftRule: { ...draftAlways, toolVersion: '20250101_00' } });
    assert.deepEqual([otherPin, otherReply.code], [404, 'not_found'], 'a draft the PC could not create is refused like the rule itself');
    const [mismatch, , mismatchReply] = await ask({ mode: 'as-is', fingerprint: 'd'.repeat(64) });
    assert.deepEqual([mismatch, mismatchReply.code], [409, 'approval_mismatch']);
    assert.equal((await app.view()).rev, rev, 'the store did not change');
    assert.equal(provider.reads, reads, 'the provider was never called');
  } finally {
    await app.stop();
  }
  assert.deepEqual(dump(path), before, 'no rule, audit row, reservation, execution or proposal was written');

  const real = await start({ path, provider });
  try {
    const ask = asker(real, waiting);
    const [, made] = await json(await real.post('/api/tools/rules', await real.pinnedRule('GMAIL_FETCH_EMAILS')));
    const [, stillWaiting] = await ask({ mode: 'as-is' });
    assert.deepEqual([stillWaiting?.decision, stillWaiting?.matchedRule], ['require_pc_approval', null], 'a real rule is not retroactive either');
    const [, threadWins] = await ask({ mode: 'next-equivalent', draftRule: await real.pinnedRule('GMAIL_FETCH_EMAILS', 'nova') });
    assert.deepEqual([threadWins?.decision, threadWins?.matchedRule?.id], ['auto_approve', 'draft'], 'the thread draft would win over the real always rule');
    const [, simulated] = await ask({ mode: 'next-equivalent' });
    assert.deepEqual([simulated?.decision, simulated?.matchedRule?.id], ['auto_approve', made.rule?.id]);

    const covered = await real.proposal('Cherche les relevés');
    await real.until(v => find(v, covered.id).execution?.report === 'done', 'the next equivalent read is approved, as simulated');
    assert.equal((await json(await real.read('audit')))[1].entries?.find(e => e.proposalId === covered.id)?.ruleId, made.rule?.id);
    const [closed, , closedReply] = await ask({ mode: 'as-is', proposalId: covered.id, fingerprint: covered.fingerprint });
    assert.deepEqual([closed, closedReply.code], [409, 'invalid_transition']);

    const oldGrant = (await real.view()).tools.grants.nova?.[0]?.id ?? '';
    assert.equal((await real.command({ type: 'tools.revoke', botId: 'nova', grantId: oldGrant })).status, 200);
    await real.connect('nova', ['GMAIL_FETCH_EMAILS']);
    const newGrant = (await real.view()).tools.grants.nova?.[0]?.id ?? '';
    assert.notEqual(newGrant, oldGrant, 'the same pin is granted again under a new id');
    const [, regranted] = await ask({ mode: 'next-equivalent', proposalId: covered.id, fingerprint: covered.fingerprint });
    assert.deepEqual([regranted?.decision, regranted?.matchedRule?.id], ['auto_approve', made.rule?.id], 'next-equivalent follows the active grant with the same pin');
    const again = await real.proposal('Cherche les avis');
    await real.until(v => find(v, again.id).execution?.report === 'done', 'the real next proposal uses the new grant and is approved, as simulated');
  } finally {
    await real.stop();
  }
});
