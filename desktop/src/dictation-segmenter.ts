// docs/desktop.md#dictée-locale-dans-le-widget
/**
 * Cuts the microphone's sound into segments for the engine while the person speaks, so that only a short tail is left
 * to transcribe when they stop. Kept free of Electron and of any engine: the tests feed it blocks directly. It never
 * closes the microphone: dictation.ts decides that, from the segments the engine heard words in.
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
  /** A pause this long sends what was said so far to the engine. The microphone stays open. */
  pauseMs: 200,
  /** A segment of speech without any pause is cut at its quietest block once it is this long. */
  maxSegmentMs: 3_000,
  /** Where that quietest block is looked for: the end of the segment. */
  cutWindowMs: 800,
  /** A segment with less speech than this is noise: it goes nowhere. */
  minSpeechMs: 100,
  /** How far above the noise floor a voiced block stands, and the floor of that floor. */
  marginDb: 10,
  minVoiceDb: -55,
} as const;

/**
 * `speech`: an onset, whose segment is not cut yet. `segment`: sound for the engine, in order; `start` numbers its first
 * block, `voiceStart` and `voiceEnd` the first and last blocks of its confirmed voice: a click in the blocks kept before an
 * onset is no voice. `joinsCut`: the segment starts where the one before was cut inside speech, not in a pause, so the words
 * on both sides of that cut may be one sound heard twice.
 */
export type Segment = { kind: 'segment'; pcm: Int16Array; joinsCut: boolean; start: number; voiceStart: number; voiceEnd: number };
export type SegmenterEvent = { kind: 'speech' } | Segment;

export type Segmenter = {
  /** How speech is cut from the next block on. It may change inside speech. */
  cutting: Cutting;
  push(block: Int16Array): SegmenterEvent[];
  /** The microphone closed: what was said goes to the engine. */
  flush(): SegmenterEvent[];
  /** Speech started and its segment is not cut yet: the draft is not final. */
  readonly pending: boolean;
};

/** `fadeDb`: in speech, a block this far below the loudest one of its segment is quiet, even above the noise. */
export type Cutting = { readonly pauseMs: number; readonly fadeDb: number };
/** The dictation waits for the end of a sentence, and never takes a quiet voice for a pause. */
export const DICTATION_CUT: Cutting = { pauseMs: SEGMENTER.pauseMs, fadeDb: Infinity };

export function blockDb(block: Int16Array): number {
  let sum = 0;
  for (const sample of block) sum += sample * sample;
  return 10 * Math.log10(sum / Math.max(1, block.length) / (32768 * 32768) + 1e-10);
}

export const blocksOf = (ms: number) => Math.round(ms / BLOCK_MS);

export function joined(blocks: readonly Int16Array[]): Int16Array {
  const out = new Int16Array(blocks.reduce((total, block) => total + block.length, 0));
  let at = 0;
  for (const block of blocks) {
    out.set(block, at);
    at += block.length;
  }
  return out;
}

/** `at`: the block's number, counted from the first block pushed. */
type Block = { pcm: Int16Array; db: number; voiced: boolean; at: number };

/** The quietest block in the cut window, never the last one: the next segment starts after it. */
function quietest(blocks: readonly Block[]): number {
  const from = Math.max(1, blocks.length - blocksOf(SEGMENTER.cutWindowMs));
  let best = blocks.length - 1;
  for (let i = from; i < blocks.length - 1; i++) if (blocks[i]!.db < blocks[best]!.db) best = i;
  return best + 1;
}

/** One listening's segments, block by block. Holds the noise floor, the lead before speech and the segment being built. */
class EnergySegmenter implements Segmenter {
  private floor: number | null = null;
  /** Quiet blocks before speech: the lead of the next segment. */
  private lead: Block[] = [];
  /** The segment being built, from its lead to the latest block. Null between segments. */
  private current: Block[] | null = null;
  /** Voiced blocks in a row before speech. */
  private onset = 0;
  private quiet = 0;
  /** The first block of the onset that started this speech. */
  private voiceFrom = 0;
  /** The last block of speech: an onset, or a voiced block that is not noise in a pause. */
  private voiceEnd = 0;
  /** Voiced blocks in a row. */
  private run = 0;
  /** The last segment sent was cut inside speech: the next one starts at that cut. */
  private lastForced = false;

