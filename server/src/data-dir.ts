import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { managedBackupPaths, SQLITE_COMPANIONS } from './store.js';

const OWN_FOLDER = 'Choisissez pour MINO_DATA_DIR un dossier à vous.';
const OWN_SUBFOLDER = 'Choisissez un sous-dossier réservé aux données du serveur.';

export class DataDirError extends Error {}

export function preparePrivateDataDir(requested: string, home = homedir()) {
  if (!requested.trim()) throw new DataDirError(`MINO_DATA_DIR est vide. ${OWN_SUBFOLDER}`);
  const dataDir = resolve(requested);
  const paths = { dataDir, mino: join(dataDir, 'mino.sqlite'), missions: join(dataDir, 'missions.sqlite'), devices: join(dataDir, 'devices.sqlite') };
  const uid = process.getuid?.();
  if (uid === undefined) {
    mkdirSync(dataDir, { recursive: true });
    return paths;
  }
  try {
    const protectedPaths = protectedDirectories(home, requested);
    refuseBroad(dataDir, protectedPaths);
    prepareDirectory(dataDir, protectedPaths, uid);
    // SQLite gives new WAL and SHM files the mode of their database.
    for (const db of [paths.mino, paths.missions, paths.devices]) {
      for (const suffix of SQLITE_COMPANIONS) {
        lockFile(db + suffix, uid, suffix === '' && db !== paths.devices ? 'create' : 'if-present');
      }
    }
    for (const file of managedBackupPaths(paths.mino)) lockFile(file, uid, 'if-present');
    return paths;
  } catch (error) {
    if (error instanceof DataDirError) throw error;
    throw new DataDirError(`Le dossier de données ${dataDir} ne peut pas être protégé : ${error instanceof Error ? error.message : String(error)}`);
  }
}

function prepareDirectory(dataDir: string, protectedPaths: string[], uid: number): void {
  const { existing, missing } = splitExisting(dataDir);
  for (const path of rootDownTo(existing)) {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink() && entry.uid !== uid && (entry.uid !== 0 || path === dataDir)) {
      throw new DataDirError(`Le lien ${path} appartient à un autre compte. ${OWN_FOLDER}`);
    }
  }
  const ancestors = (path: string) => rootDownTo(missing.length ? path : dirname(path));
  for (const ancestor of new Set([...ancestors(existing), ...ancestors(realpathSync(existing))])) {
    refuseReplaceableAncestor(ancestor, uid);
  }
  let current = existing;
  for (const name of missing) {
    current = join(current, name);
    makeOwnDir(current, uid);
  }
  const real = realpathSync(dataDir);
  refuseBroad(real, protectedPaths);
  lockDir(real, uid);
}

function realIfPresent(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error) {
    if (code(error) !== 'ENOENT') throw error;
    return undefined;
  }
}

function protectedDirectories(home: string, requested: string): string[] {
  const protectedPaths = [resolve(home)];
  const realHome = realIfPresent(home);
  if (realHome) protectedPaths.push(realHome);
  const cwd = process.cwd();
  if (!isAbsolute(requested) || realIfPresent(requested) !== cwd) protectedPaths.push(cwd);
  return protectedPaths;
}

function refuseBroad(path: string, protectedPaths: string[]): void {
  const tooBroad = protectedPaths.some(dir => {
    const rel = relative(path, dir);
    return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  });
  if (path === parse(path).root || tooBroad) throw new DataDirError(`MINO_DATA_DIR désigne un dossier trop large (${path}). ${OWN_SUBFOLDER}`);
}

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

function rootDownTo(path: string): string[] {
  const all: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    all.unshift(current);
    if (current === dirname(current)) return all;
  }
}

function refuseReplaceableAncestor(path: string, uid: number): void {
  const stat = statSync(path);
  if (stat.uid !== uid && stat.uid !== 0) throw new DataDirError(`Le dossier ${path} appartient à un autre compte. ${OWN_FOLDER}`);
  const sticky = (stat.mode & 0o1000) !== 0;
  if (!sticky && (stat.mode & 0o020) && stat.gid !== process.getgid?.()) {
    throw new DataDirError(`Le dossier ${path} est modifiable par un autre groupe. ${OWN_FOLDER}`);
  }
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
    if ((stat.mode & 0o002) !== 0) {
      throw new DataDirError(`Le dossier de données ${path} est modifiable par tous les comptes. Vérifiez son contenu et réservez-le à votre compte.`);
    }
    if ((stat.mode & 0o7777) !== 0o700) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

function lockFile(path: string, uid: number, missing: 'create' | 'if-present'): void {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (code(error) === 'ELOOP') throw new DataDirError(`${path} est un lien. Le serveur n'ouvre pas ses bases à travers un lien.`);
    if (code(error) !== 'ENOENT') throw error;
    if (missing === 'if-present') return;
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
