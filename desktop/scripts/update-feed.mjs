// A synthetic GitHub for the update button, on 127.0.0.1 only. It lists the decoys the app must skip
// (a newer published proof archive, a draft, a pre-release, a release without signature, an arm64 build)
// and, unless --none, one stable release with its package and signature.
//
//   node scripts/sign-update.mjs sign --key <test.key> dist-pkg/ezrabot_0.1.1_amd64.deb
//   node scripts/update-feed.mjs --deb dist-pkg/ezrabot_0.1.1_amd64.deb [--port 8765] [--tamper] [--none] [--kbps 400]
//   EZRABOT_UPDATE_FEED=http://127.0.0.1:8765 ezrabot
//
// The package is served from memory; --tamper flips one byte of it, as a corrupted mirror would.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'charlescstpierr/EzraBot';

function asset(name) {
  return { name, state: 'uploaded', size: 1, content_type: 'application/octet-stream' };
}

/** The `GET /repos/{repo}/releases` reply: newest first, as GitHub sends it. */
export function releasesList(version, withRelease) {
  const [major, minor, patch] = version.split('.').map(Number);
  const next = `${major}.${minor}.${patch + 1}`;
  const decoys = [
    { tag_name: 'preuves-999', name: 'Preuves visuelles #999', draft: false, prerelease: false, assets: [asset('avant.png'), asset('apres.png'), asset(`ezrabot_${major + 5}.0.0_amd64.deb`)] },
    { tag_name: `v${major + 4}.0.0`, name: 'Brouillon', draft: true, prerelease: false, assets: [asset(`ezrabot_${major + 4}.0.0_amd64.deb`), asset(`ezrabot_${major + 4}.0.0_amd64.deb.sig`)] },
    { tag_name: `v${major + 3}.0.0`, name: 'Préversion', draft: false, prerelease: true, assets: [asset(`ezrabot_${major + 3}.0.0_amd64.deb`), asset(`ezrabot_${major + 3}.0.0_amd64.deb.sig`)] },
    { tag_name: `v${major + 2}.0.0-rc.1`, name: 'Candidate', draft: false, prerelease: false, assets: [asset(`ezrabot_${major + 2}.0.0-rc.1_amd64.deb`)] },
    { tag_name: `v${next}`, name: 'Sans signature', draft: false, prerelease: false, assets: [asset(`ezrabot_${next}_amd64.deb`)] },
    { tag_name: `v${major + 1}.0.0`, name: 'ARM', draft: false, prerelease: false, assets: [asset(`ezrabot_${major + 1}.0.0_arm64.deb`), asset(`ezrabot_${major + 1}.0.0_arm64.deb.sig`)] },
  ];
  const stable = { tag_name: `v${version}`, name: `EzraBot ${version}`, draft: false, prerelease: false, assets: [asset(`ezrabot_${version}_amd64.deb`), asset(`ezrabot_${version}_amd64.deb.sig`)] };
  return withRelease ? [...decoys, stable] : decoys;
}

/**
 * Serves the list and the two files of `deb`. `options.mode` is 'release', 'none' or 'tamper' and can change
 * while the feed runs; `kbps` slows the package so its progress shows.
 */
export function startFeed({ deb, port = 0, mode = 'release', kbps = 0 }) {
  const name = basename(deb);
  const version = /^ezrabot_(.+)_amd64\.deb$/.exec(name)?.[1];
  if (!version) throw new Error(`Nom de paquet inattendu : ${name}`);
  const bytes = readFileSync(deb);
  const signature = readFileSync(`${deb}.sig`);
  const state = { mode, kbps, requests: [] };
  const server = createServer((req, res) => {
    state.requests.push(req.url);
    const path = new URL(req.url, 'http://feed').pathname;
    if (path === `/repos/${REPO}/releases`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(releasesList(version, state.mode !== 'none')));
      return;
    }
    const prefix = `/${REPO}/releases/download/v${version}/`;
    if (state.mode === 'none' || !path.startsWith(prefix)) {
      res.writeHead(404).end();
      return;
    }
    const file = path.slice(prefix.length);
    if (file === `${name}.sig`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': signature.length }).end(signature);
      return;
    }
    if (file !== name) {
      res.writeHead(404).end();
      return;
    }
    const body = Buffer.from(bytes);
    if (state.mode === 'tamper') body[body.length >> 1] ^= 0xff;
    res.writeHead(200, { 'content-type': 'application/vnd.debian.binary-package', 'content-length': body.length });
    if (!state.kbps) {
      res.end(body);
      return;
    }
    // Slow mirror: one slice every 100 ms.
    const slice = Math.max(1, Math.floor((state.kbps * 1024) / 10));
    let offset = 0;
    const timer = setInterval(() => {
      if (res.destroyed) return clearInterval(timer);
      res.write(body.subarray(offset, offset + slice));
      offset += slice;
      if (offset >= body.length) {
        clearInterval(timer);
        res.end();
      }
    }, 100);
    res.on('close', () => clearInterval(timer));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({
      origin: `http://127.0.0.1:${server.address().port}`,
      version,
      state,
      close: () => new Promise(done => { server.closeAllConnections(); server.close(() => done()); }),
    }));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const deb = value('--deb');
  if (!deb) {
    console.error('Usage : update-feed.mjs --deb <ezrabot_X.Y.Z_amd64.deb> [--port N] [--tamper] [--none] [--kbps N]');
    process.exit(1);
  }
  const mode = args.includes('--none') ? 'none' : args.includes('--tamper') ? 'tamper' : 'release';
  const feed = await startFeed({ deb, port: Number(value('--port') ?? 0), mode, kbps: Number(value('--kbps') ?? 0) });
  console.log(`EZRABOT_UPDATE_FEED=${feed.origin}  (version ${feed.version}, mode ${mode})`);
}
