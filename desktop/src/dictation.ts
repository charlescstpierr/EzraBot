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
 * While the Bot acts on the desktop and the person already opened the microphone in this mode, it stays open and
 * stop-ear.ts hears every block, for an order to stop. The dictation is a second reader of the same blocks. By voice, the
 * person can stop the Bot, never confirm a gesture.
 */
import { randomUUID } from 'node:crypto';
import type { Capture, CaptureMessage } from './dictation-capture';
import type { Engine, EngineCommand, EngineFailure } from './dictation-engine';
import { Microphone, type MicFailure } from './dictation-mic';
import { DICTATION_LIMITS, DRAFT_MAX, NOTICES, VOICE_STOP_LOST } from './dictation-notices';
import { BLOCK_MS, blocksOf, createSegmenter, type Segment, type Segmenter, type SegmenterEvent } from './dictation-segmenter';
import { stitch } from './dictation-text';
import { WarmEngine } from './dictation-warm';
import type { PilotKind } from './desktop-pilot';
import { createOrderReader, StopEar, type OrderReader } from './stop-ear';
import { nextConsent, type ConsentEvent, type VoiceConsent } from './voice-consent';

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
  /** `listening`: the microphone is open for the stop words only. `failed`: it should be, and cannot. `next`: closed, it opens once the Bot acts. */
  stopWords: 'off' | 'listening' | 'failed' | 'next';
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
  /** The desktop pilot changed, whether or not a mode is open: the next one starts with what the pilot does then. */
  pilotIs(kind: PilotKind): void;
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

type Draft = { text: string; requestId: string | null; sending: ReturnType<typeof setTimeout> | null };
type Timer = ReturnType<typeof setTimeout>;

/** One desktop-mode session: its draft, and the segments its engine still transcribes. */
type Session = {
  place: ModePlace;
  draft: Draft;
  /** The draft before this dictation, and this dictation's text stitched segment by segment. */
  spoken: { before: string; text: string };
  /** What was dictated and is not in the draft yet, in the order it was said. */
  phrases: Phrase[];
  writing: boolean;
  /** The mode ended: once the last segment is transcribed, the draft goes back to the thread and the engine stops. */
  ended: { engine: Engine | null } | null;
  notice: string;
};

/**
 * One dictation. `voiceAt`: the block at the end of the last voice sent to the engine, at first the block before the dictation.
 * `spoke`: the engine heard words in it.
 */
type Dictating = { segmenter: Segmenter; isOrder: OrderReader; voiceAt: number; spoke: boolean; limit: Timer | null };
/** `endedAt`: the end of its voice, in `now()` time. */
type Phrase = { segment: Segment; ear: StopEar; dictation: Dictating; endedAt: number };

const EMPTY: Draft = { text: '', requestId: null, sending: null };

