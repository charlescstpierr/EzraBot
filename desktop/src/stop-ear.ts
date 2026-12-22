// docs/desktop.md#arrêter-le-bot-à-la-voix
/**
 * What is said during one opening of the microphone, for the dictation and for an order to stop: one cutting, one clock and
 * one engine. While the pilot acts, speech is cut shorter, and each phrase is judged as an order before its words are read
 * for the draft. A phrase belongs to the pilot's session and to the dictation that ran when its voice was confirmed. The
 * dictation reads the phrases of one sentence together, without the sound of an order: the words around it stay.
 */
import type { Engine } from './dictation-engine';
import {
  BLOCK_MS, BLOCK_SAMPLES, blocksOf, createSegmenter, DICTATION_CUT, joined, SEGMENTER, type Cutting, type Segment, type SegmenterEvent,
} from './dictation-segmenter';
import { createOrderReader, hearOrder, type OrderReader } from './stop-order';
import type { VoiceReadings } from './voice-readings';

/**
 * How speech is cut for a stop, which does not wait for a whole sentence: a shorter pause than the dictation's, chosen on
 * the `essai` phrases, and a voice that fades under `fadeDb` below its loudest block is over.
 */
export const STOP_CUT: Cutting = { pauseMs: 120, fadeDb: 30 };

/** What the ear writes of a dictation. `voiceAt`: the block at the end of its last voice. `spoke`: the engine heard words in it. */
export type Dictated = { voiceAt: number; spoke: boolean };

/** A session of the pilot, and the few words before the next phrase, for each of the two readings. */
type PilotSession = { pilot: object; judged: OrderReader; dictated: OrderReader };
/** A confirmed voice, whose phrase may not be cut yet. `from`: the block from which its sound is dictated. */
type Voice = { session: PilotSession | null; dictation: Dictated | null; from: number };
/** `endedAt`: the end of its voice, in `now()` time. `ordinary`: judged, and no order. Only such a phrase is read for the draft. */
type Phrase = Segment & Voice & { endedAt: number; ordinary: boolean };
/** Dictated phrases of one session, read as one sound. */
type Sentence = { dictation: Dictated; session: PilotSession | null; phrases: Phrase[] };

export type StopEarDeps = {
  readings: VoiceReadings;
  /** « Attention, » said by a synthetic voice, with its silences (desktop/assets/attention.s16). */
  lead: Int16Array;
  /** The pilot's session that acts now. */
  acting(): object | null;
  dictating(): Dictated | null;
  /** An order begun during `session`. `at`: the end of its voice, in `now()` time. */
  order(session: object, at: number): void;
  /** Dictated words. `joinsCut`: their sound starts at a cut inside speech. */
  words(text: string, joinsCut: boolean): void;
  /** Speech started, or was cut. */
  changed(): void;
  now(): number;
};

export class StopEar {
  /** Blocks heard since the microphone opened. */
  blocks = 0;
  private readonly segmenter = createSegmenter();
  private session: PilotSession | null = null;
  private voice: Voice | null = null;
  private sentence: Sentence | null = null;

  constructor(private readonly deps: StopEarDeps) {}

  /** Dictated speech is not cut yet, or its sentence may go on. */
  get dictated(): boolean {
    return Boolean(this.voice?.dictation) || this.sentence !== null;
  }

  push(pcm: Int16Array): void {
    this.blocks++;
    this.segmenter.cutting = this.deps.acting() ? STOP_CUT : DICTATION_CUT;
    this.take(this.segmenter.push(pcm));
    const last = this.sentence?.phrases.at(-1);
    if (last && !this.voice && this.blocks - last.voiceEnd >= blocksOf(DICTATION_CUT.pauseMs)) this.endSentence();
  }

  /** The microphone closes: what was said so far is read. */
  flush(): void {
    this.take(this.segmenter.flush());
    this.endSentence();
  }

  /** A dictation starts while the microphone is open: only the sound from now on is dictated, even inside a word. */
  dictate(dictation: Dictated): void {
    if (this.voice && !this.voice.dictation) this.voice = { ...this.voice, dictation, from: this.blocks + 1 };
  }

