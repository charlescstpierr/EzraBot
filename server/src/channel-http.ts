import type { IncomingMessage, ServerResponse } from 'node:http';
import { CHANNEL_KINDS, type ChannelRuntime } from './channel-runtime.js';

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
};

const ACTION = /^\/api\/channels\/([a-z]{1,20})\/(start|stop)$/;

/**
 * `GET /api/channels`, `POST /api/channels/:channel/start` and `POST /api/channels/:channel/stop`, for the PC only.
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
  else await runtime.stopChannel(kind);
  options.sendJson(res, 200, { ok: true, channels: runtime.status() });
  return true;
}

function refuse(options: ChannelRouteOptions, status: number, message: string): true {
  options.sendJson(options.res, status, { ok: false, message });
  return true;
}