  /** The loudest block of the segment being built. */
  private peak = -Infinity;

  private blocks = 0;

  constructor(public cutting: Cutting) {}

  get pending(): boolean {
    return this.current !== null;
  }

  push(pcm: Int16Array): SegmenterEvent[] {
    const out: SegmenterEvent[] = [];
    const db = blockDb(pcm);
    const heard = this.floor !== null && db > Math.max(this.floor + SEGMENTER.marginDb, SEGMENTER.minVoiceDb);
    this.follow(db, heard);
    this.peak = this.current ? Math.max(this.peak, db) : -Infinity;
    const voiced = heard && db > this.peak - this.cutting.fadeDb;
    const block = { pcm, db, voiced, at: ++this.blocks };
    if (this.current) this.inSpeech(this.current, block, out);
    else this.beforeSpeech(block, out);
    return out;
  }

  flush(): SegmenterEvent[] {
    const out: SegmenterEvent[] = [];
    if (this.current) this.cut(this.current, false, this.voiceEnd, out);
    this.current = null;
    this.lastForced = false;
    this.lead = [];
    return out;
  }

  /** The floor follows the quiet blocks: down at once, up slowly, so speech never raises it. */
  private follow(db: number, voiced: boolean): void {
    if (this.floor === null) this.floor = db;
    else if (!voiced) this.floor = db < this.floor ? db : this.floor + (db - this.floor) * 0.05;
  }

  /** Sends the segment if it holds speech. A segment that goes nowhere joins nothing. */
  private cut(part: Block[], forced: boolean, voiceEnd: number, out: SegmenterEvent[]): void {
    const voiced = part.filter(block => block.voiced);
    const sent = voiced.length * BLOCK_MS >= SEGMENTER.minSpeechMs;
    if (sent) {
      const voiceStart = Math.max(voiced[0]!.at, this.voiceFrom);
      out.push({ kind: 'segment', pcm: joined(part.map(block => block.pcm)), joinsCut: this.lastForced, start: part[0]!.at, voiceStart, voiceEnd });
    }
    this.lastForced = sent && forced;
  }

  private beforeSpeech(block: Block, out: SegmenterEvent[]): void {
    this.onset = block.voiced ? this.onset + 1 : 0;
    this.lead.push(block);
    if (this.onset >= SEGMENTER.onsetBlocks) {
      this.quiet = 0;
      this.voiceFrom = block.at - this.onset + 1;
      this.voiceEnd = block.at;
      this.run = this.onset;
      this.current = this.lead.slice(-(SEGMENTER.leadBlocks + this.onset));
      this.lead = [];
      this.onset = 0;
      out.push({ kind: 'speech' });
    } else {
      this.lead = this.lead.slice(-(SEGMENTER.leadBlocks + SEGMENTER.onsetBlocks));
    }
  }

  private inSpeech(current: Block[], block: Block, out: SegmenterEvent[]): void {
    current.push(block);
    this.run = block.voiced ? this.run + 1 : 0;
    // In a pause, a voiced run shorter than an onset is a click or noise at the threshold, as before speech: the pause goes on.
    if (block.voiced && (this.quiet === 0 || this.run >= SEGMENTER.onsetBlocks)) {
      this.quiet = 0;
      this.voiceEnd = block.at;
    } else {
      this.quiet++;
    }
    if (!block.voiced && this.quiet >= blocksOf(this.cutting.pauseMs)) {
      // The pause sends the phrase; the next one starts with its own onset and lead.
      this.cut(current, false, this.voiceEnd, out);
      this.current = null;
    } else if (current.length * BLOCK_MS >= SEGMENTER.maxSegmentMs) {
      // Cut inside speech: the voice goes on past the cut.
      const at = quietest(current);
      this.cut(current.slice(0, at), true, current[at - 1]!.at, out);
      this.current = current.slice(at);
    }
  }
}

export function createSegmenter(cutting = DICTATION_CUT): Segmenter {
  return new EnergySegmenter(cutting);
}
