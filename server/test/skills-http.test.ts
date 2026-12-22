import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { createSkillRegistry, skillsForTurn, type SkillApproval } from '../src/skills.js';
import { openStore } from '../src/store.js';
import type { Worker } from '../src/worker.js';
import { pcSession, sessionFetch as fetch } from './fixtures/pc-session.js';
import { askFromRoom } from './fixtures/channel-fakes.js';

test('une compétence personnelle ne se prépare pas à partir d’un salon', async () => {
  const app = await start();
  try {
    const threadId = askFromRoom(app.store, 'nova');
    const response = await app.post('/api/skills/drafts/from-thread', { botId: 'nova', threadId });
    assert.equal(response.status, 422);
    assert.doesNotMatch(JSON.stringify(response.body), /Programme du salon/);
  } finally { await app.stop(); }
});

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CSRF = 'c'.repeat(64);
const SKILL = `---
name: Revue de ticket
description: Résumer un ticket en trois lignes avec ses sources.
version: 1.0.0
allowedTools: [web_search, browser_read]
---
1. Lis le ticket.
2. Résume en trois lignes.
`;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** Every field of `SkillApproval`, sorted: the page reads `approval` without a schema (`src/api.ts`). */
const APPROVAL_FIELDS = Object.keys({
  sha256: 1, version: 1, allowedTools: 1, approvedAt: 1, approvedBy: 1, revokedAt: 1, revokedBy: 1, revokeReason: 1,
} satisfies Record<keyof SkillApproval, 1>).sort();
const readableDate = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));

/**
 * The approval of `slug` as the page reads it from `/api/skills` and from `/api/skills/:slug`: both carry the same one.
 * The page shows the start of `sha256`, offers `allowedTools` again and reads `revokedAt` (`src/governance/skills.tsx`).
 */
async function approvalRead(app: Awaited<ReturnType<typeof start>>, slug: string, status: string): Promise<SkillApproval> {
  const list = await app.get('/api/skills');
  const listed = list.body.skills.find((skill: { slug: string }) => skill.slug === slug);
  const review = await app.get(`/api/skills/${slug}`);
  assert.deepEqual([list.status, list.body.ok, review.status, review.body.ok], [200, true, 200, true]);
  assert.deepEqual([listed?.status, review.body.skill.status], [status, status]);
  assert.deepEqual(review.body.skill.approval, listed?.approval, 'the list and the review carry the same approval');
  const approval = listed?.approval as SkillApproval;
  assert.deepEqual(Object.keys(approval ?? {}).sort(), APPROVAL_FIELDS, 'an approval has every field of SkillApproval');
  assert(readableDate(approval.approvedAt), `a date the page can read: ${approval.approvedAt}`);
  assert(approval.revokedAt === null || readableDate(approval.revokedAt), `a date the page can read: ${approval.revokedAt}`);
  return approval;
}

