/**
 * The update button's state machine, owned by the main process. The page only shows `updateView(state)`
 * and sends back an action; every URL and file path is chosen here. Kept free of Electron: the network,
 * dpkg and the system installer come in as ports, so the tests drive it with a local feed and fakes.
 *
 *   hidden → available → downloading → verifying → installer → restart (once dpkg shows the version)
 *   cancel: downloading → available. Once Ubuntu's installer has the file, only Ubuntu can stop it.
 *   failure (network, signature, size, hash, control fields, installed version, installer, timeout) → error;
 *   install from error retries with a new download.
 */
import { createHash, type KeyObject } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  compareVersions, MAX_SIGNATURE_BYTES, parseVersion, selectRelease, UPDATE_REPOSITORY, UpdateRefused, verifySignature, type Release, type SignedManifest,
} from './update-release';

export type UpdateState =
  | { kind: 'hidden' }
  | { kind: 'available'; release: Release }
  | { kind: 'downloading'; release: Release; received: number; total: number }
  | { kind: 'verifying'; release: Release }
  | { kind: 'installer'; release: Release }
  | { kind: 'restart'; release: Release }
  | { kind: 'error'; release: Release; message: string };

/** What the page may ask. `install` also retries after an error. */
type UpdateAction = 'install' | 'cancel' | 'restart';

export function isUpdateAction(value: unknown): value is UpdateAction {
  return value === 'install' || value === 'cancel' || value === 'restart';
}

export type DebControl = { package: string; version: string; architecture: string };

/** Where releases are listed and downloaded from: GitHub, or a loopback stand-in in tests. */
export type UpdateFeed = { api: string; downloads: string };
export const GITHUB_FEED: UpdateFeed = { api: 'https://api.github.com', downloads: 'https://github.com' };

export type UpdateLimits = {
  /** First check after start, then the interval between checks. */
  firstCheckMs: number;
  checkEveryMs: number;
  /** The releases list or the signature: one request each. */
  requestMs: number;
  /** The whole package download, and the longest pause between two chunks of it. */
  downloadMs: number;
  stallMs: number;
  /** How long the installer may stay open, and how often dpkg is asked meanwhile. */
  installerMs: number;
  pollMs: number;
  /** Progress is sent at most this often. */
  progressMs: number;
};

const DEFAULT_LIMITS: UpdateLimits = {
  firstCheckMs: 15_000,
  checkEveryMs: 6 * 60 * 60_000,
  requestMs: 15_000,
  downloadMs: 20 * 60_000,
  stallMs: 60_000,
  installerMs: 30 * 60_000,
  pollMs: 2_000,
  progressMs: 200,
};

const MAX_RELEASES_BYTES = 2 * 1024 * 1024;

type FetchPort = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;

type UpdaterPorts = {
  currentVersion: string;
  publicKey: KeyObject;
  feed: UpdateFeed;
  fetch: FetchPort;
  /** A private folder for downloads, emptied once per launch. Each download gets a new subfolder. */
  dir: string;
  /** The `ezrabot` version dpkg reports as installed, or null. */
  installedVersion(): Promise<string | null>;
  /** The control fields of a downloaded package. Throws when they cannot be read. */
  inspectPackage(file: string): Promise<DebControl>;
  /** Opens the verified package in Ubuntu's installer. Throws when it cannot. */
  openInstaller(file: string): Promise<void>;
  /** The new version is installed and the person asked to restart. */
  restart(release: Release): Promise<void>;
  onState(state: UpdateState): void;
  log(event: Record<string, unknown>): void;
  limits?: Partial<UpdateLimits>;
};

export type Updater = {
  state(): UpdateState;
  start(): void;
  /** One check now; skipped while an update runs. */
  check(): Promise<void>;
  act(action: UpdateAction): void;
  /** Stops the checks and any download; the state stays as it is. */
  dispose(): void;
};

