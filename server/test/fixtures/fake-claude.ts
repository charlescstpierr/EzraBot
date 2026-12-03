import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

// Test-only stand-in for the `claude` CLI, driven by a scenario name.
// Mino spawns it as `node fake-claude.js <scenario> -p --output-format stream-json …` or `… <scenario> auth status --json`.
const scenario = process.argv[2] ?? 'reply';
const args = process.argv.slice(3);
const after = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
const probe = process.env.MINO_TEST_CLAUDE_PROBE;

const FAKE_REPLY = { reply: 'Bonjour, voici la réponse.', deliverable: null };

const emit = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const block = (type: string, index: number, extra: Record<string, unknown> = {}) =>
  emit({ type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type, ...extra } } });
const delta = (index: number, value: Record<string, unknown>) => emit({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: value } });

async function readStdin(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) text += String(chunk);
  return text;
}

/**
 * Starts a helper that writes its PID once ready. `orphan`: the CLI exits on SIGTERM but its helper ignores it.
 * `auth-held`: the helper also holds the CLI output open.
 */
function hold(): void {
  if (scenario === 'stubborn') process.on('SIGTERM', () => {});
  const deaf = scenario === 'orphan' || scenario === 'auth-held' ? 'process.on("SIGTERM", () => {});' : '';
  const ready = 'if (process.env.MINO_TEST_CLAUDE_HELPER) require("node:fs").writeFileSync(process.env.MINO_TEST_CLAUDE_HELPER, String(process.pid));';
  spawn(process.execPath, ['-e', `${deaf} ${ready} setInterval(() => {}, 1000)`], {
    stdio: ['ignore', scenario === 'auth-held' ? 'inherit' : 'ignore', 'ignore'],
  });
  setInterval(() => {}, 1000);
}

async function main(): Promise<void> {
  if (args[0] === 'auth') {
    if (scenario === 'auth-held') return hold();
    if (scenario === 'slow-auth') await pause(1000);
    emit({ loggedIn: scenario !== 'logged-out', email: 'never-read@example.invalid' });
    return;
  }
  const stdin = await readStdin();
  if (probe) {
    const env = Object.keys(process.env).filter(name => /composio|honcho/i.test(name));
    writeFileSync(probe, JSON.stringify({ args, stdin, env }));
  }
  const model = after('--model');
  if (scenario === 'bad-init') emit({ type: 'system', subtype: 'init', session_id: after('--session-id'), model });
  else if (scenario !== 'no-init') emit({
    type: 'system', subtype: 'init', session_id: after('--session-id'),
    tools: scenario === 'unsafe-tools' ? ['StructuredOutput', 'Bash'] : ['StructuredOutput'],
    mcp_servers: scenario === 'unsafe-mcp' ? [{ name: 'paper', status: 'connected' }] : [],
    model: scenario === 'other-model' ? 'claude-other' : model,
  });
  if (['unsafe-tools', 'unsafe-mcp', 'other-model', 'hang', 'stubborn', 'orphan'].includes(scenario)) return hold();
  if (scenario === 'exit') return;
  if (scenario === 'auth-error') {
    emit({ type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } });
    emit({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
    process.exitCode = 1;
    return;
  }
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1' } } });
  if (scenario === 'tool') {
    block('tool_use', 0, { id: 'toolu_1', name: 'Bash', input: {} });
    return hold();
  }
  if (scenario === 'draft') {
    block('text', 0, { text: '' });
    delta(0, { type: 'text_delta', text: JSON.stringify({ reply: 'Un brouillon que la CLI va redemander.', deliverable: null }) });
    emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_2' } } });
  }
  block('thinking', 0, { thinking: '' });
  delta(0, { type: 'thinking_delta', thinking: 'Je réfléchis.' });
  block('tool_use', 1, { id: 'toolu_1', name: 'StructuredOutput', input: {} });
  const answer = scenario === 'bad-output' ? { foo: 1 } : FAKE_REPLY;
  const json = JSON.stringify(answer);
  for (let at = 0; at < json.length; at += 8) {
    delta(1, { type: 'input_json_delta', partial_json: json.slice(at, at + 8) });
    await pause(2);
  }
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: answer }] } });
  emit({
    type: 'result', subtype: 'success', is_error: false, result: json, structured_output: answer,
    usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 7, output_tokens_details: { thinking_tokens: 3 } },
    modelUsage: { [model]: { contextWindow: 200_000 } },
  });
}

void main();
