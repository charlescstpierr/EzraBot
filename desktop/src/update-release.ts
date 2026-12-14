/**
 * Which GitHub release is an update, and whether its signed manifest is authentic. Kept free of Electron
 * so the tests can call it directly. The repository also keeps proof archives in its releases: only an
 * exact `vX.Y.Z` tag, published, not a pre-release, with both the package and its signature, counts.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';

export const UPDATE_REPOSITORY = 'charlescstpierr/EzraBot';
export const SIGNATURE_FORMAT = 'ezrabot-update-v1';
/** A signature file is a few hundred bytes: anything larger is refused unread. */
export const MAX_SIGNATURE_BYTES = 4096;
const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;

type Version = readonly [number, number, number];

export type Release = {
  version: string;
  tag: string;
  /** `ezrabot_<version>_amd64.deb` */
  packageName: string;
  /** `ezrabot_<version>_amd64.deb.sig` */
  signatureName: string;
};

/** What the release key signs: the version, the file name, its exact size and its SHA-256. */
export type SignedManifest = { version: string; file: string; size: number; sha256: string };

const STABLE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

/** A stable `X.Y.Z` only: no `v`, no pre-release or build suffix, no leading zero. */
export function parseVersion(text: string): Version | null {
  const match = STABLE.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareVersions(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function packageName(version: string): string {
  return `ezrabot_${version}_amd64.deb`;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function uploadedAssets(release: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  if (!Array.isArray(release.assets)) return names;
  for (const raw of release.assets) {
    const asset = record(raw);
    if (asset && typeof asset.name === 'string' && (asset.state === undefined || asset.state === 'uploaded')) names.add(asset.name);
  }
  return names;
}

/**
 * The newest release above `current` from the `GET /repos/{owner}/{repo}/releases` reply, or null.
 * Drafts, pre-releases, other tags (proof archives) and releases without both files are skipped.
 */
export function selectRelease(releases: unknown, current: string): Release | null {
  const installed = parseVersion(current);
  if (!installed || !Array.isArray(releases)) return null;
  let best: { release: Release; version: Version } | null = null;
  for (const raw of releases) {
    const release = record(raw);
    if (!release || release.draft !== false || release.prerelease !== false || typeof release.tag_name !== 'string') continue;
    if (!release.tag_name.startsWith('v')) continue;
    const text = release.tag_name.slice(1);
    const version = parseVersion(text);
    if (!version || compareVersions(version, installed) <= 0) continue;
    const name = packageName(text);
    const assets = uploadedAssets(release);
    if (!assets.has(name) || !assets.has(`${name}.sig`)) continue;
    if (best && compareVersions(version, best.version) <= 0) continue;
    best = { release: { version: text, tag: release.tag_name, packageName: name, signatureName: `${name}.sig` }, version };
  }
  return best?.release ?? null;
}

/** The exact bytes the release key signs. A field cannot slide into another: each sits on its own named line. */
export function signedMessage(manifest: SignedManifest): Buffer {
  return Buffer.from([SIGNATURE_FORMAT, `version=${manifest.version}`, `file=${manifest.file}`, `size=${manifest.size}`, `sha256=${manifest.sha256}`, ''].join('\n'), 'utf8');
}

export class UpdateRefused extends Error {}

function readSignatureFile(text: string): { manifest: SignedManifest; signature: Buffer } | null {
  let fields: Record<string, unknown> | null;
  try {
    fields = record(JSON.parse(text));
  } catch {
    return null;
  }
  if (!fields || fields.format !== SIGNATURE_FORMAT) return null;
  const { version, file, size, sha256, signature } = fields;
  if (typeof version !== 'string' || typeof file !== 'string' || typeof signature !== 'string') return null;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 || size > MAX_PACKAGE_BYTES) return null;
  return { manifest: { version, file, size, sha256 }, signature: Buffer.from(signature, 'base64') };
}

/**
 * Reads a `.sig` file and checks it against the pinned public key and the release it was published with.
 * Throws UpdateRefused when the file is malformed, the signature is wrong, or it names another version or file.
 */
export function verifySignature(text: string, release: Release, publicKey: KeyObject): SignedManifest {
  const read = readSignatureFile(text);
  if (!read) throw new UpdateRefused('La signature de la mise à jour est illisible : le paquet est refusé.');
  if (read.signature.length !== 64 || !verify(null, signedMessage(read.manifest), publicKey, read.signature)) {
    throw new UpdateRefused('La signature de la mise à jour n’est pas valide : le paquet est refusé.');
  }
  if (read.manifest.version !== release.version || read.manifest.file !== release.packageName) {
    throw new UpdateRefused('La signature ne correspond pas à cette version : le paquet est refusé.');
  }
  return read.manifest;
}

/** An Ed25519 public key in PEM (SPKI). Throws on any other key. */
export function loadPublicKey(pem: string): KeyObject {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('La clé de mise à jour doit être une clé publique Ed25519.');
  return key;
}