/** Reads a response body chunk by chunk; leaving early cancels the request. */
async function* chunksOf(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** A failure the person can read; anything else reads as a network failure. */
class UpdateFailed extends Error {}

const NETWORK_FAILURE = 'Le téléchargement a échoué. Vérifiez la connexion, puis réessayez.';

/** How the installed `ezrabot` stands against a release; `unknown` when dpkg gives no stable version. */
function installedAgainst(installed: string | null, release: Release): 'unknown' | 'older' | 'same' | 'newer' {
  const version = installed === null ? null : parseVersion(installed);
  if (!version) return 'unknown';
  const order = compareVersions(version, parseVersion(release.version)!);
  return order < 0 ? 'older' : order === 0 ? 'same' : 'newer';
}

export function requireDebControl(control: DebControl | null, version: string): void {
  if (control?.package !== 'ezrabot' || control.version !== version || control.architecture !== 'amd64') {
    throw new UpdateRefused(`Le paquet n’est pas EzraBot ${version} pour amd64 : il est refusé.`);
  }
}

export function createUpdater(ports: UpdaterPorts): Updater {
  const limits = { ...DEFAULT_LIMITS, ...ports.limits };
  let state: UpdateState = { kind: 'hidden' };
  let checking: Promise<void> | null = null;
  let running: { abort: AbortController; cancelled: boolean } | null = null;
  let restarting = false;
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;
  let staleRemoved = false;

  function set(next: UpdateState): void {
    state = next;
    ports.onState(next);
  }

  const idle = () => !disposed && !running && (state.kind === 'hidden' || state.kind === 'available');

  const assetUrl = (release: Release, name: string) =>
    `${ports.feed.downloads}/${UPDATE_REPOSITORY}/releases/download/${encodeURIComponent(release.tag)}/${encodeURIComponent(name)}`;
  const headers = { accept: 'application/vnd.github+json', 'user-agent': `EzraBot-desktop/${ports.currentVersion}` };

  async function readBounded(url: string, maxBytes: number, signal?: AbortSignal): Promise<string> {
    const timeout = AbortSignal.timeout(limits.requestMs);
    const response = await ports.fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of chunksOf(response.body)) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new UpdateRefused('La réponse de GitHub est trop grande : la mise à jour est refusée.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  /**
   * Writes exactly `manifest.size` bytes to `<folder>/<file>`, read-only once complete. The folder is new:
   * a file an earlier installer may still read is never replaced.
   */
  async function download(release: Release, manifest: SignedManifest, folder: string, signal: AbortSignal): Promise<string> {
    const target = join(folder, manifest.file);
    const partial = `${target}.part`;
    const stall = new AbortController();
    let stallTimer = setTimeout(() => stall.abort(), limits.stallMs);
    let received = 0;
    try {
      const response = await ports.fetch(assetUrl(release, release.packageName), {
        signal: AbortSignal.any([signal, stall.signal, AbortSignal.timeout(limits.downloadMs)]), headers: { 'user-agent': headers['user-agent'] },
      });
      if (!response.ok || !response.body) throw new UpdateFailed(`Le téléchargement a échoué (HTTP ${response.status}). Réessayez plus tard.`);
      const declared = response.headers.get('content-length');
      if (declared !== null && Number(declared) !== manifest.size) throw new UpdateRefused('Le paquet n’a pas la taille signée : il est refusé.');
      const file = await open(partial, 'wx', 0o600);
      let sentAt = 0;
      try {
        for await (const chunk of chunksOf(response.body)) {
          clearTimeout(stallTimer);
          stallTimer = setTimeout(() => stall.abort(), limits.stallMs);
          received += chunk.byteLength;
          if (received > manifest.size) throw new UpdateRefused('Le paquet dépasse la taille signée : il est refusé.');
          await file.write(chunk);
          if (Date.now() - sentAt >= limits.progressMs) {
            sentAt = Date.now();
            set({ kind: 'downloading', release, received, total: manifest.size });
          }
        }
      } finally {
        await file.close();
      }
    } finally {
      clearTimeout(stallTimer);
    }
    if (received !== manifest.size) throw new UpdateRefused('Le paquet est incomplet : il est refusé.');
    set({ kind: 'downloading', release, received, total: manifest.size });
    await chmod(partial, 0o400);
    await rename(partial, target);
    return target;
  }

  /** Hashes the file the installer will read, after it is closed and read-only, then reads its control fields. */
  async function verifyFile(file: string, manifest: SignedManifest, release: Release): Promise<void> {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
      size += chunk.length;
      hash.update(chunk);
    }
    if (size !== manifest.size || hash.digest('hex') !== manifest.sha256) throw new UpdateRefused('Le paquet téléchargé est altéré : il est refusé.');
    const control = await ports.inspectPackage(file).catch((error: unknown) => {
      ports.log({ event: 'update-control-unreadable', error: String(error) });
      return null;
    });
    try {
      requireDebControl(control, release.version);
    } catch (error) {
      ports.log({ event: 'update-control-refused', expected: release.version, control });
      throw error;
    }
  }

  async function waitInstalled(release: Release, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + limits.installerMs;
    while (Date.now() < deadline) {
      if (await ports.installedVersion() === release.version) return;
      await new Promise<void>(done => {
        const wake = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', wake);
          done();
        };
        const timer = setTimeout(wake, limits.pollMs);
        signal.addEventListener('abort', wake, { once: true });
      });
      signal.throwIfAborted();
    }
    throw new UpdateFailed('L’installation n’a pas été confirmée. Réessayez quand vous voulez.');
  }

  /** A new private subfolder of `dir`; leftovers of an earlier launch go first. */
  async function newFolder(): Promise<string> {
    if (!staleRemoved) {
      await rm(ports.dir, { recursive: true, force: true });
      staleRemoved = true;
    }
    await mkdir(ports.dir, { recursive: true, mode: 0o700 });
    return mkdtemp(join(ports.dir, 'download-'));
  }

  async function signedManifest(release: Release, signal?: AbortSignal): Promise<SignedManifest> {
    const signature = await readBounded(assetUrl(release, release.signatureName), MAX_SIGNATURE_BYTES, signal);
    return verifySignature(signature, release, ports.publicKey);
  }

  async function install(release: Release, run: NonNullable<typeof running>): Promise<void> {
    const { signal } = run.abort;
    ports.log({ event: 'update-install', version: release.version });
    let folder: string | null = null;
    let handedOff = false;
    try {
      set({ kind: 'downloading', release, received: 0, total: 0 });
      const manifest = await signedManifest(release, signal);
      folder = await newFolder();
      const file = await download(release, manifest, folder, signal);
      set({ kind: 'verifying', release });
      await verifyFile(file, manifest, release);
      const standing = installedAgainst(await ports.installedVersion(), release);
      if (standing === 'unknown') throw new UpdateFailed('EzraBot ne lit pas sa version installée : la mise à jour est arrêtée.');
      if (standing === 'newer') {
        await rm(folder, { recursive: true, force: true });
        set({ kind: 'hidden' });
        return;
      }
      if (standing === 'older') {
        signal.throwIfAborted();
        // Set before the handoff: once the installer has the file, Annuler must be gone.
        set({ kind: 'installer', release });
        handedOff = true;
        try {
          await ports.openInstaller(file);
        } catch (error) {
          ports.log({ event: 'update-installer-failed', error: String(error) });
          throw new UpdateFailed('Le programme d’installation d’Ubuntu ne s’est pas ouvert.');
        }
        await waitInstalled(release, signal);
      }
      ports.log({ event: 'update-installed', version: release.version });
      set({ kind: 'restart', release });
    } catch (error) {
      if (folder && !handedOff) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
      if (disposed) return;
      if (run.cancelled) {
        ports.log({ event: 'update-cancelled', version: release.version, during: state.kind });
        set({ kind: 'available', release });
        return;
      }
      const message = error instanceof UpdateRefused || error instanceof UpdateFailed ? error.message : NETWORK_FAILURE;
      ports.log({ event: 'update-failed', version: release.version, during: state.kind, error: String(error) });
      set({ kind: 'error', release, message });
    }
  }

  async function restart(release: Release): Promise<void> {
    if (restarting) return;
    restarting = true;
    try {
      const standing = installedAgainst(await ports.installedVersion(), release);
      if (standing === 'newer') return set({ kind: 'hidden' });
      if (standing !== 'same') {
        set({ kind: 'error', release, message: `EzraBot ${release.version} n’est plus installé.` });
        return;
      }
      await ports.restart(release);
    } finally {
      restarting = false;
    }
  }

  async function check(): Promise<void> {
    if (!idle()) return;
    try {
      const releases: unknown = JSON.parse(await readBounded(`${ports.feed.api}/repos/${UPDATE_REPOSITORY}/releases?per_page=30`, MAX_RELEASES_BYTES));
      const release = selectRelease(releases, ports.currentVersion);
      const standing = release ? installedAgainst(await ports.installedVersion(), release) : null;
      if (release && standing === 'older') await signedManifest(release);
      if (!idle()) return;
      if (!release || standing === 'newer' || standing === 'unknown') {
        if (state.kind !== 'hidden') set({ kind: 'hidden' });
      } else if (standing === 'same') {
        set({ kind: 'restart', release });
      } else if (state.kind !== 'available' || state.release.version !== release.version) {
        set({ kind: 'available', release });
      }
      ports.log({ event: 'update-checked', available: release?.version ?? null });
    } catch (error) {
      if (error instanceof UpdateRefused && idle() && state.kind === 'available') set({ kind: 'hidden' });
      ports.log({ event: 'update-check-failed', error: String(error) });
    }
  }

  function checkOnce(): Promise<void> {
    checking ??= check().finally(() => { checking = null; });
    return checking;
  }

  function schedule(delay: number): void {
    timer = setTimeout(() => void checkOnce().then(() => { if (!disposed) schedule(limits.checkEveryMs); }), delay);
    timer.unref();
  }

  return {
    state: () => state,
    start: () => schedule(limits.firstCheckMs),
    check: checkOnce,
    act(action) {
      if (disposed) return;
      if (action === 'install' && (state.kind === 'available' || state.kind === 'error') && !running) {
        const run = { abort: new AbortController(), cancelled: false };
        running = run;
        void install(state.release, run).finally(() => { running = null; });
      } else if (action === 'cancel' && running && state.kind === 'downloading') {
        running.cancelled = true;
        running.abort.abort();
      } else if (action === 'restart' && state.kind === 'restart') {
        void restart(state.release);
      } else {
        ports.log({ event: 'update-action-ignored', action, state: state.kind });
      }
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      if (running) running.abort.abort();
    },
  };
}

