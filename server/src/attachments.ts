import { crc32, inflateRawSync, inflateSync } from 'node:zlib';
import { ATTACHMENT_LIMITS, IMAGE_MEDIA_TYPES, type RichMediaType } from './protocol.js';

/**
 * Reads an uploaded file and decides what it is from its bytes alone. The declared type must name what the bytes are.
 * Nothing here runs an external program: PDF and DOCX text comes from a bounded parser over Node's own zlib.
 */

export class AttachmentRefusal extends Error {}

export type Inspected = {
  mediaType: RichMediaType;
  /** Extracted text with its provenance markers, '' for an image or a document without readable text. */
  text: string;
  pageCount: number | null;
  truncated: boolean;
  /** Why no text came out, when that is known. */
  note: string | null;
};

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const NO_PDF_TEXT = 'PDF sans texte extractible (numérisation ou encodage non pris en charge)';
const MiB = 1024 * 1024;

function refuse(message: string): never {
  throw new AttachmentRefusal(message);
}

export function inspectAttachment(bytes: Buffer, declared: string): Inspected {
  if (!bytes.length) refuse('Ce fichier est vide.');
  const detected = detect(bytes);
  if (!detected) refuse('Ce type de fichier n’est pas accepté. Formats acceptés : PNG, JPEG, WebP, PDF et DOCX.');
  if (detected !== declared) refuse(`Le contenu de ce fichier ne correspond pas au type annoncé (${declared}). Rien n’a été enregistré.`);
  if (IMAGE_MEDIA_TYPES.some(type => type === detected)) {
    if (bytes.length > ATTACHMENT_LIMITS.imageBytes) refuse(`Une image dépasse ${ATTACHMENT_LIMITS.imageBytes / MiB} Mio.`);
    checkImage(bytes, detected);
    return { mediaType: detected, text: '', pageCount: null, truncated: false, note: null };
  }
  if (bytes.length > ATTACHMENT_LIMITS.documentBytes) refuse(`Un document dépasse ${ATTACHMENT_LIMITS.documentBytes / MiB} Mio.`);
  return detected === 'application/pdf' ? extractPdf(bytes) : extractDocx(bytes);
}

function detect(bytes: Buffer): RichMediaType | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) return DOCX;
  return null;
}

