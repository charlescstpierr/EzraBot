import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { DEFAULT_POLICY, withDesktopCapability } from '../../src/admission.js';
import type { AdmissionPolicy, RequestEntry } from '../../src/admission-protocol.js';
import { desktopTurns } from '../../src/desktop-app.js';
import { createDesktopModeRegistry } from '../../src/desktop-mode.js';
import { createDesktopPilotGateway, PILOT_MESSAGES } from '../../src/desktop-pilot.js';
import { createDesktopTools, type DesktopStep } from '../../src/desktop-tools.js';
import type { ToolReply, TurnTools } from '../../src/engine.js';
import { openStore, type Claim, type Store } from '../../src/store.js';
import { createActionDesk } from '../../src/tool-desk.js';
import { mkdtempSync } from './temp.js';
import { screen } from './tool-images.js';
import { mascots } from './tools-app.js';

/** A valid JPEG that announces `width` × `height`: the server reads the size, and nothing here decodes the pixels. */
export function desk(name: string, width: number, height: number): Buffer {
  const bytes = Buffer.from(screen(name));
  const header = bytes.indexOf(Buffer.from([0xff, 0xc0]));
  bytes.writeUInt16BE(height, header + 5);
  bytes.writeUInt16BE(width, header + 7);
  return bytes;
}
/** The image the desktop app gives after `n` gestures. Its name follows its state, so a scripted model can say it in advance. */
export const imageOf = (n: number) => `ecran-${String(n).padStart(10, '0')}`;

/** How the person answers a question. `silence` and `refused` are the desktop app's own codes. */
export type Person = 'yes' | 'refused' | 'silence' | 'not_shown' | 'no_shortcut';
type Message = Record<string, unknown>;

/**
 * The desktop app as the server sees it, on its private channel: it answers each request at once, on a screen that changes at every
 * gesture. `gestures` are those that reached the person's desktop. Nothing here opens a window or a portal.
 */
export function fakeDesktopApp(full = { width: 1920, height: 1080 }, shown = { width: 1365, height: 768 }) {
  let hear: (message: Message) => void = () => {};
  const app = {
    screen: 0, instance: 'session-gnome-1' as string | null, person: 'yes' as Person,
    /** The next gesture finds another screen than its image. */
    changed: false,
    /** What a gesture answers: `sent`, or the code of a refusal or of an answer that never came. */
    outcome: 'done' as 'done' | 'refused' | 'unknown', reason: 'sent',
    frameOk: true, frames: 0, gestures: [] as Message[], questions: [] as Message[],
    /** Runs when a request comes, before its answer: the moment something else happens. */
    before: (_message: Message): void | Promise<void> => {},
    /** How the screen moves by itself: each image after a gesture differs until `restless` images were read. */
    restless: 0,
    open(instance: string | null) {
      app.instance = instance;
      hear({ type: PILOT_MESSAGES.state, kind: instance ? 'acting' : 'idle', instance });
    },
    channel: {
      send: (message: Message) => { void answer(message); },
      on: (listener: (raw: unknown) => void) => { hear = listener; },
      off: () => { hear = () => {}; },
    },
  };
  async function answer(message: Message): Promise<void> {
    await app.before(message);
    const { id } = message;
    if (message.type === PILOT_MESSAGES.frame) {
      app.frames += 1;
      const moving = app.restless > 0 ? `-${app.restless--}` : '';
      hear(app.frameOk ? {
        type: PILOT_MESSAGES.image, id, ok: true, image: imageOf(app.screen), jpeg: desk(`${app.screen}${moving}`, shown.width, shown.height).toString('base64'),
        ...full, logicalWidth: 1920, logicalHeight: 1080, pointer: null, ageMs: 5,
      } : { type: PILOT_MESSAGES.image, id, ok: false, reason: 'no_frame' });
    } else if (message.type === PILOT_MESSAGES.confirm) {
      app.questions.push(message);
      hear({ type: PILOT_MESSAGES.answer, id, ...(app.person === 'yes' ? { outcome: 'approved', expiresInMs: 15_000 } : { outcome: 'refused', reason: app.person }) });
    } else if (message.type === PILOT_MESSAGES.gesture) {
      if (app.changed) {
        app.changed = false;
        app.screen += 1;
        hear({ type: PILOT_MESSAGES.result, id, outcome: 'refused', reason: 'changed' });
        return;
      }
      app.gestures.push(message);
      if (app.outcome === 'done') app.screen += 1;
      hear({ type: PILOT_MESSAGES.result, id, outcome: app.outcome, reason: app.reason });
    }
  }
  return app;
}

