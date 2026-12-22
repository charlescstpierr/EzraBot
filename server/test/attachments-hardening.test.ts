import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectAttachment } from '../src/attachments.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import { MobileSnapshotSchema } from '../src/mobile-protocol.js';
import { ATTACHMENT_LIMITS, type CommandResult, type DispatchOutcome } from '../src/protocol.js';
import { openStore, type Claim, type Store, type StoreOptions } from '../src/store.js';
import { docx, jpeg, paragraph, pdf, pdfFile, pdfStream, png, pngChunk, webp, zip } from './fixtures/documents.js';

/** Regressions found by the independent audit of PR #88. Each test failed on b1b873a8 before its fix. */

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const mascots = loadMascots(join(root, 'assets/mascots.json'));
const open = (path: string, options: Partial<StoreOptions> = {}) => openStore({ path, mascots, ...options });
const tempPath = () => join(mkdtempSync(join(tmpdir(), 'mino-hardening-')), 'mino.sqlite');
const MiB = 1024 * 1024;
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
const send = (store: Store, botId: string, text: string, extra: { threadId?: string; files?: string[]; mentions?: { botId: string; start: number; end: number }[] } = {}) => {
  const result = ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text, attachments: [], ...extra }));
  if (result.kind !== 'message') throw new Error('not a message');
  return result;
};
const createThread = (store: Store, botId: string) => {
  const result = ok(store.dispatch({ type: 'thread.create', requestId: randomUUID(), botId }));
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
const refusedImage = (type: string, bytes: Buffer, why: string) =>
  assert.throws(() => inspectAttachment(bytes, type), /incomplète/, why);

/** One page whose /Contents is `contents`, plus the numbered objects from 4 on. */
const onePage = (contents: string, extra: (Buffer | string | undefined)[] = [], options: { trailer?: string } = {}) => pdfFile([
  undefined, '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contents} >>`, ...extra,
], options);

test('PDF: raw streams count against the processing budget, reading stops at the text ceiling, and a /Length chain cannot overflow the stack', () => {
  const raw = pdfStream(`BT (x) Tj ET${' '.repeat(64 * 1024)}`);
  const repeated = onePage(`[${Array.from({ length: 200 }, () => '4 0 R').join(' ')}]`, [raw]);
  assert.ok(repeated.length < 100 * 1024, 'one small stream named 200 times');
  assert.throws(() => inspectAttachment(repeated, PDF), /plus de 4 Mio de flux/, 'raw bytes read again and again count like inflated ones');

  const full = pdfStream(`BT (${'a'.repeat(ATTACHMENT_LIMITS.extractedChars + 1000)}) Tj ET`);
  const bomb = pdfStream(`BT (x) Tj ET${' '.repeat(ATTACHMENT_LIMITS.inflatedBytes + MiB)}`, { compress: true });
  const capped = inspectAttachment(onePage('[4 0 R 5 0 R]', [full, bomb]), PDF);
  assert.equal(capped.truncated, true);
  assert.equal(capped.text.length, ATTACHMENT_LIMITS.extractedChars);
  assert.match(capped.text, /^\[Page 1\]\naaaa/, 'the stream after the ceiling is never decompressed');

  const links = 20_000;
  const chain = Array.from({ length: links }, (_, k) => k === links - 1 ? '0' : pdfStream('', { length: `${k + 6} 0 R` }));
  const deep = inspectAttachment(onePage('4 0 R', [pdfStream('BT (au bout de la chaine) Tj ET', { length: '5 0 R' }), ...chain]), PDF);
  assert.equal(deep.text, '[Page 1]\nau bout de la chaine');

  const cycle = inspectAttachment(onePage('4 0 R', [pdfStream('BT (cycle) Tj ET', { length: '5 0 R' }), pdfStream('', { length: '4 0 R' })]), PDF);
  assert.equal(cycle.text, '[Page 1]\ncycle');
});

test('DOCX: a part full of tags that never close is read in linear time, and reading stops at the text ceiling', () => {
  const tags = '<w:t '.repeat(80_000);
  const file = zip([
    { name: '[Content_Types].xml', data: Buffer.from('<Types/>'), store: true },
    { name: 'word/document.xml', data: Buffer.from(`<w:document><w:body><w:p><w:r><w:t>avant</w:t></w:r></w:p>${tags}`), store: true },
  ]);
  const started = process.threadCpuUsage();
  const found = inspectAttachment(file, DOCX);
  const { user, system } = process.threadCpuUsage(started);
  const spent = (user + system) / 1000;
  assert.ok(spent < 50, `parsed with ${spent.toFixed(1)} ms of thread CPU time`);
  assert.equal(found.text, '[Section 1]\n[¶1] avant');

  const many = Array.from({ length: 2000 }, (_, k) => `<w:p><w:r><w:t>${String(k).padStart(4, '0')} ${'x'.repeat(95)}</w:t></w:r></w:p>`).join('');
  const long = inspectAttachment(docx(many), DOCX);
  assert.equal(long.text.length, ATTACHMENT_LIMITS.extractedChars);
  assert.equal(long.truncated, true);
});

test('PDF: /Encrypt counts only in the trailer, never in the visible text', () => {
  const body = inspectAttachment(pdf(['BT (Voir /Encrypt 5 0 R et /Encrypt << >> dans la norme) Tj ET']), PDF);
  assert.deepEqual([body.text, body.note], ['[Page 1]\nVoir /Encrypt 5 0 R et /Encrypt << >> dans la norme', null]);

  for (const xrefStream of [false, true]) {
    const locked = inspectAttachment(pdf(['BT (secret) Tj ET'], { trailer: '/Encrypt 9 0 R', xrefStream }), PDF);
    assert.deepEqual([locked.text, locked.note], ['', 'PDF chiffré : son texte n’est pas extrait.'], xrefStream ? 'cross-reference stream' : 'trailer');
    const open = inspectAttachment(pdf(['BT (lisible) Tj ET'], { xrefStream }), PDF);
    assert.equal(open.text, '[Page 1]\nlisible');
  }
});

test('images: PNG, JPEG and WebP must be whole and structurally valid, not only start and end with the right bytes', () => {
  assert.equal(inspectAttachment(jpeg(), 'image/jpeg').mediaType, 'image/jpeg', 'a real 1×1 JPEG');
  assert.equal(inspectAttachment(png(), 'image/png').mediaType, 'image/png');
  assert.equal(inspectAttachment(webp(), 'image/webp').mediaType, 'image/webp');

  const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0', 'latin1'), Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9])]);
  refusedImage('image/jpeg', fakeJpeg, 'a JPEG header and an end marker, no frame, no scan');
  refusedImage('image/jpeg', Buffer.concat([jpeg().subarray(0, 200), Buffer.from([0xff, 0xd9])]), 'a JPEG cut in a segment');
  const flat = Buffer.from(jpeg());
  const sof = flat.indexOf(Buffer.from([0xff, 0xc0]));
  flat.writeUInt16BE(0, sof + 7);
  refusedImage('image/jpeg', flat, 'a JPEG frame of width 0');
  refusedImage('image/jpeg', jpeg().subarray(0, jpeg().indexOf(Buffer.from([0xff, 0xda]))), 'a JPEG without scan');

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = (width: number) => {
    const data = Buffer.alloc(13);
    data.writeUInt32BE(width, 0);
    data.writeUInt32BE(1, 4);
    data[8] = 8;
    data[9] = 2;
    return pngChunk('IHDR', data);
  };
  refusedImage('image/png', Buffer.concat([signature, ihdr(1), pngChunk('IEND', Buffer.alloc(0))]), 'a PNG without IDAT');
  const idat = png().subarray(8 + 25, png().length - 12);
  refusedImage('image/png', Buffer.concat([signature, ihdr(0), idat, pngChunk('IEND', Buffer.alloc(0))]), 'a PNG of width 0');
  const badCrc = Buffer.from(png());
  badCrc[badCrc.length - 13] = (badCrc[badCrc.length - 13] ?? 0) ^ 0xff;
  refusedImage('image/png', badCrc, 'a PNG chunk with a wrong CRC');

  const longChunk = Buffer.from(webp());
  longChunk.writeUInt32LE(100, 16);
  refusedImage('image/webp', longChunk, 'a WebP chunk longer than the file');
  const noSignature = Buffer.from(webp());
  noSignature[20] = 0;
  refusedImage('image/webp', noSignature, 'a VP8L chunk without its signature byte');
  const trailing = Buffer.concat([webp().subarray(0, 12), Buffer.from('JUNK', 'latin1'), webp().subarray(16)]);
  refusedImage('image/webp', trailing, 'a WebP whose first chunk is not image data');
});

test('work.retry refuses a work whose conversation is archived', () => {
  const store = open(tempPath());
  try {
    const second = createThread(store, 'nova');
    const sent = send(store, 'nova', 'question', { threadId: second });
    ok(store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId: sent.workId }));
    ok(store.dispatch({ type: 'thread.archive', requestId: randomUUID(), threadId: second, archived: true }));
    refused(store.dispatch({ type: 'work.retry', requestId: randomUUID(), workId: sent.workId }), 'invalid_transition', /archivé/);
    assert.equal(store.claimNext('chat'), null, 'nothing runs in the archived conversation');
    ok(store.dispatch({ type: 'thread.archive', requestId: randomUUID(), threadId: second, archived: false }));
    ok(store.dispatch({ type: 'work.retry', requestId: randomUUID(), workId: sent.workId }));
  } finally {
    store.close();
  }
});