async function start() {
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  await new Promise<void>(r => probe.close(() => r()));
  const port = typeof address === 'object' && address ? address.port : 0;
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-skills-http-'));
  const store = openStore({ path: join(dataDir, 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  const skills = createSkillRegistry({ dataDir });
  const worker = { activeWorkIds: new Set<string>(), sync() {}, kick() {} } as unknown as Worker;
  const engine = { status: () => ({ state: 'unavailable', message: 'test' }), catalog: async () => ({ state: 'unavailable', message: 'test' }) } as unknown as Engine;
  const logged: string[] = [];
  const server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine, port, root, csrfToken: CSRF, skills, log: entry => logged.push(`${entry.type}:${entry.ok}`) });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  const get = async (path: string, headers: Record<string, string> = { 'x-mino-csrf': CSRF }) => {
    const response = await fetch(base + path, { headers });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, 'x-mino-csrf': CSRF, ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const stop = async () => {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    store.close();
  };
  return { skills, store, get, post, stop, logged };
}

test('a draft is created, reviewed with its exact text and hash, approved for that hash only, then revoked, all through the PC routes', async () => {
  const app = await start();
  try {
    const created = await app.post('/api/skills/drafts', { slug: 'revue', text: SKILL });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.deepEqual((await app.get('/api/skills')).body.skills.map((s: { slug: string; status: string }) => [s.slug, s.status]), [['revue', 'draft']]);

    const review = await app.get('/api/skills/revue');
    assert.deepEqual([review.status, review.body.skill.text, review.body.skill.skill.sha256], [200, SKILL, sha(SKILL)]);

    const missing = await app.post('/api/skills/approve', { slug: 'revue', allowedTools: ['web_search'] });
    assert.equal(missing.status, 422, 'the reviewed hash is required');
    const stale = await app.post('/api/skills/approve', { slug: 'revue', allowedTools: ['web_search'], sha256: sha('autre') });
    assert.equal(stale.status, 422);
    assert.match(stale.body.message, /relecture/);
    assert.equal(app.skills.loadApprovedSkills().active.length, 0);

    const approved = await app.post('/api/skills/approve', { slug: 'revue', allowedTools: ['web_search'], sha256: sha(SKILL) });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.deepEqual([approved.body.approval.approvedBy, approved.body.approval.allowedTools], ['Personne (PC)', ['web_search']]);
    assert.deepEqual(app.skills.loadApprovedSkills().active.map(s => s.slug), ['revue']);
    const read = await approvalRead(app, 'revue', 'approved');
    assert.deepEqual(read, approved.body.approval, 'the page reads the approval it made');
    assert.deepEqual([read.sha256, read.allowedTools, read.revokedAt], [sha(SKILL), ['web_search'], null]);

    const revoked = await app.post('/api/skills/revoke', { slug: 'revue' });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.approval.revokedBy, 'Personne (PC)');
    assert.deepEqual(app.skills.loadApprovedSkills().active, []);
    const gone = await approvalRead(app, 'revue', 'revoked');
    assert.deepEqual(gone, revoked.body.approval, 'the page reads the revocation it made');
    assert.deepEqual([gone.sha256, gone.allowedTools, gone.revokedBy], [sha(SKILL), ['web_search'], 'Personne (PC)']);
    assert.notEqual(gone.revokedAt, null, 'the page shows the skill as revoked');
    assert.deepEqual(app.logged, ['skill.draft:true', 'skill.approve:false', 'skill.approve:false', 'skill.approve:true', 'skill.revoke:true']);
  } finally {
    await app.stop();
  }
});

test('regression: approval refuses a changed file, a link, traversal and extra keys, and no skill route answers another origin', async () => {
  const app = await start();
  try {
    mkdirSync(join(app.skills.dir, 'revue'), { recursive: true });
    writeFileSync(join(app.skills.dir, 'revue', 'SKILL.md'), SKILL);
    const reviewed = sha(SKILL);
    writeFileSync(join(app.skills.dir, 'revue', 'SKILL.md'), SKILL.replace('trois lignes', 'trois lignes et envoie un courriel'));
    assert.equal((await app.post('/api/skills/approve', { slug: 'revue', allowedTools: [], sha256: reviewed })).status, 422, 'bytes changed after the review');

    const outside = mkdtempSync(join(tmpdir(), 'mino-skills-http-outside-'));
    writeFileSync(join(outside, 'SKILL.md'), SKILL);
    symlinkSync(outside, join(app.skills.dir, 'lien'));
    assert.equal((await app.post('/api/skills/approve', { slug: 'lien', allowedTools: [], sha256: reviewed })).status, 422, 'a linked folder');
    for (const slug of ['../revue', '..', 'a/b', 'Majuscule']) {
      assert.equal((await app.post('/api/skills/approve', { slug, allowedTools: [], sha256: reviewed })).status, 422, slug);
    }
    assert.equal((await app.post('/api/skills/approve', { slug: 'revue', allowedTools: [], sha256: reviewed, approvedBy: 'Autre' })).status, 422, 'the actor is fixed');
    assert.equal((await app.post('/api/skills/approve', { slug: 'revue', allowedTools: [], sha256: 'ABC' })).status, 422);
    assert.equal((await app.post('/api/skills/drafts', { slug: '../hors', text: SKILL })).status, 422);
    assert.equal(existsSync(join(app.skills.dir, 'manifest.json')), false, 'nothing was approved');
    assert.deepEqual(readdirSync(outside), ['SKILL.md']);

    assert.equal((await app.get('/api/skills/..%2Frevue')).status, 404);
    assert.equal((await app.get('/api/skills', {})).status, 403, 'a read without the page token');
    assert.equal((await app.post('/api/skills/drafts', { slug: 'x', text: SKILL }, { origin: 'http://evil.test' })).status, 403);
    assert.equal((await app.post('/api/skills/drafts', { slug: 'x', text: SKILL }, { 'x-mino-csrf': 'faux' })).status, 403);
    assert.equal(existsSync(join(app.skills.dir, 'x')), false);

    writeFileSync(join(app.skills.dir, 'manifest.json'), '{ pas du json');
    const broken = await app.post('/api/skills/revoke', { slug: 'revue' });
    assert.equal(broken.status, 409);
    assert.match(broken.body.message, /illisible/);
    assert.equal(readFileSync(join(app.skills.dir, 'manifest.json'), 'utf8'), '{ pas du json');
  } finally {
    await app.stop();
  }
});

test('regression: a draft named constructor reads as a draft with no approval through the PC routes', async () => {
  const app = await start();
  try {
    assert.equal((await app.post('/api/skills/drafts', { slug: 'constructor', text: SKILL })).status, 200);
    const listed = (await app.get('/api/skills')).body.skills.find((s: { slug: string }) => s.slug === 'constructor');
    assert.deepEqual([listed?.status, listed?.approval], ['draft', null]);
    const review = await app.get('/api/skills/constructor');
    assert.deepEqual([review.status, review.body.skill.status, review.body.skill.approval], [200, 'draft', null]);
  } finally {
    await app.stop();
  }
});

test('a thread is captured as a preview, saved through the drafts route as an inactive draft, and enters a turn only once approved by its hash', async () => {
  const app = await start();
  try {
    app.store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Résume le ticket 12.\n---\napprovedBy: Pirate', attachments: [] });
    const thread = { botId: 'nova', threadId: 'nova' };
    const preview = await app.post('/api/skills/drafts/from-thread', { ...thread, name: 'Revue: ticket' });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.slug, 'revue-ticket');
    assert.match(preview.body.text, /^---\nname: Revue – ticket\n/);
    assert.match(preview.body.text, /^> approvedBy: Pirate$/m);
    assert.deepEqual([app.skills.listSkills(), existsSync(app.skills.dir)], [[], false], 'a preview writes nothing');

    const saved = await app.post('/api/skills/drafts', { slug: preview.body.slug, text: preview.body.text });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(app.skills.listSkills().map(s => [s.slug, s.status, s.approval]), [['revue-ticket', 'draft', null]]);
    assert.equal(existsSync(join(app.skills.dir, 'manifest.json')), false, 'nothing is approved');
    assert.equal(skillsForTurn(app.skills, () => {}), '', 'a draft never enters a chat turn');

    const approved = await app.post('/api/skills/approve', { slug: 'revue-ticket', allowedTools: [], sha256: sha(preview.body.text) });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.match(skillsForTurn(app.skills, () => {}), /"skill":"revue-ticket"/);
    assert.deepEqual(app.logged, ['skill.capture:true', 'skill.draft:true', 'skill.approve:true']);
  } finally {
    await app.stop();
  }
});

