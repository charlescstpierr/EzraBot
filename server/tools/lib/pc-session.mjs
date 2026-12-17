// The PC server answers only a request with its session cookie (docs/adr/0002-session-pc.md). These checks take the
// cookie the way the desktop app does, over the IPC channel of the server they start, or open it in their own process.
// Every `fetch` to 127.0.0.1 or localhost on a known port then carries it, and `browser().navigate` puts it in Chrome.
const PC_SESSION_MESSAGE = 'pc-session:open';
const cookies = new Map();
const nativeFetch = globalThis.fetch;

const portOf = url => { try { const parsed = new URL(url); return ['127.0.0.1', 'localhost'].includes(parsed.hostname) ? parsed.port : null; } catch { return null; } };

globalThis.fetch = async (input, init = {}) => {
  const port = portOf(input instanceof Request ? input.url : String(input));
  const cookie = port && cookies.get(port);
  if (!cookie) return nativeFetch(input, init);
  const { name, value } = await cookie;
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  if (!headers.has('cookie')) headers.set('cookie', `${name}=${value}`);
  return nativeFetch(input, { ...init, headers });
};

/** Takes the session a spawned `main.js` gives on its IPC channel. The child needs `'ipc'` in its `stdio`. */
export function pcChild(child, port) {
  const given = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Session PC absente')), 30000);
    child.on('message', message => {
      if (message?.type !== PC_SESSION_MESSAGE) return;
      clearTimeout(timer);
      resolve(message.cookie);
    });
    child.once('exit', () => { clearTimeout(timer); reject(Error('Arrêt avant la session PC')); });
  });
  given.catch(() => {});
  cookies.set(String(port), given);
  return given;
}

/** Opens a session on a server built in this process with `createPcSessions` from `dist/src/pc-session.js`. */
export function pcInProcess(createPcSessions, port) {
  const sessions = createPcSessions({ port });
  cookies.set(String(port), Promise.resolve({ name: sessions.cookieName, value: sessions.open() }));
  return sessions;
}

/** Puts the session of `url`'s server in a Chrome page driven over CDP, as the desktop app does in its window. */
export async function pcCookieInto(rpc, url) {
  const port = portOf(url);
  const cookie = port && cookies.get(port);
  if (!cookie) return;
  const { name, value } = await cookie;
  await rpc('Network.setCookie', { name, value, url: new URL(url).origin, path: '/', httpOnly: true, sameSite: 'Strict' });
}
