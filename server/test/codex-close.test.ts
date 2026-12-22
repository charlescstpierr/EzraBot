import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAgentEngine } from '../src/agent-engine.js';
import { composeContext } from '../src/context.js';
import { createCodexEngine } from '../src/engine.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-codex-start.js', import.meta.url));
const NEVER_HELD = 'none';

type Subject = {
  catalog(): Promise<boolean>;
  runUnusableAnswer(): Promise<unknown>;
  close(): Promise<void>;
};
type Setup = { held: string; lateAnswer?: 'ok' | 'refused' | 'silent'; mcp?: true };

const ADAPTERS: Record<string, (args: string[], dir: string) => Subject> = {
  'chat and documents': (args, workDir) => {
    const engine = createCodexEngine({ command: process.execPath, args, workDir, clientVersion: 'test' });
    const { turn } = composeContext({
      bot: { name: 'Mino', title: 'test', instructions: '', replyStyle: 'concise', contextSize: 'short' },
      memories: [], exchanges: [], request: { text: 'Bonjour', attachments: [] },
    });
    return {
      catalog: async () => (await engine.catalog()).state === 'ready',
      runUnusableAnswer: () => engine.run({
        turn, choice: { model: null, effort: null, speed: 'standard' }, signal: new AbortController().signal,
        depart: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: () => {},
      }),
      close: () => engine.close(),
    };
  },
  missions: (args, tmpDir) => {
    const engine = createAgentEngine({ command: process.execPath, args, tmpDir, clientVersion: 'test' });
    return {
      catalog: async () => (await engine.catalog()).ok,
      runUnusableAnswer: () => engine.exec({ cwd: tmpDir, argv: ['true'], sandbox: 'read-only', signal: new AbortController().signal }),
      close: () => engine.close(),
    };
  },
};

