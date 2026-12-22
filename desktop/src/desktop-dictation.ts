// docs/desktop.md#dictée-locale-dans-le-widget
/**
 * The dictation with Electron: Baruch's engine and the capture helper as child processes, and the chat page that sends
 * the read draft and keeps a draft the mode left behind. The decisions live in dictation.ts.
 */
import type { IpcMain, IpcMainEvent, WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DictatedResult, DictationDeps } from './dictation';
import { captureCommand, spawnCapture } from './dictation-capture';
import { engineCommand, startEngine } from './dictation-engine';

/** Repeated in preload.ts, which cannot load another file under the sandbox. */
export const DICTATION_CHANNELS = {
  dictated: 'desktop:mode:dictated', result: 'desktop:mode:dictated:result', draft: 'desktop:mode:draft', taken: 'desktop:mode:draft:taken',
} as const;
const OUTCOMES = ['accepted', 'refused', 'unknown', 'blocked'] as const;
/** A draft the page has not confirmed yet goes again at this pace, for this long: a page that reloads loses no draft. */
const RETURN = { everyMs: 1_000, forMs: 5 * 60_000 } as const;

/**
 * Baruch's runtime. A development build may name another one, for the tests and the measures; the packaged application
 * reads only Baruch's own, and passes no test source to the capture helper.
 */
export function dictationSources(env: NodeJS.ProcessEnv, packaged: boolean): { runtime: string; testSource?: string } {
  const runtime = (packaged ? undefined : env.EZRABOT_PARAKEET_RUNTIME) || join(homedir(), 'Baruch/.runtime');
  const testSource = packaged ? undefined : env.EZRABOT_DICTATION_TEST_SOURCE;
  return { runtime, ...(testSource ? { testSource } : {}) };
}

export function parseDictatedResult(raw: unknown): DictatedResult | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { generation, requestId, outcome, message } = raw as Record<string, unknown>;
  const known = OUTCOMES.find(value => value === outcome);
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || typeof requestId !== 'string' || !known) return null;
  return typeof message === 'string' ? { generation, requestId, outcome: known, message } : null;
}

type Returned = { id: string; botId: string; threadId: string; text: string; requestId: string | null; until: number };

/** What the dictation needs of Electron, and the page's two answers: the result of « Envoyer » and a draft it took. */
export function dictationElectron(options: {
  env: NodeJS.ProcessEnv;
  packaged: boolean;
  desktopDir: string;
  consent(): boolean;
  page(): WebContents | null;
  trusted(event: IpcMainEvent): boolean;
  ipcMain: Pick<IpcMain, 'on'>;
  log(event: Record<string, unknown>): void;
}): { deps: Omit<DictationDeps, 'onChange' | 'log' | 'stopOrder'>; serve(sent: (result: DictatedResult) => void): void } {
  const { runtime, testSource } = dictationSources(options.env, options.packaged);
  const lead = readFileSync(join(options.desktopDir, 'assets/attention.s16'));
  const waiting: Returned[] = [];
  let timer: ReturnType<typeof setInterval> | null = null;
  const resend = () => {
    const now = Date.now();
    for (const draft of waiting.filter(returned => returned.until < now)) options.log({ event: 'dictation-draft-dropped', chars: draft.text.length });
    waiting.splice(0, waiting.length, ...waiting.filter(returned => returned.until >= now));
    for (const { id, botId, threadId, text, requestId } of waiting) options.page()?.send(DICTATION_CHANNELS.draft, { id, botId, threadId, text, requestId });
    if (waiting.length === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
  return {
    deps: {
      consent: () => options.consent(),
      stopLead: new Int16Array(new Uint8Array(lead).buffer),
      engineCommand: () => engineCommand(runtime),
      startEngine: (command, onExit) => startEngine(command, { parentPid: process.pid, onExit }),
      startCapture: callbacks => spawnCapture(captureCommand(options.desktopDir, testSource), options.env, callbacks),
      send(send) {
        const page = options.page();
        if (!page) return false;
        page.send(DICTATION_CHANNELS.dictated, send);
        return true;
      },
      returnDraft(place, text, requestId) {
        waiting.push({ id: randomUUID(), ...place, text, requestId, until: Date.now() + RETURN.forMs });
        resend();
        timer ??= setInterval(resend, RETURN.everyMs);
        timer.unref?.();
      },
    },
    serve(sent) {
      options.ipcMain.on(DICTATION_CHANNELS.result, (event, raw: unknown) => {
        const result = options.trusted(event) ? parseDictatedResult(raw) : null;
        if (result) sent(result);
      });
      options.ipcMain.on(DICTATION_CHANNELS.taken, (event, id: unknown) => {
        if (!options.trusted(event)) return;
        const index = waiting.findIndex(returned => returned.id === id);
        if (index >= 0) waiting.splice(index, 1);
      });
    },
  };
}
