import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';

// Test-only stand-in for the `claude` CLI, driven by a scenario name.
// Mino spawns it as `node fake-claude.js <scenario> -p --output-format stream-json …` or `… <scenario> auth status --json`.
// The `mcp*` scenarios act as the CLI's MCP client: they read `--mcp-config`, expand `${VAR}` in its headers from the
// environment, list the tools of the turn's server, announce them in `system:init`, then call one.
const scenario = process.argv[2] ?? 'reply';
const args = process.argv.slice(3);
const after = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
const probe = process.env.MINO_TEST_CLAUDE_PROBE;

const FAKE_REPLY = { reply: 'Bonjour, voici la réponse.', deliverable: null };
/** The arguments the `mcp*` scenarios send with their tool call. */
const FAKE_TOOL_ARGUMENTS = { query: 'piscine samedi' };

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
  spawn(process.execPath, [process.argv[1]!, 'helper', scenario], {
    stdio: ['ignore', scenario === 'auth-held' ? 'inherit' : 'ignore', 'ignore'],
  });
  setInterval(() => {}, 1000);
}

async function helper(): Promise<void> {
  if (args[0] === 'orphan' || args[0] === 'auth-held') process.on('SIGTERM', () => {});
  const file = process.env.MINO_TEST_CLAUDE_HELPER;
  setInterval(() => { if (file && !existsSync(file)) process.exit(0); }, 50);
  if (!file) return;
  await pause(Number(process.env.MINO_TEST_CLAUDE_HELPER_DELAY_MS ?? 0));
  try {
    writeFileSync(file, String(process.pid), { flag: 'r+' });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}

async function main(): Promise<void> {
  if (scenario === 'helper') return helper();
  if (args[0] === 'auth') {
    if (scenario === 'auth-held') return hold();
    if (scenario === 'slow-auth') await pause(1000);
    emit({ loggedIn: scenario !== 'logged-out', email: 'never-read@example.invalid' });
    return;
  }
  const stdin = await readStdin();
  if (probe) {
    const env = Object.keys(process.env).filter(name => /composio|honcho/i.test(name));
    writeFileSync(probe, JSON.stringify({ args, stdin, env, token: process.env.EZRABOT_MCP_TOKEN, toolTimeout: process.env.MCP_TOOL_TIMEOUT }));
  }
  const model = after('--model');
  if (scenario.startsWith('mcp')) return mcpTurn(model);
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
  await answerWith(scenario === 'bad-output' ? { foo: 1 } : FAKE_REPLY, model);
}

/** Streams `answer` as the StructuredOutput input of the current message, then the result. */
async function answerWith(answer: unknown, model: string): Promise<void> {
  block('thinking', 0, { thinking: '' });
  delta(0, { type: 'thinking_delta', thinking: 'Je réfléchis.' });
  block('tool_use', 1, { id: 'toolu_1', name: 'StructuredOutput', input: {} });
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

type RpcReply = { result?: { tools?: { name: string }[]; content?: { text: string }[] }; error?: { message: string } };

function mcpClient() {
  const config = JSON.parse(after('--mcp-config')) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
  const server = Object.values(config.mcpServers)[0];
  if (!server) throw new Error('no MCP server in --mcp-config');
  const headers = Object.fromEntries(Object.entries(server.headers).map(([name, value]) => [name, value.replace(/\$\{(\w+)\}/g, (_, variable: string) => process.env[variable] ?? '')]));
  let id = 0;
  const post = (body: Record<string, unknown>) => fetch(server.url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
  });
  return {
    async rpc(method: string, params: unknown): Promise<RpcReply> {
      id += 1;
      return await (await post({ id, method, params })).json() as RpcReply;
    },
    async notify(method: string): Promise<void> {
      await post({ method });
    },
  };
}

const MCP_SERVERS: Record<string, unknown[]> = {
  'mcp-no-server': [],
  'mcp-other-server': [{ name: 'paper', status: 'connected' }],
  'mcp-two-servers': [{ name: 'ezrabot', status: 'connected' }, { name: 'paper', status: 'connected' }],
  'mcp-failed-server': [{ name: 'ezrabot', status: 'failed' }],
};

async function mcpTurn(model: string): Promise<void> {
  const client = mcpClient();
  await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
  await client.notify('notifications/initialized');
  const listed = (await client.rpc('tools/list', {})).result?.tools ?? [];
  const names = listed.map(tool => `mcp__ezrabot__${tool.name}`);
  // `mcp-early` calls a tool before its `system:init`, then answers with what the server said.
  const early = scenario === 'mcp-early' ? await client.rpc('tools/call', { name: listed[0]?.name, arguments: FAKE_TOOL_ARGUMENTS }) : null;
  const announced = scenario === 'mcp-extra-tool' ? [...names, 'Bash'] : scenario === 'mcp-missing-tool' ? names.slice(1) : names;
  emit({
    type: 'system', subtype: 'init', session_id: after('--session-id'), model,
    tools: ['StructuredOutput', ...announced],
    mcp_servers: MCP_SERVERS[scenario] ?? [{ name: 'ezrabot', status: 'connected' }],
  });
  if (scenario === 'mcp-extra-tool' || scenario === 'mcp-missing-tool' || scenario in MCP_SERVERS) return hold();
  if (early) return answerWith({ reply: early.result?.content?.[0]?.text ?? '', deliverable: null }, model);
  // With MINO_TEST_SERVED, the CLI announces that another model answers than the one `init` named.
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1', ...(process.env.MINO_TEST_SERVED ? { model: process.env.MINO_TEST_SERVED } : {}) } } });
  const tool = scenario === 'mcp-stream-unoffered' ? 'mcp__ezrabot__not_offered' : names[0];
  block('tool_use', 1, { id: 'toolu_0', name: tool, input: {} });
  if (scenario === 'mcp-stream-unoffered') return hold();
  delta(1, { type: 'input_json_delta', partial_json: JSON.stringify(FAKE_TOOL_ARGUMENTS) });
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: tool, input: FAKE_TOOL_ARGUMENTS }] } });
  // The real CLI calls a tool only after a model round trip: let Mino read the stream first.
  await pause(20);
  const chain = JSON.parse(process.env.MINO_TEST_TOOL_CALLS ?? '[]') as { tool: string; arguments: unknown }[];
  if (chain.length) {
    for (const { tool, arguments: args } of chain) {
      const answer = await client.rpc('tools/call', { name: tool, arguments: args }).catch(() => null);
      if (process.env.MINO_TEST_TOOL_ANSWERS) appendFileSync(process.env.MINO_TEST_TOOL_ANSWERS, JSON.stringify(answer?.result) + '\n');
    }
    return answerWith({ reply: 'Fait.', deliverable: null }, model);
  }
  const called = await client.rpc('tools/call', { name: scenario === 'mcp-unoffered' ? 'not_offered' : listed[0]?.name, arguments: FAKE_TOOL_ARGUMENTS })
    .catch(() => null);
  if (process.env.MINO_TEST_TOOL_ANSWERS) writeFileSync(process.env.MINO_TEST_TOOL_ANSWERS, JSON.stringify(called?.result));
  if (scenario === 'mcp-unoffered' || !called) return hold();
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_2' } } });
  await answerWith({ reply: called.result?.content?.[0]?.text ?? '', deliverable: null }, model);
}

void main();