test('a guest character runs one call at a time across the conversations of another character; a host runs several in its own', () => {
  const path = tempPath();
  let waiting = '';
  const guest = open(path, { chatCapacity: 2 });
  try {
    const second = createThread(guest, 'atlas');
    const mention = [{ botId: 'nova', start: 0, end: 5 }];
    send(guest, 'atlas', '@Nova un', { mentions: mention });
    waiting = send(guest, 'atlas', '@Nova deux', { threadId: second, mentions: mention }).workId;
    assert.equal(claim(guest).botId, 'nova');
    assert.equal(guest.claimNext('chat'), null, 'Nova waits: she is already a guest in a conversation of Atlas');
  } finally {
    guest.close();
  }
  const db = new DatabaseSync(path);
  try {
    assert.throws(() => db.prepare(`INSERT INTO attempts(id, work_id, n, state, requested_speed, context_sha256, memory_ids, started_at, lane) VALUES ('a-guest-twice', ?, 1, 'running', 'standard', '', '[]', '', 'chat')`).run(waiting),
      /one running chat call/, 'SQLite refuses a second guest call of Nova');
  } finally {
    db.close();
  }

  const host = open(tempPath(), { chatCapacity: 2 });
  try {
    const second = createThread(host, 'atlas');
    send(host, 'atlas', 'un');
    send(host, 'atlas', 'deux', { threadId: second });
    assert.deepEqual([claim(host).botId, claim(host).botId], ['atlas', 'atlas'], 'Atlas answers in two of its own conversations at once');
  } finally {
    host.close();
  }
});

