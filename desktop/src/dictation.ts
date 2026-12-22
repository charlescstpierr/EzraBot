// docs/desktop.md#dictée-locale-dans-le-widget
/**
 * The widget's dictation, in the main process: the person's consent, Baruch's engine kept warm while the mode is open,
 * the microphone of the capture helper, and the draft. The draft lives here only: the widget draws it, and the chat page
 * receives it on « Envoyer » or when the mode ends. Kept free of Electron so the tests drive it directly.
 *
 * Nothing leaves by voice alone. The microphone opens on « Dicter » only. A pause sends the phrase to the engine and
 * the microphone stays open: the draft is final whenever no speech is pending, and « Envoyer » sends it then, closing
 * the microphone first. The microphone closes by itself only after a long silence that follows words.
 *
 * While the Bot acts on the desktop, the microphone the person already opened in this mode listens for an order to stop,
 * and for nothing else. By voice, the person can stop the Bot, never confirm a gesture.
 */
import { randomUUID } from 'node:crypto';
import type { Capture, CaptureMessage } from './dictation-capture';
import { EngineError, type Engine, type EngineCommand, type EngineFailure } from './dictation-engine';
import { Microphone, type MicFailure } from './dictation-mic';
import { DICTATION_LIMITS, DRAFT_MAX, NOTICES, VOICE_STOP_LOST } from './dictation-notices';
import { BLOCK_MS, blocksOf, createSegmenter, type Segment, type Segmenter, type SegmenterEvent } from './dictation-segmenter';
import { stitch } from './dictation-text';
import { createStopEar, STOP_CUT, type StopEar } from './stop-ear';

/** What the widget shows of the dictation, and the buttons it allows. */
export type DictationView = {
  /** The microphone is open now: « Écoute… ». */
  listening: boolean;
  /** The microphone was asked to close and the helper has not confirmed it yet. */
  closing: boolean;
  /** The microphone is open or closing, or a segment waits for its text: the draft is read-only. */
  busy: boolean;
  /** Speech was heard that is not in the draft yet: an onset without its segment, or a segment waiting for its text. « Envoyer » waits. */
  pending: boolean;
  draft: string;
  editable: boolean;
  sending: boolean;
  canDictate: boolean;
  canMute: boolean;
  canSend: boolean;
  canClear: boolean;
  notice: string;
  /** `listening`: the microphone is open for the stop words only. `failed`: it should be, and cannot. */
  stopWords: 'off' | 'listening' | 'failed';
};

export type DictatedSend = { generation: number; requestId: string; text: string };
/** `blocked`: the page's send book stopped the send before it left, and keeps it under its requestId for the retry. */
export type DictatedResult = { generation: number; requestId: string; outcome: 'accepted' | 'refused' | 'unknown' | 'blocked'; message: string };
export type ModePlace = { generation: number; botId: string; threadId: string; botName: string };

export type DictationDeps = {
  consent(): boolean;
  engineCommand(): EngineCommand | null;
  startEngine(command: EngineCommand, onExit: () => void): Engine;
  startCapture(callbacks: { onMessage(message: CaptureMessage): void; onExit(): void }): Capture;
  /** Hands the read draft to the chat page. False when no page can take it. */
  send(send: DictatedSend): boolean;
  /**
   * The mode ended with a draft: the page adds it to the composer of its thread. Nothing is sent. `requestId`: the draft
   * was handed to the page under it, and the page keeps the text only if that send left nothing.
   */
  returnDraft(place: { botId: string; threadId: string }, text: string, requestId: string | null): void;
  /** « Attention, » in French, placed before a phrase judged as a stop order (stop-ear.ts). */
  stopLead: Int16Array;
  /** The person said to stop. `at`: the end of their word, in `now()` time. */
  stopOrder(at: number): void;
  onChange(): void;
  log(event: Record<string, unknown>): void;
  now?: () => number;
};