/** The whole file must be the image: data appended after its end marker, the usual polyglot trick, is refused. */
function checkImage(bytes: Buffer, type: RichMediaType): void {
  const broken = () => refuse('Cette image est incomplète ou contient des données en trop. Rien n’a été enregistré.');
  if (type === 'image/png') {
    if (bytes.length < 8 + 25 + 12 || bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') broken();
    let at = 8;
    for (;;) {
      if (at + 12 > bytes.length) broken();
      const length = bytes.readUInt32BE(at);
      const kind = bytes.toString('latin1', at + 4, at + 8);
      const end = at + 12 + length;
      if (end > bytes.length) broken();
      if (kind === 'IEND') {
        if (end !== bytes.length) broken();
        return;
      }
      at = end;
    }
  }
  if (type === 'image/jpeg') {
    if (bytes.length < 4 || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) broken();
    return;
  }
  const declaredSize = bytes.readUInt32LE(4);
  const chunk = bytes.toString('latin1', 12, 16);
  if (declaredSize + 8 !== bytes.length || !['VP8 ', 'VP8L', 'VP8X'].includes(chunk)) broken();
}

/** Text with provenance, cut at the character ceiling. */
class Collector {
  readonly parts: string[] = [];
  length = 0;
  truncated = false;
  push(text: string): void {
    if (this.truncated) return;
    const room = ATTACHMENT_LIMITS.extractedChars - this.length;
    if (text.length > room) {
      this.parts.push(text.slice(0, room));
      this.length += room;
      this.truncated = true;
      return;
    }
    this.parts.push(text);
    this.length += text.length;
  }
  get text(): string {
    return this.parts.join('');
  }
}

type PdfName = { name: string };
type PdfRef = { ref: number };
type PdfString = { bytes: Buffer };
type PdfOp = { op: string };
type PdfValue = number | boolean | null | PdfName | PdfRef | PdfString | PdfOp | PdfValue[] | PdfDict;
type PdfDict = Map<string, PdfValue>;

const isDict = (value: PdfValue | undefined): value is PdfDict => value instanceof Map;
const nameOf = (value: PdfValue | undefined): string | null => value !== null && typeof value === 'object' && 'name' in value ? value.name : null;
const isWhite = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
const isDelimiter = (c: number) => c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;

/** A tokenizer for PDF objects and content streams. Every loop moves forward, so any input ends. */
class PdfLexer {
  i: number;
  constructor(readonly s: Buffer, start = 0) {
    this.i = start;
  }
  skip(): void {
    const { s } = this;
    while (this.i < s.length) {
      const c = s[this.i] ?? 0;
      if (isWhite(c)) this.i += 1;
      else if (c === 0x25) while (this.i < s.length && s[this.i] !== 0x0a && s[this.i] !== 0x0d) this.i += 1;
      else return;
    }
  }
  /** The next value, an operator, or undefined at the end. `depth` bounds nesting. */
  value(depth = 0): PdfValue | undefined {
    if (depth > 64) refuse('Ce PDF est trop imbriqué pour être lu.');
    this.skip();
    const { s } = this;
    if (this.i >= s.length) return undefined;
    const c = s[this.i] ?? 0;
    if (c === 0x3c && s[this.i + 1] === 0x3c) {
      this.i += 2;
      const dict: PdfDict = new Map();
      for (;;) {
        this.skip();
        if (this.i >= s.length) return dict;
        if (s[this.i] === 0x3e && s[this.i + 1] === 0x3e) {
          this.i += 2;
          return dict;
        }
        const key = this.value(depth + 1);
        const name = nameOf(key);
        if (name === null) {
          if (key === undefined) return dict;
          continue;
        }
        const value = this.value(depth + 1);
        if (value === undefined) return dict;
        dict.set(name, value);
      }
    }
    if (c === 0x3c) {
      const end = s.indexOf(0x3e, this.i + 1);
      const close = end < 0 ? s.length : end;
      const hex = s.toString('latin1', this.i + 1, close).replace(/[^0-9a-fA-F]/g, '');
      this.i = close + 1;
      return { bytes: Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex') };
    }
    if (c === 0x28) return { bytes: this.literal() };
    if (c === 0x5b) {
      this.i += 1;
      const items: PdfValue[] = [];
      for (;;) {
        this.skip();
        if (this.i >= s.length) return items;
        if (s[this.i] === 0x5d) {
          this.i += 1;
          return items;
        }
        const item = this.value(depth + 1);
        if (item === undefined) return items;
        items.push(item);
      }
    }
    if (c === 0x2f) {
      const start = ++this.i;
      while (this.i < s.length && !isWhite(s[this.i] ?? 0) && !isDelimiter(s[this.i] ?? 0)) this.i += 1;
      return { name: s.toString('latin1', start, this.i).replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))) };
    }
    if (c === 0x5d || c === 0x29 || c === 0x3e || c === 0x7b || c === 0x7d) {
      this.i += 1;
      return { op: String.fromCharCode(c) };
    }
    const start = this.i;
    while (this.i < s.length && !isWhite(s[this.i] ?? 0) && !isDelimiter(s[this.i] ?? 0)) this.i += 1;
    const word = s.toString('latin1', start, this.i);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      const number = Number(word);
      if (/^\d+$/.test(word)) {
        const mark = this.i;
        const ref = /^\s+(\d+)\s+R(?![^\s/<>[\]()%])/.exec(s.toString('latin1', mark, Math.min(s.length, mark + 24)));
        if (ref) {
          this.i = mark + ref[0].length;
          return { ref: number };
        }
      }
      return number;
    }
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    return { op: word };
  }
  private literal(): Buffer {
    const { s } = this;
    const out: number[] = [];
    let depth = 0;
    this.i += 1;
    while (this.i < s.length) {
      const c = s[this.i++] ?? 0;
      if (c === 0x5c) {
        const n = s[this.i++] ?? 0;
        const escaped: Record<number, number> = { 0x6e: 0x0a, 0x72: 0x0d, 0x74: 0x09, 0x62: 0x08, 0x66: 0x0c };
        if (escaped[n] !== undefined) out.push(escaped[n]);
        else if (n >= 0x30 && n <= 0x37) {
          let code = n - 0x30;
          for (let k = 0; k < 2 && (s[this.i] ?? 0) >= 0x30 && (s[this.i] ?? 0) <= 0x37; k += 1) code = code * 8 + (s[this.i++] ?? 0) - 0x30;
          out.push(code & 0xff);
        } else if (n === 0x0d) {
          if (s[this.i] === 0x0a) this.i += 1;
        } else if (n !== 0x0a) out.push(n);
      } else if (c === 0x28) {
        depth += 1;
        out.push(c);
      } else if (c === 0x29) {
        if (depth === 0) break;
        depth -= 1;
        out.push(c);
      } else out.push(c);
    }
    return Buffer.from(out);
  }
}