test('an upload not attached within 24 hours can neither be downloaded nor attached, even before the cleanup runs', () => {
  let clock = Date.parse('2026-12-01T08:00:00.000Z');
  const store = open(tempPath(), { now: () => new Date(clock).toISOString() });
  try {
    const kept = store.upload({ name: 'gardé.png', mediaType: 'image/png', bytes: png({ color: 1 }) });
    const stale = store.upload({ name: 'oublié.png', mediaType: 'image/png', bytes: png({ color: 2 }) });
    assert.ok(kept.ok && stale.ok);
    send(store, 'nova', 'avec image', { files: [kept.file.id] });
    clock += 23 * 3_600_000;
    assert.ok(store.attachmentFile(stale.file.id), 'still there after 23 hours');
    clock += 2 * 3_600_000;
    assert.equal(store.attachmentFile(stale.file.id), null, 'expired after 25 hours');
    refused(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'trop tard', attachments: [], files: [stale.file.id] }), 'not_found', /expiré|n’existe plus/);
    assert.ok(store.attachmentFile(kept.file.id), 'an attached file stays');
  } finally {
    store.close();
  }
});

test('the phone snapshot keeps the conversation of each message, work and task', () => {
  const store = open(tempPath());
  try {
    const second = createThread(store, 'nova');
    const image = store.upload({ name: 'photo.png', mediaType: 'image/png', bytes: png() });
    assert.ok(image.ok);
    send(store, 'nova', 'dans le fil principal');
    const other = send(store, 'nova', 'dans le second fil', { threadId: second, files: [image.file.id] });
    store.finishJob(claim(store), answered('principal'));
    store.finishJob(claim(store), answered('second'));
    const snapshot = MobileSnapshotSchema.parse({ ...store.view(), engine: { state: 'starting' }, schemaVersion: 1 });
    const threadOf = (text: string) => snapshot.messages.find(m => m.text === text)?.threadId;
    assert.deepEqual([threadOf('dans le fil principal'), threadOf('principal'), threadOf('dans le second fil'), threadOf('second')], ['nova', 'nova', second, second]);
    assert.equal(snapshot.works.find(w => w.id === other.workId)?.threadId, second);
    assert.deepEqual(snapshot.bots.find(b => b.id === 'nova')?.threads?.map(t => [t.id, t.isDefault]), [['nova', true], [second, false]]);
    assert.deepEqual(snapshot.messages.find(m => m.text === 'dans le second fil')?.files?.map(f => f.id), [image.file.id]);
  } finally {
    store.close();
  }
});

