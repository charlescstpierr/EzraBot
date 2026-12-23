import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPilotReader, type PilotHelperMessage } from '../src/pilot-helper';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]);
function frame(kind: 'J' | 'F', payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(payload.length);
  head[4] = kind.charCodeAt(0);
  return Buffer.concat([head, payload]);
}
const event = (value: unknown) => frame('J', Buffer.from(JSON.stringify(value)));

function read(...chunks: Buffer[]): { messages: PilotHelperMessage[]; ok: boolean } {
  const messages: PilotHelperMessage[] = [];
  const reader = createPilotReader(message => messages.push(message));
  let ok = true;
  for (const chunk of chunks) ok = reader(chunk) && ok;
  return { messages, ok };
}

test('the reader joins a frame header to the image that follows it, across any cut of the stream', () => {
  const stream = Buffer.concat([
    event({ event: 'consenting' }),
    event({ event: 'started', width: 800, height: 450, logicalWidth: 400, logicalHeight: 225, shortcut: true }),
    event({ event: 'frame', id: 1, image: 'image-fictive-01', width: 800, height: 450, pointer: [3, 4], ageMs: 12 }), frame('F', JPEG),
    event({ event: 'ready', id: 2 }),
    event({ event: 'done', id: 2, outcome: 'cut', reason: 'human' }),
    event({ event: 'done', id: 3, outcome: 'refused', reason: 'shortcut' }),
    event({ event: 'ended', reason: 'human' }),
  ]);
  const whole = read(stream);
  assert.equal(whole.ok, true);
  assert.deepEqual(whole.messages, [
    { event: 'consenting' },
    { event: 'started', width: 800, height: 450, logicalWidth: 400, logicalHeight: 225, shortcut: true },
    { event: 'frame', id: 1, image: 'image-fictive-01', width: 800, height: 450, pointer: { x: 3, y: 4 }, ageMs: 12, jpeg: JPEG },
    { event: 'ready', id: 2 },
    { event: 'done', id: 2, outcome: 'cut', reason: 'human' },
    { event: 'done', id: 3, outcome: 'refused', reason: 'shortcut' },
    { event: 'ended', reason: 'human' },
  ]);
  const bytes = read(...[...stream].map(byte => Buffer.from([byte])));
  assert.deepEqual(bytes, whole);
});

test('the reader hears the pause for a question: held, the confirm shortcut with its time, where the mouse is, armed', () => {
  const said = [{ event: 'held', id: 3, shortcut: false }, { event: 'confirm', at: 4_294_967_295 }, { event: 'keys', up: false }, { event: 'pointer', shared: false }, { event: 'armed', id: 4 }];
  assert.deepEqual(read(Buffer.concat(said.map(event))), { messages: said, ok: true });
  for (const wrong of [{ event: 'confirm' }, { event: 'confirm', at: -1 }, { event: 'confirm', at: 1.5 }, { event: 'keys', up: 1 }, { event: 'pointer', shared: 1 }, { event: 'held', id: 3 }]) {
    assert.equal(read(event(wrong)).ok, false, JSON.stringify(wrong));
  }
});

test('the reader stops for good on anything the helper does not say', () => {
  const header = event({ event: 'frame', id: 1, image: 'image-fictive-01', width: 800, height: 450, pointer: null, ageMs: 0 });
  for (const [label, stream] of [
    ['an image with no header', frame('F', JPEG)],
    ['a header followed by an event', Buffer.concat([header, event({ event: 'consenting' })])],
    ['a header followed by something that is not a JPEG', Buffer.concat([header, frame('F', Buffer.from('PNG'))])],
    ['an unknown end reason', event({ event: 'ended', reason: 'because' })],
    ['an unknown outcome', event({ event: 'done', id: 1, outcome: 'maybe', reason: 'sent' })],
    ['an extra field', event({ event: 'consenting', text: 'Montréal' })],
    ['a size of zero', event({ event: 'started', width: 0, height: 450, logicalWidth: 400, logicalHeight: 225, shortcut: true })],
  ] as const) {
    const { ok } = read(stream, event({ event: 'consenting' }));
    assert.equal(ok, false, label);
  }
});
