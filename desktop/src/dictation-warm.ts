// docs/desktop.md#dictée-locale-dans-le-widget
/** The dictation's engine, kept loaded while the mode is open. One that failed starts again only when it is asked for. */
import { EngineError, type Engine, type EngineCommand, type EngineFailure } from './dictation-engine';

export class WarmEngine {
  private current: Engine | null = null;

  constructor(private readonly deps: {
    engineCommand(): EngineCommand | null;
    startEngine(command: EngineCommand, onExit: () => void): Engine;
    log(event: Record<string, unknown>): void;
    now(): number;
  }, private readonly onFailed: (reason: EngineFailure) => void) {}

  /** The engine, started unless it runs. Null: it is absent, the one failure known before it starts. */
  start(): Engine | null {
    if (this.current) return this.current;
    const command = this.deps.engineCommand();
    if (!command) return null;
    const started = this.deps.now();
    const engine = this.deps.startEngine(command, () => this.failed(engine, new EngineError('stopped')));
    this.current = engine;
    engine.ready.then(() => {
      if (this.current === engine) this.deps.log({ event: 'dictation-engine-ready', coldMs: Math.round(this.deps.now() - started) });
    }, (error: unknown) => this.failed(engine, error));
    return engine;
  }

  stop(): void {
    this.release()?.close();
  }

  /** Gives the engine to the mode that ends: it closes it after its last words. */
  release(): Engine | null {
    const engine = this.current;
    this.current = null;
    return engine;
  }

  failed(engine: Engine, error: unknown): void {
    if (this.current !== engine) return;
    this.current = null;
    const reason = error instanceof EngineError ? error.reason : 'stopped';
    this.deps.log({ event: 'dictation-engine-failed', reason });
    this.onFailed(reason);
  }
}
