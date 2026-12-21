import type { IncomingMessage, ServerResponse } from 'node:http';
import { ChannelConfigError } from './channel-adapter.js';
import { parseChannelSenders } from './channel-personal.js';
import { ChannelConfigBodySchema, ChannelPersonalBodySchema, ChannelReleaseBodySchema } from './channel-protocol.js';
import { CHANNEL_KINDS, parseChannelAllowlist, type ChannelRuntime } from './channel-runtime.js';

export type ChannelRouteOptions = {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  runtime: ChannelRuntime | undefined;
  /** Throws unless the read comes from the PC page (its session header). */
  checkLocalGet(req: IncomingMessage): void;
  /** Throws unless the write comes from the PC page (origin, session header, JSON). */
  checkLocalPost(req: IncomingMessage): void;
  sendJson(res: ServerResponse, status: number, value: unknown): void;
  /** The bounded JSON body of a checked POST. */
  readJson(req: IncomingMessage): Promise<unknown>;
};

const ACTION = /^\/api\/channels\/([a-z]{1,20})\/(start|stop|config|release-unknown|personal)$/;

/**
 * `GET /api/channels`, then `POST /api/channels/:channel/` `start`, `stop`, `config` (allowlist and character),
 * `release-unknown` (each uncertain send of the account named by the card's `accountRef` may be tried once more) and
 * `personal` (the senders of that account whose private chats reach the personal context), for the PC only.
 * Returns `false` for any other path. Statuses carry no token and no full identifier.
 */
export async function handleChannelRoute(options: ChannelRouteOptions): Promise<boolean> {
  const { req, res, path, runtime } = options;
  if (path !== '/api/channels' && !path.startsWith('/api/channels/')) return false;
  if (path === '/api/channels') {
    if (req.method !== 'GET') return refuse(options, 405, 'Méthode refusée.');
    options.checkLocalGet(req);
    if (!runtime) return refuse(options, 503, 'Les canaux externes ne sont pas disponibles.');
    options.sendJson(res, 200, { ok: true, channels: runtime.status() });
    return true;
  }
  const match = ACTION.exec(path);
  const kind = CHANNEL_KINDS.find((candidate) => candidate === match?.[1]);
  if (!match || !kind) return refuse(options, 404, 'Canal inconnu.');
  if (req.method !== 'POST') return refuse(options, 405, 'Méthode refusée.');
  options.checkLocalPost(req);
  if (!runtime) return refuse(options, 503, 'Les canaux externes ne sont pas disponibles.');
  if (match[2] === 'start') await runtime.startChannel(kind);
  else if (match[2] === 'stop') await runtime.stopChannel(kind);
  else if (match[2] === 'release-unknown') {
    const body = ChannelReleaseBodySchema.safeParse(await options.readJson(req));
    if (!body.success) return refuse(options, 400, 'Référence du compte manquante. Rien n’a été libéré.');
    if (!runtime.releaseUnknown(kind, body.data.accountRef)) {
      return refuse(options, 409, 'Le compte du canal a changé depuis l’affichage de la carte. Rien n’a été libéré : vérifiez la carte relue.');
    }
  } else if (match[2] === 'personal') {
    const body = ChannelPersonalBodySchema.safeParse(await options.readJson(req));
    if (!body.success) return refuse(options, 400, 'Désignations invalides. Rien n’a changé.');
    let senderIds;
    try {
      senderIds = parseChannelSenders(kind, body.data.senderIds);
    } catch (error) {
      if (error instanceof ChannelConfigError) return refuse(options, 400, `${error.message} Rien n’a changé.`);
      throw error;
    }
    if (!runtime.designate(kind, body.data.accountRef, senderIds)) {
      return refuse(options, 409, 'Le compte du canal a changé depuis l’affichage de la carte. Rien n’a changé : vérifiez la carte relue.');
    }
  } else {
    const body = ChannelConfigBodySchema.safeParse(await options.readJson(req));
    if (!body.success) return refuse(options, 400, 'Réglages de canal invalides.');
    const { allowlist: entries, botId } = body.data;
    let allowlist;
    try {
      // One entry per item: a comma or a space inside an item would smuggle a second entry past the count.
      if (entries?.some((entry) => /[\s,]/.test(entry))) throw new ChannelConfigError('Une entrée par élément.');
      allowlist = entries && parseChannelAllowlist(entries.join(' '));
    } catch (error) {
      if (error instanceof ChannelConfigError) return refuse(options, 400, error.message);
      throw error;
    }
    const change = { ...(allowlist ? { allowlist } : {}), ...(botId === undefined ? {} : { botId }) };
    if (!(await runtime.configure(kind, change))) return refuse(options, 400, 'Bot inconnu.');
  }
  options.sendJson(res, 200, { ok: true, channels: runtime.status() });
  return true;
}

function refuse(options: ChannelRouteOptions, status: number, message: string): true {
  options.sendJson(options.res, status, { ok: false, message });
  return true;
}
