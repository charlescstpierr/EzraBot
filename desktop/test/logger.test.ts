import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLogger, LOG_FILE } from '../src/logger';
import { tempDir } from './support';

function captured() {
  const lines: string[] = [];
  return { lines, stdout: { write: (text: string) => lines.push(text) } };
}

const records = (path: string) => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);

test('a desktop line reaches stdout at once and the private log file without blocking the caller', async t => {
  const dir = join(tempDir(t), 'logs');
  const out = captured();
  const logger = createLogger(dir, { stdout: out.stdout });
  logger.writeDesktop({ event: 'backend-ready', pid: 42 });
  assert.equal(out.lines.length, 1);
  assert.deepEqual({ ...JSON.parse(out.lines[0]!), at: 'x' }, { at: 'x', source: 'desktop', event: 'backend-ready', pid: 42 });
  assert.equal(existsSync(join(dir, LOG_FILE)), false, 'the file write waits for a later tick');

  await logger.flush();
  assert.equal(logger.file, join(dir, LOG_FILE));
  assert.deepEqual(records(join(dir, LOG_FILE)).map(({ at, ...rest }) => rest), [{ source: 'desktop', event: 'backend-ready', pid: 42 }]);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, LOG_FILE)).mode & 0o777, 0o600);
});

test('server lines go to the file only: JSON objects as written, plain text wrapped', async t => {
  const dir = tempDir(t);
  const out = captured();
  const logger = createLogger(dir, { stdout: out.stdout });
  logger.writeServer('{"event":"ready","url":"http://127.0.0.1:4318"}');
  logger.writeServer('Error: panne synthétique   ');
  logger.writeServer('[1,2]');
  logger.writeServer('   ');
  await logger.flush();
  assert.deepEqual(out.lines, [], 'no server noise on the desktop stdout');
  const lines = records(join(dir, LOG_FILE));
  assert.deepEqual(lines[0], { event: 'ready', url: 'http://127.0.0.1:4318' });
  assert.deepEqual({ ...lines[1], at: 'x' }, { at: 'x', source: 'server', text: 'Error: panne synthétique' });
  assert.deepEqual({ ...lines[2], at: 'x' }, { at: 'x', source: 'server', text: '[1,2]' });
  assert.equal(lines.length, 3);
});

test('the log rotates past its size limit and keeps two backups', async t => {
  const dir = tempDir(t);
  const logger = createLogger(dir, { maxBytes: 300, stdout: { write: () => true } });
  for (let n = 0; n < 20; n++) {
    logger.writeServer(JSON.stringify({ event: 'tick', n, pad: 'x'.repeat(80) }));
    await logger.flush();
  }
  const file = join(dir, LOG_FILE);
  for (const path of [file, `${file}.1`, `${file}.2`]) assert.ok(statSync(path).size <= 300, `${path} stays under the limit`);
  assert.equal(existsSync(`${file}.3`), false);
  const kept = [...records(`${file}.2`), ...records(`${file}.1`), ...records(file)].map(line => line.n);
  assert.deepEqual(kept, Array.from({ length: kept.length }, (_, i) => 20 - kept.length + i), 'the newest lines survive, in order');
});

test('lines written in one burst all land, and a later logger continues the same file', async t => {
  const dir = tempDir(t);
  const first = createLogger(dir, { stdout: { write: () => true } });
  for (let n = 0; n < 500; n++) first.writeServer(JSON.stringify({ n }));
  await first.flush();
  const second = createLogger(dir, { stdout: { write: () => true } });
  second.writeServer('{"n":500}');
  await second.flush();
  assert.deepEqual(records(join(dir, LOG_FILE)).map(line => line.n), Array.from({ length: 501 }, (_, i) => i));
});

test('without a log folder, or with a folder that cannot be written, desktop lines still reach stdout', async t => {
  const out = captured();
  const logger = createLogger(null, { stdout: out.stdout });
  logger.writeDesktop({ event: 'second-instance' });
  await logger.flush();
  assert.equal(logger.file, null);
  assert.equal(out.lines.length, 1);

  const blocked = join(tempDir(t), 'file-not-dir');
  mkdirSync(join(blocked, LOG_FILE), { recursive: true });
  const broken = createLogger(blocked, { stdout: out.stdout });
  broken.writeDesktop({ event: 'still-alive' });
  await broken.flush();
  assert.equal(out.lines.length, 2, 'a failed file write does not throw');
});
