/**
 * Loaded into the server with `--require`. Descriptor 3 is a pipe that only the desktop process
 * writes to: when that process dies, even by SIGKILL, the pipe closes and the server stops itself.
 */
import { fstatSync } from 'node:fs';
import { Socket } from 'node:net';

const LIFELINE_FD = 3;
const GRACE_MS = 15_000;

// Engines started by the server must not inherit Electron's Node mode or the server's compile cache.
delete process.env.ELECTRON_RUN_AS_NODE;
delete process.env.NODE_COMPILE_CACHE;

function hasLifeline(): boolean {
  try {
    const stat = fstatSync(LIFELINE_FD);
    return stat.isSocket() || stat.isFIFO();
  } catch {
    return false;
  }
}

if (hasLifeline()) {
  const lifeline = new Socket({ fd: LIFELINE_FD, readable: true, writable: false });
  lifeline.unref();
  lifeline.on('error', () => undefined);
  lifeline.once('close', () => {
    process.kill(process.pid, 'SIGTERM');
    setTimeout(() => process.kill(-process.pid, 'SIGKILL'), GRACE_MS).unref();
  });
  lifeline.resume();
}
