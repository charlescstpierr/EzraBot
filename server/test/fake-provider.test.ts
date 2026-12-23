import assert from 'node:assert/strict';
import type { ReadableStreamDefaultReader } from 'node:stream/web';
import { test } from 'node:test';
import { sse, startFakeProvider, type Scripted } from './fixtures/fake-provider.js';

const ask = (baseUrl: string, question: number) => fetch(baseUrl, { method: 'POST', body: JSON.stringify({ question }) });

const answers: { kind: string; script: Scripted; expected: [number, string] }[] = [
  { kind: 'un flux SSE', script: { events: [sse('un'), sse('deux'), sse('[DONE]')] }, expected: [200, 'data: un\n\ndata: deux\n\ndata: [DONE]\n\n'] },
  { kind: 'une erreur JSON', script: { status: 503, body: '{"error":"occupé"}' }, expected: [503, '{"error":"occupé"}'] },
];

for (const { kind, script, expected } of answers) {
  test(`après ${kind}, une connexion inactive coupée quand la demande suivante part ne fait rien perdre`, async (t) => {
    const fake = await startFakeProvider([script, script, script]);
    t.after(fake.close);
    const exchange = async (question: number) => {
      const response = await ask(fake.baseUrl, question);
      assert.deepEqual([response.status, await response.text()], expected);
      return response.headers.get('connection');
    };

    // fetch may open a second connection for the second request: after two, any connection it kept is idle.
    const first = await exchange(1);
    const second = await exchange(2);
    const third = exchange(3);
    fake.closeIdleConnections();
    assert.deepEqual([first, second, await third], ['close', 'close', 'close']);
    assert.deepEqual(fake.requests.map(request => request.body), [{ question: 1 }, { question: 2 }, { question: 3 }]);
  });
}

test('une réponse coupée en cours de flux reste une erreur, pas une fin normale', async () => {
  const fake = await startFakeProvider([{ events: [sse('début')], hang: true }]);
  const chunks: Uint8Array[] = [];
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    const response = await ask(fake.baseUrl, 1);
    assert.equal(response.status, 200);
    assert.ok(response.body);
    reader = response.body.getReader();
    const first = await reader.read();
    assert.ok(first.value?.byteLength);
    chunks.push(first.value);
  } finally {
    await fake.close();
  }
  await assert.rejects(async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      chunks.push(value);
    }
  }, TypeError);
  assert.equal(Buffer.concat(chunks).toString(), 'data: début\n\n');
  assert.equal(fake.requests.length, 1);
});
