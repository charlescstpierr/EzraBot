import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const runner = join(repo, 'scripts/run-evals.mjs');
const MINIMUMS: Record<string, number> = { approval: 6, web: 6, admission: 5, context: 4, continuity: 5, skills: 5, events: 3, routines: 3, memory: 3, channels: 3 };

type Result = { id: string; category: string; status: 'pass' | 'fail'; evidence?: unknown; error?: string };
type Report = { total: number; passed: number; failed: number; passRate: number; categories: Record<string, { total: number; passed: number; failed: number }>; results: Result[] };
type Harness = {
  runEvals(cases: unknown[], options?: { timeoutMs?: number }): Promise<Report>;
  allPassed(report: Report): boolean;
  toMarkdown(report: Report): string;
};

/** The runner in its own process, with its own temporary folder so a leftover is visible. */
function run(...args: string[]) {
  const temp = mkdtempSync(join(tmpdir(), 'mino-evals-run-'));
  const child = spawnSync(process.execPath, [runner, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, TMPDIR: temp }, timeout: 120_000 });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr, leftovers: readdirSync(temp) };
}

test('the whole suite passes against the compiled server, covers every category, writes both scorecards and leaves no temporary folder', () => {
  const out = mkdtempSync(join(tmpdir(), 'mino-evals-out-'));
  const result = run('--json', '--out', join(out, 'bilan'));
  assert.equal(result.status, 0, result.stderr || result.stdout.slice(-2000));
  const report = JSON.parse(result.stdout) as Report;
  assert(report.total >= 55, `${report.total} cases`);
  assert.deepEqual([report.failed, report.passRate], [0, 100], report.results.filter(r => r.status === 'fail').map(r => `${r.id}: ${r.error}`).join('\n'));
  for (const [category, minimum] of Object.entries(MINIMUMS)) assert((report.categories[category]?.passed ?? 0) >= minimum, category);
  assert.equal(new Set(report.results.map(r => r.id)).size, report.total, 'case ids are unique');
  assert.deepEqual(result.leftovers, []);

  const saved = JSON.parse(readFileSync(join(out, 'bilan', 'scorecard.json'), 'utf8')) as Report;
  assert.deepEqual([saved.total, saved.passed], [report.total, report.passed]);
  const markdown = readFileSync(join(out, 'bilan', 'scorecard.md'), 'utf8');
  assert.match(markdown, new RegExp(`${report.passed}/${report.total} réussis \\(100 %\\)`));
  assert.equal(markdown.match(/^\| PASS \|/gm)?.length, report.total);
});

test('a category filter runs only that category; an unknown category or option exits 2 before running anything', () => {
  const skills = run('--json', '--category', 'skills');
  assert.equal(skills.status, 0, skills.stderr);
  const report = JSON.parse(skills.stdout) as Report;
  assert.deepEqual(Object.keys(report.categories), ['skills']);
  assert(report.total >= 5);

  const unknown = run('--category', 'inexistante');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Catégorie inconnue/);
  assert.equal(unknown.stdout, '');
  const option = run('--verbose');
  assert.equal(option.status, 2);
  assert.match(option.stderr, /Usage/);
});

