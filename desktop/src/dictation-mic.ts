// docs/desktop.md#dictée-locale-dans-le-widget
/**
 * The microphone of the open desktop mode: the capture helper kept waiting, its opening, and a close that is said only
 * once the helper confirmed it or is gone. What the sound is for belongs to dictation.ts. Kept free of Electron.
 */
import type { Capture, CaptureMessage } from './dictation-capture';

export const MIC_LIMITS = {
  /** No block from the helper for this long while it is open: no microphone answers, or it no longer does. */
  blockMs: 1_500,
  /** No « opened » this long after the microphone was asked to open: the helper already waits, loaded, so PipeWire is stuck. */
  openMs: 3_000,
  /**
   * The helper’s confirmation of a close, at most. Measured with the test source, it comes in 19 ms at the p95 and
   * under 30 ms at most: 500 ms is far beyond a working helper, and short enough that « Fermeture du micro… » barely shows
   * before a stuck helper is killed.
   */
  closeConfirmMs: 500,
} as const;

export type MicState = 'closed' | 'opening' | 'open' | 'closing';
/** Why the microphone cannot be used, or no longer. */
export type MicFailure = 'refused' | 'silent' | 'lost' | 'missing-dependency';

export type MicEvents = {
  opened(): void;
  /** One block, only while the microphone is open: a block that comes after a close is dropped. */
  sound(pcm: Int16Array): void;
  /** A close was asked: no more sound comes from this opening. */
  /** The answer to `mark`: the blocks captured before it have all come. */
  marked(): void;
  closing(): void;
  closed(): void;
  failed(reason: MicFailure): void;
};

type Timer = ReturnType<typeof setTimeout>;
/** One opening. `cutAt`: when its close was asked, null when the helper went away on its own. `watchdog`: ends an opening that gives no more blocks. */
type Opening = { blocks: number; cutAt: number | null; reason: string; timers: Timer[]; watchdog: Timer | null };

export class Microphone {
  private capture: Capture | null = null;
  private opening: Opening | null = null;
  private current: MicState = 'closed';

  constructor(private readonly deps: {
    startCapture(callbacks: { onMessage(message: CaptureMessage): void; onExit(): void }): Capture;
    log(event: Record<string, unknown>): void;
    now(): number;
  }, private readonly on: MicEvents) {}

  get state(): MicState {
    return this.current;
  }

  /** Starts the helper, microphone closed. */
  prepare(): void {
    if (this.capture) return;
    const own: { capture: Capture | null } = { capture: null };
    own.capture = this.deps.startCapture({
      onMessage: message => { if (this.capture === own.capture) this.heard(message); },
      onExit: () => {
        if (this.capture !== own.capture) return;
        this.capture = null;
        if (this.current === 'closed') return;
        // Gone while it was asked to close: the microphone is closed. Gone otherwise: it went away.
        if (this.current !== 'closing') this.on.failed('lost');
        this.ended('lost');
      },
    });
    this.capture = own.capture;
  }

  open(): void {
    if (this.current !== 'closed') return;
    this.prepare();
    this.current = 'opening';
    const opening: Opening = { blocks: 0, cutAt: null, reason: '', timers: [], watchdog: null };
    this.opening = opening;
    opening.timers.push(setTimeout(() => { if (this.opening === opening && this.current === 'opening') this.gone('silent'); }, MIC_LIMITS.openMs));
    this.capture?.open();
  }

  /** Asks for `marked`, at this moment's place among the blocks. */
  mark(): void {
    this.capture?.mark();
  }

  /** Stops using the microphone at once. `at`: when the close was asked, in `now()` time. */
  close(reason: string, at?: number): void {
    const { opening } = this;
    if (!opening || this.current === 'closing') return;
    opening.cutAt = at ?? this.deps.now();
    opening.reason = reason;
    for (const timer of opening.timers) clearTimeout(timer);
    this.current = 'closing';
    this.capture?.close();
    this.on.closing();
    const { capture } = this;
    if (!capture) return this.ended(reason);
    // A helper that never confirms is killed: the end of its process closes the microphone, and its exit ends the closing.
    opening.timers.push(setTimeout(() => {
      if (this.opening !== opening || this.capture !== capture) return;
      this.deps.log({ event: 'dictation-close-unconfirmed' });
      capture.kill();
    }, MIC_LIMITS.closeConfirmMs));
  }

  /** Ends the helper, and the microphone with it. */
  stop(): void {
    this.capture?.stop();
    this.capture = null;
    if (this.current !== 'closed') this.ended('stopped');
  }

  private gone(reason: 'silent' | 'lost'): void {
    this.on.failed(reason);
    this.close(reason);
  }

  private ended(reason: string): void {
    const { opening } = this;
    this.opening = null;
    this.current = 'closed';
    if (opening) {
      for (const timer of opening.timers) clearTimeout(timer);
      const cutMs = opening.cutAt === null ? null : Math.round((this.deps.now() - opening.cutAt) * 10) / 10;
      this.deps.log({ event: 'dictation-closed', reason: opening.cutAt === null ? reason : opening.reason, blocks: opening.blocks, cutMs });
    }
    this.on.closed();
  }

  private heard(message: CaptureMessage): void {
    switch (message.event) {
      case 'opened': return this.opened();
      case 'block':
        if (!this.opening || this.current !== 'open') return;
        this.opening.blocks++;
        this.opening.watchdog?.refresh();
        return this.on.sound(message.pcm);
      case 'mark':
        if (this.current === 'open') this.on.marked();
        return;
      case 'lost': return this.gone('lost');
      case 'refused':
        this.on.failed('refused');
        return this.ended('refused');
      case 'closed': return this.ended('closed');
      case 'ended':
        if (message.reason === 'missing-dependency') this.on.failed('missing-dependency');
        return;
      case 'idle': return;
    }
  }

  private opened(): void {
    const { opening } = this;
    if (this.current !== 'opening' || !opening) return;
    this.current = 'open';
    this.watch(opening);
    this.on.opened();
  }

  private watch(opening: Opening): void {
    opening.watchdog = setTimeout(() => {
      const { blocks } = opening;
      // Blocks that came while this process was busy are read before the verdict.
      setImmediate(() => {
        if (this.opening === opening && this.current === 'open' && opening.blocks === blocks) this.gone(blocks === 0 ? 'silent' : 'lost');
      });
    }, MIC_LIMITS.blockMs);
    opening.timers.push(opening.watchdog);
  }
}