/** Windows-1252 bytes 0x80–0x9F, the usual simple-font encoding. Others map as Latin-1. */
const WIN_ANSI: Record<number, string> = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ',
  0x8e: 'Ž', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—', 0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›',
  0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ',
};

function decodePdfString(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = bytes.subarray(2, 2 + ((bytes.length - 2) & ~1));
    return Buffer.from(body).swap16().toString('utf16le');
  }
  let text = '';
  for (const byte of bytes) text += WIN_ANSI[byte] ?? String.fromCharCode(byte);
  return text;
}

type Budget = { inflated: number };

function inflateBounded(data: Buffer, budget: Budget): Buffer | null {
  const room = ATTACHMENT_LIMITS.inflatedBytes - budget.inflated;
  if (room <= 0) refuse(`Ce PDF se décompresse au-delà de ${ATTACHMENT_LIMITS.inflatedBytes / MiB} Mio. Il est refusé.`);
  let out: Buffer;
  try {
    out = inflateSync(data, { maxOutputLength: room });
  } catch (error) {
    if (error instanceof RangeError || (error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE')) {
      refuse(`Ce PDF se décompresse au-delà de ${ATTACHMENT_LIMITS.inflatedBytes / MiB} Mio. Il est refusé.`);
    }
    return null;
  }
  budget.inflated += out.length;
  return out;
}

type PdfObject = { value: PdfValue | undefined; stream: Buffer | null };

function extractPdf(bytes: Buffer): Inspected {
  const source = bytes.toString('latin1');
  const offsets = new Map<number, number>();
  for (const match of source.matchAll(/(?<![0-9])(\d{1,7})\s+(\d{1,5})\s+obj\b/g)) offsets.set(Number(match[1]), (match.index ?? 0) + match[0].length);
  if (offsets.size > ATTACHMENT_LIMITS.pdfObjects) refuse('Ce PDF contient trop d’objets pour être lu.');
  const budget: Budget = { inflated: 0 };
  const cache = new Map<number, PdfObject>();
  let unpacked = false;
  const packedText = new Map<number, Buffer>();

  const direct = (at: number): PdfObject => {
    const lexer = new PdfLexer(bytes, at);
    const value = lexer.value();
    lexer.skip();
    if (!isDict(value) || source.slice(lexer.i, lexer.i + 6) !== 'stream') return { value, stream: null };
    let start = lexer.i + 6;
    if (bytes[start] === 0x0d) start += 1;
    if (bytes[start] === 0x0a) start += 1;
    const declared = resolve(value.get('Length'));
    const length = typeof declared === 'number' ? declared : -1;
    let end = length >= 0 && start + length <= bytes.length && /^\s*endstream/.test(source.slice(start + length, start + length + 20)) ? start + length : source.indexOf('endstream', start);
    if (end < 0) end = bytes.length;
    else if (length < 0 || end !== start + length) while (end > start && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) end -= 1;
    return { value, stream: bytes.subarray(start, end) };
  };

  function object(n: number, depth = 0): PdfObject {
    const cached = cache.get(n);
    if (cached) return cached;
    if (depth > 8) return { value: undefined, stream: null };
    cache.set(n, { value: undefined, stream: null });
    const at = offsets.get(n);
    let found: PdfObject;
    if (at !== undefined) found = direct(at);
    else {
      if (!unpacked) {
        unpacked = true;
        unpackObjectStreams();
      }
      const text = packedText.get(n);
      found = text ? { value: new PdfLexer(text).value(), stream: null } : { value: undefined, stream: null };
    }
    cache.set(n, found);
    return found;
  }

  /** Objects stored inside /ObjStm streams, read only when a lookup misses. */
  function unpackObjectStreams(): void {
    for (const [n] of offsets) {
      const holder = object(n);
      if (!isDict(holder.value) || nameOf(holder.value.get('Type')) !== 'ObjStm' || !holder.stream) continue;
      const data = decodeStream(holder.value, holder.stream);
      if (!data) continue;
      const count = holder.value.get('N');
      const first = holder.value.get('First');
      if (typeof count !== 'number' || typeof first !== 'number' || count > ATTACHMENT_LIMITS.pdfObjects) continue;
      const header = new PdfLexer(data.subarray(0, first));
      const pairs: [number, number][] = [];
      for (let k = 0; k < count; k += 1) {
        const id = header.value();
        const offset = header.value();
        if (typeof id !== 'number' || typeof offset !== 'number') break;
        pairs.push([id, offset]);
      }
      pairs.forEach(([id, offset], k) => {
        if (offsets.has(id) || packedText.has(id)) return;
        const next = pairs[k + 1]?.[1];
        packedText.set(id, data.subarray(first + offset, next === undefined ? data.length : first + next));
      });
    }
  }

  const resolve = (value: PdfValue | undefined): PdfValue | undefined =>
    value !== null && typeof value === 'object' && 'ref' in value ? object(value.ref).value : value;

  function decodeStream(dict: PdfDict, data: Buffer): Buffer | null {
    const filter = resolve(dict.get('Filter'));
    const filters = (Array.isArray(filter) ? filter : filter === undefined ? [] : [filter]).map(f => nameOf(f));
    if (!filters.length) return data;
    if (filters.length === 1 && (filters[0] === 'FlateDecode' || filters[0] === 'Fl')) return inflateBounded(data, budget);
    return null;
  }

  if (/\/Encrypt\s*\d+\s+\d+\s+R|\/Encrypt\s*<</.test(source)) {
    return { mediaType: 'application/pdf', text: '', pageCount: null, truncated: false, note: 'PDF chiffré : son texte n’est pas extrait.' };
  }

  const pages: PdfDict[] = [];
  const seen = new Set<PdfDict>();
  const walk = (node: PdfValue | undefined, depth: number): void => {
    const dict = resolve(node);
    if (!isDict(dict) || seen.has(dict) || depth > 64) return;
    seen.add(dict);
    const kids = resolve(dict.get('Kids'));
    if (nameOf(dict.get('Type')) === 'Pages' || Array.isArray(kids)) {
      if (Array.isArray(kids)) for (const kid of kids) walk(kid, depth + 1);
      return;
    }
    if (pages.length >= ATTACHMENT_LIMITS.pdfPages) refuse(`Ce PDF dépasse ${ATTACHMENT_LIMITS.pdfPages} pages.`);
    pages.push(dict);
  };
  const roots = [...source.matchAll(/\/Root\s+(\d+)\s+\d+\s+R/g)];
  const root = roots.length ? object(Number(roots[roots.length - 1]?.[1])).value : undefined;
  if (isDict(root)) walk(root.get('Pages'), 0);
  if (!pages.length) refuse('Ce PDF n’a aucune page lisible. Rien n’a été enregistré.');

  const out = new Collector();
  for (const [index, page] of pages.entries()) {
    if (out.truncated) break;
    const contents = resolve(page.get('Contents'));
    const refs = Array.isArray(contents) ? contents : contents === undefined ? [] : [page.get('Contents')];
    const streams: Buffer[] = [];
    for (const ref of refs) {
      if (ref === null || typeof ref !== 'object' || !('ref' in ref)) continue;
      const found = object(ref.ref);
      if (!isDict(found.value) || !found.stream) continue;
      const data = decodeStream(found.value, found.stream);
      if (data) streams.push(data);
    }
    const text = pageText(Buffer.concat(streams.flatMap(stream => [stream, Buffer.from('\n')])));
    if (text) out.push(`${out.length ? '\n\n' : ''}[Page ${index + 1}]\n${text}`);
  }
  const text = out.text;
  return { mediaType: 'application/pdf', text, pageCount: pages.length, truncated: out.truncated, note: text ? null : NO_PDF_TEXT };
}

/** Text shown by BT…ET blocks, one line per text line move. */
function pageText(content: Buffer): string {
  const lexer = new PdfLexer(content);
  const operands: PdfValue[] = [];
  let inText = false;
  let line = '';
  const lines: string[] = [];
  const breakLine = () => {
    if (line.trim()) lines.push(line.replace(/\s+/g, ' ').trim());
    line = '';
  };
  const show = (value: PdfValue | undefined) => {
    if (value !== null && typeof value === 'object' && 'bytes' in value) line += decodePdfString(value.bytes);
  };
  for (;;) {
    const token = lexer.value();
    if (token === undefined) break;
    if (token === null || typeof token !== 'object' || !('op' in token)) {
      if (operands.length < 64) operands.push(token);
      continue;
    }
    const op = token.op;
    if (op === 'BI') {
      const data = content.indexOf('ID', lexer.i);
      const end = data < 0 ? -1 : content.indexOf('EI', data + 2);
      lexer.i = end < 0 ? content.length : end + 2;
    } else if (op === 'BT') {
      inText = true;
    } else if (op === 'ET') {
      inText = false;
      breakLine();
    } else if (inText) {
      if (op === 'Tj') show(operands[operands.length - 1]);
      else if (op === 'TJ') {
        const items = operands[operands.length - 1];
        if (Array.isArray(items)) for (const item of items) {
          if (typeof item === 'number') { if (item < -200) line += ' '; } else show(item);
        }
      } else if (op === "'") {
        breakLine();
        show(operands[operands.length - 1]);
      } else if (op === '"') {
        breakLine();
        show(operands[operands.length - 1]);
      } else if (op === 'T*') breakLine();
      else if (op === 'Td' || op === 'TD') {
        const ty = operands[operands.length - 1];
        if (typeof ty === 'number' && ty !== 0) breakLine();
        else line += ' ';
      } else if (op === 'Tm') breakLine();
    }
    operands.length = 0;
  }
  breakLine();
  return lines.join('\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
}

type ZipEntry = { name: string; method: number; compressed: number; size: number; crc: number; offset: number };

function zipEntries(bytes: Buffer): Map<string, ZipEntry> {
  const broken = () => refuse('Ce fichier DOCX est endommagé ou n’est pas une archive Word lisible.');
  const floor = Math.max(0, bytes.length - 22 - 0xffff);
  let eocd = -1;
  for (let at = bytes.length - 22; at >= floor; at -= 1) {
    if (bytes.readUInt32LE(at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) broken();
  const count = bytes.readUInt16LE(eocd + 10);
  const dirSize = bytes.readUInt32LE(eocd + 12);
  const dirOffset = bytes.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) refuse('Les archives ZIP64 ne sont pas acceptées.');
  if (count > ATTACHMENT_LIMITS.zipEntries) refuse(`Ce DOCX contient plus de ${ATTACHMENT_LIMITS.zipEntries} éléments.`);
  if (dirOffset + dirSize > eocd) broken();
  const entries = new Map<string, ZipEntry>();
  let at = dirOffset;
  for (let k = 0; k < count; k += 1) {
    if (at + 46 > eocd || bytes.readUInt32LE(at) !== 0x02014b50) broken();
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16);
    const compressed = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const offset = bytes.readUInt32LE(at + 42);
    const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (flags & 0x1) refuse('Ce DOCX contient un élément chiffré. Il est refusé.');
    if (name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').includes('..')) {
      refuse('Ce DOCX contient un chemin interdit. Il est refusé.');
    }
    if (method !== 0 && method !== 8) refuse('Ce DOCX utilise une compression non prise en charge.');
    if (size > ATTACHMENT_LIMITS.zipEntryBytes || compressed > ATTACHMENT_LIMITS.zipEntryBytes) {
      refuse(`Un élément de ce DOCX dépasse ${ATTACHMENT_LIMITS.zipEntryBytes / MiB} Mio une fois décompressé. Il est refusé.`);
    }
    if (size > 1024 && size > compressed * ATTACHMENT_LIMITS.zipRatio) refuse('Un élément de ce DOCX est anormalement compressé (bombe de décompression). Il est refusé.');
    if (entries.has(name)) refuse('Ce DOCX contient deux éléments du même nom. Il est refusé.');
    entries.set(name, { name, method, compressed, size, crc, offset });
  }
  return entries;
}

function readEntry(bytes: Buffer, entry: ZipEntry): Buffer {
  const broken = () => refuse('Ce fichier DOCX est endommagé ou n’est pas une archive Word lisible.');
  const at = entry.offset;
  if (at + 30 > bytes.length || bytes.readUInt32LE(at) !== 0x04034b50) broken();
  const start = at + 30 + bytes.readUInt16LE(at + 26) + bytes.readUInt16LE(at + 28);
  if (start + entry.compressed > bytes.length) broken();
  const raw = bytes.subarray(start, start + entry.compressed);
  let data: Buffer;
  if (entry.method === 0) data = raw;
  else {
    try {
      data = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) });
    } catch {
      return refuse('Un élément de ce DOCX ne se décompresse pas à la taille annoncée. Il est refusé.');
    }
  }
  if (data.length !== entry.size || crc32(data) !== entry.crc) broken();
  return data;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: '\'' };
