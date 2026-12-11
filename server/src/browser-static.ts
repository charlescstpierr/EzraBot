import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const types = new Map([
  ['js', 'text/javascript; charset=utf-8'], ['css', 'text/css; charset=utf-8'],
  ['ico', 'image/x-icon'], ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'], ['avif', 'image/avif'], ['gif', 'image/gif'], ['svg', 'image/svg+xml'],
  ['ttf', 'font/ttf'], ['otf', 'font/otf'], ['woff', 'font/woff'], ['woff2', 'font/woff2'],
]);
const securityHeaders = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer', 'cache-control': 'no-store',
};

export type Coding = 'br' | 'gzip';
/** The coding the client prefers by RFC 9110 q-weight (brotli on tie). Without `Accept-Encoding` the body stays as it is. */
export function acceptedCoding(req: IncomingMessage): Coding | null {
  const weights = new Map<string, number>();
  for (const part of (req.headers['accept-encoding'] ?? '').toLowerCase().split(',')) {
    const [name = '', ...params] = part.split(';').map(item => item.trim());
    if (!name) continue;
    const q = params.find(param => param.startsWith('q='));
    const parsed = q === undefined ? 1 : Number(q.slice(2));
    weights.set(name, Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0);
  }
  const weightOf = (name: string) => weights.get(name) ?? weights.get('*') ?? 0;
  const br = weightOf('br');
  const gzip = weightOf('gzip');
  const best = br >= gzip
    ? (br > 0 ? { coding: 'br' as const, q: br } : null)
    : (gzip > 0 ? { coding: 'gzip' as const, q: gzip } : null);
  if (!best) return null;
  const identity = weights.get('identity');
  if (identity !== undefined && identity > best.q) return null;
  return best.coding;
}

/** A file's bytes, and its compressed forms once a client asked for them. */
type StaticFile = { bytes: Buffer; encoded: Partial<Record<Coding, Buffer>> };

/** Reads each file once per version: a new inode, size or time reads it again, so a rebuilt file shows at the next request. */
export function createFileCache(): (path: string) => StaticFile {
  const files = new Map<string, StaticFile & { version: string }>();
  return path => {
    const stat = statSync(path);
    const version = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const known = files.get(path);
    if (known?.version === version) return known;
    const file = { version, bytes: readFileSync(path), encoded: {} };
    files.set(path, file);
    return file;
  };
}

/** Compressed once per file version, so a slower, smaller level pays: brotli 5 takes a 1.8 MB bundle to 0.46 MB in 60 ms. */
function encode(file: StaticFile, coding: Coding): Buffer {
  file.encoded[coding] ??= coding === 'br'
    ? brotliCompressSync(file.bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_SIZE_HINT]: file.bytes.length } })
    : gzipSync(file.bytes, { level: 6 });
  return file.encoded[coding];
}

export function createBrowserStatic(directory: string) {
  const root = resolve(directory);
  if (!lstatSync(root).isDirectory() || realpathSync(root) !== root) throw new Error('MINO_BROWSER_CLIENT_DIR doit être un dossier exporté sans lien symbolique.');
  const read = createFileCache();
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const target = (req.url ?? '/').split('?')[0] ?? '/';
    if (!target.startsWith('/') || !/^\/[A-Za-z0-9_./@-]*$/.test(target) || target.includes('//')) return false;
    const parts = target.slice(1).split('/');
    if (parts.some(part => part === '.' || part === '..' || part.startsWith('.'))) return false;
    const file = target === '/' ? '/index.html' : target;
    const shell = file === '/index.html';
    const webScript = /^\/_expo\/static\/js\/web\/[A-Za-z0-9_-]+\.js$/.test(file);
    const asset = /^\/assets\/(?:[A-Za-z0-9_@-][A-Za-z0-9_@.-]*\/)*[A-Za-z0-9_@-][A-Za-z0-9_@.-]*$/.test(file);
    const extension = file.split('.').at(-1) ?? '';
    const type = shell ? 'text/html; charset=utf-8' : types.get(extension);
    if (!shell && file !== '/favicon.ico' && !webScript && !(asset && extension !== 'js')) return false;
    if (!type) return false;
    let path = root;
    try {
      if (realpathSync(root) !== root) return false;
      for (const part of file.slice(1).split('/')) {
        path = join(path, part);
        if (lstatSync(path).isSymbolicLink()) return false;
      }
      if (!lstatSync(path).isFile()) return false;
      const cached = read(path);
      const compressible = (type.startsWith('text/') || type.startsWith('image/svg')) && cached.bytes.length >= 1024;
      const coding = compressible ? acceptedCoding(req) : null;
      const body = coding ? encode(cached, coding) : cached.bytes;
      const existingVary = res.getHeader('vary');
      const vary = existingVary ? `${String(existingVary)}, Accept-Encoding` : 'Accept-Encoding';
      res.writeHead(200, {
        ...securityHeaders, 'content-type': type, 'content-length': body.length,
        ...(compressible ? { vary } : {}), ...(coding ? { 'content-encoding': coding } : {}),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return true;
    } catch {
      return false;
    }
  };
}
