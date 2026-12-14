// Synthetic releases for the updater tests: real small .deb files, an ephemeral Ed25519 key and a loopback GitHub stand-in.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { packageName, SIGNATURE_FORMAT, signedMessage } from '../src/update-release';

type Control = { package?: string; version: string; architecture?: string };

/** A real `.deb` built by dpkg-deb, with `payload` random bytes so a download takes a few chunks. */
export function buildDeb(dir: string, control: Control, payload = 64 * 1024): Buffer {
  const root = mkdtempSync(join(dir, 'deb-'));
  mkdirSync(join(root, 'DEBIAN'));
  mkdirSync(join(root, 'opt/ezrabot'), { recursive: true });
  writeFileSync(join(root, 'DEBIAN/control'), [
    `Package: ${control.package ?? 'ezrabot'}`, `Version: ${control.version}`, `Architecture: ${control.architecture ?? 'amd64'}`,
    'Maintainer: Test <test@example.invalid>', 'Description: synthetic test package', '',
  ].join('\n'));
  writeFileSync(join(root, 'opt/ezrabot/payload'), randomBytes(payload));
  const out = `${root}.deb`;
  execFileSync('dpkg-deb', ['--root-owner-group', '-Znone', '--build', root, out], { stdio: 'ignore' });
  return readFileSync(out);
}

/** A `.sig` file for `bytes` published as `version`. */
export function signFile(privateKey: KeyObject, version: string, bytes: Buffer): string {
  const manifest = { version, file: packageName(version), size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  return JSON.stringify({ format: SIGNATURE_FORMAT, ...manifest, signature: sign(null, signedMessage(manifest), privateKey).toString('base64') });
}

/** How the feed answers a package request; it can change between requests. */
export type PackageMode = 'ok' | 'tamper' | 'short' | 'reset' | 'stall' | 'slow' | 'missing';

export type Feed = {
  origin: string;
  /** Package downloads served, in order. */
  downloads: number;
  releasesRequests: number;
  mode: PackageMode;
  releases: unknown;
  signature: string;
  close(): Promise<void>;
};

export async function startFeed(version: string, bytes: Buffer, signature: string): Promise<Feed> {
  const prefix = `/charlescstpierr/EzraBot/releases/download/v${version}/`;
  const send = (res: ServerResponse, body: Buffer, length = body.length) => {
    res.writeHead(200, { 'content-length': length });
    res.end(body);
  };
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://feed').pathname;
    if (path === '/repos/charlescstpierr/EzraBot/releases') {
      feed.releasesRequests++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(feed.releases));
    } else if (path === `${prefix}${packageName(version)}.sig`) {
      res.writeHead(200).end(feed.signature);
    } else if (path === `${prefix}${packageName(version)}` && feed.mode !== 'missing') {
      feed.downloads++;
      const body = Buffer.from(bytes);
      switch (feed.mode) {
        case 'tamper':
          body[body.length >> 1]! ^= 0xff;
          return send(res, body);
        case 'short':
          // Announces one byte less than the signed size.
          return send(res, body.subarray(1));
        case 'reset':
          res.writeHead(200, { 'content-length': body.length });
          res.write(body.subarray(0, body.length >> 1));
          setTimeout(() => res.destroy(), 20);
          return;
        case 'stall':
          res.writeHead(200, { 'content-length': body.length });
          res.write(body.subarray(0, 10));
          return;
        case 'slow': {
          res.writeHead(200, { 'content-length': body.length });
          let offset = 0;
          const timer = setInterval(() => {
            if (offset >= body.length) {
              clearInterval(timer);
              res.end();
              return;
            }
            res.write(body.subarray(offset, offset + 1024));
            offset += 1024;
          }, 20);
          res.on('close', () => clearInterval(timer));
          return;
        }
        default:
          return send(res, body);
      }
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  const feed: Feed = {
    origin: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`,
    downloads: 0,
    releasesRequests: 0,
    mode: 'ok',
    releases: [{
      tag_name: `v${version}`, draft: false, prerelease: false,
      assets: [{ name: packageName(version), state: 'uploaded' }, { name: `${packageName(version)}.sig`, state: 'uploaded' }],
    }],
    signature,
    close: () => new Promise(done => { server.closeAllConnections(); server.close(() => done()); }),
  };
  return feed;
}
