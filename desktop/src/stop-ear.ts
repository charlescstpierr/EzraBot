// docs/desktop.md#arrêter-le-bot-à-la-voix
/**
 * Listens for an order to stop, in every block of one opening of the microphone, whatever else uses the sound. It cuts
 * the sound itself, asks the dictation's engine about each phrase said while the pilot acts, and ties the phrase to the
 * pilot's session that acted when it began. It keeps no sound, and writes no text anywhere.
 */
import type { Engine } from './dictation-engine';
import { BLOCK_MS, createSegmenter, SAMPLE_RATE, SEGMENTER, type Segment, type SegmenterEvent } from './dictation-segmenter';
import { stitch } from './dictation-text';
import { isStopOrder } from './stop-words';

/**
 * How speech is cut for a stop, which does not wait for a whole sentence: a shorter pause than the dictation's, chosen on
 * the `essai` phrases, and a voice that fades under `fadeDb` below its loudest block is over.
 */
export const STOP_CUT = { pauseMs: 120, fadeDb: 30 } as const;
/**
 * How far the engine may fall behind the voice: the age of a phrase that waits for its verdict, from its cut, and how many
 * wait. Past either one, an order can no longer be excluded and the Bot stops. docs/desktop.md has the measures.
 */
export const STOP_LATE = { ageMs: 2_500, phrases: 6 } as const;
/** After a pause this short, a phrase goes on from the one before: « Il ne faut pas… arrêter ». */
const SAME_BREATH_BLOCKS = 50;
/** The level of the lead-in, and the peak a phrase raised to it may reach. */
const LEVEL = 2_500;
const PEAK = 32_000;
const TAIL = SAMPLE_RATE / 10;
/** The engine sometimes hears nothing in one quick word, and hears it said twice. A longer sound is noise: no second try. */
const SHORT = SAMPLE_RATE;
const LEAD_WORD = /^\P{L}*attention\P{L}*/iu;
const withoutPunctuation = (text: string) => text.replace(/[^\p{L}\p{N}'’-]+/gu, ' ').trim();

/** The engine takes a lone « arrête » for English. A French word before it, at the same level, settles the language. */
function afterLead(lead: Int16Array, pcm: Int16Array, times: number): Int16Array {
  let energy = 0;
  let peak = 1;
  for (const sample of pcm) {
    energy += sample * sample;
    peak = Math.max(peak, Math.abs(sample));
  }
  const gain = Math.min(LEVEL / Math.max(1, Math.sqrt(energy / pcm.length)), PEAK / peak);
  const levelled = pcm.map(sample => sample * gain);
  const said = pcm.length + TAIL;
  const out = new Int16Array(lead.length + said * times);
  out.set(lead);
  for (let i = 0; i < times; i++) out.set(levelled, lead.length + i * said);
  return out;
}

export type OrderReader = (heard: string, segment: Pick<Segment, 'joinsCut' | 'voiceStart' | 'voiceEnd'>) => boolean;

/** Whether each phrase of one cutting, given in order, is an order to stop, read with the phrase just before it. */
export function createOrderReader(): OrderReader {
  let last = { text: '', voiceEnd: -Infinity };
  return (heard, { joinsCut, voiceStart, voiceEnd }) => {
    // A cut inside speech is no end of sentence: both sides are read as one.
    const text = joinsCut ? stitch(withoutPunctuation(last.text), heard, true) : heard;
    const order = isStopOrder(text, voiceStart - last.voiceEnd <= SAME_BREATH_BLOCKS ? last.text : '');
    if (heard) last = { text, voiceEnd };
    return order;
  };
}

export type StopEarDeps = {
  /** « Attention, » said by a synthetic voice, with its silences (desktop/assets/attention.s16). */
  lead: Int16Array;
  /** The pilot's session that acts now. */
  acting(): object | null;
  engine(): Engine | null;
  /** An order begun during `session`. `at`: the end of its voice, in `now()` time. */
  order(session: object, at: number): void;
  /** Speech of the session that acts now was not understood within STOP_LATE. */
  late(): void;
  failed(engine: Engine, error: unknown): void;
  now(): number;
};

type Waiting = { segment: Segment; session: object; endedAt: number; timer: ReturnType<typeof setTimeout> };

export class StopEar {
  /** Blocks heard since the microphone opened: the clock the dictation shares. */
  blocks = 0;
  private readonly segmenter = createSegmenter(STOP_CUT);
  private readonly isOrder = createOrderReader();
  /** Which session of the pilot acted from which block on. */
  private readonly sessions: { from: number; session: object | null }[] = [];
  /** The first block of the speech that is not cut yet. */
  private speechFrom: number | null = null;
  private waiting: Waiting[] = [];
  private judging = false;
  private readonly orders: { from: number; to: number }[] = [];
  private onVerdict: (() => void)[] = [];

  constructor(private readonly deps: StopEarDeps) {}

  push(pcm: Int16Array): void {
    this.blocks++;
    const session = this.deps.acting();
    if (session !== this.sessionAt(this.blocks)) this.sessions.push({ from: this.blocks, session });
    this.take(this.segmenter.push(pcm));
  }

  /** The microphone closes: what was said so far is judged. */
  flush(): void {
    this.take(this.segmenter.flush());
  }

  /** The pilot's session that acted when this block was heard. */
  sessionAt(block: number): object | null {
    return this.sessions.findLast(({ from }) => from <= block)?.session ?? null;
  }

  /**
   * Whether an order was said between these blocks, once no phrase begun by then is unfinished and none waits for its
   * verdict: the engine judges every phrase it has before it reads one for the draft.
   */
  async orderIn(from: number, to: number): Promise<boolean> {
    while (this.undecided(to)) await new Promise<void>(resolve => { this.onVerdict.push(resolve); });
    return this.orders.some(order => order.from <= to && order.to >= from);
  }

  private undecided(to: number): boolean {
    if (this.waiting.length > 0) return true;
    return this.speechFrom !== null && this.speechFrom <= to && this.sessionAt(this.speechFrom) !== null;
  }

  private take(events: SegmenterEvent[]): void {
    for (const event of events) {
      if (event.kind === 'speech') this.speechFrom = this.blocks - SEGMENTER.onsetBlocks + 1;
      else {
        this.speechFrom = event.voiceEnd + 1;
        this.wait(event);
      }
    }
    if (this.segmenter.pending || this.speechFrom === null) return;
    this.speechFrom = null;
    this.decided();
  }

  private wait(segment: Segment): void {
    const session = this.sessionAt(segment.voiceStart);
    if (!session) return;
    const timer = setTimeout(() => this.giveUp(), STOP_LATE.ageMs);
    timer.unref?.();
    this.waiting.push({ segment, session, endedAt: this.deps.now() - (this.blocks - segment.voiceEnd) * BLOCK_MS, timer });
    if (this.waiting.length > STOP_LATE.phrases) this.giveUp();
    else void this.judge();
  }

  /** One phrase at a time: a second try never lets a later phrase answer first. */
  private async judge(): Promise<void> {
    if (this.judging) return;
    this.judging = true;
    for (let next = this.waiting[0]; next; next = this.waiting[0]) {
      const order = await this.hears(next.segment);
      if (this.waiting[0] !== next) continue;
      clearTimeout(next.timer);
      this.waiting.shift();
      const { voiceStart, voiceEnd } = next.segment;
      if (order) {
        this.orders.push({ from: voiceStart, to: voiceEnd });
        this.deps.order(next.session, next.endedAt);
      }
      this.decided();
    }
    this.judging = false;
  }

  private async hears(segment: Segment): Promise<boolean> {
    const engine = this.deps.engine();
    if (!engine) return false;
    const ask = async (times: number) => (await engine.transcribe(afterLead(this.deps.lead, segment.pcm, times))).replace(LEAD_WORD, '');
    try {
      const heard = await ask(1) || (segment.pcm.length <= SHORT ? await ask(2) : '');
      return this.isOrder(heard, segment);
    } catch (error) {
      this.deps.failed(engine, error);
      return false;
    }
  }

  private giveUp(): void {
    const session = this.deps.acting();
    const late = session !== null && this.waiting.some(phrase => phrase.session === session);
    for (const { timer } of this.waiting) clearTimeout(timer);
    this.waiting = [];
    this.decided();
    if (late) this.deps.late();
  }

  private decided(): void {
    for (const resolve of this.onVerdict.splice(0)) resolve();
  }
}