/** What the header button shows. The page renders it and nothing more. */
export type UpdateView =
  | { visible: false }
  | {
    visible: true;
    kind: Exclude<UpdateState['kind'], 'hidden'>;
    label: string;
    /** Shown on hover and keyboard focus, and read by screen readers. */
    detail: string;
    /** What a click asks; null while work runs. */
    action: 'install' | 'restart' | null;
    /** A small « Annuler » next to the button. */
    cancel: boolean;
    /** 0–100 while downloading. */
    progress: number | null;
  };

export function updateView(state: UpdateState, currentVersion: string): UpdateView {
  if (state.kind === 'hidden') return { visible: false };
  const target = state.release.version;
  const base = { visible: true as const, kind: state.kind, cancel: false, progress: null, action: null };
  switch (state.kind) {
    case 'available':
      return { ...base, label: 'Mettre à jour', action: 'install', detail: `EzraBot ${target} est disponible (version actuelle ${currentVersion}). Télécharger, vérifier puis installer.` };
    case 'downloading': {
      const progress = state.total > 0 ? Math.floor((state.received / state.total) * 100) : 0;
      return { ...base, label: `Mise à jour ${progress} %`, cancel: true, progress, detail: `Téléchargement d’EzraBot ${target} : ${progress} %.` };
    }
    case 'verifying':
      return { ...base, label: 'Vérification…', detail: `Vérification de la signature et de l’intégrité d’EzraBot ${target}.` };
    case 'installer':
      return { ...base, label: 'Installation…', detail: `Confirmez l’installation d’EzraBot ${target} dans la fenêtre d’Ubuntu, ou fermez-la pour renoncer.` };
    case 'restart':
      return { ...base, label: 'Redémarrer', action: 'restart', detail: `EzraBot ${target} est installé. Redémarrer EzraBot pour l’utiliser.` };
    case 'error':
      return { ...base, label: 'Réessayer', action: 'install', detail: `${state.message} La version ${currentVersion} reste utilisable.` };
  }
}
