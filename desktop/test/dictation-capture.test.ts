// The real helper/dictation-capture.py with its test source: a file of synthetic sound read at the pace of real time.
// It never opens a microphone and never touches the PipeWire of the session.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { captureCommand, createCaptureReader, spawnCapture, type CaptureMessage } from '../src/dictation-capture';
import { rawBytes, sound } from './dictation-audio';
import { tempDir } from './support';

const desktopDir = resolve(__dirname, '../..');

function helper(t: TestContext, source: string) {
  const messages: { at: number; message: CaptureMessage }[] = [];
  let exit: { code: number | null; protocol: boolean } | null = null;
  const capture = spawnCapture(captureCommand(desktopDir, source), { HOME: '/nonexistent' }, {
    onMessage: message => messages.push({ at: performance.now(), message }),
    onExit: outcome => { exit = outcome; },
  });
  t.after(() => capture.stop());
  const events = () => messages.map(entry => entry.message.event).filter(event => event !== 'block');
  const until = async (event: CaptureMessage['event'], ms = 5_000) => {
    for (let waited = 0; waited < ms; waited += 10) {
      const found = messages.find(entry => entry.message.event === event);
      if (found) return found;
      await sleep(10);
    }
    throw new Error(`no ${event}: ${events().join(', ')}`);
  };
  return { capture, messages, events, until, exit: () => exit };
}

