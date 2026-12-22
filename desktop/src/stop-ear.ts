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
import type { Reading, VoiceReadings } from './voice-readings';

/**
 * How speech is cut for a stop, which does not wait for a whole sentence: a shorter pause than the dictation's, chosen on
 * the `essai` phrases, and a voice that fades under `fadeDb` below its loudest block is over.
 */
export const STOP_CUT: Cutting = { pauseMs: 120, fadeDb: 30 };

/**
 * One dictation, as the ear hears it. `from`: its first block, and no sound before it reaches the draft. Infinity until the
 * helper says where « Dicter » falls among the blocks. `voiceAt`: the block at the end of its last voice. `spoke`: the engine
 * heard words in it.
 */
export type Dictated = { from: number; voiceAt: number; spoke: boolean };

/** A session of the pilot, and the few words before the next phrase, for each of the two readings. */
type PilotSession = { pilot: object; judged: OrderReader; dictated: OrderReader };
/** A confirmed voice, whose phrase may not be cut yet. */
type Voice = { session: PilotSession | null; dictation: Dictated | null };
/** `endedAt`: the end of its voice, in `now()` time. `mixed`: an order with other words. A phrase with no verdict stays out of the draft. */
type Phrase = Segment & Voice & { endedAt: number; verdict: 'ordinary' | 'order' | 'mixed' | null };
type Run = [Phrase, ...Phrase[]];
type Apply = Parameters<Reading['read']>[1];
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
    if (this.voice && !this.voice.dictation) this.voice = { ...this.voice, dictation };
  }

  private take(events: SegmenterEvent[]): void {
    for (const event of events) {
      if (event.kind === 'segment') {
        const voice = this.voice ?? this.begin();
        this.cut({ ...event, ...voice, endedAt: this.timeOf(event.voiceEnd), verdict: voice.session ? null : 'ordinary' });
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
    return { session: this.session, dictation: this.deps.dictating() };
  }

  private cut(phrase: Phrase): void {
    const { session } = phrase;
    const dictation = phrase.dictation && holdsDictation(phrase, phrase.dictation) ? phrase.dictation : null;
    const { sentence } = this;
    if (sentence && (sentence.dictation !== dictation || sentence.session !== session)) this.endSentence();
    if (session) {
      this.deps.readings.add({ kind: 'order', session: session.pilot, read: (engine, apply) => this.judge(engine, apply, phrase, session, dictation) });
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
    if (!sentence) return;
    this.deps.readings.add({ kind: 'draft', session: sentence.session?.pilot ?? null, read: (engine, apply) => this.write(engine, apply, sentence) });
  }

  private async judge(engine: Engine, apply: Apply, phrase: Phrase, session: PilotSession, dictation: Dictated | null): Promise<void> {
    // Heard only for a session that is over: nobody needs it any more.
    if (!dictation && this.deps.acting() !== session.pilot) return;
    const heard = await hearOrder(engine, this.deps.lead, phrase.pcm);
    apply(() => {
      const { order, rest } = session.judged(heard, phrase);
      phrase.verdict = 'ordinary';
      if (!order) return;
      phrase.verdict = rest ? 'mixed' : 'order';
      if (dictation) dictation.spoke = true;
      this.deps.order(session.pilot, phrase.endedAt);
    });
  }

  /** The words of a sentence for the draft, once each of its phrases is judged. This reading may find an order too. */
  private async write(engine: Engine, apply: Apply, { dictation, session, phrases }: Sentence): Promise<void> {
    for (const [first, ...others] of runsOf(phrases)) {
      const last = others.at(-1) ?? first;
      const text = await engine.transcribe(joined([first, ...others].map(phrase => dictatedSound(phrase, dictation))));
      apply(() => {
        // Hesitations count as heard.
        if (text) dictation.spoke = true;
        const { order, rest } = session?.dictated(text, { joinsCut: first.joinsCut, voiceStart: first.voiceStart, voiceEnd: last.voiceEnd })
          ?? { order: false, rest: text };
        // An order was heard here: if this reading does not find it, its words cannot be told from the others.
        if (rest && (order || first.verdict !== 'mixed')) this.deps.words(rest, first.joinsCut);
        if (order && session) this.deps.order(session.pilot, last.endedAt);
      });
    }
  }
}

/** The phrases to read together for the draft. An order alone separates nothing; one with other words is read apart. */
function runsOf(phrases: readonly Phrase[]): Run[] {
  const runs: Run[] = [];
  for (const phrase of phrases) {
    const last = runs.at(-1);
    if (phrase.verdict === 'mixed') runs.push([phrase]);
    else if (phrase.verdict !== 'ordinary') continue;
    else if (last?.[0].verdict === 'ordinary') last.push(phrase);
    else runs.push([phrase]);
  }
  return runs;
}

/** « Dicter » may fall at the end of a word: what is left of its voice must be long enough to be speech. A whole phrase is. */
function holdsDictation({ voiceStart, voiceEnd }: Phrase, { from }: Dictated): boolean {
  return from <= voiceStart || (voiceEnd - from + 1) * BLOCK_MS >= SEGMENTER.minSpeechMs;
}

function dictatedSound({ pcm, start }: Phrase, { from }: Dictated): Int16Array {
  return pcm.subarray(Math.max(0, from - start) * BLOCK_SAMPLES);
}
