import { crc32, inflateRawSync, inflateSync } from 'node:zlib';
import { ATTACHMENT_LIMITS, IMAGE_MEDIA_TYPES, PROFILE_LIMITS, type ImageMediaType, type RichMediaType } from './protocol.js';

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

/**
 * A profile photo: one complete PNG, JPEG or WebP image of the declared type, at most 512 KiB and 1024 pixels a side.
 * The size is read from the image header, the one a decoder uses, never from the client.
 */
export function inspectProfilePhoto(bytes: Buffer, declared: string): { mediaType: ImageMediaType; width: number; height: number } {
  if (!bytes.length) refuse('Cette photo est vide.');
  const detected = detect(bytes);
  const mediaType = IMAGE_MEDIA_TYPES.find(type => type === detected);
  if (!mediaType) refuse('Cette photo n’est pas acceptée. Formats acceptés : PNG, JPEG et WebP.');
  if (mediaType !== declared) refuse(`Le contenu de cette photo ne correspond pas au type annoncé (${declared}). Rien n’a été enregistré.`);
  if (bytes.length > PROFILE_LIMITS.photoBytes) refuse(`Une photo de profil dépasse ${PROFILE_LIMITS.photoBytes / 1024} Kio.`);
  checkImage(bytes, mediaType);
  const sizes = mediaType === 'image/png' ? [pngSize(bytes)] : mediaType === 'image/jpeg' ? [jpegSize(bytes)] : webpSizes(bytes);
  const max = PROFILE_LIMITS.photoMaxDimension;
  if (!sizes.length || sizes.some(size => size.width < 1 || size.height < 1 || size.width > max || size.height > max)) {
    refuse(`Une photo de profil mesure au plus ${max} × ${max} pixels.`);
  }
  return { mediaType, ...sizes[0]! };
}

type Size = { width: number; height: number };

/** IHDR, which `validPng` requires first. */
export function pngSize(bytes: Buffer): Size {
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** The frame header (SOF0, SOF1 or SOF2) that `validJpeg` requires before the first scan. */
export function jpegSize(bytes: Buffer): Size {
  let at = 2;
  for (;;) {
    while (bytes[at + 1] === 0xff) at += 1;
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
    if (marker >= 0xc0 && marker <= 0xc2) return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
    at += 2 + bytes.readUInt16BE(at + 2);
  }
}

/**
 * Every size a decoder may use: the VP8X canvas and each top-level VP8 or VP8L bitstream. Animation frames sit
 * inside the canvas by the format's rule.
 */
function webpSizes(bytes: Buffer): Size[] {
  const sizes: Size[] = [];
  for (let at = 12; at + 8 <= bytes.length;) {
    const kind = bytes.toString('latin1', at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    const data = at + 8;
    if (kind === 'VP8X') sizes.push({ width: bytes.readUIntLE(data + 4, 3) + 1, height: bytes.readUIntLE(data + 7, 3) + 1 });
    else if (kind === 'VP8 ') sizes.push({ width: bytes.readUInt16LE(data + 6) & 0x3fff, height: bytes.readUInt16LE(data + 8) & 0x3fff });
    else if (kind === 'VP8L') {
      const bits = bytes.readUInt32LE(data + 1);
      sizes.push({ width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 });
    }
    at = data + size + (size & 1);
  }
  return sizes;
}

function detect(bytes: Buffer): RichMediaType | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) return DOCX;
  return null;
}

/**
 * The whole file must be one well-formed image: its structure is walked to the end, and data appended after its end
 * marker, the usual polyglot trick, is refused.
 */
function checkImage(bytes: Buffer, type: RichMediaType): void {
  const valid = type === 'image/png' ? validPng(bytes) : type === 'image/jpeg' ? validJpeg(bytes) : validWebp(bytes);
  if (!valid) refuse('Cette image est endommagée, incomplète ou contient des données en trop. Rien n’a été enregistré.');
}

