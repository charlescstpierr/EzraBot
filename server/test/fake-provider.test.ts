import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { Server } from 'node:http';
import { test } from 'node:test';
import { sse, startFakeProvider, type Scripted } from './fixtures/fake-provider.js';

const ask = (baseUrl: string, question: number) => fetch(baseUrl, { method: 'POST', body: JSON.stringify({ question }) });

const answers: { kind: string; script: Scripted; expected: [number, string] }[] = [
  { kind: 'un flux SSE', script: { events: [sse('un'), sse('deux'), sse('[DONE]')] }, expected: [200, 'data: un\n\ndata: deux\n\ndata: [DONE]\n\n'] },
  { kind: 'une erreur JSON', script: { status: 503, body: '{"error":"occupé"}' }, expected: [503, '{"error":"occupé"}'] },
];

for (const { kind, script, expected } of answers) {
  test(`après ${kind}, une connexion inactive coupée quand la demande suivante part ne fait rien perdre`, async (t) => {
    const servers = new Set<Server>();
    const capture = (message: unknown) => { servers.add((message as { server: Server }).server); };
    subscribe('http.server.request.start', capture);
    t.after(() => unsubscribe('http.server.request.start', capture));
    const fake = await startFakeProvider([script, script, script]);
    t.after(fake.close);
    const exchange = async (question: number) => {
      const response = await ask(fake.baseUrl, question);
      assert.deepEqual([response.status, await response.text()], expected);
    };

    // fetch may open a second connection for the second request: after two, any connection it kept is idle.
    await exchange(1);
    await exchange(2);
    let cuts = 0;
    // The race of an idle timeout: the server closes its idle connections as the client writes.
    const cutIdle = () => {
      for (const server of servers) server.closeIdleConnections();
      cuts++;
    };
    subscribe('undici:client:sendHeaders', cutIdle);
    t.after(() => unsubscribe('undici:client:sendHeaders', cutIdle));
    await exchange(3);

    assert.deepEqual({ servers: servers.size, cuts }, { servers: 1, cuts: 1 });
    assert.deepEqual(fake.requests.map(request => request.body), [{ question: 1 }, { question: 2 }, { question: 3 }]);
  });
}

test('une réponse coupée en cours de flux reste une erreur, pas une fin normale', async (t) => {
  const fake = await startFakeProvider([{ events: [sse('début')], hang: true }]);
  t.after(fake.close);
  const response = await ask(fake.baseUrl, 1);
  assert.equal(response.status, 200);
  await fake.close();
  await assert.rejects(response.text(), TypeError);
  assert.equal(fake.requests.length, 1);
});
