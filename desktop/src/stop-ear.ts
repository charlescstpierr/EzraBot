// docs/desktop.md#arrêter-le-bot-à-la-voix
/** Asks the dictation's engine whether a segment of sound is an order to stop. It keeps no sound, and writes no text anywhere. */
import type { Engine } from './dictation-engine';
import { SAMPLE_RATE, type Segment } from './dictation-segmenter';
import { stitch } from './dictation-text';
import { isStopOrder } from './stop-words';

/**
 * How speech is cut for a stop, which does not wait for a whole sentence: a shorter pause than the dictation's, chosen on
 * the `essai` phrases, and a voice that fades under `fadeDb` below its loudest block is over.
 */
export const STOP_CUT = { pauseMs: 120, fadeDb: 30 } as const;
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

export type StopEar = {
  /** Segments of one opening of the microphone, in order. Rejects with EngineError. */
  hears(engine: Engine, segment: Segment): Promise<boolean>;
};

/** `lead`: « Attention, » said by a synthetic voice, with its silences (desktop/assets/attention.s16). */
export function createStopEar(lead: Int16Array): StopEar {
  let last = { text: '', voiceEnd: -Infinity };
  let turn: Promise<unknown> = Promise.resolve();
  const ask = async (engine: Engine, pcm: Int16Array, times: number) => (await engine.transcribe(afterLead(lead, pcm, times))).replace(LEAD_WORD, '');
  const judge = async (engine: Engine, { pcm, joinsCut, voiceStart, voiceEnd }: Segment) => {
    const heard = await ask(engine, pcm, 1) || (pcm.length <= SHORT ? await ask(engine, pcm, 2) : '');
    // A cut inside speech is no end of sentence: both sides are read as one.
    const text = joinsCut ? stitch(withoutPunctuation(last.text), heard, true) : heard;
    const order = isStopOrder(text, voiceStart - last.voiceEnd <= SAME_BREATH_BLOCKS ? last.text : '');
    if (heard) last = { text, voiceEnd };
    return order;
  };
  return {
    hears(engine, segment) {
      // One segment at a time: a second try never lets a later phrase answer first.
      const judged = turn.then(() => judge(engine, segment));
      turn = judged.catch(() => undefined);
      return judged;
    },
  };
}