/* Boundary cases found by the second audit on 1a4e3e8f. Each test failed there before its fix. */

const CEILING = ATTACHMENT_LIMITS.extractedChars;
const bigBomb = () => pdfStream(`BT (x) Tj ET${' '.repeat(ATTACHMENT_LIMITS.inflatedBytes + MiB)}`, { compress: true });

test('PDF: the page marker counts against the ceiling, and nothing is read once the text reaches it', () => {
  const exact = 'a'.repeat(CEILING - '[Page 1]\n'.length);

  const sameStream = inspectAttachment(onePage('[4 0 R 5 0 R]', [pdfStream(`BT (${exact}) Tj ET`), bigBomb()]), PDF);
  assert.equal(sameStream.text, `[Page 1]\n${exact}`, 'the second stream of the page is never decompressed');
  assert.equal(sameStream.text.length, CEILING);
  assert.equal(sameStream.truncated, true, 'a stream left unread is truncated text');

  const twoPages = pdfFile([
    undefined, '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>', '<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>',
    pdfStream(`BT (${exact}) Tj ET`), bigBomb(),
  ]);
  const nextPage = inspectAttachment(twoPages, PDF);
  assert.equal(nextPage.text.length, CEILING);
  assert.equal(nextPage.truncated, true, 'a page left unread is truncated text');

  const alone = inspectAttachment(onePage('4 0 R', [pdfStream(`BT (${exact}) Tj ET`)]), PDF);
  assert.equal(alone.text.length, CEILING);
  assert.equal(alone.truncated, false, 'text that ends exactly at the ceiling is whole');

  const over = inspectAttachment(onePage('4 0 R', [pdfStream(`BT (${exact}) Tj ET BT (b) Tj ET`)]), PDF);
  assert.equal(over.text.length, CEILING);
  assert.equal(over.truncated, true, 'text after the ceiling in the same stream is truncated text');
});

