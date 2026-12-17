import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMessageReader, helperEnvironment, spawnShareHelper, type HelperMessage } from '../src/share-helper';
import { tempDir } from './support';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

function frame(kind: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 0);
  header[4] = kind.charCodeAt(0);
  return Buffer.concat([header, payload]);
}

const event = (value: unknown) => frame('J', Buffer.from(JSON.stringify(value)));

test('the reader rebuilds events and images split anywhere across chunks', () => {
  const seen: HelperMessage[] = [];
  const read = createMessageReader(message => seen.push(message));
  const stream = Buffer.concat([event({ event: 'selecting' }), frame('F', JPEG), event({ event: 'empty' }), event({ event: 'ended', reason: 'portal-closed' })]);
  for (let i = 0; i < stream.length; i += 3) assert.equal(read(stream.subarray(i, i + 3)), true);
  assert.deepEqual(seen, [{ event: 'selecting' }, { event: 'frame', jpeg: JPEG }, { event: 'empty' }, { event: 'ended', reason: 'portal-closed' }]);
});

test('the reader refuses anything else, for good', () => {
  const bad = [
    frame('X', Buffer.from('{}')),
    frame('F', Buffer.from('not a jpeg')),
    event({ event: 'ended', reason: 'because' }),
    event({ event: 'started', window: 'Courriel — Boîte de réception' }),
    event({ event: 'frame' }),
    event({ event: 'empty', reason: 'idle' }),
    frame('J', Buffer.from('{')),
    Buffer.from([0x00, 0x10, 0x00, 0x00, 0x4a]),
    Buffer.from([0x02, 0x00, 0x00, 0x00, 0x46]),
  ];
  for (const chunk of bad) {
    const seen: HelperMessage[] = [];
    const read = createMessageReader(message => seen.push(message));
    assert.equal(read(chunk), false, chunk.toString('hex').slice(0, 40));
    assert.equal(read(event({ event: 'selecting' })), false, 'a broken stream stays broken');
    assert.deepEqual(seen, []);
  }
});

test('the helper gets the session bus and the desktop identity, nothing that loads other code', () => {
  const env = helperEnvironment({
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', XDG_RUNTIME_DIR: '/run/user/1000', XDG_SESSION_TYPE: 'wayland',
    XDG_CURRENT_DESKTOP: 'ubuntu:GNOME', WAYLAND_DISPLAY: 'wayland-0', HOME: '/home/essai', LANG: 'fr_CA.UTF-8',
    PATH: '/home/essai/bin:/usr/bin', PYTHONPATH: '/tmp/x', PYTHONSTARTUP: '/tmp/x.py', GST_PLUGIN_PATH: '/tmp/gst', LD_PRELOAD: '/tmp/x.so',
    GI_TYPELIB_PATH: '/tmp/gi', OPENAI_API_KEY: 'sk-test', NODE_OPTIONS: '--require /tmp/x.js',
  });
  assert.deepEqual(env, {
    PATH: '/usr/bin:/bin', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', XDG_RUNTIME_DIR: '/run/user/1000', XDG_SESSION_TYPE: 'wayland',
    XDG_CURRENT_DESKTOP: 'ubuntu:GNOME', WAYLAND_DISPLAY: 'wayland-0', HOME: '/home/essai', LANG: 'fr_CA.UTF-8',
  });
});

/** A stand-in helper: announces the dialog, then waits for its standard input to close. */
const POLITE = `import struct, sys
def send(kind, data): sys.stdout.buffer.write(struct.pack('>IB', len(data), kind) + data); sys.stdout.buffer.flush()
send(ord('J'), b'{"event": "selecting"}')
sys.stdin.read()
send(ord('J'), b'{"event": "ended", "reason": "stopped"}')
`;

function run(script: string, dir: string, onStarted: (stop: () => void, kill: () => void) => void) {
  const file = join(dir, 'helper.py');
  writeFileSync(file, script);
  const seen: string[] = [];
  return new Promise<{ seen: string[]; code: number | null; protocol: boolean }>(resolve => {
    const helper = spawnShareHelper({ file: '/usr/bin/python3', args: ['-I', file] }, {}, {
      onMessage: message => {
        seen.push(message.event === 'ended' ? `ended:${message.reason}` : message.event);
        if (message.event === 'selecting') onStarted(() => helper.stop(), () => helper.kill());
      },
      onExit: outcome => resolve({ seen, ...outcome }),
    });
  });
}

test('stop closes the helper’s input and it ends cleanly', async t => {
  // SIGTERM ignored: the closed input alone must end it.
  const outcome = await run(`import signal; signal.signal(signal.SIGTERM, signal.SIG_IGN)\n${POLITE}`, tempDir(t), stop => stop());
  assert.deepEqual(outcome.seen, ['selecting', 'ended:stopped']);
  assert.equal(outcome.code, 0);
  assert.equal(outcome.protocol, false);
});

test('a helper that breaks the framing is killed and reported', async t => {
  const outcome = await run(`${POLITE.replace('sys.stdin.read()', 'sys.stdout.buffer.write(b"garbage!"); sys.stdout.buffer.flush(); sys.stdin.read()')}`, tempDir(t), () => undefined);
  assert.deepEqual(outcome.seen, ['selecting']);
  assert.equal(outcome.protocol, true);
});

test('a helper that cannot start is reported as an exit', async () => {
  const outcome = await new Promise<{ code: number | null; protocol: boolean }>(resolve => {
    spawnShareHelper({ file: '/nonexistent/python3', args: [] }, {}, { onMessage: () => undefined, onExit: resolve });
  });
  assert.deepEqual(outcome, { code: null, protocol: false });
});
