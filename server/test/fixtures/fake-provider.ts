import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export type ProviderRequest = { method: string; url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> };

/** One answer. `events` are written one by one; `pause` holds the stream before that event until the test opens the gate. */
export type Scripted = { status?: number; body?: string; events?: string[]; pauseBefore?: number; gate?: Promise<void>; hang?: boolean };

export const sse = (value: unknown, event?: string) => `${event ? `event: ${event}\n` : ''}data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`;

/** A local HTTP server that answers each request with the next scripted reply and keeps every request it received. */
export async function startFakeProvider(scripts: Scripted[]) {
  const requests: ProviderRequest[] = [];
  let next = 0;
  const server = createServer((req, res) => {
    // One connection per request: fetch would lose the request it sends on a connection this server is closing as idle.
    res.setHeader('connection', 'close');
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> });
      const script = scripts[next++] ?? { status: 500, body: 'no script' };
      if (script.status && script.status !== 200) {
        res.writeHead(script.status, { 'content-type': 'application/json' });
        res.end(script.body ?? '{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      void (async () => {
        const events = script.events ?? [];
        for (const [index, event] of events.entries()) {
          if (index === script.pauseBefore) await script.gate;
          if (res.destroyed) return;
          res.write(event);
        }
        if (!script.hang) res.end();
      })();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    closeIdleConnections() { server.closeIdleConnections(); },
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