test('the harness reports a failure, a timeout and a failed cleanup with their messages, and cleans every case folder', async () => {
  const harness = await import(new URL('../../../evals/lib/harness.mjs', import.meta.url).href) as Harness;
  const folders: string[] = [];
  const keep = (context: { tempDir(prefix: string): string }) => {
    const dir = context.tempDir('harness');
    folders.push(dir);
    return dir;
  };
  const report = await harness.runEvals([
    { id: 'pass', category: 'a', title: 'passe', run: (context: { tempDir(prefix: string): string }) => ({ dir: keep(context) }) },
    { id: 'fail', category: 'a', title: 'échoue', run: (context: { tempDir(prefix: string): string }) => { keep(context); throw new Error('preuve absente'); } },
    { id: 'hang', category: 'b', title: 'bloque', run: (context: { tempDir(prefix: string): string }) => { keep(context); return new Promise(() => {}); } },
    { id: 'cleanup', category: 'b', title: 'nettoyage', run: (context: { defer(cleanup: () => void): void }) => { context.defer(() => { throw new Error('fermeture impossible'); }); } },
  ], { timeoutMs: 50 });
  assert.deepEqual(report.results.map(r => [r.id, r.status]), [['pass', 'pass'], ['fail', 'fail'], ['hang', 'fail'], ['cleanup', 'fail']]);
  assert.match(report.results[1]?.error ?? '', /preuve absente/);
  assert.match(report.results[2]?.error ?? '', /dépasse 50 ms/);
  assert.match(report.results[3]?.error ?? '', /nettoyage : fermeture impossible/);
  assert.deepEqual([report.total, report.passed, report.failed, report.passRate], [4, 1, 3, 25]);
  assert.deepEqual(report.categories, { a: { total: 2, passed: 1, failed: 1 }, b: { total: 2, passed: 0, failed: 2 } });
  assert.equal(harness.allPassed(report), false);
  assert.equal(harness.allPassed(await harness.runEvals([])), false, 'an empty run never counts as a pass');
  assert.deepEqual(folders.filter(dir => existsSync(dir)), [], 'every case folder is removed, passed, failed or timed out');
  assert.match(harness.toMarkdown(report), /\| FAIL \| fail — échoue \| a \|/);
});

test('regression: an empty --category or --out, or an --out that cannot be written, exits 2 with a French message', () => {
  for (const args of [['--category='], ['--out=']]) {
    const result = run(...args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /vide/);
    assert.equal(result.stdout, '');
  }
  const out = mkdtempSync(join(tmpdir(), 'mino-evals-out-'));
  const file = join(out, 'fichier');
  writeFileSync(file, 'pas un dossier');
  for (const target of [join(file, 'bilan.json'), join(file, 'bilan')]) {
    const result = run('--category', 'skills', '--out', target);
    assert.equal(result.status, 2, `${target}: ${result.stderr}`);
    assert.match(result.stderr, /Impossible d’écrire le bilan/);
    assert.doesNotMatch(result.stderr, /\n\s+at /, 'no stack trace');
    assert.deepEqual(result.leftovers, []);
  }
});

test('regression: a case that resumes after its timeout cannot create a folder that outlives the cleanup', async () => {
  const harness = await import(new URL('../../../evals/lib/harness.mjs', import.meta.url).href) as Harness;
  const prefix = `late-${process.pid}-${Date.now()}`;
  let late: Promise<string> | undefined;
  const report = await harness.runEvals([
    {
      id: 'late', category: 'a', title: 'reprend après le délai',
      run: (context: { tempDir(prefix: string): string }) => {
        late = new Promise(resolve => setTimeout(() => {
          try { resolve(`créé : ${context.tempDir(prefix)}`); } catch (error) { resolve(`refusé : ${(error as Error).message}`); }
        }, 100));
        return late.then(() => new Promise(() => {}));
      },
    },
  ], { timeoutMs: 30 });
  assert.equal(report.results[0]?.status, 'fail');
  const outcome = await late;
  assert.match(outcome ?? '', /^refusé : /);
  assert.deepEqual(readdirSync(tmpdir()).filter(name => name.startsWith(`ezrabot-eval-${prefix}-`)), [], 'no folder leaks after the timeout');
});

const LIVE_IDS = ['live-structured-reply', 'live-instruction-following', 'live-context-recall', 'live-document-draft', 'live-read-tool-use'];
const SECRET = 'sk-test-eval-secret';
const USAGE = { prompt_tokens: 1000, completion_tokens: 50 };
const COST_PER_REQUEST_MICROS = Math.ceil(USAGE.prompt_tokens * 1.25) + Math.ceil(USAGE.completion_tokens * 10);