test('PDF: a long run of blank text does not use the ceiling and hide the text after it', () => {
  const blank = ' '.repeat(CEILING + 10);
  const sameStream = inspectAttachment(onePage('4 0 R', [pdfStream(`BT (${blank}) Tj ET BT (visible) Tj ET`)]), PDF);
  assert.deepEqual([sameStream.text, sameStream.truncated, sameStream.note], ['[Page 1]\nvisible', false, null]);

  const nextStream = inspectAttachment(onePage('[4 0 R 5 0 R]', [pdfStream(`BT (${blank}) Tj ET`), pdfStream('BT (suite) Tj ET')]), PDF);
  assert.deepEqual([nextStream.text, nextStream.truncated], ['[Page 1]\nsuite', false]);
});

test('DOCX: a blank paragraph does not use the ceiling, and a paragraph or table row at the ceiling is kept and truncated', () => {
  // Stored, not deflated: such repetitive parts compress beyond the 100:1 ratio the reader accepts.
  const docx = (body: string) => zip([
    { name: '[Content_Types].xml', data: Buffer.from('<Types/>'), store: true },
    { name: 'word/document.xml', data: Buffer.from(`<w:document><w:body>${body}</w:body></w:document>`), store: true },
  ]);
  const blank = `<w:p><w:r><w:t xml:space="preserve">${' \t\n'.repeat(CEILING / 3 + 10)}</w:t></w:r></w:p>`;
  const spaces = inspectAttachment(docx(`${blank}${paragraph('lisible')}`), DOCX);
  assert.deepEqual([spaces.text, spaces.truncated, spaces.note], ['[Section 1]\n[¶1] lisible', false, null]);

  const cell = (text: string) => `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
  const oneCell = inspectAttachment(docx(`<w:tbl><w:tr>${cell('x'.repeat(CEILING))}${cell('fin')}</w:tr></w:tbl>`), DOCX);
  assert.equal(oneCell.truncated, true);
  assert.equal(oneCell.text.length, CEILING);
  assert.match(oneCell.text, /^\[Section 1\]\n\[¶1\] xxxx/);
  assert.equal(oneCell.note, null);

  const half = 'y'.repeat(CEILING / 2);
  const cells = inspectAttachment(docx(`<w:tbl><w:tr>${cell(half)}${cell(half)}${cell('fin')}</w:tr></w:tbl>`), DOCX);
  assert.equal(cells.truncated, true);
  assert.equal(cells.text.length, CEILING);
  assert.match(cells.text, /^\[Section 1\]\n\[¶1\] y+ \| y+$/);

  const nested = inspectAttachment(docx(`<w:tbl><w:tr><w:tc><w:tbl><w:tr>${cell('z'.repeat(CEILING))}</w:tr></w:tbl></w:tc></w:tr></w:tbl>`), DOCX);
  assert.equal(nested.truncated, true);
  assert.match(nested.text, /^\[Section 1\]\n\[¶1\] zzzz/);
});

test('PDF: without a trailer chain, a `trailer << /Encrypt >>` written elsewhere in the file does not lock it', () => {
  const words = 'trailer << /Encrypt 9 0 R >>';
  const base = onePage('4 0 R').toString('latin1');
  const appended = Buffer.concat([Buffer.from('4 0 obj\n', 'latin1'), pdfStream(`BT (${words}) Tj ET`), Buffer.from('\nendobj\n', 'latin1')]);
  const body = base.slice(0, base.lastIndexOf('startxref'));
  for (const [why, tail] of [['no startxref', ''], ['a startxref that leads nowhere', 'startxref\n0\n%%EOF\n']] as const) {
    const found = inspectAttachment(Buffer.concat([Buffer.from(body, 'latin1'), appended, Buffer.from(tail, 'latin1')]), PDF);
    assert.deepEqual([found.text, found.note], [`[Page 1]\n${words}`, null], why);
  }
});

test('images: a JPEG frame needs 1 to 4 components that fill its segment, and a VP8X WebP needs a real bitstream', () => {
  const base = jpeg();
  const sof = base.indexOf(Buffer.from([0xff, 0xc0]));
  const frame = (length: number, header: number[], components: number[]) =>
    Buffer.concat([base.subarray(0, sof + 2), Buffer.from([length >> 8, length & 0xff, ...header, ...components]), base.subarray(sof + 2 + 11)]);
  const header = [...base.subarray(sof + 4, sof + 9)];
  assert.equal(inspectAttachment(frame(11, [...header, 1], [1, 0x11, 0]), 'image/jpeg').mediaType, 'image/jpeg', 'the fixture rebuilt as is');
  refusedImage('image/jpeg', frame(8, [...header, 0], []), 'a JPEG frame with 0 components');
  refusedImage('image/jpeg', frame(14, [...header, 1], [1, 0x11, 0, 2, 0x11, 0]), 'a JPEG frame longer than its components');
  refusedImage('image/jpeg', frame(23, [...header, 5], [1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 4, 0x11, 0, 5, 0x11, 0]), 'a JPEG frame with 5 components');

  const chunk = (kind: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.write(kind, 0, 'latin1');
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const riff = (chunks: Buffer[]) => {
    const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
    const head = Buffer.alloc(8);
    head.write('RIFF', 0, 'latin1');
    head.writeUInt32LE(body.length, 4);
    return Buffer.concat([head, body]);
  };
  const vp8x = chunk('VP8X', Buffer.alloc(10));
  const lossless = webp().subarray(20);
  assert.equal(inspectAttachment(riff([vp8x, chunk('VP8L', lossless)]), 'image/webp').mediaType, 'image/webp', 'VP8X then a real VP8L');
  refusedImage('image/webp', riff([vp8x, chunk('VP8L', Buffer.alloc(0))]), 'VP8X then an empty VP8L');
  refusedImage('image/webp', riff([vp8x, chunk('VP8L', Buffer.from([0, 0, 0, 0, 0]))]), 'VP8X then a VP8L without its signature byte');
  refusedImage('image/webp', riff([vp8x, chunk('VP8 ', Buffer.alloc(4))]), 'VP8X then a VP8 frame too short for its header');
});

test('an upload expires at exactly 24 hours for download, message.send, message.say and the cleanup', () => {
  let clock = Date.parse('2026-12-01T08:00:00.000Z');
  const store = open(tempPath(), { now: () => new Date(clock).toISOString() });
  try {
    const upload = (color: number) => {
      const done = store.upload({ name: `f${color}.png`, mediaType: 'image/png', bytes: png({ color }) });
      assert.ok(done.ok);
      return done.file.id;
    };
    const a = upload(1);
    const b = upload(2);
    clock += 24 * 3_600_000 - 1;
    assert.ok(store.attachmentFile(a), 'still there 1 ms before 24 hours');
    clock += 1;
    assert.equal(store.attachmentFile(a), null, 'expired at exactly 24 hours');
    refused(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'trop tard', attachments: [], files: [a] }), 'not_found', /expiré/);
    refused(store.dispatch({ type: 'message.say', requestId: randomUUID(), botId: 'nova', text: 'trop tard', attachments: [], files: [b] }), 'not_found', /expiré/);
    upload(3);
    refused(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'effacé', attachments: [], files: [a] }), 'not_found', /n’existe plus/);
  } finally {
    store.close();
  }
});

test('PDF: a carriage return or form feed in a string separates words, it is not removed', () => {
  for (const sep of ['\\r', '\\f', '\r', '\f']) {
    const read = inspectAttachment(onePage('4 0 R', [pdfStream(`BT (avant${sep}final) Tj ET`)]), PDF);
    assert.equal(read.text, '[Page 1]\navant final', JSON.stringify(sep));
  }
});
