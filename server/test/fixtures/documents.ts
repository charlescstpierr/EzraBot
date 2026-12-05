import { crc32, deflateRawSync, deflateSync } from 'node:zlib';

/** Synthetic files built byte by byte, so every test knows exactly what a parser must find. */

export function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A 1×1 RGB PNG. `padding` adds an ancillary text chunk of that many bytes; `color` changes the pixel and so the hash. */
export function png(options: { padding?: number; color?: number } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const pixel = deflateSync(Buffer.from([0, options.color ?? 0xff, 0, 0]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    ...(options.padding ? [pngChunk('tEXt', Buffer.alloc(options.padding, 0x61))] : []),
    pngChunk('IDAT', pixel),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A real 1×1 grey baseline JPEG, written and decoded back by Pillow 12.1.1: SOI, APP0, DQT, SOF0, DHT, SOS, scan, EOI. */
export function jpeg(): Buffer {
  return Buffer.from('ffd8ffe000104a46494600010100000100010000ffdb004300100b0c0e0c0a100e0d0e1211101318281a181616183123251d283a333d3c3933383740485c4e404457453738506d51575f626768673e4d71797064785c656763ffc0000b080001000101011100ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffda0008010100003f002bffd9', 'hex');
}

export function webp(): Buffer {
  const data = Buffer.from([0x2f, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0x00]);
  const chunk = Buffer.alloc(8);
  chunk.write('VP8L', 0, 'latin1');
  chunk.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), chunk, data]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

/** A complete PDF with a cross-reference table. Each page is one content stream, optionally FlateDecode-compressed. */
export function pdf(pages: string[], options: { compress?: boolean; trailer?: string; xrefStream?: boolean } = {}): Buffer {
  const objects: (Buffer | string)[] = [];
  const pageIds = pages.map((_, k) => 3 + k * 2);
  const fontId = 3 + pages.length * 2;
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  pages.forEach((content, k) => {
    const pageId = pageIds[k] ?? 0;
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${pageId + 1} 0 R >>`;
    objects[pageId + 1] = pdfStream(content, options);
  });
  objects[fontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  return pdfFile(objects, options);
}

/** A stream object: its dictionary with the exact /Length, then the data. `dict` adds entries. */
export function pdfStream(content: string | Buffer, options: { compress?: boolean; dict?: string; length?: string } = {}): Buffer {
  const raw = typeof content === 'string' ? Buffer.from(content, 'latin1') : content;
  const data = options.compress ? deflateSync(raw) : raw;
  return Buffer.concat([
    Buffer.from(`<< /Length ${options.length ?? data.length}${options.compress ? ' /Filter /FlateDecode' : ''}${options.dict ? ` ${options.dict}` : ''} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1'),
  ]);
}

/**
 * A PDF file from numbered objects. It ends with a cross-reference table and its trailer, or, with `xrefStream`,
 * with a cross-reference stream object whose dictionary holds those entries. `trailer` adds entries either way.
 */
export function pdfFile(objects: (Buffer | string | undefined)[], options: { trailer?: string; xrefStream?: boolean } = {}): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets: number[] = [];
  let length = parts[0]?.length ?? 0;
  const add = (id: number, body: Buffer | string) => {
    offsets[id] = length;
    const part = Buffer.concat([Buffer.from(`${id} 0 obj\n`, 'latin1'), typeof body === 'string' ? Buffer.from(body, 'latin1') : body, Buffer.from('\nendobj\n', 'latin1')]);
    parts.push(part);
    length += part.length;
  };
  for (let id = 1; id < objects.length; id += 1) {
    const body = objects[id];
    if (body !== undefined) add(id, body);
  }
  const entries = `/Size ${objects.length + (options.xrefStream ? 1 : 0)} /Root 1 0 R${options.trailer ? ` ${options.trailer}` : ''}`;
  if (options.xrefStream) {
    const start = length;
    add(objects.length, pdfStream('', { dict: `/Type /XRef ${entries}` }));
    parts.push(Buffer.from(`startxref\n${start}\n%%EOF\n`, 'latin1'));
    return Buffer.concat(parts);
  }
  const rows = Array.from({ length: objects.length - 1 }, (_, k) => offsets[k + 1] === undefined ? '0000000000 65535 f \n' : `${String(offsets[k + 1]).padStart(10, '0')} 00000 n \n`);
  const xref = [`xref\n0 ${objects.length}\n0000000000 65535 f \n`, ...rows].join('');
  parts.push(Buffer.from(`${xref}trailer\n<< ${entries} >>\nstartxref\n${length}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

export type ZipItem = { name: string; data: Buffer; flags?: number; store?: boolean };

/** A ZIP archive with real CRCs, deflated entries, a central directory and its end record. */
export function zip(items: ZipItem[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const item of items) {
    const name = Buffer.from(item.name, 'utf8');
    const body = item.store ? item.data : deflateRawSync(item.data);
    const method = item.store ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(item.flags ?? 0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(item.data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(item.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(item.flags ?? 0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(item.data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(item.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const CONTENT_TYPES = '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

/** A DOCX with `document` as the body of word/document.xml and optional extra parts. */
export function docx(document: string, extra: ZipItem[] = []): Buffer {
  return zip([
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) },
    { name: 'word/document.xml', data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${document}</w:body></w:document>`) },
    ...extra,
  ]);
}

export const paragraph = (text: string) => `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
export const wordPart = (name: string, body: string): ZipItem => ({ name, data: Buffer.from(`<?xml version="1.0"?><w:hdr ${W}>${body}</w:hdr>`) });
