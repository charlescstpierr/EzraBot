/**
 * How `public-routes.ts` sends a probe and what it keeps of the answer, with the raw probes that a JSON command cannot
 * express: a body at and past a size limit, a body that is not JSON, a request with two `Host` lines, which `node:http`
 * cannot send, and a request with two `Authorization` lines or two Safari cookies.
 */
import { request, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';

export type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

/** A probe without an answer after this time fails, so a server that hangs fails the test instead of blocking it. */
const PROBE_TIMEOUT_MS = 5_000;

/** Destroys `socket` with a clear error when no answer to `what` came within `PROBE_TIMEOUT_MS`. Returns the clear function. */
function deadline(socket: { destroy(error: Error): void }, what: string): () => void {
  const timer = setTimeout(() => socket.destroy(new Error(`Pas de réponse en ${PROBE_TIMEOUT_MS} ms : ${what}`)), PROBE_TIMEOUT_MS);
  return () => clearTimeout(timer);
}

/** Listens on a free port of 127.0.0.1 and returns it. */
export async function listen(listening: Server): Promise<number> {
  await new Promise<void>(done => listening.listen(0, '127.0.0.1', done));
  return (listening.address() as AddressInfo).port;
}

export async function closeServer(listening: Server): Promise<void> {
  listening.closeAllConnections();
  await new Promise<void>(done => listening.close(() => done()));
}

/**
 * A raw request, so the probe sets `Host`, `Origin` and `Cookie` itself. A header given as an array is sent once per value.
 * An event stream is closed once its headers arrive. The type of a body is `contentType` when the probe names one, else
 * the caller's own `content-type`, else JSON: a caller that sends JSON on every request still sends a named other type.
 */
export function send(
  port: number, method: string, path: string, headers: Record<string, string | string[]>,
  json: string | Buffer = '{}', contentType?: string,
): Promise<Reply> {
  const body = method === 'GET' || method === 'OPTIONS' ? undefined : json;
  const own = headers['content-type'];
  const type = contentType ?? (typeof own === 'string' ? own : 'application/json');
  const typed = body ? { 'content-type': type, 'content-length': String(Buffer.byteLength(body)) } : {};
  const all = { host: `127.0.0.1:${port}`, ...headers, ...typed };
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: all }, res => {
      if (String(res.headers['content-type']).startsWith('text/event-stream')) {
        clear();
        res.destroy();
        return done({ status: res.statusCode ?? 0, headers: res.headers, body: '' });
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', error => { clear(); fail(error); });
      res.on('end', () => {
        clear();
        done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    const clear = deadline(req, `${method} ${path}`);
    req.on('error', error => { clear(); fail(error); });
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

/** `json` followed by spaces up to exactly `bytes` bytes: `JSON.parse` accepts spaces after the value. A space is one byte. */
function padded(json: string, bytes: number): string {
  const size = Buffer.byteLength(json);
  if (size > bytes) throw new Error(`Corps de sonde plus long que ${bytes} octets.`);
  return json + ' '.repeat(bytes - size);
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
    const clear = deadline(socket, `GET ${path} (deux Host)`);
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => { clear(); done(parseAnswer(Buffer.concat(chunks).toString('utf8'))); });
    socket.on('error', error => { clear(); fail(error); });
  });
}

type Caller = { name: string; headers(method?: string): Record<string, string> };

/**
 * The raw probes of the phone server: the bodies of `PHONE_BODIES` and `/m/view` with two `Host` lines, by `app`; then
 * `/m/view` with its `Authorization` line twice, by `app`, and with its Safari cookie twice in one `Cookie` line, by
 * `safari`. Each duplicate carries the same valid credential. The key is the request and its note; the value is who sent
 * it and what came back.
 */
export async function probePhoneRaw(port: number, app: Caller, safari: Caller): Promise<Record<string, string>> {
  const results: Record<string, string> = {};
  for (const { route, note, body } of PHONE_BODIES) {
    results[`POST ${route} (${note})`] = `${app.name} ${outcome(await send(port, 'POST', route, app.headers(), body))}`;
  }
  results['GET /m/view (deux Host)'] = `${app.name} ${outcome(await sendTwoHosts(port, '/m/view', app.headers()))}`;
  const bearer = app.headers();
  const twoBearers = { ...bearer, authorization: [bearer.authorization ?? '', bearer.authorization ?? ''] };
  results['GET /m/view (deux Authorization)'] = `${app.name} ${outcome(await send(port, 'GET', '/m/view', twoBearers))}`;
  const cookie = safari.headers('GET');
  const twoCookies = { ...cookie, cookie: `${cookie.cookie}; ${cookie.cookie}` };
  results['GET /m/view (deux cookies Safari)'] = `${safari.name} ${outcome(await send(port, 'GET', '/m/view', twoCookies))}`;
  return results;
}