/** Signature, IHDR first with a non-zero size, every chunk inside the file with its CRC, at least one IDAT, IEND last. */
function validPng(bytes: Buffer): boolean {
  let at = 8;
  let images = 0;
  while (at + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(at);
    const end = at + 12 + length;
    if (length > 0x7fffffff || end > bytes.length) return false;
    const kind = bytes.toString('latin1', at + 4, at + 8);
    if (!/^[A-Za-z]{4}$/.test(kind) || crc32(bytes.subarray(at + 4, at + 8 + length)) !== bytes.readUInt32BE(at + 8 + length)) return false;
    if (at === 8 && (kind !== 'IHDR' || length !== 13 || bytes.readUInt32BE(at + 8) === 0 || bytes.readUInt32BE(at + 12) === 0)) return false;
    if (kind === 'IDAT') images += 1;
    if (kind === 'IEND') return length === 0 && end === bytes.length && images > 0;
    at = end;
  }
  return false;
}

/**
 * SOI, then marker segments whose lengths stay inside the file, one baseline, extended or progressive frame
 * (SOF0, SOF1, SOF2) with a non-zero size and 1 to 4 components that fill its segment exactly, at least one scan, and EOI
 * as the last two bytes.
 */
function validJpeg(bytes: Buffer): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let at = 2;
  let frame = false;
  let scan = false;
  while (at + 2 <= bytes.length) {
    if (bytes[at] !== 0xff) return false;
    while (bytes[at + 1] === 0xff) at += 1;
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xd9) return frame && scan && at + 2 === bytes.length;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    if (marker === 0xd8 || marker === 0x00 || at + 4 > bytes.length) return false;
    const length = bytes.readUInt16BE(at + 2);
    const end = at + 2 + length;
    if (length < 2 || end > bytes.length) return false;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (marker > 0xc2 || length < 8 || bytes.readUInt16BE(at + 5) === 0 || bytes.readUInt16BE(at + 7) === 0) return false;
      const components = bytes[at + 9] ?? 0;
      if (components < 1 || components > 4 || length !== 8 + 3 * components) return false;
      frame = true;
    }
    at = end;
    if (marker !== 0xda) continue;
    if (!frame) return false;
    scan = true;
    for (;;) {
      const next = bytes.indexOf(0xff, at);
      if (next < 0 || next + 1 >= bytes.length) return false;
      const after = bytes[next + 1] ?? 0;
      if (after === 0x00 || (after >= 0xd0 && after <= 0xd7)) at = next + 2;
      else if (after === 0xff) at = next + 1;
      else {
        at = next;
        break;
      }
    }
  }
  return false;
}

/**
 * RIFF with the exact file size, WEBP, then chunks that tile the file exactly. The first chunk is VP8, VP8L or VP8X;
 * VP8 carries its start code and a non-zero size, VP8L its signature byte, VP8X a 10-byte header followed by image data
 * whose VP8 or VP8L chunks pass the same checks.
 */
function validWebp(bytes: Buffer): boolean {
  if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length || bytes.toString('latin1', 8, 12) !== 'WEBP') return false;
  let at = 12;
  let first = '';
  let images = 0;
  while (at < bytes.length) {
    if (at + 8 > bytes.length) return false;
    const kind = bytes.toString('latin1', at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    const data = at + 8;
    const end = data + size + (size & 1);
    if (end > bytes.length) return false;
    if (!first) {
      first = kind;
      if (kind === 'VP8 ' || kind === 'VP8L') {
        if (!bitstream(bytes, kind, data, size)) return false;
      } else if (kind === 'VP8X') {
        if (size !== 10) return false;
      } else return false;
    } else if (first !== 'VP8X') return false;
    if ((kind === 'VP8 ' || kind === 'VP8L') && first === 'VP8X' && !bitstream(bytes, kind, data, size)) return false;
    if (kind === 'VP8 ' || kind === 'VP8L' || kind === 'ANMF') images += 1;
    at = end;
  }
  return at === bytes.length && images > 0;
}

