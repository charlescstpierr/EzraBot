// Release signing for the in-app update button (docs/release.md). Run `npm run build --prefix desktop` first.
//
//   node scripts/sign-update.mjs keygen <folder>                      ezrabot-update.key (private, 0600) and ezrabot-update.pub.pem
//   node scripts/sign-update.mjs sign --key <private.key> <ezrabot_X.Y.Z_amd64.deb>   writes <deb>.sig
//   node scripts/sign-update.mjs verify --public <public.pem> <ezrabot_X.Y.Z_amd64.deb>  checks <deb>.sig as the app does
//
// The private key never enters the repository or the package; only the public key is packaged.
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const release = require(join(here, 'dist/src/update-release.js'));
const { debControl } = require(join(here, 'dist/src/update-system.js'));
const { requireDebControl } = require(join(here, 'dist/src/updater.js'));

/** The manifest of a package file, named `ezrabot_<version>_amd64.deb`. */
function manifestOf(file) {
  const name = basename(file);
  const match = /^ezrabot_(.+)_amd64\.deb$/.exec(name);
  if (!match || !release.parseVersion(match[1])) throw new Error(`Nom de paquet inattendu : ${name} (attendu ezrabot_X.Y.Z_amd64.deb)`);
  const bytes = readFileSync(file);
  return { version: match[1], file: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** The `.sig` file content for `file`, signed with an Ed25519 private key (PEM). */
async function signatureFor(file, privateKeyPem) {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('La clé de signature doit être une clé privée Ed25519.');
  const manifest = manifestOf(file);
  requireDebControl(await debControl('/usr/bin/dpkg-deb', file), manifest.version);
  const signature = sign(null, release.signedMessage(manifest), key).toString('base64');
  return `${JSON.stringify({ format: release.SIGNATURE_FORMAT, ...manifest, signature }, null, 2)}\n`;
}

export function keygen(folder) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const privateFile = join(folder, 'ezrabot-update.key');
  const publicFile = join(folder, 'ezrabot-update.pub.pem');
  if (existsSync(privateFile)) throw new Error(`${privateFile} existe déjà : il n’est pas remplacé.`);
  writeFileSync(privateFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  writeFileSync(publicFile, publicKey.export({ type: 'spki', format: 'pem' }));
  return { privateFile, publicFile };
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index === -1 || !args[index + 1]) throw new Error(`Option manquante : ${name}`);
  return args[index + 1];
}

async function main([command, ...args]) {
  if (command === 'keygen' && args[0]) {
    const { privateFile, publicFile } = keygen(args[0]);
    console.log(`clé privée ${privateFile} (à garder hors du dépôt)\nclé publique ${publicFile}`);
  } else if (command === 'sign') {
    const file = args.at(-1);
    writeFileSync(`${file}.sig`, await signatureFor(file, readFileSync(option(args, '--key'), 'utf8')));
    console.log(`${file}.sig`);
  } else if (command === 'verify') {
    const file = args.at(-1);
    const actual = manifestOf(file);
    const { version } = actual;
    const name = basename(file);
    const manifest = release.verifySignature(readFileSync(`${file}.sig`, 'utf8'), { version, tag: `v${version}`, packageName: name, signatureName: `${name}.sig` },
      release.loadPublicKey(readFileSync(option(args, '--public'), 'utf8')));
    if (actual.size !== manifest.size || actual.sha256 !== manifest.sha256) throw new Error('Le paquet ne correspond pas à sa signature.');
    requireDebControl(await debControl('/usr/bin/dpkg-deb', file), version);
    console.log(`signature valide : ${name}, ${manifest.size} octets, sha256 ${manifest.sha256}`);
  } else {
    throw new Error('Usage : sign-update.mjs keygen <dossier> | sign --key <clé privée> <deb> | verify --public <clé publique> <deb>');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
