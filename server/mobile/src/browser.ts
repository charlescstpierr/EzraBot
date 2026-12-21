import { z } from 'zod';
import { BrowserSessionSchema, BrowserSessionStatusSchema } from './generated/mobile-protocol';
import { PendingEraseSchema, RemoteError, erasePairing, removePairingData, safeBase, scope, type Erasure, type Storage } from './controller';

const key = 'mino-browser-identity-v1';
const identitySchema = z.strictObject({ session: BrowserSessionSchema, claim: z.null() });
const savedSchema = z.union([identitySchema, PendingEraseSchema]);
type Cache = Pick<Storage, 'read' | 'write' | 'remove'>;

export function createBrowserAccess(cache: Cache, origin: string, fetcher: typeof fetch = fetch) {
  const base = safeBase(origin);
  const writeIdentity = (raw: string | null) => raw === null ? cache.remove(key) : cache.write(key, raw);
  async function saved() {
    const raw = await cache.read(key);
    if (!raw) return null;
    try { return savedSchema.parse(JSON.parse(raw)); }
    catch { await cache.remove(key); return null; }
  }
  async function request(path: string, body?: unknown): Promise<unknown> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 12000);
    try {
      const response = await fetcher(path, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'same-origin', redirect: 'error', signal: abort.signal,
        headers: { 'Content-Type': 'application/json', 'X-Mino-Web': '1' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const value: unknown = await response.json();
      if (!response.ok) {
        const error = z.object({ code: z.string(), message: z.string() }).safeParse(value);
        throw new RemoteError(response.status, error.success ? error.data.code : 'browser_error', error.success ? error.data.message : 'Connexion au PC indisponible.');
      }
      return value;
    } finally { clearTimeout(timer); }
  }
  let pendingErase: Erasure | null = null;
  async function erase(owner: Erasure['owner']) {
    const erasure = pendingErase = { owner, instructionOnDisk: false };
    await erasePairing(cache, erasure, writeIdentity);
    pendingErase = null;
  }
  const sameOrigin = (url: string) => { try { return safeBase(url) === base; } catch { return false; } };
  async function currentIdentity(value: z.infer<typeof savedSchema> | null) {
    if (value && 'session' in value && !sameOrigin(value.session.url)) {
      await erase(value.session);
      return null;
    }
    return value && JSON.stringify(value);
  }
  function checked(value: unknown) {
    const status = BrowserSessionStatusSchema.parse(value);
    if (status.state !== 'unpaired' && safeBase(status.session.url) !== base)
      throw Error('La réponse appartient à un autre ordinateur.');
    return status;
  }
  return {
    async readSecret(): Promise<string | null> {
      const prior = await saved();
      if (pendingErase?.owner) {
        if (!prior) await erase(pendingErase.owner);
        else if (scope('erase' in prior ? prior.erase : prior.session) !== scope(pendingErase.owner))
          await removePairingData(cache, pendingErase.owner);
        pendingErase = null;
      }
      if (prior && ('erase' in prior || !sameOrigin(prior.session.url))) return currentIdentity(prior);
      let value: unknown;
      try { value = await request('/m/browser/session'); }
      catch (error) {
        if (error instanceof RemoteError) throw error;
        const now = await saved();
        if (now || prior) return currentIdentity(now);
        throw new RemoteError(0, 'offline', 'PC injoignable. Vérifie le réseau, puis réessaie.');
      }
      const status = checked(value);
      const now = await saved();
      if (JSON.stringify(now) !== JSON.stringify(prior)) return currentIdentity(now);
      if (prior && (status.state === 'unpaired' || scope(prior.session) !== scope(status.session)))
        await erase(prior.session);
      if (status.state === 'unpaired') return null;
      const raw = JSON.stringify({ session: status.session, claim: null });
      await cache.write(key, raw);
      return raw;
    },
    async writeSecret(raw: string | null) {
      if (raw === null) { await cache.remove(key); return; }
      const value = savedSchema.parse(JSON.parse(raw));
      if ('session' in value && safeBase(value.session.url) !== base) throw Error('Autre ordinateur.');
      await cache.write(key, JSON.stringify(value));
    },
    async claim(deviceName: string) {
      const status = checked(await request('/m/browser/claim', { deviceName }));
      if (status.state === 'unpaired') throw Error('La demande d’accès n’a pas été enregistrée.');
      return status.session;
    },
    async forget() { await request('/m/browser/logout', {}); },
  };
}