/** A VP8 keyframe with its start code, non-zero first partition and size, or a VP8L v0 stream with image data after its header. */
function bitstream(bytes: Buffer, kind: string, data: number, size: number): boolean {
  if (kind === 'VP8L') return size >= 8 && bytes[data] === 0x2f && (bytes.readUInt32LE(data + 1) >>> 29) === 0;
  if (size <= 10) return false;
  const tag = bytes.readUIntLE(data, 3);
  const firstPart = tag >>> 5;
  if ((tag & 1) !== 0 || firstPart === 0 || 10 + firstPart > size) return false;
  if (bytes[data + 3] !== 0x9d || bytes[data + 4] !== 0x01 || bytes[data + 5] !== 0x2a) return false;
  return (bytes.readUInt16LE(data + 6) & 0x3fff) !== 0 && (bytes.readUInt16LE(data + 8) & 0x3fff) !== 0;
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

/** Stream bytes one PDF may read, raw and decompressed together. */
type Budget = { used: number };
const BOMB = `Ce PDF se décompresse au-delà de ${ATTACHMENT_LIMITS.inflatedBytes / MiB} Mio. Il est refusé.`;

function spend(budget: Budget, bytes: number): void {
  if (budget.used + bytes > ATTACHMENT_LIMITS.inflatedBytes) refuse(`Ce PDF demande de lire plus de ${ATTACHMENT_LIMITS.inflatedBytes / MiB} Mio de flux. Il est refusé.`);
  budget.used += bytes;
}

function inflateBounded(data: Buffer, budget: Budget): Buffer | null {
  const room = ATTACHMENT_LIMITS.inflatedBytes - budget.used;
  if (room <= 0) refuse(BOMB);
  let out: Buffer;
  try {
    out = inflateSync(data, { maxOutputLength: room });
  } catch (error) {
    if (error instanceof RangeError || (error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE')) refuse(BOMB);
    return null;
  }
  budget.used += out.length;
  return out;
}

type PdfObject = { value: PdfValue | undefined; stream: Buffer | null };

function extractPdf(bytes: Buffer): Inspected {
  const source = bytes.toString('latin1');
  const offsets = new Map<number, number>();
  for (const match of source.matchAll(/(?<![0-9])(\d{1,7})\s+(\d{1,5})\s+obj\b/g)) offsets.set(Number(match[1]), (match.index ?? 0) + match[0].length);
  if (offsets.size > ATTACHMENT_LIMITS.pdfObjects) refuse('Ce PDF contient trop d’objets pour être lu.');
  const budget: Budget = { used: 0 };
  const cache = new Map<number, PdfObject>();
  const visiting = new Set<number>();
  let unpacked = false;
  const packedText = new Map<number, Buffer>();
  const NONE: PdfObject = { value: undefined, stream: null };

  /** The value written at an object, without following any reference or reading a stream. */
  const plainValue = (n: number): PdfValue | undefined => {
    const at = offsets.get(n);
    if (at !== undefined) return new PdfLexer(bytes, at).value();
    const packed = packedText.get(n);
    return packed ? new PdfLexer(packed).value() : undefined;
  };

  const direct = (at: number): PdfObject => {
    const lexer = new PdfLexer(bytes, at);
    const value = lexer.value();
    lexer.skip();
    if (!isDict(value) || source.slice(lexer.i, lexer.i + 6) !== 'stream') return { value, stream: null };
    let start = lexer.i + 6;
    if (bytes[start] === 0x0d) start += 1;
    if (bytes[start] === 0x0a) start += 1;
    // A /Length held in another object is read there as a plain number: it never leads to another stream.
    const written = value.get('Length');
    const declared = written !== null && typeof written === 'object' && 'ref' in written ? plainValue(written.ref) : written;
    const length = typeof declared === 'number' ? declared : -1;
    let end = length >= 0 && start + length <= bytes.length && /^\s*endstream/.test(source.slice(start + length, start + length + 20)) ? start + length : source.indexOf('endstream', start);
    if (end < 0) end = bytes.length;
    else if (length < 0 || end !== start + length) while (end > start && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) end -= 1;
    return { value, stream: bytes.subarray(start, end) };
  };

  /** Lookups nest at most 8 deep, and an object being resolved resolves to nothing. */
  function object(n: number): PdfObject {
    const cached = cache.get(n);
    if (cached) return cached;
    if (visiting.has(n) || visiting.size >= 8) return NONE;
    visiting.add(n);
    try {
      const at = offsets.get(n);
      let found: PdfObject;
      if (at !== undefined) found = direct(at);
      else {
        if (!unpacked) {
          unpacked = true;
          unpackObjectStreams();
        }
        const text = packedText.get(n);
        found = text ? { value: new PdfLexer(text).value(), stream: null } : NONE;
      }
      cache.set(n, found);
      return found;
    } finally {
      visiting.delete(n);
    }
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

  /** Every stream read counts its raw bytes, then its decompressed bytes, against one budget per file. */
  function decodeStream(dict: PdfDict, data: Buffer): Buffer | null {
    const filter = resolve(dict.get('Filter'));
    const filters = (Array.isArray(filter) ? filter : filter === undefined ? [] : [filter]).map(f => nameOf(f));
    if (filters.length > 1 || (filters.length === 1 && filters[0] !== 'FlateDecode' && filters[0] !== 'Fl')) return null;
    spend(budget, data.length);
    return filters.length ? inflateBounded(data, budget) : data;
  }

  if (encrypted(bytes, source)) {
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

  // The page marker counts against the ceiling. Once the ceiling is reached, no further stream is read: any stream
  // left unread, on this page or a later one, marks the text as truncated.
  const out = new Collector();
  let unread = false;
  for (const [index, page] of pages.entries()) {
    const contents = resolve(page.get('Contents'));
    const refs = Array.isArray(contents) ? contents : contents === undefined ? [] : [page.get('Contents')];
    const marker = `${out.length ? '\n\n' : ''}[Page ${index + 1}]\n`;
    const reader = new PageText(ATTACHMENT_LIMITS.extractedChars - out.length - marker.length);
    let next = 0;
    for (; next < refs.length && !reader.full; next += 1) {
      const ref = refs[next];
      if (ref === null || typeof ref !== 'object' || !('ref' in ref)) continue;
      const found = object(ref.ref);
      if (!isDict(found.value) || !found.stream) continue;
      const data = decodeStream(found.value, found.stream);
      if (data) reader.feed(data);
    }
    const text = reader.finish();
    if (text) out.push(marker + text);
    if (reader.more || out.truncated) break;
    if (reader.full) {
      unread = next < refs.length || pages.slice(index + 1).some(later => later.has('Contents'));
      break;
    }
  }
  const text = out.text;
  const truncated = out.truncated || unread;
  return { mediaType: 'application/pdf', text, pageCount: pages.length, truncated, note: text ? null : NO_PDF_TEXT };
}

/**
 * Whether the file's trailer names an /Encrypt dictionary. The trailers are the ones the last `startxref` reaches:
 * a classic `trailer` dictionary or a /Type /XRef stream dictionary, then each /Prev. The page text never counts,
 * and a file without such a chain is not encrypted: a `trailer` word found elsewhere in the file proves nothing.
 */
function encrypted(bytes: Buffer, source: string): boolean {
  const trailerAt = (at: number): PdfDict | null => {
    if (source.startsWith('xref', at)) {
      const keyword = source.indexOf('trailer', at);
      const dict = keyword < 0 ? undefined : new PdfLexer(bytes, keyword + 7).value();
      return isDict(dict) ? dict : null;
    }
    const header = /^(\d+)\s+(\d+)\s+obj\b/.exec(source.slice(at, at + 32));
    const dict = header ? new PdfLexer(bytes, at + header[0].length).value() : undefined;
    return isDict(dict) && nameOf(dict.get('Type')) === 'XRef' ? dict : null;
  };
  const mark = source.lastIndexOf('startxref');
  const start = mark < 0 ? null : /^\s*(\d{1,10})/.exec(source.slice(mark + 9, mark + 32));
  const visited = new Set<number>();
  let at = start ? Number(start[1]) : -1;
  while (at >= 0 && at < bytes.length && !visited.has(at) && visited.size < 64) {
    visited.add(at);
    const dict = trailerAt(at);
    if (!dict) break;
    if (dict.has('Encrypt')) return true;
    const prev = dict.get('Prev');
    at = typeof prev === 'number' ? prev : -1;
  }
  return false;
}

/**
 * Text shown by BT…ET blocks of one page, one line per text line move. The page's content streams are fed one after
 * the other, never joined. Whitespace runs collapse to one space and control characters drop as the text comes in,
 * so `used` is the length of the final text: blank runs never use the room. Once `used` reaches `room` the page is
 * `full` and no further stream is fed; the rest of the current stream is still scanned, and readable text there sets
 * `more`.
 */
class PageText {
  private readonly operands: PdfValue[] = [];
  private readonly lines: string[] = [];
  private inText = false;
  private line = '';
  private size = 0;
  full = false;
  more = false;
  constructor(private readonly room: number) {
    this.full = room <= 0;
  }
  private get used(): number {
    const pending = this.line.trimEnd().length;
    return this.size + (pending && this.lines.length ? 1 : 0) + pending;
  }
  private breakLine(): void {
    const clean = this.line.trim();
    if (clean) {
      this.size += (this.lines.length ? 1 : 0) + clean.length;
      this.lines.push(clean);
    }
    this.line = '';
  }
  private append(text: string): void {
    let clean = text.replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ');
    if (!this.line || this.line.endsWith(' ')) clean = clean.replace(/^ /, '');
    this.line += clean;
  }
  private show(value: PdfValue | undefined): void {
    if (value !== null && typeof value === 'object' && 'bytes' in value) this.append(decodePdfString(value.bytes));
  }
  feed(content: Buffer): void {
    const lexer = new PdfLexer(content);
    const { operands } = this;
    while (!this.more) {
      const token = lexer.value();
      if (token === undefined) return;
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
        this.inText = true;
      } else if (op === 'ET') {
        this.inText = false;
        this.breakLine();
      } else if (this.inText) {
        if (op === 'Tj') this.show(operands[operands.length - 1]);
        else if (op === 'TJ') {
          const items = operands[operands.length - 1];
          if (Array.isArray(items)) for (const item of items) {
            if (typeof item === 'number') { if (item < -200) this.append(' '); } else this.show(item);
          }
        } else if (op === "'" || op === '"') {
          this.breakLine();
          this.show(operands[operands.length - 1]);
        } else if (op === 'T*' || op === 'Tm') this.breakLine();
        else if (op === 'Td' || op === 'TD') {
          const ty = operands[operands.length - 1];
          if (typeof ty === 'number' && ty !== 0) this.breakLine();
          else this.append(' ');
        }
      }
      operands.length = 0;
      const used = this.used;
      if (used >= this.room) this.full = true;
      if (used > this.room) this.more = true;
    }
  }
  finish(): string {
    this.breakLine();
    return this.lines.join('\n');
  }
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
const decodeEntities = (text: string) => text.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]{1,8});/g, (whole, body: string) => {
  if (body.startsWith('#')) {
    const code = body[1] === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  }
  return ENTITIES[body] ?? whole;
});

const isNameChar = (c: number) => (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x5f || c === 0x3a || c === 0x2e || c === 0x2d;

/**
 * Paragraphs of one WordprocessingML part. No DTD is ever read: a part that declares one is refused.
 * Table rows become one line, cells separated by « | ». One forward scan with `indexOf`, no backtracking pattern:
 * the time stays linear in the part size. Whitespace runs collapse to one space as the text comes in, so blank runs
 * never use the room. Reading stops once the text reaches `room` characters: the paragraph, cells and rows then open
 * are kept, and `cut` tells that the part has more.
 */
function wordParagraphs(xml: string, room: number): { sections: string[][]; cut: boolean } {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) refuse('Ce DOCX déclare une DTD ou des entités XML. Il est refusé.');
  const sections: string[][] = [[]];
  let paragraph = '';
  const cells: string[] = [];
  let cell: string[] = [];
  let tableDepth = 0;
  let inParagraph = false;
  let sectionEnds = false;
  let size = 0;
  const add = (text: string) => {
    let clean = text.replace(/\s+/g, ' ');
    if (!paragraph || paragraph.endsWith(' ')) clean = clean.replace(/^ /, '');
    paragraph += clean;
  };
  const emit = (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    size += clean.length;
    if (tableDepth > 0) cell.push(clean);
    else sections[sections.length - 1]?.push(clean);
  };
  const endCell = () => {
    cells.push(cell.join(' / '));
    cell = [];
  };
  const endRow = () => {
    const row = cells.splice(0).filter(Boolean).join(' | ');
    if (!row) return;
    if (tableDepth > 1) cell.push(row);
    else sections[sections.length - 1]?.push(row);
  };
  let pos = 0;
  let cut = false;
  while (!(cut = size + paragraph.trimEnd().length >= room)) {
    const open = xml.indexOf('<', pos);
    if (open < 0) break;
    if (xml.startsWith('<!--', open) || xml.startsWith('<![CDATA[', open)) {
      const end = xml.indexOf(xml[open + 2] === '-' ? '-->' : ']]>', open + 4);
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    const close = xml.indexOf('>', open + 1);
    if (close < 0) break;
    pos = close + 1;
    const closing = xml.charCodeAt(open + 1) === 0x2f;
    const start = open + (closing ? 2 : 1);
    let at = start;
    while (at < close && isNameChar(xml.charCodeAt(at))) at += 1;
    if (at === start) continue;
    const tag = xml.slice(start, at);
    const local = tag.slice(tag.indexOf(':') + 1);
    const selfClosing = xml.charCodeAt(close - 1) === 0x2f;
    if (local === 't' && !closing && !selfClosing) {
      const end = xml.indexOf('<', pos);
      const stop = end < 0 ? xml.length : end;
      add(decodeEntities(xml.slice(pos, stop)));
      pos = stop;
    } else if ((local === 'tab' || local === 'ptab' || local === 'br' || local === 'cr') && !closing) add(' ');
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
    } else if (local === 'tc' && closing) endCell();
    else if (local === 'tr' && closing) endRow();
    else if (local === 'sectPr' && !closing && inParagraph && tableDepth === 0) sectionEnds = true;
  }
  emit(paragraph);
  // A cut inside a table closes its open cells and rows, so the text read so far is kept.
  if (cut) for (; tableDepth > 0; tableDepth -= 1) {
    endCell();
    endRow();
  }
  while (sections.length > 1 && !sections[sections.length - 1]?.length) sections.pop();
  return { sections, cut };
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
  let cut = false;
  for (const part of parts) {
    if (out.truncated || cut) break;
    inflated += part.entry.size;
    if (inflated > ATTACHMENT_LIMITS.docxInflatedBytes) refuse('Ce DOCX se décompresse au-delà de la limite acceptée. Il est refusé.');
    const read = wordParagraphs(readEntry(bytes, part.entry).toString('utf8'), ATTACHMENT_LIMITS.extractedChars - out.length);
    const { sections } = read;
    cut = read.cut;
    sections.forEach((paragraphs, s) => {
      if (!paragraphs.length) return;
      const where = part.label === 'Document' ? `[Section ${s + 1}]` : `[${part.label}]`;
      out.push(`${out.length ? '\n\n' : ''}${where}\n`);
      paragraphs.forEach((text, k) => out.push(`${k ? '\n' : ''}[¶${++n}] ${text}`));
    });
  }
  const text = out.text;
  return { mediaType: DOCX, text, pageCount: null, truncated: out.truncated || cut, note: text ? null : 'DOCX sans texte.' };
}