export type Dictation = {
  view(): DictationView;
  modeOpened(place: ModePlace): void;
  modeEnded(generation: number): void;
  consentChanged(): void;
  /** The desktop pilot's session began to act, or no longer acts. */
  botActs(acting: boolean): void;
  dictate(): void;
  /**
   * Closes the microphone now: `mute`, or a `quit` of the stop contract. `at` is the stop's request, in `now()` time:
   * the log keeps the delay to the helper's confirmation.
   */
  cut(kind: 'mute' | 'quit', at?: number): void;
  edit(text: string): void;
  clear(): void;
  /** « Envoyer »: `shown` is the draft the widget showed. Null, or any other text, sends nothing. */
  send(shown: string | null): void;
  sent(result: DictatedResult): void;
};

type EngineState = { kind: 'off' } | { kind: 'starting' | 'ready'; engine: Engine } | { kind: 'failed'; reason: EngineFailure };
type Draft = { text: string; requestId: string | null; sending: ReturnType<typeof setTimeout> | null };
type Timer = ReturnType<typeof setTimeout>;

/** One desktop-mode session: its draft, and the segments its engine still transcribes. */
type Session = {
  place: ModePlace;
  draft: Draft;
  /** The draft before this dictation, and this dictation's text stitched segment by segment. */
  spoken: { before: string; text: string };
  pending: number;
  /** The mode ended: once the last segment is transcribed, the draft goes back to the thread and the engine stops. */
  ended: { engine: Engine | null } | null;
  notice: string;
};

/**
 * One use of the open microphone. `voiceAt`: the block at the end of the last voice sent to the engine, 0 before any.
 * `spoke`: the engine heard words in it.
 */
type Listening = { use: 'dictation' | 'stop'; segmenter: Segmenter; ear: StopEar; blocks: number; voiceAt: number; spoke: boolean; limit: Timer | null };

/**
 * Whether the microphone may listen for a stop. `given`: the person opened it with « Dicter » in this mode, and it really
 * opened. `none`: they never did, or it ended: « Couper le micro » or « Terminer la dictée », the end of the mode, of the
 * pilot's session, the setting turned off, or a failure while the Bot did not act. `failed`: a failure while it acted.
 */
type StopConsent = 'none' | 'given' | 'failed';

const EMPTY: Draft = { text: '', requestId: null, sending: null };
const live = (engine: EngineState): engine is Extract<EngineState, { engine: Engine }> => engine.kind === 'starting' || engine.kind === 'ready';

