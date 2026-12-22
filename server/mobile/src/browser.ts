import { z } from 'zod';
import { BrowserSessionSchema, BrowserSessionStatusSchema } from './generated/mobile-protocol';
import { InterruptedErase, PendingEraseSchema, RemoteError, erasePairing, removePairingData, safeBase, scope, withTabLock, type Erasure, type Storage } from './controller';

const key = 'mino-browser-identity-v1';
const identitySchema = z.strictObject({ session: BrowserSessionSchema, claim: z.null() });
const savedSchema = z.union([identitySchema, PendingEraseSchema]);
type Cache = Pick<Storage, 'read' | 'write' | 'remove' | 'locks'>;

export function createBrowserAccess(cache: Cache, origin: string, fetcher: typeof fetch = fetch) {
  const base = safeBase(origin);
  const storedScope = (value: z.infer<typeof savedSchema>) => scope('erase' in value ? value.erase : value.session);
  async function writeIdentity(raw: string | null, owner?: Erasure['owner']) {
    if (owner !== undefined) {
      const current = await saved();
      if (current && (!owner || storedScope(current) !== scope(owner))) return;
    }
    if (raw === null) await cache.remove(key);
    else await cache.write(key, raw);
  }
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
      const value: unknown = await response.json().catch((error: unknown) => {
        if (!response.ok) return null;
        if (!(error instanceof SyntaxError)) throw error;
        throw new RemoteError(response.status, 'invalid_reply', 'La réponse du PC est illisible.');
      });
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
    try { await erasePairing(cache, erasure, writeIdentity); }
    catch (error) { throw new InterruptedErase(String(error)); }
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
    const status = BrowserSessionStatusSchema.safeParse(value);
    if (!status.success) throw new RemoteError(200, 'invalid_reply', 'La réponse du PC est illisible.');
    if (status.data.state !== 'unpaired' && !sameOrigin(status.data.session.url))
      throw new RemoteError(200, 'wrong_origin', 'La réponse appartient à un autre ordinateur.');
    return status.data;
  }
  async function beforeCheck(mode?: 'local'): Promise<{ raw: string | null } | { prior: z.infer<typeof identitySchema> | null }> {
    let prior = await saved();
    if (pendingErase?.owner) {
      if (!prior || ('session' in prior && scope(prior.session) === scope(pendingErase.owner))) {
        await erase(pendingErase.owner);
        return { raw: await currentIdentity(await saved()) };
      }
      if (storedScope(prior) !== scope(pendingErase.owner)) {
        await removePairingData(cache, pendingErase.owner);
        pendingErase = null;
        return { raw: await currentIdentity(await saved()) };
      }
      pendingErase = null;
    }
    if (mode === 'local' || (prior && 'erase' in prior)) return { raw: await currentIdentity(prior) };
    if (prior && !sameOrigin(prior.session.url)) {
      await erase(prior.session);
      prior = null;
    }
    return { prior };
  }
  return {
    async readSecret(mode?: 'local'): Promise<string | null> {
      const start = mode === 'local' ? await beforeCheck(mode) : await withTabLock(cache, () => beforeCheck());
      if ('raw' in start) return start.raw;
      const { prior } = start;
      let value: unknown;
      try { value = await request('/m/browser/session'); }
      catch (error) {
        if (error instanceof RemoteError) throw error;
        return withTabLock(cache, async () => {
          const now = await saved();
          if (now || prior) return currentIdentity(now);
          throw new RemoteError(0, 'offline', 'PC injoignable. Vérifie le réseau, puis réessaie.');
        });
      }
      const status = checked(value);
      return withTabLock(cache, async () => {
        const now = await saved();
        if (JSON.stringify(now) !== JSON.stringify(prior)) return currentIdentity(now);
        if (prior && (status.state === 'unpaired' || scope(prior.session) !== scope(status.session))) {
          await erase(prior.session);
          const replacement = await saved();
          if (replacement) return currentIdentity(replacement);
        }
        if (status.state === 'unpaired') return null;
        const raw = JSON.stringify({ session: status.session, claim: null });
        await cache.write(key, raw);
        return raw;
      });
    },
    async writeSecret(raw: string | null, owner?: Erasure['owner']) {
      if (raw === null) return writeIdentity(null, owner);
      const value = savedSchema.parse(JSON.parse(raw));
      if ('session' in value && safeBase(value.session.url) !== base) throw Error('Autre ordinateur.');
      await writeIdentity(JSON.stringify(value), owner);
    },
    async claim(deviceName: string) {
      const status = checked(await request('/m/browser/claim', { deviceName }));
      if (status.state === 'unpaired') throw Error('La demande d’accès n’a pas été enregistrée.');
      return status.session;
    },
    async forget() { await request('/m/browser/logout', {}); },
  };
}
