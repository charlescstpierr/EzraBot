import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [held, lateAnswer, mcp, trace = '', ...args] = process.argv.slice(2);
const note = (event: string) => appendFileSync(trace, `${process.pid} ${event}\n`);
const answer = (id: unknown, body: object) => process.stdout.write(JSON.stringify({ id, ...body }) + '\n');

const features = Object.fromEntries(args.flatMap((arg, i) => (arg === '--disable' ? [[args[i + 1], false]] : [])));
const servers = mcp === 'mcp' ? { mcp_servers: { paper: { enabled: !args.includes('mcp_servers.paper.enabled=false') } } } : {};
const results: Record<string, object> = {
  initialize: {},
  'config/read': { config: { features, ...servers, web_search: 'disabled', skills: { include_instructions: false, max_context_tokens: 1, bundled: { enabled: false } }, project_doc_max_bytes: 0 } },
  'account/read': { account: { type: 'chatgpt' } },
  'model/list': { data: [{ id: 'fake-sol', displayName: 'Fake Sol', hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }], defaultReasoningEffort: 'low' }], nextCursor: null },
  'thread/start': { thread: { id: 'thread-1' }, model: 'fake-sol' },
  'turn/start': { turn: { id: '' } },
  'command/exec': {},
};

let waiting: unknown;
process.on('SIGTERM', () => {
  note('SIGTERM');
  if (waiting !== undefined && lateAnswer === 'ok') answer(waiting, { result: results[held ?? ''] });
  if (waiting !== undefined && lateAnswer === 'refused') answer(waiting, { error: { code: -32603, message: 'essai' } });
  waiting = undefined;
  setInterval(() => {
    if (existsSync(`${trace}.may-exit`)) process.exit(0);
  }, 100);
});

note('start');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line) as { id?: number; method: string };
  if (id === undefined) return;
  note(method);
  if (method === held) waiting = id;
  else if (results[method]) answer(id, { result: results[method] });
}).on('close', () => setTimeout(() => process.exit(1), 10_000));
