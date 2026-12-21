// docs/desktop.md#dictée-locale-dans-le-widget
/**
 * The widget's dictation, in the main process: the person's consent, Baruch's engine kept warm while the mode is open,
 * the microphone of the capture helper, and the draft. The draft lives here only: the widget draws it, and the chat page
 * receives it on « Envoyer » or when the mode ends. Kept free of Electron so the tests drive it directly.
 *
 * Nothing leaves by voice alone. The microphone opens on « Dicter » only. A pause sends the phrase to the engine and
 * the microphone stays open: the draft is final whenever no speech is pending, and « Envoyer » sends it then, closing
 * the microphone first. The microphone closes by itself only after a long silence that follows words.
 */
import { randomUUID } from 'node:crypto';
import type { Capture, CaptureMessage } from './dictation-capture';
import { EngineError, type Engine, type EngineCommand, type EngineFailure } from './dictation-engine';
import { blocksOf, createSegmenter, type Segmenter, type SegmenterEvent } from './dictation-segmenter';
import { stitch } from './dictation-text';

export const DRAFT_MAX = 20_000;
/** Fixed limits of one dictation, chosen before any measure and never tuned on the evaluation clips. */
export const DICTATION_LIMITS = {
  /** No block from the helper this long after it opened: no microphone answers. */
  firstBlockMs: 1_500,
  /** No « opened » this long after « Dicter »: the helper already waits, loaded, so PipeWire is stuck. */
  openMs: 3_000,
  /** The whole listening time. */
  listenMs: 60_000,
  /** The page's answer to « Envoyer ». */
  sendMs: 20_000,
  /** Silence this long, and no words yet: the microphone closes. A breath is voice, but no word. */
  noSpeechMs: 6_000,
  /**
   * Silence, once words were heard, that closes the microphone. Someone who dictates stops to think, says « euh », looks for
   * a word: such pauses inside one message often pass one second and seldom three. The cost is not even. A microphone
   * closed too early loses what the person says next, into a closed microphone; one closed late only listens on while
   * « Écoute… » shows, and the draft is final, ready for « Envoyer », without waiting for it. So the top of the range.
   */
  closeMs: 3_000,
  /**
   * The helper’s confirmation of a close, at most. Measured with the test source, it comes in 19 ms at the p95 and
   * under 30 ms at most: 500 ms is far beyond a working helper, and short enough that « Fermeture du micro… » barely shows
   * before a stuck helper is killed.
   */
  closeConfirmMs: 500,
} as const;

export const NOTICES = {
  consent: 'La dictée locale est coupée. Activez-la dans Préférences → Ordinateur → Application de bureau, ou écrivez ici au clavier.',
  absent: 'Le moteur de dictée de Baruch est introuvable sur ce PC. Écrivez ici au clavier.',
  'not-ready': 'Le moteur de dictée de Baruch ne démarre pas. Écrivez ici au clavier.',
  stopped: 'Le moteur de dictée ne répond plus. Le texte déjà transcrit reste ; continuez ici au clavier.',
  refused: 'Le micro n’a pas pu s’ouvrir. Écrivez ici au clavier.',
  silent: 'Aucun micro ne répond. Vérifiez le micro, ou écrivez ici au clavier.',
  lost: 'Le micro s’est coupé pendant la dictée. Le texte déjà transcrit reste ; continuez ici au clavier.',
  'missing-dependency': 'GStreamer ou PipeWire manque sur ce PC : la dictée est indisponible. Écrivez ici au clavier.',
  nothing: 'Aucune parole entendue. Le micro est coupé.',
  limit: 'Dictée arrêtée après une minute. Relisez le texte, ou dictez la suite.',
  changed: 'Du texte arrive encore dans le brouillon : rien n’est parti. Relisez-le, puis appuyez de nouveau sur Envoyer.',
  window: 'La fenêtre d’EzraBot est fermée : le message n’est pas parti.',
  unknown: 'Résultat inconnu. Regardez le fil avant d’envoyer de nouveau.',
} as const;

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
  onChange(): void;
  log(event: Record<string, unknown>): void;
  now?: () => number;
};

