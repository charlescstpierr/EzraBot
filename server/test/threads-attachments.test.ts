import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, withApiCapabilities } from '../src/admission.js';
import { inspectAttachment } from '../src/attachments.js';
import { composeContext, type ContextSource, type FileSource } from '../src/context.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { ATTACHMENT_LIMITS, type CommandResult, type DispatchOutcome, type EngineStatus } from '../src/protocol.js';
import { openStore, type Claim, type Store, type StoreOptions } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { docx, jpeg, paragraph, pdf, png, webp, wordPart, zip } from './fixtures/documents.js';
import { UNDO_V20 } from './fixtures/undo-v20.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const mascots = loadMascots(join(root, 'assets/mascots.json'));
const tempDir = () => mkdtempSync(join(tmpdir(), 'mino-threads-'));
const open = (path: string, options: Partial<StoreOptions> = {}) => openStore({ path, mascots, ...options });
const MiB = 1024 * 1024;
const PNG = 'image/png';
const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function ok(outcome: DispatchOutcome): CommandResult {
  assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.code}: ${outcome.message}`);
  if (!outcome.ok) throw new Error('refused');
  return outcome.result;
}
function refused(outcome: DispatchOutcome, code: string, message: RegExp) {
  assert.equal(outcome.ok, false, 'the command should be refused');
  if (outcome.ok) return;
  assert.equal(outcome.code, code);
  assert.match(outcome.message, message);
}
const send = (store: Store, botId: string, text: string, extra: { threadId?: string; files?: string[] } = {}) => {
  const result = ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text, attachments: [], ...extra }));
  if (result.kind !== 'message') throw new Error('not a message');
  return result;
};
const createThread = (store: Store, botId: string, title?: string) => {
  const result = ok(store.dispatch({ type: 'thread.create', requestId: randomUUID(), botId, ...(title ? { title } : {}) }));
  if (result.kind !== 'thread') throw new Error('not a thread');
  return result.threadId;
};
const answered = (reply: string): EngineOutcome =>
  ({ kind: 'succeeded', reply: { reply, deliverable: null }, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: `t-${reply}`, turnId: `u-${reply}` });
const claim = (store: Store): Claim => {
  const next = store.claimNext('chat');
  assert.ok(next, 'a chat call should be claimable');
  return next;
};
const raw = <T>(path: string, read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(path);
  try {
    return read(db);
  } finally {
    db.close();
  }
};
const uploaded = (store: Store, name: string, mediaType: string, bytes: Buffer) => {
  const outcome = store.upload({ name, mediaType, bytes });
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.message);
  if (!outcome.ok) throw new Error('refused');
  return outcome.file;
};
const uploadRefused = (store: Store, mediaType: string, bytes: Buffer, message: RegExp) => {
  const outcome = store.upload({ name: 'piege', mediaType, bytes });
  assert.equal(outcome.ok, false, 'the upload should be refused');
  if (!outcome.ok) assert.match(outcome.message, message);
};

test('a v19 database migrates to v20: every message stays in the first conversation of its character, and new characters get one', () => {
  const path = join(tempDir(), 'mino.sqlite');
  const before = open(path);
  send(before, 'nova', 'question avant la migration');
  send(before, 'atlas', 'autre fil avant la migration');
  before.finishJob(claim(before), answered('réponse avant la migration'));
  const messages = before.view().messages.map(m => [m.id, m.threadBotId, m.text]);
  before.close();
  raw(path, db => db.exec(`${UNDO_V20} PRAGMA user_version = 19;`));
  assert.equal(raw(path, db => db.prepare(`SELECT COUNT(*) AS n FROM sqlite_schema WHERE name = 'threads'`).get()?.n), 0, 'the rewound file is a v19 schema');

  const store = open(path);
  try {
    assert.equal(raw(path, () => 0), 0);
    const view = store.view();
    assert.deepEqual(view.messages.map(m => [m.id, m.threadBotId, m.text]), messages, 'no message lost or moved');
    assert.equal(messages.length, 3);
    for (const message of view.messages) assert.equal(message.threadId, message.threadBotId, 'each message is in the first conversation of its thread bot');
    for (const bot of view.bots) {
      assert.deepEqual(bot.threads.map(t => [t.id, t.isDefault, t.title, t.archivedAt]), [[bot.id, true, 'Fil principal', null]]);
    }
    const created = ok(store.dispatch({ type: 'bot.create', requestId: randomUUID(), name: 'Iris', title: '', shape: view.bots[0]?.shape ?? '', color: '#123456' }));
    assert.equal(created.kind, 'bot');
    const iris = store.view().bots.find(bot => bot.name === 'Iris');
    assert.deepEqual(iris?.threads.map(t => [t.id === iris.id, t.isDefault]), [[true, true]], 'a new character starts with its first conversation');
  } finally {
    store.close();
  }
  assert.equal(raw(path, db => db.prepare('PRAGMA user_version').get()?.user_version), 39);
});

test('conversations are created, renamed and archived; the first one stays open and archived ones refuse new requests', () => {
  const store = open(join(tempDir(), 'mino.sqlite'));
  try {
    const second = createThread(store, 'nova', 'Voyage');
    const third = createThread(store, 'nova');
    ok(store.dispatch({ type: 'thread.rename', requestId: randomUUID(), threadId: third, title: 'Budget' }));
    ok(store.dispatch({ type: 'thread.rename', requestId: randomUUID(), threadId: 'nova', title: 'Général' }));
    const threads = () => store.view().bots.find(bot => bot.id === 'nova')?.threads ?? [];
    assert.deepEqual(threads().map(t => [t.id, t.title, t.isDefault]), [['nova', 'Général', true], [second, 'Voyage', false], [third, 'Budget', false]]);

    ok(store.dispatch({ type: 'thread.archive', requestId: randomUUID(), threadId: second, archived: true }));
    ok(store.dispatch({ type: 'thread.archive', requestId: randomUUID(), threadId: third, archived: true }));
    refused(store.dispatch({ type: 'thread.archive', requestId: randomUUID(), threadId: 'nova', archived: true }), 'invalid_transition', /au moins un fil actif/);
    assert.deepEqual(threads().filter(t => t.archivedAt === null).map(t => t.id), ['nova'], 'the last open conversation is the first one');
    refused(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'ici ?', attachments: [], threadId: second }), 'invalid_transition', /archivé/);

    ok(store.dispatch({ type: 'thread.archive', requestId: randomUUID(), threadId: second, archived: false }));
    send(store, 'nova', 'de retour', { threadId: second });
    refused(store.dispatch({ type: 'thread.archive', requestId: randomUUID(), threadId: second, archived: true }), 'busy', /attend ou est en cours/);
    refused(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'atlas', text: 'intrus', attachments: [], threadId: second }), 'invalid_command', /autre Bot/);
    refused(store.dispatch({ type: 'thread.rename', requestId: randomUUID(), threadId: 'th_inconnu', title: 'x' }), 'not_found', /n’existe pas/);
    assert.equal(send(store, 'nova', 'sans fil précisé').messageId.length > 0, true);
    const last = store.view().messages.at(-1);
    assert.equal(last?.threadId, 'nova', 'a request without threadId goes to the first conversation');
  } finally {
    store.close();
  }
});

test('two conversations of one character keep separate histories and answer at once; each conversation still answers in order', () => {
  const path = join(tempDir(), 'mino.sqlite');
  let later = { sameThread: '', otherThread: '' };
  const store = open(path, { chatCapacity: 3 });
  try {
    const second = createThread(store, 'nova', 'Second');
    send(store, 'nova', 'souvenir-du-fil-principal');
    store.finishJob(claim(store), answered('réponse-principale'));
    send(store, 'nova', 'souvenir-du-fil-second', { threadId: second });
    store.finishJob(claim(store), answered('réponse-seconde'));

    const a = send(store, 'nova', 'question A');
    const b = send(store, 'nova', 'question B', { threadId: second });
    const c = send(store, 'nova', 'question C');
    const first = claim(store);
    const other = claim(store);
    assert.deepEqual([first.workId, other.workId], [a.workId, b.workId], 'both conversations of Nova run at once');
    assert.equal(store.claimNext('chat'), null, 'C waits behind A in the same conversation');

    assert.match(first.turn.input, /souvenir-du-fil-principal/);
    assert.doesNotMatch(first.turn.input, /souvenir-du-fil-second|question B/);
    assert.match(other.turn.input, /souvenir-du-fil-second/);
    assert.doesNotMatch(other.turn.input, /souvenir-du-fil-principal|question A/);

    store.finishJob(first, answered('A répondu'));
    assert.equal(claim(store).workId, c.workId, 'C runs once A ended, while B still runs');
    const view = store.view();
    assert.deepEqual(view.works.filter(w => [a.workId, b.workId, c.workId].includes(w.id)).map(w => w.threadId), ['nova', second, 'nova']);
    later = { sameThread: send(store, 'nova', 'question D', { threadId: second }).workId, otherThread: send(store, 'nova', 'question E', { threadId: createThread(store, 'nova') }).workId };
  } finally {
    store.close();
  }
  raw(path, db => {
    const insert = db.prepare(`INSERT INTO attempts(id, work_id, n, state, requested_speed, context_sha256, memory_ids, started_at, lane) VALUES (?, ?, 1, 'running', 'standard', '', '[]', '', 'chat')`);
    assert.throws(() => insert.run('a-same-thread', later.sameThread), /one running chat call per conversation/, 'SQLite refuses a second call in a busy conversation');
    insert.run('a-third-thread', later.otherThread);
  });
});

test('a character elsewhere as a guest still waits: the v14 rule holds for its first conversations', () => {
  const store = open(join(tempDir(), 'mino.sqlite'), { chatCapacity: 3 });
  try {
    const second = createThread(store, 'nova');
    send(store, 'nova', 'Nova chez elle', { threadId: second });
    ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'atlas', text: '@Nova invitée', attachments: [], mentions: [{ botId: 'nova', start: 0, end: 5 }] }));
    const first = claim(store);
    assert.equal(first.botId, 'nova');
    assert.equal(store.claimNext('chat'), null, 'Nova as a guest in Atlas waits while Nova answers in her own conversation');
  } finally {
    store.close();
  }
});

test('deleting a character erases its conversations, its files and their bytes: no row, no file, no trace in the database file', () => {
  const dir = tempDir();
  const path = join(dir, 'mino.sqlite');
  const store = open(path);
  const marker = 'MARQUEUR-SECRET-PDF';
  try {
    const second = createThread(store, 'nova', 'Dossier');
    const report = uploaded(store, 'rapport.pdf', PDF, pdf([`BT /F1 12 Tf 72 720 Td (${marker}) Tj ET`]));
    const image = uploaded(store, 'photo.png', PNG, png());
    send(store, 'nova', 'voici le rapport', { threadId: second, files: [report.id, image.id] });
    store.finishJob(claim(store), answered('lu'));
    const nova = store.view().bots.find(bot => bot.id === 'nova');
    assert.ok(nova);
    assert.equal(nova.deletion.files, 2, 'the confirmation counts the files');
    const deleted = ok(store.dispatch({ type: 'bot.delete', requestId: randomUUID(), botId: 'nova', confirmName: nova.name, expected: nova.deletion }, { activeWorkIds: [] }));
    assert.deepEqual(deleted.kind === 'botDeleted' && deleted.erased, true);
    assert.equal(store.attachmentFile(report.id), null);
  } finally {
    store.close();
  }
  raw(path, db => {
    for (const [table, where] of [['threads', `bot_id = 'nova'`], ['uploads', '1'], ['messages', `bot_id = 'nova'`]] as const) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get()?.n, 0, `${table} keeps nothing of Nova`);
    }
  });
  assert.deepEqual(readdirSync(dir).filter(name => !/^mino\.sqlite(-wal|-shm)?$/.test(name)), [], 'no blob file next to the database');
  for (const file of [path, `${path}-wal`]) {
    if (existsSync(file)) assert.equal(readFileSync(file).includes(marker), false, `${file} keeps no byte of the erased file`);
  }
});

test('PNG, JPEG and WebP are accepted by their bytes; a spoofed type, a polyglot tail or an oversized image is refused', () => {
  const store = open(join(tempDir(), 'mino.sqlite'));
  try {
    for (const [type, bytes] of [[PNG, png()], ['image/jpeg', jpeg()], ['image/webp', webp()]] as const) {
      const file = uploaded(store, `image.${type.slice(6)}`, type, bytes);
      assert.equal(file.mediaType, type);
      assert.equal(file.byteLength, bytes.length);
      assert.match(file.sha256, /^[0-9a-f]{64}$/);
    }
    uploadRefused(store, PNG, Buffer.from('<html><script>alert(1)</script></html>'), /n’est pas accepté/);
    uploadRefused(store, 'image/jpeg', png(), /ne correspond pas au type annoncé/);
    uploadRefused(store, PNG, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), /n’est pas accepté/);
    uploadRefused(store, PNG, Buffer.concat([png(), Buffer.from('<script>alert(1)</script>')]), /données en trop/);
    uploadRefused(store, PNG, Buffer.from('MZ\x90\x00executable', 'latin1'), /n’est pas accepté/);
    uploadRefused(store, PNG, png({ padding: 4 * MiB }), /dépasse 4 Mio/);

    const big = [1, 2, 3].map(k => uploaded(store, `grande-${k}.png`, PNG, png({ padding: 3 * MiB, color: k })).id);
    refused(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'trois images', attachments: [], files: big }), 'limit_reached', /8 Mio/);
    send(store, 'nova', 'deux images', { files: big.slice(0, 2) });
    refused(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'encore', attachments: [], files: big.slice(0, 1) }), 'invalid_transition', /déjà à une autre demande/);
  } finally {
    store.close();
  }
});

test('an image reaches a provider API as an image and pins the context hash; a local CLI only gets its description', () => {
  const api = open(join(tempDir(), 'mino.sqlite'), { engines: { default: 'anthropic', configured: ['anthropic'], tools: [] }, policy: withApiCapabilities(DEFAULT_POLICY, ['anthropic']) });
  try {
    const image = uploaded(api, 'photo.png', PNG, png());
    send(api, 'nova', 'que vois-tu ?', { files: [image.id] });
    const call = claim(api);
    assert.equal(call.engine, 'anthropic');
    assert.deepEqual(call.turn.images?.map(i => [i.mediaType, i.sha256, Buffer.from(i.data, 'base64').equals(png())]), [[PNG, image.sha256, true]]);
    assert.match(call.turn.input, new RegExp(`photo\\.png \\(image/png, ${png().length} octets, sha256 ${image.sha256}\\)`));
    assert.match(call.turn.input, /Image transmise avec ce message/);
  } finally {
    api.close();
  }
  const local = open(join(tempDir(), 'mino.sqlite'));
  try {
    send(local, 'nova', 'que vois-tu ?', { files: [uploaded(local, 'photo.png', PNG, png()).id] });
    const call = claim(local);
    assert.equal(call.turn.images, undefined);
    assert.match(call.turn.input, /Image non transmise à ce moteur/);
  } finally {
    local.close();
  }

  const source = (file: FileSource): ContextSource => ({
    bot: { name: 'Nova', title: '', instructions: '', replyStyle: 'concise', contextSize: 'short' }, memories: [], exchanges: [],
    request: { text: 'que vois-tu ?', attachments: [], files: [file] },
  });
  const file = (color: number): FileSource => {
    const bytes = png({ color });
    const sha256 = inspectAttachment(bytes, PNG) && createHashHex(bytes);
    return { id: 'f', name: 'photo.png', mediaType: PNG, byteLength: bytes.length, sha256, text: '', pageCount: null, truncated: false, note: null, data: bytes.toString('base64') };
  };
  const one = composeContext(source(file(1)));
  const same = composeContext(source(file(1)));
  const other = composeContext(source(file(2)));
  assert.equal(one.sha256, same.sha256);
  assert.notEqual(one.sha256, other.sha256, 'other image bytes give another context hash');
  assert.deepEqual(one.plan.attachments, { count: 1, chars: 0 });
});

function createHashHex(bytes: Buffer): string {
  return new Bun().digest(bytes);
}
class Bun {
  digest(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
  }
}
import { createHash } from 'node:crypto';
import { pcSession, sessionFetch as fetch } from './fixtures/pc-session.js';

test('a PDF gives its text page by page, compressed or not; a scanned PDF gives a notice; a decompression bomb is refused', () => {
  const pages = [
    'BT /F1 12 Tf 72 720 Td (Bonjour page un) Tj 0 -16 Td (Deuxi\\350me ligne) Tj ET',
    'BT /F1 12 Tf 72 720 Td [(Page) -250 (deux)] TJ T* (caf\\351 \\(test\\)) Tj ET',
  ];
  const expected = '[Page 1]\nBonjour page un\nDeuxième ligne\n\n[Page 2]\nPage deux\ncafé (test)';
  for (const compress of [false, true]) {
    const found = inspectAttachment(pdf(pages, { compress }), PDF);
    assert.deepEqual([found.text, found.pageCount, found.truncated, found.note], [expected, 2, false, null], compress ? 'FlateDecode' : 'uncompressed');
  }

  const scanned = inspectAttachment(pdf(['q 612 0 0 792 0 0 cm /Im1 Do Q']), PDF);
  assert.deepEqual([scanned.text, scanned.pageCount, scanned.note], ['', 1, 'PDF sans texte extractible (numérisation ou encodage non pris en charge)']);

  const long = inspectAttachment(pdf([`BT ${Array.from({ length: 700 }, (_, k) => `(${String(k).padStart(4, '0')} ${'x'.repeat(95)}) Tj T*`).join(' ')} ET`, 'BT (jamais lu) Tj ET']), PDF);
  assert.equal(long.text.length, ATTACHMENT_LIMITS.extractedChars);
  assert.equal(long.truncated, true);
  assert.equal(long.pageCount, 2, 'the page count stays exact when the text is cut');

  const bomb = pdf([`BT (x) Tj ET${' '.repeat(ATTACHMENT_LIMITS.inflatedBytes + MiB)}`], { compress: true });
  assert.ok(bomb.length < 64 * 1024, 'a small file that inflates past the ceiling');
  assert.throws(() => inspectAttachment(bomb, PDF), /décompresse au-delà/);
  assert.throws(() => inspectAttachment(Buffer.from('%PDF-1.4\n%%EOF'), PDF), /aucune page lisible/);
});

test('a DOCX gives its paragraphs, tables, sections and headers with entities decoded; bombs, traversal, DTDs and encryption are refused', () => {
  const body = [
    paragraph('Bonjour &amp; bienvenue &lt;Mino&gt; &#233;t&#xE9;'),
    `<w:tbl><w:tr><w:tc>${paragraph('A1')}</w:tc><w:tc>${paragraph('B1')}</w:tc></w:tr></w:tbl>`,
    '<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>Fin section un</w:t></w:r></w:p>',
    paragraph('Section deux'),
    '<w:sectPr/>',
  ].join('');
  const found = inspectAttachment(docx(body, [wordPart('word/header1.xml', paragraph('En-tête du rapport'))]), DOCX);
  assert.equal(found.text, [
    '[Section 1]', '[¶1] Bonjour & bienvenue <Mino> été', '[¶2] A1 | B1', '[¶3] Fin section un', '',
    '[Section 2]', '[¶4] Section deux', '',
    '[En-tête 1]', '[¶5] En-tête du rapport',
  ].join('\n'));
  assert.deepEqual([found.pageCount, found.truncated, found.note], [null, false, null]);

  assert.throws(() => inspectAttachment(docx(paragraph(' '.repeat(5 * MiB))), DOCX), /dépasse 4 Mio/);
  assert.throws(() => inspectAttachment(docx(paragraph('a'.repeat(3 * MiB))), DOCX), /bombe de décompression/);
  assert.throws(() => inspectAttachment(docx(paragraph('x'), [{ name: '../../evil.sh', data: Buffer.from('rm -rf /') }]), DOCX), /chemin interdit/);
  const entity = zip([
    { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
    { name: 'word/document.xml', data: Buffer.from('<?xml version="1.0"?><!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]><w:document><w:body><w:p><w:r><w:t>&b;</w:t></w:r></w:p></w:body></w:document>') },
  ]);
  assert.throws(() => inspectAttachment(entity, DOCX), /DTD ou des entités/);
  assert.throws(() => inspectAttachment(docx(paragraph('x'), [{ name: 'word/secret.xml', data: Buffer.from('x'), flags: 1 }]), DOCX), /chiffré/);
  assert.throws(() => inspectAttachment(zip([{ name: 'readme.txt', data: Buffer.from('x') }]), DOCX), /n’est pas un document Word/);
  assert.throws(() => inspectAttachment(docx(paragraph('x')), 'application/pdf'), /ne correspond pas au type annoncé/);
});

test('HTTP: uploads need the page token; a download is an attachment with nosniff and a sandbox, and another site cannot read it', async () => {
  const READY: EngineStatus = { state: 'ready', account: 'chatgpt', models: [] };
  const engine: Engine = {
    status: () => READY, catalog: async () => READY, close: async () => {}, onUsage: () => () => {},
    run: () => new Promise<EngineOutcome>(() => {}),
  };
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  await new Promise<void>(r => probe.close(() => r()));
  const port = typeof address === 'object' && address ? address.port : 0;
  const store = open(join(tempDir(), 'mino.sqlite'));
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const csrfToken = 'c'.repeat(64);
  const server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine, port, root, csrfToken });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  const post = (body: Buffer, type: string, headers: Record<string, string> = {}) => fetch(`${base}/api/attachments`, {
    method: 'POST', body, headers: { origin: base, 'x-mino-csrf': csrfToken, 'content-type': type, 'x-mino-filename': encodeURIComponent('été.png'), ...headers },
  });
  try {
    assert.equal((await post(png(), PNG, { 'x-mino-csrf': 'faux' })).status, 403);
    assert.equal((await post(png(), PNG, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await post(Buffer.from('<html></html>'), 'text/html')).status, 415);
    const spoofed = await post(Buffer.from('<html><script>x</script></html>'), PNG);
    assert.deepEqual([spoofed.status, (await spoofed.json() as { code?: unknown }).code], [422, 'invalid_command']);
    const response = await post(png(), PNG);
    assert.equal(response.status, 200);
    const { file } = await response.json() as { file: { id: string; name: string } };
    assert.equal(file.name, 'été.png');

    const download = await fetch(`${base}/api/attachments/${file.id}/download`);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(download.headers.get('content-type'), PNG);
    assert.match(download.headers.get('content-disposition') ?? '', /^attachment; filename="_t_.png"; filename\*=UTF-8''%C3%A9t%C3%A9\.png$/);
    assert.match(download.headers.get('content-security-policy') ?? '', /sandbox/);
    assert.equal(download.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.ok(Buffer.from(await download.arrayBuffer()).equals(png()));
    assert.equal((await fetch(`${base}/api/attachments/${file.id}/download`, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await fetch(`${base}/api/attachments/f_inconnu/download`)).status, 404);
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    await worker.close();
    store.close();
  }
});

test('HTTP: removing a staged file frees its place at once; a sent file stays; a missing or expired one answers removed: false', async () => {
  const READY: EngineStatus = { state: 'ready', account: 'chatgpt', models: [] };
  const engine: Engine = {
    status: () => READY, catalog: async () => READY, close: async () => {}, onUsage: () => () => {},
    run: () => new Promise<EngineOutcome>(() => {}),
  };
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  await new Promise<void>(r => probe.close(() => r()));
  const port = typeof address === 'object' && address ? address.port : 0;
  let clock = Date.parse('2026-11-12T10:00:00.000Z');
  const store = open(join(tempDir(), 'mino.sqlite'), { now: () => new Date(clock).toISOString() });
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const csrfToken = 'c'.repeat(64);
  const server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine, port, root, csrfToken });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  const local = { origin: base, 'x-mino-csrf': csrfToken };
  const post = (color: number) => fetch(`${base}/api/attachments`, {
    method: 'POST', body: png({ color }), headers: { ...local, 'content-type': PNG, 'x-mino-filename': `image-${color}.png` },
  });
  const discard = (id: string, headers: Record<string, string> = local) => fetch(`${base}/api/attachments/${id}`, { method: 'DELETE', headers });
  try {
    const staged = Array.from({ length: ATTACHMENT_LIMITS.stagedFiles }, (_, k) => uploaded(store, `image-${k}.png`, PNG, png({ color: k })));
    const full = await post(99);
    assert.deepEqual([full.status, (await full.json() as { code?: unknown }).code], [413, 'limit_reached'], 'the quota of staged files is full');
    const first = staged[0]!.id;
    assert.equal((await discard(first, { 'x-mino-csrf': csrfToken })).status, 403, 'another origin cannot remove a file');
    assert.equal((await discard(first, { origin: base, 'x-mino-csrf': 'faux' })).status, 403, 'the page token is required');
    assert.equal((await discard('f.bad')).status, 405);
    assert.equal((await fetch(`${base}/api/attachments/${first}/download`)).status, 200, 'a refused removal keeps the file');

    const removed = await discard(first);
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { ok: true, removed: true });
    assert.equal((await fetch(`${base}/api/attachments/${first}/download`)).status, 404);
    assert.equal((await post(99)).status, 200, 'the freed place takes a new file at once');

    const again = await discard(first);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { ok: true, removed: false });
    assert.deepEqual(await (await discard('f_inconnu')).json(), { ok: true, removed: false });

    const sent = staged[1]!.id;
    send(store, 'nova', 'avec une image', { files: [sent] });
    const kept = await discard(sent);
    assert.equal(kept.status, 409);
    assert.equal((await kept.json() as { code: string }).code, 'invalid_transition');
    assert.equal((await fetch(`${base}/api/attachments/${sent}/download`)).status, 200, 'a sent file keeps its bytes');

    const late = staged[2]!.id;
    clock += ATTACHMENT_LIMITS.stagedHours * 3_600_000;
    assert.deepEqual(await (await discard(late)).json(), { ok: true, removed: false }, 'an expired file is already gone');
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    await worker.close();
    store.close();
  }
});
