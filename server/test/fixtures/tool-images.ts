import { ToolImage } from '../../src/tool-image.js';
import { jpeg } from './documents.js';

/** One JPEG comment segment: its two length bytes count themselves. */
function comment(text: Buffer): Buffer {
  const head = Buffer.from([0xff, 0xfe, 0, 0]);
  head.writeUInt16BE(text.length + 2, 2);
  return Buffer.concat([head, text]);
}

/** A valid JPEG that carries `name`, so each fake screen differs. With `size`, comments fill it to exactly that many bytes. */
export function screen(name: string, size?: number): Buffer {
  const base = jpeg();
  const segments = [comment(Buffer.from(`ecran-factice:${name}`))];
  let missing = size === undefined ? 0 : size - base.length - segments[0]!.length;
  while (missing > 0) {
    // A segment holds 4 to 65,537 bytes: the last two share what is left, so none is too short.
    const next = missing > 65_537 ? Math.min(65_537, missing - 4) : missing;
    segments.push(comment(Buffer.alloc(next - 4, 0x20)));
    missing -= next;
  }
  return Buffer.concat([base.subarray(0, 2), ...segments, base.subarray(2)]);
}

export function shot(name: string): ToolImage {
  const read = ToolImage.read(screen(name), 'image/jpeg');
  if (!read.ok) throw new Error(read.reason);
  return read.image;
}
