// docs/desktop.md#dictée-locale-dans-le-widget
/**
 * Cuts the microphone's sound into segments for the engine while the person speaks, so that only a short tail is left
 * to transcribe when they stop. Kept free of Electron and of any engine: the tests feed it blocks directly.
 *
 * The sound comes in blocks of 20 ms (320 samples, 16 kHz mono, int16). A block is voiced when its energy stands
 * clear of the noise floor, which follows the quiet blocks. Each sample goes to one segment at most: a cut never
 * overlaps, so a word is never sent twice, and a cut falls in a pause or, in a long run of speech, at its quietest block.
 */

export const SAMPLE_RATE = 16_000;
export const BLOCK_MS = 20;
export const BLOCK_SAMPLES = (SAMPLE_RATE * BLOCK_MS) / 1000;

/** Fixed before any measure, never tuned on the evaluation clips. */
export const SEGMENTER = {
  /** Voiced blocks in a row that start speech: a click or a knock is shorter. */
  onsetBlocks: 3,
  /** Quiet blocks kept before speech, so the first sound of a word is not cut. */
  leadBlocks: 10,
  /** A pause this long sends what was said so far to the engine. */
  pauseMs: 200,
  /** A silence this long ends the utterance: the microphone closes. */
  hangoverMs: 600,
  /** A segment of speech without any pause is cut at its quietest block once it is this long. */
  maxSegmentMs: 3_000,
  /** Where that quietest block is looked for: the end of the segment. */
  cutWindowMs: 800,
  /** A segment with less speech than this is noise: it goes nowhere. */
  minSpeechMs: 100,
  /** No speech this long after the microphone opened: it closes. */
  noSpeechMs: 6_000,
  /** How far above the noise floor a voiced block stands, and the floor of that floor. */
  marginDb: 10,
  minVoiceDb: -55,
} as const;

/**
 * `segment`: sound for the engine, in order. `joinsCut`: the segment starts where the one before was cut inside speech,
 * not in a pause, so the words on both sides of that cut may be one sound heard twice. `end`: the utterance is over.
 * `silence`: nothing was said.
 */
export type SegmenterEvent =
  | { kind: 'speech' }
  | { kind: 'segment'; pcm: Int16Array; joinsCut: boolean }
  | { kind: 'end' }
  | { kind: 'silence' };

export type Segmenter = {
  push(block: Int16Array): SegmenterEvent[];
  /** The microphone closed: what was said goes to the engine, and the utterance ends. */
  flush(): SegmenterEvent[];
};

export function blockDb(block: Int16Array): number {
  let sum = 0;
  for (const sample of block) sum += sample * sample;
  return 10 * Math.log10(sum / Math.max(1, block.length) / (32768 * 32768) + 1e-10);
}

const blocksOf = (ms: number) => Math.round(ms / BLOCK_MS);

function joined(blocks: readonly Int16Array[]): Int16Array {
  const out = new Int16Array(blocks.reduce((total, block) => total + block.length, 0));
  let at = 0;
  for (const block of blocks) {
    out.set(block, at);
    at += block.length;
  }
  return out;
}

type Block = { pcm: Int16Array; db: number; voiced: boolean };

/** The quietest block in the cut window, never the last one: the next segment starts after it. */
function quietest(blocks: readonly Block[]): number {
  const from = Math.max(1, blocks.length - blocksOf(SEGMENTER.cutWindowMs));
  let best = blocks.length - 1;
  for (let i = from; i < blocks.length - 1; i++) if (blocks[i]!.db < blocks[best]!.db) best = i;
  return best + 1;
}

/** One utterance's segments, block by block. Holds the noise floor, the lead before speech and the segment being built. */
class EnergySegmenter implements Segmenter {
  private floor: number | null = null;
  /** Quiet blocks before speech: the lead of the next segment. */
  private lead: Block[] = [];
  /** The segment being built, from its lead to the latest block. */
  private current: Block[] = [];
  private speaking = false;
  private onset = 0;
  private quiet = 0;
  /** Voiced blocks in a row. */
  private run = 0;
  /** This pause already sent its phrase. */
  private paused = false;
  private heard = false;
  private blocks = 0;
  /** The last segment sent was cut inside speech: the next one starts at that cut. */
  private lastForced = false;