type LiveResult = Result & { provider: string; model: string; durationMs: number; requests: number; inputTokens: number; outputTokens: number; costUsdMicros: number; unknownCostCount: number };
type LiveReport = Omit<Report, 'results'> & {
  results: LiveResult[];
  live: { provider: string; model: string | null; maxUsd: number; budgetReached: boolean; totals: { requests: number; inputTokens: number; outputTokens: number; costUsdMicros: number; costUsd: number; unknownCostCount: number } };
};
type Seen = { url: string; authorization: string | undefined; xApiKey: string | undefined; body: { model?: string; tools?: unknown[]; system?: string; messages?: { role: string; content: unknown }[] } };

/** Without blocking this process, so a fake provider served here can answer it. */
function runLive(env: Record<string, string>, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string; leftovers: string[] }> {
  const temp = mkdtempSync(join(tmpdir(), 'mino-evals-live-'));
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|MINO_(OPENAI|ANTHROPIC|GEMINI|LOCAL)_)/.test(name)));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runner, '--live', ...args], { cwd: repo, env: { ...base, ...env, TMPDIR: temp } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('error', reject);
    child.on('close', status => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, leftovers: readdirSync(temp) });
    });
  });
}

const text = (content: unknown): string => (typeof content === 'string' ? content : JSON.stringify(content ?? ''));