export type Dictation = {
  view(): DictationView;
  modeOpened(place: ModePlace): void;
  modeEnded(generation: number): void;
  consentChanged(): void;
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

type Mic = 'closed' | 'opening' | 'open' | 'closing';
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
 * One open microphone: its sound, and the stop that closes it. `voiceAt`: the block at the end of the last voice sent
 * to the engine, 0 before any. `spoke`: the engine heard words in it.
 */
type Listening = {
  segmenter: Segmenter; accepting: boolean; blocks: number; voiceAt: number; spoke: boolean; cutAt: number | null; reason: string; timers: Timer[];
};

const EMPTY: Draft = { text: '', requestId: null, sending: null };
const live = (engine: EngineState): engine is Extract<EngineState, { engine: Engine }> => engine.kind === 'starting' || engine.kind === 'ready';

class DictationController implements Dictation {
  private session: Session | null = null;
  private engine: EngineState = { kind: 'off' };
  private capture: Capture | null = null;
  private mic: Mic = 'closed';
  private listening: Listening | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: DictationDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  view(): DictationView {
    const s = this.session;
    const busy = this.mic !== 'closed' || (s?.pending ?? 0) > 0;
    const pending = this.speechPending();
    const draft = s?.draft ?? EMPTY;
    const editable = !busy && draft.sending === null && s !== null;
    const notice = s?.notice ?? '';
    return {
      listening: this.mic === 'open', closing: this.mic === 'closing', busy, pending, draft: draft.text, editable, sending: draft.sending !== null,
      canDictate: s !== null && this.mic === 'closed' && draft.sending === null,
      canMute: this.mic === 'opening' || this.mic === 'open',
      canSend: s !== null && !pending && draft.sending === null && draft.text.trim() !== '',
      canClear: editable && (draft.text !== '' || notice !== ''),
      notice,
    };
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
    this.closeMic('quit');
    this.stopCapture();
    s.ended = { engine: live(this.engine) ? this.engine.engine : null };
    this.engine = { kind: 'off' };
    this.finish(s);
    this.deps.onChange();
  }

  consentChanged(): void {
    if (!this.session) return;
    if (this.deps.consent()) this.warm();
    else {
      this.closeMic('consent');
      this.stopCapture();
      this.stopEngine();
      this.session.pending = 0;
    }
    this.deps.onChange();
  }

  dictate(): void {
    const s = this.session;
    if (!s || this.mic !== 'closed' || s.draft.sending !== null) return;
    if (!this.deps.consent()) return this.say(NOTICES.consent);
    if (this.engine.kind === 'failed') this.engine = { kind: 'off' };
    const failure = this.startEngine();
    if (failure) return this.say(NOTICES[failure]);
    this.startCapture();
    s.notice = '';
    s.spoken = { before: s.draft.text.trimEnd(), text: '' };
    this.mic = 'opening';
    const open: Listening = { segmenter: createSegmenter(), accepting: true, blocks: 0, voiceAt: 0, spoke: false, cutAt: null, reason: '', timers: [] };
    this.listening = open;
    const stuck = () => { if (this.listening === open && this.mic === 'opening') this.stopWith(NOTICES.silent, 'silent'); };
    open.timers.push(setTimeout(stuck, DICTATION_LIMITS.openMs));
    this.capture?.open();
    this.deps.onChange();
  }

  cut(kind: 'mute' | 'quit', at?: number): void {
    this.closeMic(kind, at);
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
    this.closeMic('send');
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

  /** Speech heard that is not in the draft yet. */
  private speechPending(): boolean {
    return (this.listening?.accepting === true && this.listening.segmenter.pending) || (this.session?.pending ?? 0) > 0;
  }

  private say(text: string): void {
    if (this.session) this.session.notice = text;
    this.deps.onChange();
  }

  /** The consent is on and the mode is open: the engine loads and the helper waits, microphone closed. */
  private warm(): void {
    this.startEngine();
    this.startCapture();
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
    if (this.mic !== 'closed' || (this.session?.pending ?? 0) > 0) {
      this.closeMic('engine');
      this.say(NOTICES[reason]);
    }
    this.deps.onChange();
  }

  private startCapture(): void {
    if (this.capture) return;
    const own: { capture: Capture | null } = { capture: null };
    own.capture = this.deps.startCapture({
      onMessage: message => { if (this.capture === own.capture) this.heard(message); },
      onExit: () => {
        if (this.capture !== own.capture) return;
        this.capture = null;
        if (this.mic === 'closed') return;
        // Gone while it was asked to close: the microphone is closed. Gone otherwise: it went away.
        const lost = this.mic !== 'closing';
        this.micClosed('lost');
        if (lost) this.say(NOTICES.lost);
      },
    });
    this.capture = own.capture;
  }

  private stopCapture(): void {
    this.capture?.stop();
    this.capture = null;
    if (this.mic !== 'closed') this.micClosed('stopped');
  }

  /** Stops using the microphone at once: a block that comes later is dropped. What was said still goes to the engine. */
  private closeMic(reason: string, at?: number): void {
    const open = this.listening;
    if (!open?.accepting) return;
    open.accepting = false;
    open.cutAt = at ?? this.now();
    open.reason = reason;
    for (const timer of open.timers) clearTimeout(timer);
    this.mic = 'closing';
    this.capture?.close();
    this.handle(open.segmenter.flush(), open);
    const capture = this.capture;
    if (!capture) return this.micClosed(reason);
    // A helper that never confirms is killed: the end of its process closes the microphone, and its exit ends the closing.
    open.timers.push(setTimeout(() => {
      if (this.listening !== open || this.capture !== capture) return;
      this.deps.log({ event: 'dictation-close-unconfirmed' });
      capture.kill();
    }, DICTATION_LIMITS.closeConfirmMs));
  }

  private micClosed(reason: string): void {
    const open = this.listening;
    this.listening = null;
    this.mic = 'closed';
    if (open) {
      for (const timer of open.timers) clearTimeout(timer);
      if (open.accepting) this.handle(open.segmenter.flush(), open);
      const cutMs = open.cutAt === null ? null : Math.round((this.now() - open.cutAt) * 10) / 10;
      this.deps.log({ event: 'dictation-closed', reason: open.cutAt === null ? reason : open.reason, blocks: open.blocks, cutMs });
    }
    this.deps.onChange();
  }

  private heard(message: CaptureMessage): void {
    switch (message.event) {
      case 'opened': return this.opened();
      case 'block': return this.block(message.pcm);
      case 'lost':
        this.closeMic('lost');
        return this.say(NOTICES.lost);
      case 'refused':
        this.micClosed('refused');
        return this.say(NOTICES.refused);
      case 'closed': return this.micClosed('closed');
      case 'ended':
        if (message.reason === 'missing-dependency') this.say(NOTICES['missing-dependency']);
        return;
      case 'idle': return;
    }
  }

  private opened(): void {
    const open = this.listening;
    if (this.mic !== 'opening' || !open) return;
    this.mic = 'open';
    open.timers.push(
      setTimeout(() => { if (open.blocks === 0) this.stopWith(NOTICES.silent, 'silent'); }, DICTATION_LIMITS.firstBlockMs),
      setTimeout(() => this.stopWith(NOTICES.limit, 'limit'), DICTATION_LIMITS.listenMs),
    );
    this.deps.log({ event: 'dictation-opened' });
    this.deps.onChange();
  }

  private stopWith(notice: string, reason: string): void {
    this.closeMic(reason);
    this.say(notice);
  }

  private block(pcm: Int16Array): void {
    const open = this.listening;
    if (!open?.accepting || this.mic !== 'open') return;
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
    if (!open.accepting || this.speechPending()) return;
    const silence = open.blocks - open.voiceAt;
    if (open.spoke && silence >= blocksOf(DICTATION_LIMITS.closeMs)) this.closeMic('quiet');
    else if (!open.spoke && silence >= blocksOf(DICTATION_LIMITS.noSpeechMs)) {
      this.closeMic('nothing');
      this.say(NOTICES.nothing);
    }
  }

  private handle(events: SegmenterEvent[], open: Listening): void {
    for (const event of events) {
      if (event.kind !== 'segment') continue;
      open.voiceAt = Math.max(open.voiceAt, event.voiceEnd);
      this.transcribe(event.pcm, event.joinsCut, () => { open.spoke = true; });
    }
    if (events.length) this.deps.onChange();
  }

  /** `heard`: the engine found words in the segment, hesitations included. */
  private transcribe(pcm: Int16Array, joinsCut: boolean, heard: () => void): void {
    const s = this.session;
    if (!s || !live(this.engine)) return;
    const running = this.engine.engine;
    s.pending++;
    running.transcribe(pcm).then(text => {
      if (text.trim()) heard();
      s.spoken.text = stitch(s.spoken.text, text, joinsCut);
      const { before, text: said } = s.spoken;
      const joined = before && said ? `${before} ${said}` : before + said;
      if (joined !== s.draft.text) s.draft = { text: joined.slice(0, DRAFT_MAX), requestId: null, sending: null };
    }, (error: unknown) => this.engineFailed(running, error)).finally(() => {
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
