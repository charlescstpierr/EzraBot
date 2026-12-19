import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createDecisionModel, DECISION_CHECK_REQUEST, type DecisionSettings } from '../src/decision-model.js';
import { png } from './fixtures/documents.js';

// Every key here is synthetic.
const KEY = 'sk-or-decision-synthetique-0123456789';

type Seen = { url: string; headers: IncomingHttpHeaders; raw: string };

/** A local OpenAI-compatible service: each request gets the next answer, and every request is kept whole. */
async function startDecisionService(answers: ((res: ServerResponse) => void)[]) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, raw: Buffer.concat(chunks).toString('utf8') });
      const answer = answers[seen.length - 1];
      if (answer) answer(res);
      else res.writeHead(500).end();
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return {
    seen,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

/** A Chat Completions answer whose message is `content`, served by `model`. */
const completion = (content: string, model = 'fournisseur/petit-modele-2026') => (res: ServerResponse) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: 'cmpl-1', model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
};

const settingsFor = (baseUrl: string, screenshots = false): DecisionSettings => ({ baseUrl, apiKey: KEY, model: 'fournisseur/petit-modele', screenshots });

test('the decision model picks a ref in the closed list or abstains; the key reaches only the Authorization header', async t => {
  const service = await startDecisionService([completion('{"choice":"b"}'), completion('{"choice": null}')]);
  t.after(() => service.close());
  const model = createDecisionModel(settingsFor(service.baseUrl));

  const chosen = await model.choose(DECISION_CHECK_REQUEST);
  assert.equal(chosen.kind, 'chosen');
  assert.ok(chosen.kind === 'chosen' && chosen.ref === 'b' && chosen.model === 'fournisseur/petit-modele-2026' && chosen.ms >= 0);
  const abstained = await model.choose(DECISION_CHECK_REQUEST);
  assert.deepEqual({ ...abstained, ms: 0 }, { kind: 'abstained', model: 'fournisseur/petit-modele-2026', ms: 0 });

  assert.equal(service.seen.length, 2, 'one request per choice, no retry');
  for (const request of service.seen) {
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.headers.authorization, `Bearer ${KEY}`);
    assert.equal(request.raw.includes(KEY), false, 'the key is never in the body');
    const body = JSON.parse(request.raw) as Record<string, unknown>;
    assert.equal(body.model, 'fournisseur/petit-modele');
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal('reasoning_effort' in body, false);
    assert.equal('tools' in body, false, 'no tool');
    assert.equal(body.stream, undefined);
    const messages = body.messages as { role: string; content: unknown }[];
    assert.deepEqual(messages.map(message => message.role), ['system', 'user'], 'no history');
    assert.match(String(messages[0]?.content), /"choice"/, 'the schema is in the instructions');
    assert.equal(typeof messages[1]?.content, 'string', 'no image without the capture option');
    assert.match(String(messages[1]?.content), /7 h 02/);
  }
});

test('an answer outside the schema fails as schema: a ref not in the list, broken JSON, a wrong shape, a body past 64 KiB', async t => {
  const oversized = (res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'x', choices: [{ message: { content: '{"choice":"a"}' } }], padding: 'x'.repeat(70 * 1024) }));
  };
  const service = await startDecisionService([
    completion('{"choice":"z"}'),
    completion('{"choice":'),
    completion('{"autre":"a"}'),
    completion('"b"'),
    (res: ServerResponse) => res.writeHead(200, { 'content-type': 'application/json' }).end('pas du JSON'),
    oversized,
  ]);
  t.after(() => service.close());
  const model = createDecisionModel(settingsFor(service.baseUrl));
  for (let index = 0; index < 6; index += 1) {
    const outcome = await model.choose(DECISION_CHECK_REQUEST);
    assert.equal(outcome.kind === 'failed' && outcome.reason, 'schema', `answer ${index}`);
  }
});

test('an HTTP refusal fails as http, never with the key in the outcome', async t => {
  const service = await startDecisionService([(res: ServerResponse) => res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `bad key ${KEY}` } }))]);
  t.after(() => service.close());
  const outcome = await createDecisionModel(settingsFor(service.baseUrl)).choose(DECISION_CHECK_REQUEST);
  assert.equal(outcome.kind === 'failed' && outcome.reason, 'http');
  assert.equal(JSON.stringify(outcome).includes(KEY), false);
});

test('a slow service fails as timeout, and an aborted caller as aborted, each after one request', async t => {
  const hold: ServerResponse[] = [];
  const service = await startDecisionService([res => hold.push(res), res => hold.push(res), res => hold.push(res)]);
  t.after(() => {
    for (const res of hold) res.destroy();
    return service.close();
  });
  const model = createDecisionModel(settingsFor(service.baseUrl), { timeoutMs: 150 });
  const slow = await model.choose(DECISION_CHECK_REQUEST);
  assert.equal(slow.kind === 'failed' && slow.reason, 'timeout');
  assert.ok(slow.ms >= 100 && slow.ms < 2000, String(slow.ms));

  const controller = new AbortController();
  const pending = model.choose({ ...DECISION_CHECK_REQUEST, signal: controller.signal });
  setTimeout(() => controller.abort(), 30);
  const aborted = await pending;
  assert.equal(aborted.kind === 'failed' && aborted.reason, 'aborted');

  const already = await model.choose({ ...DECISION_CHECK_REQUEST, signal: AbortSignal.abort() });
  assert.equal(already.kind === 'failed' && already.reason, 'aborted');
  assert.equal(service.seen.length, 2, 'an already aborted call sends nothing');
});

test('the capture of the page leaves only when the setting allows it', async t => {
  const service = await startDecisionService([completion('{"choice":"a"}'), completion('{"choice":"a"}')]);
  t.after(() => service.close());
  const image = { mime: 'image/png' as const, bytes: png() };
  await createDecisionModel(settingsFor(service.baseUrl, false)).choose({ ...DECISION_CHECK_REQUEST, image });
  await createDecisionModel(settingsFor(service.baseUrl, true)).choose({ ...DECISION_CHECK_REQUEST, image });
  const contents = service.seen.map(request => (JSON.parse(request.raw) as { messages: { content: unknown }[] }).messages[1]?.content);
  assert.equal(typeof contents[0], 'string', 'capture off: text only');
  const parts = contents[1] as { type: string; image_url?: { url: string } }[];
  assert.deepEqual(parts.map(part => part.type), ['text', 'image_url']);
  assert.equal(parts[1]?.image_url?.url, `data:image/png;base64,${image.bytes.toString('base64')}`);
});

test('a request out of bounds is refused before any call', async t => {
  const service = await startDecisionService([]);
  t.after(() => service.close());
  const model = createDecisionModel(settingsFor(service.baseUrl));
  const one = [{ ref: 'a', label: 'Seul' }];
  const many = Array.from({ length: 201 }, (_, index) => ({ ref: `r${index}`, label: 'x' }));
  const twice = [{ ref: 'a', label: 'Un' }, { ref: 'a', label: 'Deux' }];
  const long = [{ ref: 'a', label: 'x'.repeat(301) }, { ref: 'b', label: 'y' }];
  for (const choices of [one, many, twice, long]) {
    await assert.rejects(model.choose({ question: 'Lequel ?', choices }), RangeError);
  }
  assert.equal(service.seen.length, 0);
});
