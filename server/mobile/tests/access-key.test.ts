import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCESS_KEY_FALLBACK, confirmedAcquire, createAccessKeyClient, registerKey, type Passkeys } from '../src/access-key';
import { createBrowserControlClient, endsControl, startControl, type ControlView } from '../src/browser-control';
import { RemoteError } from '../src/controller';

const session = { kind: 'cookie' as const, url: 'https://pc.example:4319', spaceId: 'space', deviceId: '9d6ec9ba-f35f-4b3b-b9f1-a0ae9e517004' };
const storage = { readSecret: async () => JSON.stringify({ session, claim: null }) };
const scope = { botId: 'mino', threadId: 'mino' };
const ceremonyId = 'e'.repeat(64);
const tick = (ms = 5) => new Promise(done => setTimeout(done, ms));
async function until(check: () => boolean, ms = 1_000) {
  for (const end = Date.now() + ms; Date.now() < end; await tick()) if (check()) return;
  assert.fail('the condition never held');
}
const control = { ok: true, state: 'control', controlId: 'c'.repeat(64), sessionId: 's1', viewport: { width: 1280, height: 800 }, frame: null };

function recordingTransport(replies: Record<string, unknown>) {
  const calls: { path: string; body: unknown }[] = [];
  const transport = async (_used: unknown, path: string, body?: string) => {
    calls.push({ path, body: JSON.parse(body ?? 'null') });
    return replies[path];
  };
  return { calls, transport };
}

function fakePasskeys(answer: () => Promise<unknown>) {
  const asked: string[] = [];
  const passkeys: Passkeys = {
    supported: async () => true,
    create: options => { asked.push(`create ${options.challenge}`); return answer(); },
    get: options => { asked.push(`get ${options.challenge}`); return answer(); },
  };
  return { asked, passkeys };
}

test('the phone reads its key state, prepares a key and sends the new passkey; the reply must be the expected one', async () => {
  const { calls, transport } = recordingTransport({
    '/m/access-key/status': { ok: true, state: 'pending', expiresAt: '2026-12-17T12:10:00.000Z' },
    '/m/access-key/options': { ok: true, state: 'options', ceremonyId, options: { challenge: 'abc', rp: { id: 'pc.example' } } },
    '/m/access-key/register': { ok: true, state: 'valid' },
  });
  const client = createAccessKeyClient(storage, transport);
  assert.deepEqual(await client.status(), { ok: true, state: 'pending', expiresAt: '2026-12-17T12:10:00.000Z' });
  const prepared = await client.options();
  const { asked, passkeys } = fakePasskeys(async () => ({ id: 'cle' }));
  await assert.rejects(registerKey(client, passkeys, prepared), /réponse inattendue/, 'a new key never comes back validated');
  assert.deepEqual(asked, ['create abc']);
  assert.deepEqual(calls.map(call => call.path), ['/m/access-key/status', '/m/access-key/options', '/m/access-key/register']);
  assert.deepEqual(calls[2]?.body, { ceremonyId, response: { id: 'cle' } });
});

test('a confirmation opens the passkey prompt inside the press, then takes the session the PC prepared', async () => {
  const { calls, transport } = recordingTransport({ '/m/browser-sessions/confirm': control });
  const client = createBrowserControlClient(storage, transport);
  const { asked, passkeys } = fakePasskeys(async () => ({ id: 'preuve' }));
  const acquire = confirmedAcquire(client, passkeys, { ceremonyId, options: { challenge: 'xyz' } });
  assert.deepEqual(asked, ['get xyz'], 'the prompt opens before any wait, as Safari requires');
  const views: ControlView[] = [];
  const hold = startControl({ client, scope, session: { sessionId: 's1', instance: 'i1' }, acquire, onChange: view => views.push(view), heartbeatMs: 60_000 });
  await until(() => views.at(-1)?.kind === 'control');
  assert.deepEqual(calls, [{ path: '/m/browser-sessions/confirm', body: { ceremonyId, response: { id: 'preuve' } } }], 'no acquire call, only the confirmation');
  hold.stop();
});

test('a cancelled prompt or a refused confirmation ends the attempt with its reason and releases nothing', async () => {
  const { calls, transport } = recordingTransport({});
  const client = createBrowserControlClient(storage, transport);
  const cancelled = fakePasskeys(() => Promise.reject(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError')));
  const views: ControlView[] = [];
  startControl({ client, scope, session: { sessionId: 's1', instance: 'i1' }, acquire: confirmedAcquire(client, cancelled.passkeys, { ceremonyId, options: { challenge: 'a' } }), onChange: view => views.push(view) });
  await until(() => views.at(-1)?.kind === 'ended');
  assert.equal(views.at(-1)?.status, 'Confirmation annulée ou impossible sur ce téléphone. La main reste au Bot.');
  assert.deepEqual(calls, [], 'nothing reaches the PC');

  const late = createBrowserControlClient(storage, async () => { throw new RemoteError(409, 'access_key_late', 'La confirmation est arrivée après la limite d’une minute. Recommencez.'); });
  const shown: ControlView[] = [];
  startControl({ client: late, scope, session: { sessionId: 's1', instance: 'i1' }, acquire: confirmedAcquire(late, fakePasskeys(async () => ({})).passkeys, { ceremonyId, options: { challenge: 'b' } }), onChange: view => shown.push(view) });
  await until(() => shown.at(-1)?.kind === 'ended');
  assert.equal(shown.at(-1)?.status, 'La confirmation est arrivée après la limite d’une minute. Recommencez.');
  for (const code of ['access_key_required', 'access_key_refused', 'access_key_stale', 'access_key_late', 'access_key_cancelled']) {
    assert.equal(endsControl(new RemoteError(409, code, '')), true, code);
  }
  assert.match(ACCESS_KEY_FALLBACK, /Safari ou Chrome/);
});

test('the picker learns of a validated key immediately, with no access while it is pending', async () => {
  const replies: Record<string, unknown> = { '/m/access-key/status': { ok: true, state: 'pending', expiresAt: '2026-12-17T12:10:00.000Z' } };
  const client = createAccessKeyClient(storage, recordingTransport(replies).transport);
  const ready: boolean[] = [];
  await client.status(() => ready.push(true));
  assert.equal(ready.length, 0);
  replies['/m/access-key/status'] = { ok: true, state: 'valid' };
  await client.status(() => ready.push(true));
  assert.deepEqual(ready, [true]);
});
