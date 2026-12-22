// docs/desktop.md#arrêter-le-bot-à-la-voix
/**
 * The sounds one engine still has to read, in the order they were said. A sound never reaches another engine. Each one said
 * while the Bot acts may hold an order to stop: it has the same time to be read, whatever it is read for. Past that time,
 * or if the engine dies first, the order cannot be excluded and the Bot stops. The sound keeps its place all the same: its
 * reading then decides what the draft gets.
 */
import type { Engine } from './dictation-engine';

/**
 * How far the engine may fall behind the voice: the age of a sound that waits for its reading, from its cut, and how many
 * phrases wait to be judged as an order. docs/desktop.md has the measures.
 */
export const STOP_LATE = { ageMs: 2_500, phrases: 6 } as const;

export type Reading = {
  /** `order`: a phrase judged as an order to stop. `draft`: dictated words. */
  kind: 'order' | 'draft';
  /** The pilot's session that an order in this sound stops. */
  session: object | null;
  /** Asks the engine. Each answer goes through `apply`, which does nothing once the sound was dropped. */
  read(engine: Engine, apply: (answer: () => void) => void): Promise<void>;
};

type Waiting = Reading & { timer: ReturnType<typeof setTimeout> | undefined };

export class VoiceReadings {
  private waiting: Waiting[] = [];
  private reading = false;
  private emptied: (() => void) | null = null;

  constructor(readonly engine: Engine, private readonly on: {
    /** Whether this session of the pilot acts now. */
    acts(session: object): boolean;
    /** An order to stop the session that acts can no longer be excluded. */
    late(): void;
    failed(engine: Engine, error: unknown): void;
    changed(): void;
  }) {}

  /** Dictated words are not in the draft yet. */
  get dictated(): boolean {
    return this.waiting.some(({ kind }) => kind === 'draft');
  }

  add(reading: Reading): void {
    const timer = reading.session ? setTimeout(() => this.late(reading), STOP_LATE.ageMs) : undefined;
    timer?.unref?.();
    this.waiting.push({ ...reading, timer });
    const { session } = reading;
    if (this.waiting.filter(other => other.kind === 'order' && other.session === session).length > STOP_LATE.phrases) this.late(reading);
    void this.run();
  }

  /** Forgets every sound: what the engine still answers applies to nothing. */
  drop(): void {
    for (const { timer } of this.waiting.splice(0)) clearTimeout(timer);
  }

  /** Runs once nothing waits: at once if nothing does. */
  whenEmpty(run: () => void): void {
    if (this.waiting.length === 0) run();
    else this.emptied = run;
  }

  private late({ session }: Reading): void {
    if (session && this.on.acts(session)) this.on.late();
  }

  private async run(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    for (let next = this.waiting[0]; next; next = this.waiting[0]) {
      const sound = next;
      const apply = (answer: () => void) => { if (this.waiting[0] === sound) answer(); };
      // A sound counts as waiting until its answer is applied: a failure then knows that dictated words are lost.
      await sound.read(this.engine, apply).catch((error: unknown) => apply(() => {
        this.on.failed(this.engine, error);
        this.late(sound);
      }));
      clearTimeout(sound.timer);
      if (this.waiting[0] !== sound) continue;
      this.waiting.shift();
      this.on.changed();
    }
    this.reading = false;
    this.emptied?.();
    this.emptied = null;
  }
}