class DictationController implements Dictation {
  private session: Session | null = null;
  private readonly engine: WarmEngine;
  private readonly mic: Microphone;
  /** Hears the open microphone, from its opening to its close. */
  private ear: StopEar | null = null;
  private dictating: Dictating | null = null;
  /** The microphone closes after a dictation: the draft stays read-only until the helper confirms. */
  private ending = false;
  private consent: VoiceConsent = 'none';
  private pilot: PilotKind = 'idle';
  /** The pilot's session that acts now. A word begun during another one stops nothing. */
  private acting: object | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: DictationDeps) {
    this.now = deps.now ?? (() => performance.now());
    this.engine = new WarmEngine({
      engineCommand: () => deps.engineCommand(), startEngine: (command, onExit) => deps.startEngine(command, onExit),
      log: event => deps.log(event), now: this.now,
    }, reason => this.engineFailed(reason));
    this.mic = new Microphone({ startCapture: callbacks => deps.startCapture(callbacks), log: event => deps.log(event), now: this.now }, {
      opened: () => this.opened(),
      sound: pcm => this.sound(pcm),
      closing: () => this.ear?.flush(),
      closed: () => this.closed(),
      failed: (reason: MicFailure) => this.fail(reason),
    });
  }

  view(): DictationView {
    const s = this.session;
    const mic = this.mic.state;
    const stopWords = this.stopWords();
    const busy = this.dictating !== null || (mic === 'closing' && this.ending) || (s?.phrases.length ?? 0) > 0;
    const pending = this.speechPending();
    const draft = s?.draft ?? EMPTY;
    const editable = !busy && draft.sending === null && s !== null;
    const notice = s?.notice === NOTICES.nothing && stopWords === 'listening' ? NOTICES.nothingStillOpen : s?.notice ?? '';
    return {
      listening: mic === 'open' && this.dictating !== null, closing: mic === 'closing', busy, pending,
      draft: draft.text, editable, sending: draft.sending !== null,
      canDictate: s !== null && this.dictating === null && mic !== 'closing' && draft.sending === null,
      canMute: mic === 'opening' || mic === 'open' || this.mayOpen(),
      canSend: s !== null && !pending && draft.sending === null && draft.text.trim() !== '',
      canClear: editable && (draft.text !== '' || notice !== ''),
      notice, stopWords,
    };
  }

  private stopWords(): DictationView['stopWords'] {
    if (this.consent === 'lost') return 'failed';
    if (this.mic.state === 'open') return this.dictating ? 'off' : 'listening';
    return this.mic.state === 'closed' && this.mayOpen() ? 'next' : 'off';
  }

  /** The microphone opens without another « Dicter »: the Bot acts, or acts as soon as GNOME says yes. */
  private mayOpen(): boolean {
    return this.consent === 'given' && (this.pilot === 'consenting' || this.pilot === 'acting');
  }

  modeOpened(place: ModePlace): void {
    if (this.session) this.modeEnded(this.session.place.generation);
    this.session = { place, draft: EMPTY, spoken: { before: '', text: '' }, phrases: [], writing: false, ended: null, notice: '' };
    if (this.deps.consent()) this.warm();
    this.deps.onChange();
  }

  modeEnded(generation: number): void {
    const s = this.session;
    if (s?.place.generation !== generation) return;
    this.cut('quit');
    this.session = null;
    this.mic.stop();
    s.ended = { engine: this.engine.release() };
    this.finish(s);
    this.deps.onChange();
  }

  consentChanged(): void {
    if (!this.session) return;
    if (this.deps.consent()) this.warm();
    else {
      this.consentOn('setting-off');
      this.endDictation();
      this.settle('consent');
      this.mic.stop();
      this.engine.stop();
      this.session.phrases = [];
    }
    this.deps.onChange();
  }

  pilotIs(kind: PilotKind): void {
    const acts = kind === 'acting';
    this.pilot = kind;
    if (acts !== (this.acting !== null)) {
      this.acting = acts ? {} : null;
      if (!acts) this.consentOn('pilot-ended');
      this.settle('pilot-ended');
    }
    this.deps.onChange();
  }

  dictate(): void {
    const s = this.session;
    if (!s || !this.view().canDictate) return;
    if (!this.deps.consent()) return this.say(NOTICES.consent);
    s.notice = '';
    s.spoken = { before: s.draft.text.trimEnd(), text: '' };
    const heard = this.ear?.blocks ?? 0;
    this.dictating = { segmenter: createSegmenter(undefined, heard), isOrder: createOrderReader(), voiceAt: heard, spoke: false, limit: null };
    if (this.mic.state === 'open') this.dictationOpened(this.dictating);
    else this.settle('dictate');
    this.deps.onChange();
  }

  cut(kind: 'mute' | 'quit', at?: number): void {
    this.consentOn('cut');
    this.endDictation();
    this.settle(kind, at);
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
    this.endDictation();
    this.settle('send');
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
    return this.dictating?.segmenter.pending === true || (this.session?.phrases.length ?? 0) > 0;
  }

  private consentOn(event: ConsentEvent): void {
    this.consent = nextConsent(this.consent, event, { dictating: this.dictating !== null, acting: this.acting !== null });
  }

  /**
   * The one place that opens the microphone or closes it on purpose: it is open while the person dictates, and while the
   * Bot acts and the consent stands. A microphone that is closing opens again, if it must, once it is closed.
   */
  private settle(reason: string, at?: number): void {
    if (!this.dictating && !(this.acting && this.consent === 'given')) return this.mic.close(reason, at);
    this.ending = false;
    if (this.mic.state !== 'closed') return;
    const failure = this.engine.start();
    if (failure) return this.fail(failure);
    this.mic.open();
  }

  /** The dictation ends and its last words go to the engine. `settle` then says whether the microphone stays open. */
  private endDictation(): void {
    const { dictating } = this;
    if (!dictating) return;
    if (dictating.limit) clearTimeout(dictating.limit);
    this.collect(dictating, dictating.segmenter.flush());
    this.dictating = null;
    this.ending = true;
  }

  /** The engine or the microphone failed. While the Bot acts, the person learns that their voice no longer stops it. */
  private fail(reason: MicFailure | EngineFailure): void {
    this.consentOn('failed');
    this.endDictation();
    this.say(this.consent === 'lost' ? VOICE_STOP_LOST[reason] : NOTICES[reason]);
  }

  private say(text: string): void {
    if (this.session) this.session.notice = text;
    this.deps.onChange();
  }

  /** The consent is on and the mode is open: the engine loads and the helper waits, microphone closed. */
  private warm(): void {
    this.engine.start();
    this.mic.prepare();
  }

  private engineFailed(reason: EngineFailure): void {
    if (this.mic.state !== 'closed' || (this.session?.phrases.length ?? 0) > 0) {
      this.mic.close('engine');
      this.fail(reason);
    }
    this.deps.onChange();
  }

  private opened(): void {
    this.ear = new StopEar({
      lead: this.deps.stopLead,
      acting: () => this.acting,
      engine: () => this.engine.running,
      order: (session, at) => this.order(session, at),
      late: () => {
        this.deps.stopOrder(this.now());
        this.say(NOTICES.late);
      },
      failed: (engine, error) => this.engine.failed(engine, error),
      now: this.now,
    });
    if (this.dictating) this.dictationOpened(this.dictating);
    else this.deps.log({ event: 'stop-words-opened' });
    this.deps.onChange();
  }

  private dictationOpened(dictating: Dictating): void {
    this.consentOn('dictated');
    dictating.limit = setTimeout(() => {
      this.endDictation();
      this.settle('limit');
      this.say(NOTICES.limit);
    }, DICTATION_LIMITS.listenMs);
    this.deps.log({ event: 'dictation-opened' });
  }

  private closed(): void {
    this.endDictation();
    this.ear?.flush();
    this.ear = null;
    this.ending = false;
    this.settle('closed');
    this.deps.onChange();
  }

  private sound(pcm: Int16Array): void {
    this.ear?.push(pcm);
    const { dictating } = this;
    if (!dictating) return;
    this.collect(dictating, dictating.segmenter.push(pcm));
    this.endWhenQuiet(dictating);
  }

  /**
   * The dictation ends by itself only after a silence, with nothing pending: `closeMs` once words were heard,
   * `noSpeechMs` before. Silence counts from the last voice, or from the opening. A breath before the first phrase is
   * voice without words: the longer wait still holds. Noise too short to start speech is silence.
   */
  private endWhenQuiet(dictating: Dictating): void {
    if (!this.ear || this.speechPending()) return;
    const silence = this.ear.blocks - dictating.voiceAt;
    if (silence < blocksOf(dictating.spoke ? DICTATION_LIMITS.closeMs : DICTATION_LIMITS.noSpeechMs)) return;
    this.endDictation();
    this.settle(dictating.spoke ? 'quiet' : 'nothing');
    if (dictating.spoke) this.deps.onChange();
    else this.say(NOTICES.nothing);
  }

  private collect(dictation: Dictating, events: SegmenterEvent[]): void {
    const { session, ear } = this;
    for (const event of events) {
      if (event.kind !== 'segment') continue;
      dictation.voiceAt = Math.max(dictation.voiceAt, event.voiceEnd);
      if (!session || !ear || !this.engine.running) continue;
      session.phrases.push({ segment: event, ear, dictation, endedAt: this.now() - (ear.blocks - event.voiceEnd) * BLOCK_MS });
    }
    if (!events.length) return;
    if (session) void this.write(session);
    this.deps.onChange();
  }

  /** The person said to stop, during `session`. */
  private order(session: object, at: number): void {
    if (session === this.acting) this.deps.stopOrder(at);
  }

  /** The dictated phrases reach the draft one by one, in the order they were said: a stop never waits for more than one of them. */
  private async write(s: Session): Promise<void> {
    if (s.writing) return;
    s.writing = true;
    for (let phrase = s.phrases[0]; phrase; phrase = s.phrases[0]) {
      const { engine } = s.ended ?? { engine: this.engine.running };
      const text = engine && await this.read(engine, phrase);
      if (s.phrases[0] === phrase) {
        s.phrases.shift();
        if (text) this.addToDraft(s, text, phrase.segment.joinsCut);
      }
      this.deps.onChange();
    }
    s.writing = false;
    if (s.ended) this.finish(s);
  }

  /** The words of one phrase for the draft. Null when it holds an order to stop: heard by the ear, or by this reading of it. */
  private async read(engine: Engine, { segment, ear, dictation, endedAt }: Phrase): Promise<string | null> {
    const { voiceStart, voiceEnd, pcm } = segment;
    try {
      const order = await ear.orderIn(voiceStart, voiceEnd);
      const text = order ? '' : await engine.transcribe(pcm);
      // Hesitations count as heard, and so does an order.
      if (order || text) dictation.spoke = true;
      const session = ear.sessionAt(voiceStart);
      if (!dictation.isOrder(text, segment) || !session) return text;
      this.order(session, endedAt);
    } catch (error) {
      this.engine.failed(engine, error);
    }
    return null;
  }

  private addToDraft(s: Session, text: string, joinsCut: boolean): void {
    s.spoken.text = stitch(s.spoken.text, text, joinsCut);
    const { before, text: said } = s.spoken;
    const joined = before && said ? `${before} ${said}` : before + said;
    if (joined !== s.draft.text) s.draft = { text: joined.slice(0, DRAFT_MAX), requestId: null, sending: null };
  }

  /** A mode that ended: once its last segment is transcribed, its draft goes back to its thread and its engine stops. */
  private finish(s: Session): void {
    if (!s.ended || s.phrases.length > 0) return;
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