const decodeEntities = (text: string) => text.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]+);/g, (whole, body: string) => {
  if (body.startsWith('#')) {
    const code = body[1] === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  }
  return ENTITIES[body] ?? whole;
});

/**
 * Paragraphs of one WordprocessingML part. No DTD is ever read: a part that declares one is refused.
 * Table rows become one line, cells separated by « | ».
 */
function wordParagraphs(xml: string): { sections: string[][] } {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) refuse('Ce DOCX déclare une DTD ou des entités XML. Il est refusé.');
  const sections: string[][] = [[]];
  let paragraph = '';
  const cells: string[] = [];
  let cell: string[] = [];
  let tableDepth = 0;
  let inParagraph = false;
  let sectionEnds = false;
  const emit = (text: string) => {
    const clean = text.replace(/[  ]+/g, ' ').trim();
    if (!clean) return;
    if (tableDepth > 0) cell.push(clean);
    else sections[sections.length - 1]?.push(clean);
  };
  for (const match of xml.matchAll(/<(\/?)([A-Za-z0-9_:.-]+)([^>]*?)(\/?)>|([^<]+)/g)) {
    const [, closing, tag, , selfClosing, textNode] = match;
    if (textNode !== undefined) continue;
    const local = tag?.replace(/^[^:]*:/, '') ?? '';
    if (local === 't' && !closing && !selfClosing) {
      const end = xml.indexOf('<', (match.index ?? 0) + match[0].length);
      paragraph += decodeEntities(xml.slice((match.index ?? 0) + match[0].length, end < 0 ? xml.length : end));
    } else if ((local === 'tab' || local === 'ptab') && !closing) paragraph += '\t';
    else if ((local === 'br' || local === 'cr') && !closing) paragraph += '\n';
    else if (local === 'p' && !closing && !selfClosing) inParagraph = true;
    else if (local === 'p') {
      emit(paragraph);
      paragraph = '';
      inParagraph = false;
      if (sectionEnds && sections[sections.length - 1]?.length) sections.push([]);
      sectionEnds = false;
    } else if (local === 'tbl') {
      if (!closing && !selfClosing) tableDepth += 1;
      else if (closing) tableDepth = Math.max(0, tableDepth - 1);
    } else if (local === 'tc' && closing) {
      cells.push(cell.join(' / '));
      cell = [];
    } else if (local === 'tr' && closing) {
      const row = cells.splice(0).filter(Boolean).join(' | ');
      if (row) {
        if (tableDepth > 1) cell.push(row);
        else sections[sections.length - 1]?.push(row);
      }
    } else if (local === 'sectPr' && !closing && inParagraph && tableDepth === 0) sectionEnds = true;
  }
  emit(paragraph);
  while (sections.length > 1 && !sections[sections.length - 1]?.length) sections.pop();
  return { sections };
}