  private take(events: SegmenterEvent[]): void {
    for (const event of events) {
      if (event.kind === 'segment') {
        const voice = this.voice ?? this.begin();
        this.cut({ ...event, ...voice, endedAt: this.timeOf(event.voiceEnd), ordinary: voice.session === null });
      }
      // After a cut inside speech, the voice that goes on is a new one: the pilot or the dictation may have changed.
      this.voice = this.segmenter.pending ? this.begin() : null;
    }
    // Noise too short for a phrase starts a voice and gives no segment.
    if (!this.segmenter.pending) this.voice = null;
    if (events.length > 0) this.deps.changed();
  }

  private timeOf(block: number): number {
    return this.deps.now() - (this.blocks - block) * BLOCK_MS;
  }

  private begin(): Voice {
    const pilot = this.deps.acting();
    if (!pilot) this.session = null;
    else if (this.session?.pilot !== pilot) this.session = { pilot, judged: createOrderReader(), dictated: createOrderReader() };
    return { session: this.session, dictation: this.deps.dictating(), from: 0 };
  }

  private cut(phrase: Phrase): void {
    const { session } = phrase;
    const dictation = dictatedPart(phrase) ? phrase.dictation : null;
    const { sentence } = this;
    if (sentence && (sentence.dictation !== dictation || sentence.session !== session)) this.endSentence();
    if (session) {
      this.deps.readings.add({ kind: 'order', session: session.pilot, read: engine => this.judge(engine, phrase, session, dictation) });
    }
    if (!dictation) return;
    dictation.voiceAt = Math.max(dictation.voiceAt, phrase.voiceEnd);
    this.sentence ??= { dictation, session, phrases: [] };
    this.sentence.phrases.push(phrase);
    const samples = this.sentence.phrases.reduce((total, { pcm }) => total + pcm.length, 0);
    if (this.segmenter.pending || samples / BLOCK_SAMPLES >= blocksOf(SEGMENTER.maxSegmentMs)) this.endSentence();
  }

  private endSentence(): void {
    const { sentence } = this;
    this.sentence = null;
    if (sentence) this.deps.readings.add({ kind: 'draft', session: sentence.session?.pilot ?? null, read: engine => this.write(engine, sentence) });
  }

  private async judge(engine: Engine, phrase: Phrase, session: PilotSession, dictation: Dictated | null): Promise<() => void> {
    // Heard only for a session that is over: nobody needs it any more.
    if (!dictation && this.deps.acting() !== session.pilot) return () => {};
    const heard = await hearOrder(engine, this.deps.lead, phrase.pcm);
    return () => {
      phrase.ordinary = !session.judged(heard, phrase).order;
      if (phrase.ordinary) return;
      if (dictation) dictation.spoke = true;
      this.deps.order(session.pilot, phrase.endedAt);
    };
  }

  /** The words of a sentence for the draft, once each of its phrases is judged. This reading may find an order too. */
  private async write(engine: Engine, { dictation, session, phrases }: Sentence): Promise<() => void> {
    const kept = phrases.filter(phrase => phrase.ordinary);
    const [first] = kept;
    const last = kept.at(-1);
    if (!first || !last) return () => {};
    const text = await engine.transcribe(joined(kept.map(dictatedSound)));
    return () => {
      // Hesitations count as heard.
      if (text) dictation.spoke = true;
      const { order, rest } = session?.dictated(text, { joinsCut: first.joinsCut, voiceStart: first.voiceStart, voiceEnd: last.voiceEnd })
        ?? { order: false, rest: text };
      if (rest) this.deps.words(rest, first.joinsCut);
      if (order && session) this.deps.order(session.pilot, last.endedAt);
    };
  }
}

/** Whether a phrase holds enough dictated voice to be speech: « Dicter » may fall at the end of a word. */
function dictatedPart({ from, voiceStart, voiceEnd }: Phrase): boolean {
  return (voiceEnd - Math.max(from, voiceStart) + 1) * BLOCK_MS >= SEGMENTER.minSpeechMs;
}

function dictatedSound({ pcm, start, from }: Phrase): Int16Array {
  return pcm.subarray(Math.max(0, from - start) * BLOCK_SAMPLES);
}
