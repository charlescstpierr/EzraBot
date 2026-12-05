// Rasterises the shapes of assets/ezrabot.svg into dist/assets/ezrabot.png: the window icon and the
// .deb icon need a PNG, and no image tool is assumed on the build machine.
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const SIZE = 256;
const SAMPLES = 4;
const BLUE = [0x31, 0x57, 0xd5];
const WHITE = [0xff, 0xff, 0xff];
const NAVY = [0x1d, 0x2b, 0x5c];

const roundRect = (x, y, w, h, r) => (px, py) => {
  const dx = Math.max(Math.abs(px - (x + w / 2)) - (w / 2 - r), 0);
  const dy = Math.max(Math.abs(py - (y + h / 2)) - (h / 2 - r), 0);
  return dx * dx + dy * dy <= r * r;
};
const circle = (cx, cy, r) => (px, py) => (px - cx) ** 2 + (py - cy) ** 2 <= r * r;

// Painted in order, last one wins, as in the SVG.
const layers = [
  [roundRect(8, 8, 240, 240, 56), BLUE],
  [roundRect(48, 72, 160, 120, 40), WHITE],
  [circle(98, 132, 16), NAVY],
  [circle(158, 132, 16), NAVY],
  [roundRect(120, 36, 16, 36, 8), WHITE],
];

const rows = [];
for (let y = 0; y < SIZE; y++) {
  const row = Buffer.alloc(1 + SIZE * 4);
  for (let x = 0; x < SIZE; x++) {
    const sum = [0, 0, 0, 0];
    for (let sy = 0; sy < SAMPLES; sy++) for (let sx = 0; sx < SAMPLES; sx++) {
      const px = x + (sx + 0.5) / SAMPLES;
      const py = y + (sy + 0.5) / SAMPLES;
      let color = null;
      for (const [inside, c] of layers) if (inside(px, py)) color = c;
      if (color) { sum[0] += color[0]; sum[1] += color[1]; sum[2] += color[2]; sum[3] += 255; }
    }
    const n = SAMPLES * SAMPLES;
    const covered = sum[3] / 255 || 1;
    row.set([sum[0] / covered, sum[1] / covered, sum[2] / covered, sum[3] / n].map(Math.round), 1 + x * 4);
  }
  rows.push(row);
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = buf => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};
const header = Buffer.alloc(13);
header.writeUInt32BE(SIZE, 0);
header.writeUInt32BE(SIZE, 4);
header.set([8, 6, 0, 0, 0], 8);

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', header),
  chunk('IDAT', deflateSync(Buffer.concat(rows))),
  chunk('IEND', Buffer.alloc(0)),
]);
const out = new URL('../dist/assets/', import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL('ezrabot.png', out), png);