function running(pid: number): boolean {
  assert.ok(Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff, 'the fake server must report its own process');
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type Lab = Subject & {
  seen(event: string): Promise<void>;
  starts(): number;
  letExit(): void;
  leftAfterClose(): Promise<number[]>;
  end(): Promise<void>;
};

function createLab(create: (typeof ADAPTERS)[string], { held, lateAnswer = 'ok', mcp }: Setup): Lab {
  const dir = mkdtempSync(join(tmpdir(), 'mino-close-'));
  const trace = join(dir, 'trace');
  const events = () => (existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => line.split(' ')) : []);
  const count = (event: string) => events().filter(([, name]) => name === event).length;
  const alive = () => [...new Set(events().map(([pid]) => Number(pid)))].filter(running);
  const letExit = () => writeFileSync(`${trace}.may-exit`, '');
  const subject = create([fixture, held, lateAnswer, mcp ? 'mcp' : 'none', trace], dir);
  const calls: Promise<boolean>[] = [];
  return {
    ...subject,
    catalog() {
      const call = subject.catalog();
      calls.push(call);
      return call;
    },
    async seen(event) {
      for (const deadline = Date.now() + 10_000; count(event) === 0;) {
        if (Date.now() > deadline) throw new Error(`never happened: ${event}`);
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    },
    starts: () => count('start'),
    letExit,
    leftAfterClose() {
      const closed = subject.close();
      letExit();
      return closed.then(alive);
    },
    async end() {
      letExit();
      await subject.close();
      await Promise.all(calls);
    },
  };
}

test('cleanup closes the adapter without sending a signal to a PID read from the trace', async t => {
  const signals: unknown[][] = [];
  t.mock.method(process, 'kill', (...args: unknown[]) => { signals.push(args); return true; });
  let closed = 0;
  for (const trace of ['', '17 start\n', '0 start\n', '-1 start\n']) {
    const lab = createLab((args, dir) => {
      writeFileSync(join(dir, 'trace'), trace);
      return {
        catalog: async () => false,
        runUnusableAnswer: async () => {},
        close: async () => { closed++; },
      };
    }, { held: NEVER_HELD });
    await lab.end();
  }
  assert.equal(closed, 4);
  assert.deepEqual(signals, []);
});

function eachAdapter(title: string, body: (open: (setup: Setup) => Lab) => Promise<void>): void {
  for (const [name, create] of Object.entries(ADAPTERS)) {
    test(`${name}: ${title}`, async () => {
      const labs: Lab[] = [];
      try {
        await body(setup => {
          const lab = createLab(create, setup);
          labs.push(lab);
          return lab;
        });
      } finally {
        for (const lab of labs) await lab.end();
      }
    });
  }
}

eachAdapter('a close during any step of a start ends Codex before it resolves, whatever the late answer, and the start is never used', async open => {
  for (const [held, lateAnswer] of [
    ['initialize', 'ok'], ['config/read', 'ok'], ['account/read', 'ok'], ['model/list', 'ok'], ['model/list', 'refused'], ['initialize', 'silent'],
  ] as const) {
    const lab = open({ held, lateAnswer });
    const catalog = lab.catalog();
    await lab.seen(held);
    assert.deepEqual(await lab.leftAfterClose(), [], `${held}, ${lateAnswer}`);
    assert.equal(await catalog, false, `${held}, ${lateAnswer}: the call from before the close gets no connection`);
    assert.equal(lab.starts(), 1, `${held}, ${lateAnswer}`);
  }
});

eachAdapter('every close asked during a start waits for Codex to end, and every waiting call is refused with a single start', async open => {
  const lab = open({ held: 'model/list' });
  const calls = [lab.catalog(), lab.catalog(), lab.catalog()];
  await lab.seen('model/list');
  assert.deepEqual(await Promise.all([lab.leftAfterClose(), lab.leftAfterClose()]), [[], []]);
  assert.deepEqual(await Promise.all(calls), [false, false, false]);
  assert.equal(lab.starts(), 1);
});

eachAdapter('every close of a ready Codex waits for its end, and only a call made after the close starts Codex again', async open => {
  const lab = open({ held: NEVER_HELD });
  assert.equal(await lab.catalog(), true);
  const closes = [lab.leftAfterClose(), lab.leftAfterClose()];
  const during = lab.catalog();
  assert.deepEqual(await Promise.all(closes), [[], []]);
  assert.equal(await during, false, 'a call made during the close is refused');
  assert.equal(lab.starts(), 1, 'nothing starts during the close');
  assert.equal(await lab.catalog(), true);
  assert.equal(lab.starts(), 2);
});

eachAdapter('a close stops the masked restart, whether the first Codex still answers, is ending, or was replaced', async open => {
  for (const [held, event, starts] of [['config/read', 'config/read', 1], [NEVER_HELD, 'SIGTERM', 1], ['account/read', 'account/read', 2]] as const) {
    const lab = open({ held, mcp: true });
    if (starts === 2) lab.letExit();
    const catalog = lab.catalog();
    await lab.seen(event);
    assert.deepEqual(await lab.leftAfterClose(), [], event);
    assert.equal(await catalog, false, event);
    assert.equal(lab.starts(), starts, event);
  }
});

eachAdapter('a call that waited for a previous Codex to end does not start another one after a close', async open => {
  const lab = open({ held: NEVER_HELD });
  const lost = lab.runUnusableAnswer();
  await lab.seen('SIGTERM');
  const catalog = lab.catalog();
  assert.deepEqual(await lab.leftAfterClose(), []);
  assert.equal(await catalog, false);
  await lost;
  assert.equal(lab.starts(), 1);
  assert.equal(await lab.catalog(), true, 'a call made after the close may start Codex');
  assert.equal(lab.starts(), 2);
});

eachAdapter('a call made as soon as the close of an unfinished start resolves gets a new Codex', async open => {
  const lab = open({ held: NEVER_HELD, mcp: true });
  const before = lab.catalog();
  await lab.seen('SIGTERM');
  const closed = lab.close();
  lab.letExit();
  await closed;
  assert.equal(await lab.catalog(), true);
  assert.equal(await before, false);
  assert.equal(lab.starts(), 2);
});
