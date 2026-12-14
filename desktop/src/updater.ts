/**
 * The update button's state machine, owned by the main process. The page only shows `updateView(state)`
 * and sends back an action; every URL and file path is chosen here. Kept free of Electron: the network,
 * dpkg and the system installer come in as ports, so the tests drive it with a local feed and fakes.
 *
 *   hidden → available → downloading → verifying → installer → restart (once dpkg shows the version)
 *   cancel: downloading or installer → available
 *   failure (network, signature, size, hash, installer, timeout) → error; install from error retries
 */
import { createHash, type KeyObject } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MAX_SIGNATURE_BYTES, selectRelease, UPDATE_REPOSITORY, UpdateRefused, verifySignature, type Release, type SignedManifest,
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
  /** A private folder for the download; emptied before each one. */
  dir: string;
  /** The `ezrabot` version dpkg reports as installed, or null. */
  installedVersion(): Promise<string | null>;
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
  /** Starts the background checks. */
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

export function createUpdater(ports: UpdaterPorts): Updater {
  const limits = { ...DEFAULT_LIMITS, ...ports.limits };
  let state: UpdateState = { kind: 'hidden' };
  let checking: Promise<void> | null = null;
  let running: { abort: AbortController; cancelled: boolean } | null = null;
  let restarting = false;
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;

  function set(next: UpdateState): void {
    state = next;
    ports.onState(next);
  }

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

  /** Writes exactly `manifest.size` bytes to `<dir>/<file>`, read-only once complete. */
  async function download(release: Release, manifest: SignedManifest, signal: AbortSignal): Promise<string> {
    await rm(ports.dir, { recursive: true, force: true });
    await mkdir(ports.dir, { recursive: true, mode: 0o700 });
    const target = join(ports.dir, manifest.file);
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

  /** Hashes the file the installer will read, after it is closed and read-only. */
  async function verifyFile(file: string, manifest: SignedManifest): Promise<void> {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
      size += chunk.length;
      hash.update(chunk);
    }
    if (size !== manifest.size || hash.digest('hex') !== manifest.sha256) {
      await rm(file, { force: true });
      throw new UpdateRefused('Le paquet téléchargé est altéré : il est refusé.');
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

  async function install(release: Release, run: NonNullable<typeof running>): Promise<void> {
    const { signal } = run.abort;
    ports.log({ event: 'update-install', version: release.version });
    try {
      set({ kind: 'downloading', release, received: 0, total: 0 });
      const manifest = verifySignature(await readBounded(assetUrl(release, release.signatureName), MAX_SIGNATURE_BYTES, signal), release, ports.publicKey);
      const file = await download(release, manifest, signal);
      set({ kind: 'verifying', release });
      await verifyFile(file, manifest);
      signal.throwIfAborted();
      if (await ports.installedVersion() !== release.version) {
        try {
          await ports.openInstaller(file);
        } catch (error) {
          ports.log({ event: 'update-installer-failed', error: String(error) });
          throw new UpdateFailed('Le programme d’installation d’Ubuntu ne s’est pas ouvert.');
        }
        set({ kind: 'installer', release });
        await waitInstalled(release, signal);
      }
      ports.log({ event: 'update-installed', version: release.version });
      set({ kind: 'restart', release });
    } catch (error) {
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
      // dpkg is asked again: the package may have been removed since the installer closed.
      if (await ports.installedVersion() !== release.version) {
        set({ kind: 'error', release, message: `EzraBot ${release.version} n’est plus installé.` });
        return;
      }
      await ports.restart(release);
    } finally {
      restarting = false;
    }
  }

  async function check(): Promise<void> {
    if (disposed || running || (state.kind !== 'hidden' && state.kind !== 'available')) return;
    try {
      const releases: unknown = JSON.parse(await readBounded(`${ports.feed.api}/repos/${UPDATE_REPOSITORY}/releases?per_page=30`, MAX_RELEASES_BYTES));
      const release = selectRelease(releases, ports.currentVersion);
      const installed = release ? await ports.installedVersion() : null;
      // The person may have pressed the button while the list was loading.
      if (disposed || running || (state.kind !== 'hidden' && state.kind !== 'available')) return;
      if (!release) {
        if (state.kind !== 'hidden') set({ kind: 'hidden' });
      } else if (installed === release.version) {
        set({ kind: 'restart', release });
      } else if (state.kind !== 'available' || state.release.version !== release.version) {
        set({ kind: 'available', release });
      }
      ports.log({ event: 'update-checked', available: release?.version ?? null });
    } catch (error) {
      // A background check stays silent: the button simply does not appear.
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
      } else if (action === 'cancel' && running && (state.kind === 'downloading' || state.kind === 'installer')) {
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
    /** The button text. */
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
      return { ...base, label: 'Installation…', cancel: true, detail: `Confirmez l’installation d’EzraBot ${target} dans la fenêtre d’Ubuntu.` };
    case 'restart':
      return { ...base, label: 'Redémarrer', action: 'restart', detail: `EzraBot ${target} est installé. Redémarrer EzraBot pour l’utiliser.` };
    case 'error':
      return { ...base, label: 'Réessayer', action: 'install', detail: `${state.message} La version ${currentVersion} reste utilisable.` };
  }
}