function extractDocx(bytes: Buffer): Inspected {
  const entries = zipEntries(bytes);
  const main = entries.get('word/document.xml');
  if (!entries.has('[Content_Types].xml') || !main) refuse('Ce fichier ZIP n’est pas un document Word (DOCX).');
  const parts: { label: string; entry: ZipEntry }[] = [{ label: 'Document', entry: main }];
  const numbered = (prefix: string, label: string) => [...entries.values()]
    .filter(entry => new RegExp(`^word/${prefix}(\\d*)\\.xml$`).test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
    .forEach((entry, k) => parts.push({ label: `${label} ${k + 1}`, entry }));
  numbered('header', 'En-tête');
  numbered('footer', 'Pied de page');
  let inflated = 0;
  const out = new Collector();
  let n = 0;
  for (const part of parts) {
    if (out.truncated) break;
    inflated += part.entry.size;
    if (inflated > ATTACHMENT_LIMITS.docxInflatedBytes) refuse('Ce DOCX se décompresse au-delà de la limite acceptée. Il est refusé.');
    const { sections } = wordParagraphs(readEntry(bytes, part.entry).toString('utf8'));
    sections.forEach((paragraphs, s) => {
      if (!paragraphs.length) return;
      const where = part.label === 'Document' ? `[Section ${s + 1}]` : `[${part.label}]`;
      out.push(`${out.length ? '\n\n' : ''}${where}\n`);
      paragraphs.forEach((text, k) => out.push(`${k ? '\n' : ''}[¶${++n}] ${text}`));
    });
  }
  const text = out.text;
  return { mediaType: DOCX, text, pageCount: null, truncated: out.truncated, note: text ? null : 'DOCX sans texte.' };
}