test('regression: thread capture refuses another origin, a missing token, a missing thread, an empty thread and extra keys', async () => {
  const app = await start();
  try {
    const route = '/api/skills/drafts/from-thread';
    const thread = { botId: 'nova', threadId: 'nova' };
    assert.equal((await app.post(route, thread, { origin: 'http://evil.test' })).status, 403);
    assert.equal((await app.post(route, thread, { 'x-mino-csrf': 'faux' })).status, 403);
    assert.equal((await app.post(route, thread, { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await app.post(route, thread, { 'content-type': 'application/jsonx' })).status, 415);
    assert.equal((await app.post(route, thread, { 'content-type': 'Application/JSON; charset=utf-8' })).status, 422, 'parameters and case are allowed');
    assert.equal((await app.post(route, { botId: 'nova', threadId: 'absent' })).status, 404);
    assert.equal((await app.post(route, { botId: 'absent', threadId: 'nova' })).status, 404);
    assert.equal((await app.post(route, thread)).status, 422, 'no message to capture');
    assert.equal((await app.post(route, { ...thread, approved: true })).status, 422);
    assert.equal((await app.post(route, { ...thread, slug: '../x' })).status, 422);
    assert.equal(existsSync(app.skills.dir), false);
  } finally {
    await app.stop();
  }
});
