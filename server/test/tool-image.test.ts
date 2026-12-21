import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { ATTACHMENT_LIMITS } from '../src/protocol.js';
import { MAX_TOOL_IMAGE_SIDE, ToolImage, type ToolImageType } from '../src/tool-image.js';
import { jpeg, png, webp } from './fixtures/documents.js';
import { screen } from './fixtures/tool-images.js';

const refusal = (bytes: Buffer, mediaType: ToolImageType = 'image/jpeg'): string => {
  const read = ToolImage.read(bytes, mediaType);
  return read.ok ? 'acceptée' : read.reason;
};

/** The fixture JPEG with another size in its frame header. */
function sized(width: number, height: number): Buffer {
  const bytes = Buffer.from(jpeg());
  const frame = bytes.indexOf(Buffer.from([0xff, 0xc0]));
  bytes.writeUInt16BE(height, frame + 5);
  bytes.writeUInt16BE(width, frame + 7);
  return bytes;
}

test('a tool image is one whole JPEG or PNG of the declared type, within the size of an attached image and 8000 pixels a side', () => {
  for (const [bytes, mediaType] of [[jpeg(), 'image/jpeg'], [png(), 'image/png']] as const) {
    const read = ToolImage.read(bytes, mediaType);
    assert.ok(read.ok);
    assert.deepEqual([read.image.mediaType, Buffer.from(read.image.data, 'base64').equals(bytes)], [mediaType, true]);
  }
  assert.match(refusal(Buffer.alloc(0)), /^Image de l’outil refusée : .*vide/);
  assert.match(refusal(jpeg().subarray(0, -2)), /endommagée/);
  assert.match(refusal(png()), /ne correspond pas au type annoncé/);
  assert.match(refusal(webp()), /ne correspond pas au type annoncé/);

  const full = screen('plein', ATTACHMENT_LIMITS.imageBytes);
  assert.equal(full.length, ATTACHMENT_LIMITS.imageBytes);
  assert.equal(refusal(full), 'acceptée');
  assert.match(refusal(screen('trop', ATTACHMENT_LIMITS.imageBytes + 1)), /dépasse 4 Mio/);

  assert.equal(refusal(sized(MAX_TOOL_IMAGE_SIDE, 2160)), 'acceptée');
  assert.match(refusal(sized(MAX_TOOL_IMAGE_SIDE + 1, 2160)), /8001 × 2160 pixels, au plus 8000/);
});

test('a reply written as JSON or inspected for a log never shows the bytes of its image', () => {
  const read = ToolImage.read(jpeg(), 'image/jpeg');
  assert.ok(read.ok);
  const reply = { success: true, text: 'écran', image: read.image };
  assert.equal(JSON.stringify(reply), '{"success":true,"text":"écran","image":{"mediaType":"image/jpeg"}}');
  assert.ok(!inspect(reply, { depth: null, showHidden: true }).includes(read.image.data.slice(0, 40)));
});
