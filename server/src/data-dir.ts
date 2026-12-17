import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';

/** The databases the server may open in its data folder. */
const DATABASES = ['mino.sqlite', 'missions.sqlite', 'devices.sqlite'];
/** SQLite's own files, and `.pre-v2`: the full copy the store makes before a migration (`MANAGED_BACKUPS` in `store.ts`). */
const SIDECARS = ['', '-wal', '-shm', '-journal', '.pre-v2'];
/** Opened on every start. Created empty and private first, so SQLite gives their `-wal` and `-shm` files the same mode. */
const ALWAYS_OPENED = new Set(['mino.sqlite', 'missions.sqlite']);

const OWN_FOLDER = 'Choisissez pour MINO_DATA_DIR un dossier à vous.';
const OWN_SUBFOLDER = 'Choisissez un sous-dossier réservé aux données du serveur.';

/** The data folder cannot be made private safely. The message is in French for the person who starts the server. */
export class DataDirError extends Error {}

/**
 * Creates or corrects the server's data folder before any database opens. The folder ends in `0700` and every database
 * file and sidecar in `0600`. Starting fails instead when the folder is too broad (`/`, home or one of its parents), is
 * shared (sticky bit), writable by every account or owned by another one, when a parent can be replaced by another
 * account, or when a database name is a link, a hard link or not a regular file. Nothing outside the folder and its
 * database files changes mode.
 * Returns the resolved path as given, so the paths derived from it stay the same.
 */
export function preparePrivateDataDir(requested: string, home = homedir()): string {
  const dataDir = resolve(requested);
  const uid = process.getuid?.();
  if (uid === undefined) {
    // No POSIX owners and modes on this platform.
    mkdirSync(dataDir, { recursive: true });
    return dataDir;
  }
  try {
    refuseBroad(dataDir, home);
    const { existing, missing } = splitExisting(dataDir);
    // The data folder itself is checked by `lockDir`: only its parents here.
    const parents = (path: string) => missing.length ? lineage(path) : lineage(path).slice(0, -1);
    for (const ancestor of [...parents(existing), ...parents(realpathSync(existing))]) checkAncestor(ancestor, uid);
    let current = existing;
    for (const name of missing) {
      current = join(current, name);
      makeOwnDir(current, uid);
    }
    const real = realpathSync(dataDir);
    refuseBroad(real, home);
    lockDir(real, uid);
    for (const name of DATABASES) {
      for (const suffix of SIDECARS) lockFile(join(real, name + suffix), uid, suffix === '' && ALWAYS_OPENED.has(name));
    }
    return dataDir;
  } catch (error) {
    if (error instanceof DataDirError) throw error;
    throw new DataDirError(`Le dossier de données ${dataDir} ne peut pas être protégé : ${error instanceof Error ? error.message : String(error)}`);
  }
}

function refuseBroad(path: string, home: string): void {
  const homes = [resolve(home)];
  try {
    homes.push(realpathSync(home));
  } catch {
    // A home that does not exist has no parent to protect beyond its path.
  }
  const holdsHome = homes.some(h => {
    const rel = relative(path, h);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
  if (path === parse(path).root || holdsHome) throw new DataDirError(`MINO_DATA_DIR désigne un dossier trop large (${path}). ${OWN_SUBFOLDER}`);
}

/** The deepest part of `path` that exists, and the names still to create below it. */
function splitExisting(path: string): { existing: string; missing: string[] } {
  const missing: string[] = [];
  let existing = path;
  for (;;) {
    try {
      lstatSync(existing);
      return { existing, missing };
    } catch (error) {
      if (code(error) !== 'ENOENT' || existing === dirname(existing)) throw error;
      missing.unshift(basename(existing));
      existing = dirname(existing);
    }
  }
}

/** `path` and each of its parents, from the root down. */
function lineage(path: string): string[] {
  const all: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    all.unshift(current);
    if (current === dirname(current)) return all;
  }
}

/** Another account must not be able to replace a folder on the way to the data. */
function checkAncestor(path: string, uid: number): void {
  const stat = statSync(path);
  if (stat.uid !== uid && stat.uid !== 0) throw new DataDirError(`Le dossier ${path} appartient à un autre compte. ${OWN_FOLDER}`);
  const sticky = (stat.mode & 0o1000) !== 0;
  if ((stat.mode & 0o002) !== 0 && !sticky) throw new DataDirError(`Le dossier ${path} est modifiable par tous les comptes. ${OWN_FOLDER}`);
}

function makeOwnDir(path: string, uid: number): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (code(error) !== 'EEXIST') throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== uid) throw new DataDirError(`Le dossier ${path} existe déjà et n'est pas à vous. Le serveur ne s'en sert pas.`);
}

function lockDir(path: string, uid: number): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (stat.uid !== uid) throw new DataDirError(`Le dossier de données ${path} appartient à un autre compte.`);
    if ((stat.mode & 0o1000) !== 0) throw new DataDirError(`Le dossier de données ${path} est un dossier partagé. ${OWN_SUBFOLDER}`);
    // Every account could have put a file or a link in it: the person checks its content before the server uses it.
    if ((stat.mode & 0o002) !== 0) {
      throw new DataDirError(`Le dossier de données ${path} est modifiable par tous les comptes. Vérifiez son contenu, puis lancez « chmod 700 ${path} ».`);
    }
    if ((stat.mode & 0o7777) !== 0o700) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

/** Makes one database file private without following a link. `create`: make it empty and private when it is missing. */
function lockFile(path: string, uid: number, create: boolean): void {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (code(error) === 'ELOOP') throw new DataDirError(`${path} est un lien. Le serveur n'ouvre pas ses bases à travers un lien.`);
    if (code(error) !== 'ENOENT') throw error;
    if (!create) return;
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new DataDirError(`${path} n'est pas un fichier ordinaire.`);
    if (stat.uid !== uid) throw new DataDirError(`${path} appartient à un autre compte.`);
    if (stat.nlink !== 1) throw new DataDirError(`${path} a un autre nom ailleurs (lien physique). Le serveur ne change pas ses droits.`);
    if ((stat.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

function code(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}