type RigOptions = { policy?: AdmissionPolicy; full?: { width: number; height: number }; shown?: { width: number; height: number }; settle?: { everyMs: number; maxMs: number } };

/** A real store, mode registry, gateway, tools and desk, wired as desktop-app.ts and main.ts do, before the fake desktop app. */
export function rig(t: TestContext, options: RigOptions = {}) {
  const path = join(mkdtempSync(join(tmpdir(), 'ezra-desktop-tools-')), 'mino.sqlite');
  const app = fakeDesktopApp(options.full, options.shown);
  const steps: DesktopStep[] = [];
  const logs: Message[] = [];
  let tools: ReturnType<typeof createDesktopTools> | null = null;
  const engines = ['codex', 'claude', 'openai', 'anthropic', 'gemini', 'xai', 'local', 'compatible'] as const;
  const store: Store = openStore({
    path, mascots, policy: options.policy ?? withDesktopCapability(DEFAULT_POLICY), chatCapacity: 4, readTools: () => ['notes__lire', 'web_search', 'browser_read'],
    engines: { default: 'codex', configured: engines, tools: engines }, desktopScreen: mode => tools?.screen(mode) ?? null,
  });
  const mode = createDesktopModeRegistry({ spaceId: store.spaceId, conversation: (botId, threadId) => store.liveConversation(botId, threadId), onEnd: () => {} });
  const turnOpen = desktopTurns(store, mode);
  const log = (event: Message) => { logs.push(event); };
  const pilot = createDesktopPilotGateway({ store, turnOpen, log, channel: app.channel });
  tools = createDesktopTools({ store, pilot, turnOpen, mode: () => mode.live(), onStep: step => steps.push(step), settle: options.settle ?? { everyMs: 1, maxMs: 30 } });
  const actions = createActionDesk({ store, provider: null, port: 9, wake: () => {}, desktop: tools });
  t.after(async () => {
    mode.end('link');
    pilot.close();
    await actions.close();
    store.close();
  });
  app.open('session-gnome-1');

  const openMode = (threadId = 'nova', botId = 'nova'): string => {
    const opened = mode.open(botId, threadId);
    if (!opened.ok) throw new Error(opened.message);
    return opened.session.ref;
  };
  /** One message, from the desktop mode of `ref` or, without it, from the plain chat, claimed as the worker does. */
  const claim = (ref: string | null, entry: RequestEntry = 'pc', text = 'Range mes fichiers', botId = 'nova'): Claim => {
    const said = store.dispatch({ type: 'message.say', requestId: randomUUID(), botId, text, attachments: [], ...(ref ? { desktopMode: true as const } : {}) },
      { activeWorkIds: [], entry, ...(ref ? { desktopMode: mode.ticket(ref) } : {}) });
    if (!said.ok) throw new Error(said.message);
    const claimed = store.claimNext('chat');
    if (!claimed) throw new Error('nothing to claim');
    return claimed;
  };
  return { path, store, mode, pilot, app, steps, logs, tools, actions, openMode, claim };
}

const NEVER = new AbortController().signal;
/** A model that sees images and calls the two tools by hand. */
export function hand(tools: TurnTools, signal: AbortSignal = NEVER) {
  let last = '';
  const ask = async (tool: string, args: unknown, sees = true): Promise<ToolReply> => {
    const reply = await tools.call({ callId: randomUUID(), tool, arguments: args, ...(sees ? { seesImages: true } : {}) }, signal);
    last = /Image « (.{16}) »/.exec(reply.text)?.[1] ?? last;
    return reply;
  };
  return {
    look: (sees = true) => ask('desktop_look', {}, sees),
    /** On the last image received, unless `args` names another one. Ordinary unless it says otherwise. */
    act: (args: Record<string, unknown>) => ask('desktop_act', { image: last, effect: 'none', target: 'dossier Vacances', ...args }),
    image: () => last,
  };
}