async function fakeModel(models: string[], options: { echoSecret?: string; mode?: 'openai' | 'anthropic'; highCostOnTool?: boolean; twoToolRounds?: boolean } = {}) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const body = (chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) as Seen['body'];
      seen.push({ url: req.url ?? '', authorization: req.headers.authorization, xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined, body });
      if (req.method === 'GET' && req.url === '/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: models.map(id => ({ id })) }));
        return;
      }
      if (options.mode === 'anthropic') {
        const system = text(body.system);
        const messages = body.messages ?? [];
        const input = text(messages[0]?.content);
        const toolResultMsg = messages.find(message => Array.isArray(message.content) && message.content.some(block => (block as { type?: string }).type === 'tool_result'));
        const tool = (body.tools?.[0] as { name?: string } | undefined)?.name;
        const sendAnthropic = (events: [string, unknown][]) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const [ev, payload] of events) res.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`);
          res.end();
        };
        const sayText = (reply: string): [string, unknown][] => [
          ['message_start', { type: 'message_start', message: { id: 'msg_eval', model: 'claude-sonnet-5-5', usage: { input_tokens: USAGE.prompt_tokens, output_tokens: 1 } } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: JSON.stringify({ reply, deliverable: null }) } }],
          ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: USAGE.completion_tokens } }],
          ['message_stop', { type: 'message_stop' }],
        ];
        if (toolResultMsg) {
          const code = /CODE-\d+-EVAL/.exec(text(toolResultMsg.content))?.[0] ?? 'introuvable';
          sendAnthropic(sayText(`Le code du projet Orion est ${code}.`));
        } else if (tool && input.includes('annuaire')) {
          sendAnthropic([
            ['message_start', { type: 'message_start', message: { id: 'msg_tool', model: 'claude-sonnet-5-5', usage: { input_tokens: USAGE.prompt_tokens, output_tokens: 1 } } }],
            ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: tool, input: {} } }],
            ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"projet":"Orion"}' } }],
            ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: USAGE.completion_tokens } }],
            ['message_stop', { type: 'message_stop' }],
          ]);
        } else if (system.includes('[EZRA-OK]')) sendAnthropic(sayText('[EZRA-OK] La capitale du Canada est Ottawa.'));
        else if (input.includes('Compte rendu')) sendAnthropic(sayText('# Compte rendu\n- Point un\n- Point deux'));
        else if (input.includes('Quel est le code de mon casier')) sendAnthropic(sayText(/casier est (\d+)/.exec(input)?.[1] ?? 'Je ne sais pas.'));
        else if (input.includes('Retiens ce fait')) sendAnthropic(sayText('Noté'));
        else sendAnthropic(sayText('Un tableur sert à calculer et à ranger des données en tableaux.'));
        return;
      }

      const messages = body.messages ?? [];
      const system = text(messages[0]?.content);
      const input = text(messages[1]?.content);
      const toolResults = messages.filter(message => message.role === 'tool');
      const toolResult = toolResults.at(-1);
      const tool = (body.tools?.[0] as { function?: { name?: string } } | undefined)?.function?.name;
      const say = (reply: string) => [{ ...(options.echoSecret ? { model: `served-${options.echoSecret}` } : {}), choices: [{ index: 0, delta: { content: JSON.stringify({ reply, deliverable: null }) } }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }];
      let events: unknown[];
      let usage: { prompt_tokens: number; completion_tokens: number } = USAGE;
      if (options.echoSecret) {
        events = say(`Fuite simulée ${options.echoSecret}`);
      } else if (options.twoToolRounds && tool && toolResults.length === 1) {
        events = [
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_eval_2', type: 'function', function: { name: tool, arguments: '{"projet":"Orion"}' } }] } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        ];
      } else if (toolResult) events = say(`Le code du projet Orion est ${/CODE-\d+-EVAL/.exec(text(toolResult.content))?.[0] ?? 'introuvable'}.`);
      else if (tool && input.includes('annuaire')) {
        if (options.highCostOnTool) usage = { prompt_tokens: 1_000_000, completion_tokens: 1_000 };
        events = [
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_eval_1', type: 'function', function: { name: tool, arguments: '{"projet":' } }] } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Orion"}' } }] } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        ];
      } else if (system.includes('[EZRA-OK]')) events = say('[EZRA-OK] La capitale du Canada est Ottawa.');
      else if (input.includes('Compte rendu')) events = say('# Compte rendu\n- Premier point\n- Second point');
      else if (input.includes('Quel est le code de mon casier')) events = say(/casier est (\d+)/.exec(input)?.[1] ?? 'Je ne sais pas.');
      else if (input.includes('Retiens ce fait')) events = say('Noté');
      else events = say('Un tableur sert à calculer et à ranger des données en tableaux.');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [...events, { choices: [], usage }]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>(resolve => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

test('--live: no provider, an unknown provider, a missing key, a bad budget or a live option without --live exits 2 before any call', async () => {
  const fake = await fakeModel(['fake-local']);
  try {
    const cases: [string[], Record<string, string>, RegExp][] = [
      [[], {}, /--live exige --provider/],
      [['--provider', 'mistral'], {}, /Fournisseur inconnu : « mistral »/],
      [['--provider', 'openai'], { MINO_OPENAI_BASE_URL: fake.baseUrl }, /Configuration du fournisseur invalide : MINO_OPENAI_BASE_URL exige OPENAI_API_KEY/],
      [['--provider', 'openai'], {}, /« openai » n’est pas configuré\. Définissez OPENAI_API_KEY/],
      [['--provider', 'anthropic'], { OPENAI_API_KEY: SECRET }, /Définissez ANTHROPIC_API_KEY/],
      [['--provider', 'gemini'], {}, /Définissez GEMINI_API_KEY/],
      [['--provider', 'local'], {}, /Définissez MINO_LOCAL_BASE_URL/],
      [['--provider', 'openai', '--max-usd', 'abc'], { OPENAI_API_KEY: SECRET, MINO_OPENAI_BASE_URL: fake.baseUrl }, /--max-usd doit être un montant positif/],
      [['--provider', 'openai', '--max-usd=0'], { OPENAI_API_KEY: SECRET, MINO_OPENAI_BASE_URL: fake.baseUrl }, /--max-usd doit être un montant positif/],
      [['--provider', 'openai', '--model', 'a..b'], { OPENAI_API_KEY: SECRET, MINO_OPENAI_BASE_URL: fake.baseUrl }, /Identifiant de modèle invalide/],
      [['--provider', 'openai', '--category', 'skills'], { OPENAI_API_KEY: SECRET }, /--category ne s’applique pas à --live/],
    ];
    for (const [args, env, message] of cases) {
      const result = await runLive(env, ...args);
      assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
      assert.match(result.stderr, message);
      assert.equal(result.stdout, '');
      assert.doesNotMatch(result.stderr, new RegExp(SECRET), 'the key is never printed');
      assert.doesNotMatch(result.stderr, /\n\s+at /, 'no stack trace');
      assert.deepEqual(result.leftovers, []);
    }
    for (const args of [['--provider', 'openai'], ['--model', 'gpt-5'], ['--max-usd', '1']]) {
      const plain = run(...args);
      assert.equal(plain.status, 2, `${args.join(' ')} without --live`);
      assert.match(plain.stderr, new RegExp(`--${args[0]?.slice(2)} exige --live`));
    }
    assert.deepEqual(fake.seen, [], 'no request ever reached the provider');
  } finally {
    await fake.close();
  }
});

test('--live --provider openai runs the five real tasks through the store, the API engine, the action desk and the worker, with tokens, cost and latency, and never leaks the key', async () => {
  const fake = await fakeModel([]);
  const out = mkdtempSync(join(tmpdir(), 'mino-evals-live-out-'));
  try {
    const result = await runLive({ OPENAI_API_KEY: SECRET, MINO_OPENAI_BASE_URL: fake.baseUrl }, '--provider', 'openai', '--json', '--out', join(out, 'bilan'));
    assert.equal(result.status, 0, result.stderr || result.stdout.slice(-3000));
    const report = JSON.parse(result.stdout) as LiveReport;
    assert.deepEqual(report.results.map(r => [r.id, r.status]), LIVE_IDS.map(id => [id, 'pass']), report.results.map(r => `${r.id}: ${r.error ?? ''}`).join('\n'));
    assert.deepEqual(Object.keys(report.categories), ['live']);
    const perCase = Object.fromEntries(report.results.map(r => [r.id, r]));
    const expectedRequests: Record<string, number> = {
      'live-structured-reply': 1,
      'live-instruction-following': 1,
      'live-context-recall': 2,
      'live-document-draft': 1,
      'live-read-tool-use': 2,
    };
    assert.deepEqual(
      Object.fromEntries(LIVE_IDS.map(id => [id, perCase[id]?.requests])),
      expectedRequests,
    );
    for (const r of report.results) {
      assert.deepEqual([r.provider, r.model, r.inputTokens, r.outputTokens, r.costUsdMicros, r.unknownCostCount], ['openai', 'gpt-5.1', USAGE.prompt_tokens * r.requests, USAGE.completion_tokens * r.requests, COST_PER_REQUEST_MICROS * r.requests, 0], r.id);
      assert(r.durationMs > 0, `${r.id} has a latency`);
    }
    assert.deepEqual(perCase['live-read-tool-use']?.evidence, { toolCalls: 1, matchedProject: 'orion', audited: 1 });
    assert.deepEqual(report.live, {
      provider: 'openai', model: 'gpt-5.1', maxUsd: 0.25, budgetReached: false,
      totals: { requests: 7, inputTokens: 7000, outputTokens: 350, costUsdMicros: 7 * COST_PER_REQUEST_MICROS, unknownUsageCount: 0, unknownCostCount: 0, costUsd: Number(((7 * COST_PER_REQUEST_MICROS) / 1_000_000).toFixed(6)) },
    });

    const chats = fake.seen.filter(request => request.url === '/chat/completions');
    assert.equal(chats.length, 7);
    assert(chats.every(request => request.authorization === `Bearer ${SECRET}`), 'the key from the environment reached the provider');
    const toolRound = chats.find(request => request.body.messages?.some(message => message.role === 'tool'));
    assert.match(text(toolRound?.body.messages?.find(message => message.role === 'tool')?.content), /CODE-42-EVAL/, 'the tool result went back to the model');
    const recall = chats.find(request => text(request.body.messages?.[1]?.content).includes('Quel est le code de mon casier'));
    assert.match(text(recall?.body.messages?.[1]?.content), /7319/, 'the second turn carries the first one as history');

    const saved = JSON.parse(readFileSync(join(out, 'bilan', 'scorecard.json'), 'utf8')) as LiveReport;
    assert.deepEqual(saved.live, report.live);
    const markdown = readFileSync(join(out, 'bilan', 'scorecard.md'), 'utf8');
    assert.match(markdown, /5\/5 réussis \(100 %\)/);
    assert.match(markdown, /## Fournisseur réel/);
    assert.match(markdown, /- Total : 7 requête\(s\), 7000 jetons en entrée, 350 en sortie, 0\.012250 \$/);
    assert.match(markdown, /\| live-read-tool-use \| gpt-5\.1 \| [\d.]+ ms \| 2 \| 2000 \| 100 \| 0\.003500 \|/);
    for (const output of [result.stdout, result.stderr, JSON.stringify(saved), markdown]) assert(!output.includes(SECRET), 'the key never reaches an output');
    assert.deepEqual(result.leftovers, []);
  } finally {
    await fake.close();
  }
});

test('--live --max-usd refuses to launch a request whose worst-case cost bound would pass the ceiling', async () => {
  const fake = await fakeModel([]);
  try {
    const tooTight = await runLive({ OPENAI_API_KEY: SECRET, MINO_OPENAI_BASE_URL: fake.baseUrl }, '--provider', 'openai', '--model', 'gpt-5.1', '--max-usd', '0.01');
    assert.equal(tooTight.status, 1, tooTight.stderr);
    assert.match(tooTight.stdout, /Budget atteint/);
    assert.equal(fake.seen.length, 0, 'no request leaves when even one worst-case bound passes --max-usd');

    const result = await runLive({ OPENAI_API_KEY: SECRET, MINO_OPENAI_BASE_URL: fake.baseUrl }, '--provider', 'openai', '--model', 'gpt-5.1', '--max-usd', '0.029');
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /PASS {2}live-structured-reply/);
    assert.match(result.stdout, /PASS {2}live-instruction-following/);
    assert.match(result.stdout, /FAIL {2}live-context-recall/);
    assert.match(result.stdout, /Budget --max-usd atteint/);
    assert.equal(fake.seen.length, 3, 'stops mid-case before turn 2 of live-context-recall once spent + next bound would cross 0.029');
    assert(!result.stdout.includes(SECRET) && !result.stderr.includes(SECRET));
    assert.deepEqual(result.leftovers, []);
  } finally {
    await fake.close();
  }

  const toolFake = await fakeModel([], { highCostOnTool: true });
  try {
    const toolStopped = await runLive({ OPENAI_API_KEY: SECRET, MINO_OPENAI_BASE_URL: toolFake.baseUrl }, '--provider', 'openai', '--model', 'gpt-5.1', '--max-usd', '0.05', '--json');
    assert.equal(toolStopped.status, 1);
    const report = JSON.parse(toolStopped.stdout) as LiveReport;
    assert.equal(report.live.budgetReached, true);
    const toolCase = report.results.find(r => r.id === 'live-read-tool-use');
    assert.equal(toolCase?.status, 'fail');
    assert.equal(toolCase?.requests, 1, 'continuation after tool call must be blocked before leaving');
    assert.equal(toolFake.seen.filter(r => r.body.messages?.some(m => m.role === 'tool')).length, 0);
    assert.deepEqual(toolStopped.leftovers, []);
  } finally {
    await toolFake.close();
  }

  const twoRoundsFake = await fakeModel([], { twoToolRounds: true });
  try {
    const okTwoRounds = await runLive({ OPENAI_API_KEY: SECRET, MINO_OPENAI_BASE_URL: twoRoundsFake.baseUrl }, '--provider', 'openai', '--model', 'gpt-5.1', '--max-usd', '0.25', '--json');
    assert.equal(okTwoRounds.status, 0, okTwoRounds.stderr || okTwoRounds.stdout.slice(-2000));
    const report = JSON.parse(okTwoRounds.stdout) as LiveReport;
    const toolCase = report.results.find(r => r.id === 'live-read-tool-use');
    assert.equal(toolCase?.status, 'pass');
    assert.equal(toolCase?.requests, 3, 'two consecutive tool rounds produce 3 requests with distinct roundNo permits');
    assert.deepEqual(okTwoRounds.leftovers, []);
  } finally {
    await twoRoundsFake.close();
  }
});

test('--live never copies a key echoed back by a provider into stdout, stderr or scorecards', async () => {
  const fake = await fakeModel([], { echoSecret: SECRET });
  const out = mkdtempSync(join(tmpdir(), 'mino-evals-live-redact-'));
  try {
    const result = await runLive({ OPENAI_API_KEY: SECRET, MINO_OPENAI_BASE_URL: fake.baseUrl }, '--provider', 'openai', '--json', '--out', join(out, 'bilan'));
    assert.equal(result.status, 1);
    const savedJson = readFileSync(join(out, 'bilan', 'scorecard.json'), 'utf8');
    const savedMd = readFileSync(join(out, 'bilan', 'scorecard.md'), 'utf8');
    for (const output of [result.stdout, result.stderr, savedJson, savedMd]) {
      assert(!output.includes(SECRET), 'an echoed secret must never appear in any output');
    }
    assert.deepEqual(result.leftovers, []);
  } finally {
    await fake.close();
  }
});

test('--live --provider anthropic runs all five tasks over Anthropic SSE with tokens and cost', async () => {
  const fake = await fakeModel([], { mode: 'anthropic' });
  try {
    const result = await runLive({ ANTHROPIC_API_KEY: SECRET, MINO_ANTHROPIC_BASE_URL: fake.baseUrl }, '--provider', 'anthropic', '--json');
    assert.equal(result.status, 0, result.stderr || result.stdout.slice(-3000));
    const report = JSON.parse(result.stdout) as LiveReport;
    assert.deepEqual(report.results.map(r => [r.id, r.status]), LIVE_IDS.map(id => [id, 'pass']), report.results.map(r => `${r.id}: ${r.error ?? ''}`).join('\n'));
    assert.equal(report.live.provider, 'anthropic');
    assert.equal(report.live.totals.requests, 7);
    assert(report.live.totals.costUsdMicros > 0);
    assert(fake.seen.every(request => request.xApiKey === SECRET));
    assert(!result.stdout.includes(SECRET) && !result.stderr.includes(SECRET));
    assert.deepEqual(result.leftovers, []);
  } finally {
    await fake.close();
  }
});

test('--live --provider local runs on a loopback OpenAI-compatible server without a key, at zero cost', async () => {
  const fake = await fakeModel(['fake-local:1b']);
  try {
    const result = await runLive({ MINO_LOCAL_BASE_URL: fake.baseUrl }, '--provider', 'local', '--json');
    assert.equal(result.status, 0, result.stderr || result.stdout.slice(-3000));
    const report = JSON.parse(result.stdout) as LiveReport;
    assert.deepEqual(report.results.map(r => [r.id, r.status]), LIVE_IDS.map(id => [id, 'pass']), report.results.map(r => `${r.id}: ${r.error ?? ''}`).join('\n'));
    for (const r of report.results) assert.deepEqual([r.provider, r.model, r.costUsdMicros, r.unknownCostCount], ['local', 'fake-local:1b', 0, 0], r.id);
    assert.deepEqual([report.live.provider, report.live.totals.requests, report.live.totals.inputTokens, report.live.totals.costUsdMicros, report.live.totals.costUsd], ['local', 7, 7000, 0, 0]);
    const chats = fake.seen.filter(request => request.url === '/chat/completions');
    assert.equal(chats.length, 7);
    assert(fake.seen.every(request => request.authorization === undefined), 'no key, no authorization header');
    assert(chats.every(request => request.body.model === 'fake-local:1b'));
    assert.deepEqual(result.leftovers, []);
  } finally {
    await fake.close();
  }
});
