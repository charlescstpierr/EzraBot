import { PassThrough } from 'node:stream';
import type { PodmanChannel } from '../../src/sandbox.js';

/**
 * What the fake Chromium shows. `url` is where the page ends, the requested address when absent. `hold` delays the
 * navigation; `errorText` makes it fail like a network error.
 */
export type FakePage = { html: string; url?: string; truncated?: boolean; errorText?: string; hold?: Promise<void> };

type Message = { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };

/**
 * A Chromium that answers the DevTools calls of a page read over `--remote-debugging-pipe`, records them in `seen`,
 * and exits with code 0 once asked to close.
 */
export function fakeChromium(page: FakePage, exit: () => void, seen: Message[] = []): PodmanChannel {
  const send = new PassThrough();
  const receive = new PassThrough();
  const reply = (message: Record<string, unknown>) => { if (!receive.writableEnded) receive.write(`${JSON.stringify(message)}\0`); };
  let requested = '';
  let buffered = '';
  const answer = async (message: Message) => {
    seen.push(message);
    const { id, method, sessionId } = message;
    switch (method) {
      case 'Target.createTarget': return reply({ id, result: { targetId: 't1' } });
      case 'Target.attachToTarget': return reply({ id, result: { sessionId: 's1' } });
      case 'Page.navigate':
        requested = String(message.params?.url ?? '');
        await page.hold;
        if (page.errorText) return reply({ id, sessionId, result: { frameId: 'f1', errorText: page.errorText } });
        reply({ id, sessionId, result: { frameId: 'f1', loaderId: 'l1' } });
        return reply({ method: 'Page.loadEventFired', sessionId, params: { timestamp: 1 } });
      case 'Page.createIsolatedWorld': return reply({ id, sessionId, result: { executionContextId: 7 } });
      case 'Runtime.evaluate':
        return reply({ id, sessionId, result: { result: { type: 'object', value: { url: page.url ?? requested, html: page.html, truncated: page.truncated ?? false } } } });
      case 'Browser.close':
        reply({ id, result: {} });
        receive.end();
        return exit();
      default: return reply({ id, sessionId, result: {} });
    }
  };
  send.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    for (let end = buffered.indexOf('\0'); end >= 0; end = buffered.indexOf('\0')) {
      const frame = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      void answer(JSON.parse(frame) as Message);
    }
  });
  return { send, receive };
}