  push(pcm: Int16Array): SegmenterEvent[] {
    const out: SegmenterEvent[] = [];
    this.blocks++;
    const db = blockDb(pcm);
    const voiced = this.floor !== null && db > Math.max(this.floor + SEGMENTER.marginDb, SEGMENTER.minVoiceDb);
    this.follow(db, voiced);
    const block = { pcm, db, voiced };
    if (this.speaking) this.inSpeech(block, out);
    else this.beforeSpeech(block, out);
    return out;
  }

  flush(): SegmenterEvent[] {
    const out: SegmenterEvent[] = [];
    if (this.speaking) {
      this.cut(this.current, false, out);
      out.push({ kind: 'end' });
    }
    this.speaking = false;
    this.lastForced = false;
    this.current = [];
    this.lead = [];
    return out;
  }

  /** The floor follows the quiet blocks: down at once, up slowly, so speech never raises it. */
  private follow(db: number, voiced: boolean): void {
    if (this.floor === null) this.floor = db;
    else if (!voiced) this.floor = db < this.floor ? db : this.floor + (db - this.floor) * 0.05;
  }

  /** Sends the segment if it holds speech. */
  private cut(part: Block[], forced: boolean, out: SegmenterEvent[]): void {
    if (part.filter(block => block.voiced).length * BLOCK_MS < SEGMENTER.minSpeechMs) return;
    out.push({ kind: 'segment', pcm: joined(part.map(block => block.pcm)), joinsCut: this.lastForced });
    this.lastForced = forced;
  }

  private beforeSpeech(block: Block, out: SegmenterEvent[]): void {
    this.onset = block.voiced ? this.onset + 1 : 0;
    this.lead.push(block);
    if (this.onset >= SEGMENTER.onsetBlocks) {
      this.speaking = true;
      this.heard = true;
      this.quiet = 0;
      this.run = this.onset;
      this.paused = false;
      this.current = this.lead.slice(-(SEGMENTER.leadBlocks + this.onset));
      this.lead = [];
      out.push({ kind: 'speech' });
    } else {
      this.lead = this.lead.slice(-(SEGMENTER.leadBlocks + SEGMENTER.onsetBlocks));
      if (!this.heard && this.blocks === blocksOf(SEGMENTER.noSpeechMs)) out.push({ kind: 'silence' });
    }
  }

  private inSpeech(block: Block, out: SegmenterEvent[]): void {
    this.current.push(block);
    this.run = block.voiced ? this.run + 1 : 0;
    // In a pause, a voiced run shorter than an onset is a click or noise at the threshold, as before speech: the pause goes on.
    if (block.voiced && (this.quiet === 0 || this.run >= SEGMENTER.onsetBlocks)) {
      this.quiet = 0;
      this.paused = false;
    } else {
      this.quiet++;
    }
    const pending = this.current.some(part => part.voiced);
    if (!this.paused && !block.voiced && this.quiet >= blocksOf(SEGMENTER.pauseMs) && pending) {
      this.cut(this.current, false, out);
      this.current = [];
      this.paused = true;
    } else if (pending && this.current.length * BLOCK_MS >= SEGMENTER.maxSegmentMs) {
      const at = quietest(this.current);
      this.cut(this.current.slice(0, at), true, out);
      this.current = this.current.slice(at);
    }
    if (this.quiet >= blocksOf(SEGMENTER.hangoverMs)) {
      // The last quiet blocks are the lead of the next utterance.
      this.speaking = false;
      this.lastForced = false;
      this.lead = this.current.slice(-SEGMENTER.leadBlocks);
      this.current = [];
      out.push({ kind: 'end' });
    }
  }
}

export function createSegmenter(): Segmenter {
  return new EnergySegmenter();
}
