// docs/desktop.md#arrêter-le-bot-à-la-voix
/** Asks the dictation's engine what a short phrase says, and reads each phrase with the one before it. Keeps a few words, no sound. */
import type { Engine } from './dictation-engine';
import { SAMPLE_RATE, type Segment } from './dictation-segmenter';
import { stitch } from './dictation-text';
import { isStopOrder, withoutOrder } from './stop-words';

/** After a pause this short, a phrase goes on from the one before: « Il ne faut pas… arrêter ». */
const SAME_BREATH_BLOCKS = 50;
/** The words kept of the phrase before: more than an order can hold, so a sentence cut in two never becomes a short order. */
const CONTEXT_WORDS = 12;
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

/** What the engine hears in a phrase that may be an order. `lead`: « Attention, » said by a synthetic voice, with its silences. */
export async function hearOrder(engine: Engine, lead: Int16Array, pcm: Int16Array): Promise<string> {
  const ask = async (times: number) => (await engine.transcribe(afterLead(lead, pcm, times))).replace(LEAD_WORD, '');
  return await ask(1) || (pcm.length <= SHORT ? await ask(2) : '');
}

/** `rest`: the text without its order, and the whole text when it holds none. */
export type OrderVerdict = { order: boolean; rest: string };
export type OrderReader = (heard: string, segment: Pick<Segment, 'joinsCut' | 'voiceStart' | 'voiceEnd'>) => OrderVerdict;

/** Whether each phrase, given in order, is an order to stop, read with the phrase just before it. */
export function createOrderReader(): OrderReader {
  let last = { text: '', voiceEnd: -Infinity };
  return (heard, { joinsCut, voiceStart, voiceEnd }) => {
    // A cut inside speech is no end of sentence: both sides are read as one.
    const text = joinsCut ? stitch(withoutPunctuation(last.text), heard, true) : heard;
    const before = voiceStart - last.voiceEnd <= SAME_BREATH_BLOCKS ? last.text : '';
    const order = isStopOrder(text, before);
    if (heard) last = { text: text.split(/\s+/u).slice(-CONTEXT_WORDS).join(' '), voiceEnd };
    return { order, rest: order ? withoutOrder(heard, before) : heard };
  };
}
