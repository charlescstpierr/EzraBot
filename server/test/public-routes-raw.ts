/**
 * How `public-routes.ts` sends a probe and what it keeps of the answer, with the raw probes that a JSON command cannot
 * express: a body at and past a size limit, a body that is not JSON, and a request with two `Host` lines, which
 * `node:http` cannot send.
 */
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';

export type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

/** A raw request, so the probe sets `Host`, `Origin` and `Cookie` itself. An event stream is closed once its headers arrive. */
export function send(port: number, method: string, path: string, headers: Record<string, string>, json = '{}', contentType = 'application/json'): Promise<Reply> {
  const body = method === 'GET' || method === 'OPTIONS' ? undefined : json;
  const typed = body ? { 'content-type': contentType, 'content-length': String(Buffer.byteLength(body)) } : {};
  const all = { host: `127.0.0.1:${port}`, ...typed, ...headers };
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: all }, res => {
      if (String(res.headers['content-type']).startsWith('text/event-stream')) {
        res.destroy();
        return done({ status: res.statusCode ?? 0, headers: res.headers, body: '' });
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', fail);
    req.end(body);
  });
}

/**
 * The status, then the refusal `code`, then the stand-in desk that answered, then the origin that CORS allows. A 404 also
 * keeps its message: it is the only thing that tells a record that is missing from a route that is missing. A 403
 * without `code` keeps its message too: it tells « Origine refusée » from « Session expirée ».
 */
export function outcome(reply: Reply): string {
  let parsed: { code?: unknown; message?: unknown; error?: unknown; standIn?: unknown } = {};
  try { parsed = JSON.parse(reply.body) as typeof parsed; } catch { /* Not JSON: a page, a file or a stream. */ }
  const message = parsed.message ?? parsed.error;
  const coded = typeof parsed.code === 'string';
  const allowed = reply.headers['access-control-allow-origin'];
  return [
    String(reply.status),
    ...(coded ? [parsed.code] : []),
    ...((reply.status === 404 || (reply.status === 403 && !coded)) && typeof message === 'string' ? [`« ${message} »`] : []),
    ...(typeof parsed.standIn === 'string' ? [`⇒ ${parsed.standIn}`] : []),
    ...(allowed === undefined ? [] : [`CORS ${String(allowed)}`]),
  ].join(' ');
}

/** `json` followed by spaces up to exactly `bytes` bytes: `JSON.parse` accepts spaces after the value. */
function padded(json: string, bytes: number): string {
  if (Buffer.byteLength(json) > bytes) throw new Error(`Corps de sonde plus long que ${bytes} octets.`);
  return json.padEnd(bytes, ' ');
}

const WORK_CANCEL = JSON.stringify({ type: 'work.cancel', requestId: 'sonde-brute-1', workId: 'travail-absent' });
const MISSION_STOP = JSON.stringify({ type: 'mission.stop', requestId: 'sonde-brute-2', missionId: 'mission-absente' });

/**
 * POST bodies sent as they are by the paired phone. A valid command at the size limit of its dispatcher and one byte
 * past it (`LIMITS.requestBodyBytes` for `/m/commands`, `BODY_LIMIT` of agent-http.ts for `/m/agents/commands`), and a
 * body that is not JSON.
 */
const PHONE_BODIES: readonly { route: string; note: string; body: string }[] = [
  { route: '/m/commands', note: '262 144 octets', body: padded(WORK_CANCEL, 256 * 1024) },
  { route: '/m/commands', note: '262 145 octets', body: padded(WORK_CANCEL, 256 * 1024 + 1) },
  { route: '/m/commands', note: 'corps « { »', body: '{' },
  { route: '/m/agents/commands', note: '65 536 octets', body: padded(MISSION_STOP, 64 * 1024) },
  { route: '/m/agents/commands', note: '65 537 octets', body: padded(MISSION_STOP, 64 * 1024 + 1) },
];

/** Reads an HTTP/1.0 answer: no chunks, and the server closes the socket after the body. */
function parseAnswer(raw: string): Reply {
  const split = raw.indexOf('\r\n\r\n');
  const [statusLine = '', ...lines] = (split < 0 ? raw : raw.slice(0, split)).split('\r\n');
  const headers: IncomingHttpHeaders = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status: Number(statusLine.split(' ')[1] ?? 0), headers, body: split < 0 ? '' : raw.slice(split + 4) };
}

/** A GET with two `Host` lines, written on the socket: `node:http` keeps one `Host` only. */
function sendTwoHosts(port: number, path: string, headers: Record<string, string>): Promise<Reply> {
  const host = `127.0.0.1:${port}`;
  const lines = [`GET ${path} HTTP/1.0`, `Host: ${host}`, `Host: ${host}`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)];
  return new Promise((done, fail) => {
    const socket = connect({ host: '127.0.0.1', port }, () => socket.end(`${lines.join('\r\n')}\r\n\r\n`));
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => done(parseAnswer(Buffer.concat(chunks).toString('utf8'))));
    socket.on('error', fail);
  });
}

/**
 * The raw probes of the phone server, by `caller`: the bodies of `PHONE_BODIES`, then `/m/view` with two `Host` lines.
 * The key is the request and its note; the value is what `caller` got.
 */
export async function probePhoneRaw(port: number, caller: { name: string; headers(): Record<string, string> }): Promise<Record<string, string>> {
  const results: Record<string, string> = {};
  for (const { route, note, body } of PHONE_BODIES) {
    results[`POST ${route} (${note})`] = `${caller.name} ${outcome(await send(port, 'POST', route, caller.headers(), body))}`;
  }
  results['GET /m/view (deux Host)'] = `${caller.name} ${outcome(await sendTwoHosts(port, '/m/view', caller.headers()))}`;
  return results;
}