test('the helper opens nothing until asked, sends 20 ms blocks while open, and none after it confirms the close', async t => {
  const file = join(tempDir(t), 'parole.raw');
  writeFileSync(file, rawBytes(sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Pixel' }, { silence: 3_000 }]).blocks));
  const h = helper(t, file);
  await h.until('idle');
  await sleep(200);
  assert.equal(h.messages.filter(entry => entry.message.event === 'block').length, 0, 'no sound before « Dicter »');
  h.capture.open();
  await h.until('opened');
  await sleep(400);
  const askedAt = performance.now();
  h.capture.close();
  const closed = await h.until('closed');
  const sent = h.messages.filter(entry => entry.message.event === 'block');
  assert.ok(sent.length >= 10, `blocks came: ${sent.length}`);
  assert.equal(closed.message.event === 'closed' && closed.message.blocks, sent.length, 'the count matches what came');
  await sleep(300);
  assert.equal(h.messages.filter(entry => entry.message.event === 'block').length, sent.length, 'no block after « closed »');
  assert.ok(closed.at - askedAt < 1_000, `closed in ${Math.round(closed.at - askedAt)} ms`);
  h.capture.open();
  await sleep(100);
  h.capture.close();
  await sleep(100);
  h.capture.stop();
  for (let i = 0; i < 100 && !h.exit(); i++) await sleep(20);
  assert.notEqual(h.exit(), null, 'a stop ends the helper');
});

test('a missing source is a refused microphone, an empty one sends nothing, and the end of the source is a lost microphone', async t => {
  const dir = tempDir(t);
  const missing = helper(t, join(dir, 'absent.raw'));
  missing.capture.open();
  await missing.until('refused');
  assert.ok(!missing.events().includes('opened'));

  const empty = join(dir, 'vide.raw');
  writeFileSync(empty, '');
  const quiet = helper(t, empty);
  quiet.capture.open();
  await quiet.until('opened');
  await sleep(300);
  assert.equal(quiet.messages.filter(entry => entry.message.event === 'block').length, 0);

  const short = join(dir, 'court.raw');
  writeFileSync(short, rawBytes(sound([{ word: 'oui', ms: 200 }]).blocks));
  const unplugged = helper(t, short);
  unplugged.capture.open();
  await unplugged.until('lost');
  await unplugged.until('closed');
  assert.deepEqual(unplugged.events().slice(0, 4), ['idle', 'opened', 'lost', 'closed']);
});

test('the helper ends with the end of its input: closing EzraBot’s side closes the microphone', async t => {
  const file = join(tempDir(t), 'long.raw');
  writeFileSync(file, rawBytes(sound([{ silence: 5_000 }]).blocks));
  const { file: python, args } = captureCommand(desktopDir, file);
  const child = spawn(python, args, { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  const messages: CaptureMessage[] = [];
  const read = createCaptureReader(message => messages.push(message));
  child.stdout.on('data', (chunk: Buffer) => read(chunk));
  const exited = new Promise<number | null>(done => child.once('exit', code => done(code)));
  child.stdin.write('{"op":"open"}\n');
  for (let i = 0; i < 250 && !messages.some(message => message.event === 'opened'); i++) await sleep(20);
  child.stdin.end();
  assert.equal(await exited, 0, 'the process is gone');
  assert.deepEqual(messages.filter(message => message.event !== 'block').map(message => message.event), ['idle', 'opened', 'closed', 'ended']);
});

test('a mark keeps its place among the blocks, even when EzraBot reads nothing for longer than the pipe holds', async t => {
  const file = join(tempDir(t), 'long.raw');
  writeFileSync(file, rawBytes(sound([{ silence: 20_000 }]).blocks));
  const { file: python, args } = captureCommand(desktopDir, file);
  const child = spawn(python, args, { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  const got: string[] = [];
  const read = createCaptureReader(({ event }) => { got.push(event); });
  child.stdin.write('{"op":"mark"}\n{"op":"open"}\n');
  for (let i = 0; i < 1_000 && child.stdout.readableLength === 0; i++) await sleep(10);
  // Node holds 64 KiB of it and the pipe 64 KiB more: about four seconds of blocks.
  await sleep(5_500);
  child.stdin.write('{"op":"mark"}\n');
  await sleep(100);
  child.stdout.on('data', (chunk: Buffer) => read(chunk));
  for (let i = 0; i < 100 && !got.includes('mark'); i++) await sleep(20);
  const before = got.slice(0, got.indexOf('mark')).filter(event => event === 'block').length;
  assert.equal(got.filter(event => event === 'mark').length, 1, 'no answer while the microphone is closed');
  assert.ok(before > 260 && before < 300, `${before} blocks of 20 ms before the mark`);
});

test('a mark waits for the sound captured before it that the source gives late, on the helper’s own clock', () => {
  const script = [
    'import importlib.util, json',
    `spec = importlib.util.spec_from_file_location('capture', ${JSON.stringify(join(desktopDir, 'helper/dictation-capture.py'))})`,
    'helper = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(helper)',
    'now = 0.0',
    'helper.time.monotonic = lambda: now',
    'blocks, marks = helper.Blocks(), []',
    "helper.event = lambda name: marks.append(blocks.count)",
    'helper.send = lambda kind, payload: None',
    'def feed(at, count=1):',
    '    global now',
    '    for _ in range(count):',
    '        now = at',
    '        blocks.feed(bytes(helper.BLOCK_BYTES))',
    '        at += 0.0001 if count > 1 else 0',
    // A freeze from the opening on: five late blocks come before the mark, the 15 others after it.
    'blocks.start(0.0); feed(0.4, 5); blocks.mark(); feed(now, 15); feed(0.42); frozen = marks.pop()',
    'now = 0.0; blocks.start(0.0)',
    'for i in range(20): feed(0.02 + i * 0.02)',
    'now += 0.01; blocks.mark(); feed(now + 0.01)',
    // A freeze of 300 ms. The first late block comes before the mark, the 14 others after it.
    'end = now; feed(end + 0.3); blocks.mark(); feed(now, 14); late = blocks.count; feed(now + 0.02)',
    // The source lost 200 ms: ten seconds later, nothing is late any more.
    'start = now + 0.2',
    'for i in range(501): feed(start + i * 0.02)',
    'lost = blocks.count; now += 0.01; blocks.mark(); feed(now + 0.01)',
    // The same with sound that comes in runs of ten blocks.
    'blocks.start(now)',
    'for i in range(60): now += 0.2 + (0.2 if i == 5 else 0); blocks.feed(bytes(10 * helper.BLOCK_BYTES))',
    'runs = blocks.count; blocks.mark()',
    'print(json.dumps([marks, late, lost, frozen, runs]))',
  ].join('\n');
  const [marks, late, lost, frozen, runs] = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-B', '-c', script]).toString()) as [number[], ...number[]] as [number[], number, number, number, number];
  assert.equal(marks[0], 21, 'on time: after the block that was being captured');
  assert.ok(late === 36 && marks[1]! >= late && marks[1]! <= late + 1, `${marks[1]}: after the late blocks`);
  assert.equal(marks[2], lost + 1);
  assert.ok(frozen >= 20 && frozen <= 21, `${frozen}: after the late blocks of the opening`);
  assert.equal(marks[3], runs, 'ten seconds of sound, not 500 deliveries');
});

test('SIGTERM ends the helper even while its output is full: the signal never waits for a write', async t => {
  const file = join(tempDir(t), 'long.raw');
  writeFileSync(file, rawBytes(sound([{ silence: 30_000 }]).blocks));
  const { file: python, args } = captureCommand(desktopDir, file);
  // Nobody reads its output. Node buffers 64 KiB of it, then the pipe takes 64 KiB more, 2 s of blocks: after that the
  // capture thread waits inside a write.
  const child = spawn(python, args, { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise<void>(done => child.once('exit', () => done()));
  child.stdin.write('{"op":"open"}\n');
  for (let i = 0; i < 1_000 && child.stdout.readableLength < 65_536; i++) await sleep(10);
  await sleep(3_000);
  assert.equal(child.exitCode, null, 'still open, output full');
  const askedAt = performance.now();
  child.kill('SIGTERM');
  const ended = await Promise.race([exited.then(() => performance.now() - askedAt), sleep(2_000).then(() => null)]);
  assert.notEqual(ended, null, 'the helper is gone within 2 s of SIGTERM');
});

test('stop() ends a helper that ignores SIGTERM: SIGKILL follows after a short grace', async t => {
  // A helper stuck where no Python handler runs, as inside a GStreamer call, is a process that ignores SIGTERM.
  const script = [
    'import signal, struct, sys, time',
    'signal.signal(signal.SIGTERM, signal.SIG_IGN)',
    'payload = b\'{"event": "idle"}\'',
    'sys.stdout.buffer.write(struct.pack(">IB", len(payload), 74) + payload)',
    'sys.stdout.buffer.flush()',
    'time.sleep(60)',
  ].join('\n');
  let exit: { code: number | null; protocol: boolean } | null = null;
  let idle = false;
  const capture = spawnCapture({ file: '/usr/bin/python3', args: ['-I', '-c', script] }, {}, {
    onMessage: message => { idle ||= message.event === 'idle'; },
    onExit: outcome => { exit = outcome; },
  });
  t.after(() => capture.kill());
  for (let i = 0; i < 250 && !idle; i++) await sleep(20);
  assert.ok(idle, 'the helper ignores SIGTERM from now on');
  const askedAt = performance.now();
  capture.stop();
  for (let i = 0; i < 150 && !exit; i++) await sleep(20);
  assert.notEqual(exit, null, 'the helper is gone');
  assert.ok(performance.now() - askedAt < 2_000, `gone after ${Math.round(performance.now() - askedAt)} ms`);
});

test('the reader refuses a block of another size, a block before the microphone opened, and an unknown event', () => {
  const frame = (kind: string, payload: Buffer) => {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(payload.length);
    header[4] = kind.charCodeAt(0);
    return Buffer.concat([header, payload]);
  };
  const event = (value: object) => frame('J', Buffer.from(JSON.stringify(value)));
  const got: CaptureMessage[] = [];
  const read = createCaptureReader(message => got.push(message));
  assert.equal(read(Buffer.concat([event({ event: 'opened' }), frame('P', Buffer.alloc(640)), event({ event: 'closed', blocks: 1 })])), true);
  assert.deepEqual(got.map(message => message.event), ['opened', 'block', 'closed']);
  assert.equal(createCaptureReader(() => {})(frame('P', Buffer.alloc(640))), false, 'a block before « opened »');
  assert.equal(createCaptureReader(() => {})(Buffer.concat([event({ event: 'opened' }), frame('P', Buffer.alloc(320))])), false, 'a half block');
  assert.equal(createCaptureReader(() => {})(event({ event: 'opened', extra: 1 })), false);
  assert.equal(createCaptureReader(() => {})(event({ event: 'recording' })), false);
});

test('a block the source gives while it opens never comes before « opened »', () => {
  // pipewiresrc may hand a buffer to its streaming thread while set_state(PLAYING) still returns: the helper's own Capture,
  // with a source that does so inside open().
  const script = [
    'import importlib.util',
    `spec = importlib.util.spec_from_file_location('capture', ${JSON.stringify(join(desktopDir, 'helper/dictation-capture.py'))})`,
    'helper = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(helper)',
    'class Early:',
    '    def __init__(self, blocks, lost): self.blocks = blocks',
    '    def open(self):',
    '        self.blocks.feed(bytes(helper.BLOCK_BYTES))',
    '        return True',
    '    def close(self): pass',
    'helper.threading.Thread(target=helper.write_messages, daemon=True).start()',
    'capture = helper.Capture(Early)',
    'capture.open()',
    'capture.blocks.feed(bytes(helper.BLOCK_BYTES))',
    'capture.close()',
    'helper.QUEUE.join()',
  ].join('\n');
  const output = execFileSync('/usr/bin/python3', ['-I', '-B', '-c', script]);
  const got: CaptureMessage[] = [];
  assert.equal(createCaptureReader(message => got.push(message))(output), true, 'the output keeps the protocol');
  assert.deepEqual(got.map(message => message.event), ['opened', 'block', 'closed']);
  assert.deepEqual(got.at(-1), { event: 'closed', blocks: 1 }, 'the block given before « opened » is dropped');
});