class DictationController implements Dictation {
  private session: Session | null = null;
  private engine: EngineState = { kind: 'off' };
  private readonly mic: Microphone;
  private listening: Listening | null = null;
  private stopConsent: StopConsent = 'none';
  /** The pilot's session that acts now. A word said during another one stops nothing. */
  private acting: object | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: DictationDeps) {
    this.now = deps.now ?? (() => performance.now());
    this.mic = new Microphone({ startCapture: callbacks => deps.startCapture(callbacks), log: event => deps.log(event), now: this.now }, {
      opened: () => this.opened(),
      sound: pcm => this.sound(pcm),
      closing: () => this.flush(),
      closed: () => this.closed(),
      failed: (reason: MicFailure) => this.fail(reason),
    });
  }

  view(): DictationView {
    const s = this.session;
    const mic = this.mic.state;
    const stopUse = this.listening?.use === 'stop';
    const busy = (mic !== 'closed' && !stopUse) || (s?.pending ?? 0) > 0;
    const pending = this.speechPending();
    const draft = s?.draft ?? EMPTY;
    const editable = !busy && draft.sending === null && s !== null;
    const notice = s?.notice ?? '';
    return {
      listening: mic === 'open' && !stopUse, closing: mic === 'closing', busy, pending, draft: draft.text, editable, sending: draft.sending !== null,
      canDictate: s !== null && (mic === 'closed' || (stopUse && mic !== 'closing')) && draft.sending === null,
      canMute: mic === 'opening' || mic === 'open',
      canSend: s !== null && !pending && draft.sending === null && draft.text.trim() !== '',
      canClear: editable && (draft.text !== '' || notice !== ''),
      notice,
      stopWords: this.stopWords(),
    };
  }

  private stopWords(): DictationView['stopWords'] {
    if (this.stopConsent === 'failed') return 'failed';
    return this.listening?.use === 'stop' && this.mic.state === 'open' ? 'listening' : 'off';
  }

  modeOpened(place: ModePlace): void {
    if (this.session) this.modeEnded(this.session.place.generation);
    this.session = { place, draft: EMPTY, spoken: { before: '', text: '' }, pending: 0, ended: null, notice: '' };
    if (this.deps.consent()) this.warm();
    this.deps.onChange();
  }

  modeEnded(generation: number): void {
    const s = this.session;
    if (s?.place.generation !== generation) return;
    this.session = null;
    this.acting = null;
    this.stopConsent = 'none';
    this.mic.close('quit');
    this.mic.stop();
    s.ended = { engine: live(this.engine) ? this.engine.engine : null };
    this.engine = { kind: 'off' };
    this.finish(s);
    this.deps.onChange();
  }

  consentChanged(): void {
    if (!this.session) return;
    if (this.deps.consent()) this.warm();
    else {
      this.stopConsent = 'none';
      this.mic.close('consent');
      this.mic.stop();
      this.stopEngine();
      this.session.pending = 0;
    }
    this.deps.onChange();
  }

  botActs(acting: boolean): void {
    if (!this.session || acting === (this.acting !== null)) return;
    this.acting = acting ? {} : null;
    if (acting) this.watch();
    else if (this.listening?.use !== 'dictation') {
      this.stopConsent = 'none';
      this.mic.close('pilot-ended');
    }
    this.deps.onChange();
  }

  dictate(): void {
    const s = this.session;
    if (!s || !this.view().canDictate) return;
    if (!this.deps.consent()) return this.say(NOTICES.consent);
    s.notice = '';
    s.spoken = { before: s.draft.text.trimEnd(), text: '' };
    this.listen('dictation');
    this.deps.onChange();
  }

  cut(kind: 'mute' | 'quit', at?: number): void {
    this.stopConsent = 'none';
    this.mic.close(kind, at);
    this.deps.onChange();
  }

  edit(text: string): void {
    const s = this.session;
    if (!s || !this.view().editable || text === s.draft.text) return;
    s.draft = { text: text.slice(0, DRAFT_MAX), requestId: null, sending: null };
    s.notice = '';
    this.deps.onChange();
  }

  clear(): void {
    const s = this.session;
    if (!s || !this.view().editable) return;
    s.draft = EMPTY;
    s.notice = '';
    this.deps.onChange();
  }

  send(shown: string | null): void {
    const s = this.session;
    if (!s || s.draft.sending !== null || !s.draft.text.trim()) return;
    // Only what the person saw leaves, and only a final draft: text that came after their view, or speech still on its
    // way, sends nothing and shows the draft again. The button's state is not trusted.
    if (this.speechPending() || shown !== s.draft.text) return this.say(NOTICES.changed);
    if (this.listening?.use === 'dictation') this.mic.close('send');
    const requestId = s.draft.requestId ?? randomUUID();
    const { generation } = s.place;
    const timer = setTimeout(() => this.sent({ generation, requestId, outcome: 'unknown', message: NOTICES.unknown }), DICTATION_LIMITS.sendMs);
    timer.unref?.();
    s.draft = { text: s.draft.text, requestId, sending: timer };
    s.notice = '';
    if (!this.deps.send({ generation, requestId, text: s.draft.text.trim() })) {
      clearTimeout(timer);
      s.draft = { ...s.draft, sending: null };
      s.notice = NOTICES.window;
    }
    this.deps.onChange();
  }

  sent(result: DictatedResult): void {
    const s = this.session;
    if (!s || result.generation !== s.place.generation || result.requestId !== s.draft.requestId || s.draft.sending === null) return;
    clearTimeout(s.draft.sending);
    this.deps.log({ event: 'dictation-sent', outcome: result.outcome });
    if (result.outcome === 'accepted') {
      s.draft = EMPTY;
      s.notice = `Envoyé à ${s.place.botName}.`;
    } else {
      // After a refusal the server created nothing: the next send takes a new requestId. An unknown result keeps it, and
      // so does a send the page blocked before it left: its send book keeps a frozen copy under that requestId.
      s.draft = { ...s.draft, requestId: result.outcome === 'refused' ? null : s.draft.requestId, sending: null };
      s.notice = result.message || NOTICES.unknown;
    }
    this.deps.onChange();
  }

  /** Speech of a dictation that is not in the draft yet. */
  private speechPending(): boolean {
    return (this.listening?.use === 'dictation' && this.listening.segmenter.pending) || (this.session?.pending ?? 0) > 0;
  }

  /** Opens the microphone, or changes the use of the open one: a stop word said meanwhile is not lost in a closed microphone. */
  private listen(use: Listening['use']): void {
    if (this.engine.kind === 'failed') this.engine = { kind: 'off' };
    const failure = this.startEngine();
    if (failure) return this.fail(failure);
    this.flush();
    const segmenter = createSegmenter(use === 'stop' ? STOP_CUT : undefined);
    this.listening = { use, segmenter, ear: createStopEar(this.deps.stopLead), blocks: 0, voiceAt: 0, spoke: false, limit: null };
    if (this.mic.state === 'open') this.opened();
    else this.mic.open();
  }

  /** The Bot acts, the person already opened the microphone in this mode, and no dictation holds it: it listens for a stop. */
  private watch(): void {
    if (this.session && this.acting && this.stopConsent === 'given' && this.mic.state === 'closed') this.listen('stop');
  }

  /** The engine or the microphone failed. While the Bot acts, the person learns that their voice no longer stops it. */
  private fail(reason: MicFailure | EngineFailure): void {
    const lost = this.acting !== null && this.stopConsent !== 'none';
    this.stopConsent = lost ? 'failed' : 'none';
    this.say(lost ? VOICE_STOP_LOST[reason] : NOTICES[reason]);
  }

  private say(text: string): void {
    if (this.session) this.session.notice = text;
    this.deps.onChange();
  }

  /** The consent is on and the mode is open: the engine loads and the helper waits, microphone closed. */
  private warm(): void {
    this.startEngine();
    this.mic.prepare();
  }

  /** Starts the engine unless it runs. Returns why it cannot, at once: only a missing engine is known before it starts. */
  private startEngine(): EngineFailure | null {
    if (live(this.engine)) return null;
    const command = this.deps.engineCommand();
    if (!command) {
      this.engine = { kind: 'failed', reason: 'absent' };
      return 'absent';
    }
    const started = this.now();
    const running = this.deps.startEngine(command, () => this.engineFailed(running, new EngineError('stopped')));
    this.engine = { kind: 'starting', engine: running };
    running.ready.then(() => {
      if (this.engine.kind !== 'starting' || this.engine.engine !== running) return;
      this.engine = { kind: 'ready', engine: running };
      this.deps.log({ event: 'dictation-engine-ready', coldMs: Math.round(this.now() - started) });
    }, (error: unknown) => this.engineFailed(running, error));
    return null;
  }

  private stopEngine(): void {
    if (live(this.engine)) this.engine.engine.close();
    this.engine = { kind: 'off' };
  }

  private engineFailed(which: Engine, error: unknown): void {
    if (!live(this.engine) || this.engine.engine !== which) return;
    const reason = error instanceof EngineError ? error.reason : 'stopped';
    this.engine = { kind: 'failed', reason };
    this.deps.log({ event: 'dictation-engine-failed', reason });
    if (this.mic.state !== 'closed' || (this.session?.pending ?? 0) > 0) {
      this.mic.close('engine');
      this.fail(reason);
    }
    this.deps.onChange();
  }

  private opened(): void {
    const open = this.listening;
    if (!open) return;
    if (open.use === 'dictation') {
      this.stopConsent = 'given';
      open.limit = setTimeout(() => this.stopWith(NOTICES.limit, 'limit'), DICTATION_LIMITS.listenMs);
    }
    this.deps.log({ event: open.use === 'dictation' ? 'dictation-opened' : 'stop-words-opened' });
    this.deps.onChange();
  }

  /** What was said so far goes to the engine. */
  private flush(): void {
    const open = this.listening;
    if (!open) return;
    if (open.limit) clearTimeout(open.limit);
    this.handle(open.segmenter.flush(), open);
  }

  private closed(): void {
    this.flush();
    this.listening = null;
    this.watch();
    this.deps.onChange();
  }

  private stopWith(notice: string, reason: string): void {
    this.mic.close(reason);
    this.say(notice);
  }

  private sound(pcm: Int16Array): void {
    const open = this.listening;
    if (!open) return;
    open.blocks++;
    this.handle(open.segmenter.push(pcm), open);
    this.closeWhenQuiet(open);
  }

  /**
   * The microphone closes by itself only after a silence, with nothing pending: `closeMs` once words were heard,
   * `noSpeechMs` before. Silence counts from the last voice, or from the opening. A breath before the first phrase is
   * voice without words: the longer wait still holds. Noise too short to start speech is silence.
   */
  private closeWhenQuiet(open: Listening): void {
    if (open.use === 'stop' || this.mic.state !== 'open' || this.speechPending()) return;
    const silence = open.blocks - open.voiceAt;
    if (open.spoke && silence >= blocksOf(DICTATION_LIMITS.closeMs)) this.mic.close('quiet');
    else if (!open.spoke && silence >= blocksOf(DICTATION_LIMITS.noSpeechMs)) {
      this.mic.close('nothing');
      this.say(NOTICES.nothing);
    }
  }

  private handle(events: SegmenterEvent[], open: Listening): void {
    for (const event of events) {
      if (event.kind !== 'segment') continue;
      open.voiceAt = Math.max(open.voiceAt, event.voiceEnd);
      this.hear(event, open);
    }
    if (events.length) this.deps.onChange();
  }

  /** While the Bot acts, a segment is first judged as an order to stop. Then only a dictation's words go to the draft. */
  private hear(segment: Segment, open: Listening): void {
    if (!this.session || !live(this.engine)) return;
    const { engine } = this.engine;
    const judged = this.acting ? this.judge(engine, segment, open, this.acting) : null;
    if (open.use === 'dictation') this.write(this.session, engine, segment, open, judged);
    else judged?.catch((error: unknown) => this.engineFailed(engine, error));
  }

  private async judge(engine: Engine, segment: Segment, open: Listening, acting: object): Promise<boolean> {
    const endedAt = this.now() - (open.blocks - segment.voiceEnd) * BLOCK_MS;
    const order = await open.ear.hears(engine, segment);
    if (order && this.acting === acting) this.deps.stopOrder(endedAt);
    return order;
  }

  private write(s: Session, engine: Engine, segment: Segment, open: Listening, judged: Promise<boolean> | null): void {
    s.pending++;
    const words = judged ? judged.then(order => (order ? null : engine.transcribe(segment.pcm))) : engine.transcribe(segment.pcm);
    words.then(text => {
      // Null: an order to stop, never part of a message. Hesitations count as heard.
      if (text !== '') open.spoke = true;
      s.spoken.text = stitch(s.spoken.text, text ?? '', segment.joinsCut);
      const { before, text: said } = s.spoken;
      const joined = before && said ? `${before} ${said}` : before + said;
      if (joined !== s.draft.text) s.draft = { text: joined.slice(0, DRAFT_MAX), requestId: null, sending: null };
    }, (error: unknown) => this.engineFailed(engine, error)).finally(() => {
      s.pending = Math.max(0, s.pending - 1);
      if (s.ended) this.finish(s);
      this.deps.onChange();
    });
  }

  /** A mode that ended: once its last segment is transcribed, its draft goes back to its thread and its engine stops. */
  private finish(s: Session): void {
    if (!s.ended || s.pending > 0) return;
    s.ended.engine?.close();
    s.ended.engine = null;
    if (s.draft.sending !== null) clearTimeout(s.draft.sending);
    // Always returned, with the requestId of a send the page may hold: the page may never have taken it (a reload, a crash,
    // another thread). The page keeps the text only if that send left nothing, so it never shows twice.
    const text = s.draft.text.trim();
    if (text) this.deps.returnDraft({ botId: s.place.botId, threadId: s.place.threadId }, text, s.draft.requestId);
    s.draft = EMPTY;
  }
}

export function createDictation(deps: DictationDeps): Dictation {
  return new DictationController(deps);
}
