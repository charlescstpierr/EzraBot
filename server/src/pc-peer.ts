import { readFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { endianness } from 'node:os';

// Linux reports IPv4 addresses as native-endian words and ports as hex numbers.
// https://docs.kernel.org/networking/proc_net_tcp.html
const LOOPBACK = endianness() === 'LE' ? '0100007F' : '7F000001';
const MAPPED = endianness() === 'LE' ? '0000000000000000FFFF0000' : '00000000000000000000FFFF';
const endpoint = (port: number) => `${LOOPBACK}:${port.toString(16).toUpperCase().padStart(4, '0')}`;

function owner(table: string, client: string, server: string): string | undefined {
  const pair = ` ${client} ${server} 01 `;
  for (const line of table.split('\n')) {
    if (line.includes(pair)) return line.trim().split(/\s+/)[7];
  }
  return undefined;
}

async function clientAccount(socket: Socket): Promise<boolean> {
  if (process.platform !== 'linux' || !process.getuid || socket.localAddress !== '127.0.0.1'
    || socket.remoteAddress !== '127.0.0.1' || !socket.remotePort || !socket.localPort) return false;
  const client = endpoint(socket.remotePort);
  const server = endpoint(socket.localPort);
  try {
    const uid = owner(await readFile('/proc/net/tcp', 'utf8'), client, server)
      ?? owner(await readFile('/proc/net/tcp6', 'utf8'), MAPPED + client, MAPPED + server);
    return uid === String(process.getuid()) && !socket.destroyed;
  } catch {
    return false;
  }
}

// A cookie belongs to the host, not to a port. Bind the additional proof to the live socket, never a reused port.
const accounts = new WeakMap<Socket, Promise<boolean>>();

export function samePcAccount(socket: Socket): Promise<boolean> {
  const known = accounts.get(socket);
  if (known) return known;
  const check = clientAccount(socket);
  accounts.set(socket, check);
  return check;
}
