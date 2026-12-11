import { constants } from 'node:fs';
import { mkdir, open, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const LOG_FILE = 'ezrabot.log';
export const MAX_LOG_BYTES = 2 * 1024 * 1024;
/** `ezrabot.log.1` and `ezrabot.log.2`: the log never takes more than three times `maxBytes`, plus one batch. */
const BACKUPS = 2;

export type Logger = {
  /** Null when the log folder could not be made private: the desktop lines still reach stdout. */
  readonly file: string | null;
  /** One JSON line `{ at, source: 'desktop', ...entry }` on stdout and in the log file. */
  writeDesktop(entry: Record<string, unknown>): void;
  /** A server stdout or stderr line, to the log file only. A JSON object line is kept as is; plain text is wrapped. */
  writeServer(line: string): void;
  /** Resolves once every line written so far has reached the file. */
  flush(): Promise<void>;
};

export type LoggerOptions = { maxBytes?: number; stdout?: { write(text: string): unknown } };

/**
 * Rotating NDJSON log. Writes queue in memory and reach the disk in batches on later ticks, so a log
 * call never blocks Electron's event loop. A failed write drops its batch: logging never stops the app.
 */
export function createLogger(dir: string | null, options: LoggerOptions = {}): Logger {
  const file = dir === null ? null : join(dir, LOG_FILE);
  const maxBytes = options.maxBytes ?? MAX_LOG_BYTES;
  const stdout = options.stdout ?? process.stdout;
  let pending: string[] = [];
  /** Bytes in the current file; unknown until the first batch, and after a failed one. */
  let size: number | null = null;
  let draining: Promise<void> | null = null;

  async function append(path: string, text: string): Promise<void> {
    if (size === null) {
      await mkdir(dir!, { recursive: true, mode: 0o700 });
      size = await stat(path).then(found => found.size, () => 0);
    }
    const bytes = Buffer.byteLength(text);
    if (size > 0 && size + bytes > maxBytes) {
      for (let n = BACKUPS; n > 0; n--) await rename(n === 1 ? path : `${path}.${n - 1}`, `${path}.${n}`).catch(() => undefined);
      size = 0;
    }
    const handle = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
    size += bytes;
  }

  async function drain(path: string): Promise<void> {
    while (pending.length > 0) {
      const batch = pending.join('');
      pending = [];
      await append(path, batch).catch(() => { size = null; });
    }
    draining = null;
  }

  function enqueue(line: string): void {
    if (file === null) return;
    pending.push(`${line}\n`);
    draining ??= drain(file);
  }

  return {
    file,
    writeDesktop(entry) {
      const line = JSON.stringify({ at: new Date().toISOString(), source: 'desktop', ...entry });
      stdout.write(`${line}\n`);
      enqueue(line);
    },
    writeServer(raw) {
      const line = raw.trimEnd();
      if (!line) return;
      enqueue(isJsonObject(line) ? line : JSON.stringify({ at: new Date().toISOString(), source: 'server', text: line }));
    },
    async flush() {
      while (draining) await draining;
    },
  };
}

function isJsonObject(line: string): boolean {
  if (!line.startsWith('{')) return false;
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}
