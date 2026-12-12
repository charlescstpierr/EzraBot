import { createCodexEngine, type Engine, type EngineOptions, type RunInput } from './engine.js';
import { createClaudeEngine, type ClaudeEngineOptions } from './claude-engine.js';
import { engineFailure, type EngineOutcome } from './domain.js';
import { ENGINE_KINDS, type EngineKind, type ProviderView } from './protocol.js';

/** One engine that runs one turn at a time. */
export type EngineAdapter = Engine & { readonly id: 'codex' | 'claude' };

/** Runs up to `capacity` turns at once, each on its own adapter: stopping one turn never touches another. */
export type EnginePool = Engine & { readonly capacity: number; readonly busy: number };

export const DEFAULT_CHAT_CONCURRENCY = 2;
export const MAX_CHAT_CONCURRENCY = 4;

export class ConcurrencyConfigError extends Error {
  constructor() {
    super(`MINO_CHAT_CONCURRENCY doit être un entier entre 1 et ${MAX_CHAT_CONCURRENCY}.`);
  }
}

export function chatConcurrency(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_CHAT_CONCURRENCY;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_CHAT_CONCURRENCY) throw new ConcurrencyConfigError();
  return value;
}

export function codexSlots(options: EngineOptions, capacity: number): EngineAdapter[] {
  return Array.from({ length: capacity }, () => ({ ...createCodexEngine(options), id: 'codex' as const }));
}

export function claudeSlots(options: ClaudeEngineOptions, capacity: number): EngineAdapter[] {
  return Array.from({ length: capacity }, () => ({ ...createClaudeEngine(options), id: 'claude' as const }));
}

export class ChatEngineConfigError extends Error {
  constructor() {
    super('MINO_CHAT_ENGINE doit valoir codex, claude, openai, anthropic, gemini, local, xai ou compatible.');
  }
}

export function chatEngineKind(raw: string | undefined): EngineKind {
  if (raw === undefined || raw === '') return 'codex';
  const kind = ENGINE_KINDS.find(candidate => candidate === raw);
  if (!kind) throw new ChatEngineConfigError();
  return kind;
}

export type ChatEngineOptions = { codex: EngineOptions; claude: ClaudeEngineOptions };

export function chatEngineSlots(kind: EngineAdapter['id'], options: ChatEngineOptions, capacity: number): EngineAdapter[] {
  return kind === 'claude' ? claudeSlots(options.claude, capacity) : codexSlots(options.codex, capacity);
}

export function createEnginePool(slots: readonly EngineAdapter[]): EnginePool {
  const [first] = slots;
  if (!first) throw new Error('Un pool de moteurs a au moins un emplacement.');
  const busy = new Set<EngineAdapter>();

  async function run(input: RunInput): Promise<EngineOutcome> {
    const slot = slots.find(candidate => !busy.has(candidate));
    if (!slot) throw new Error('Tous les emplacements du moteur sont occupés.');
    busy.add(slot);
    try {
      return await slot.run(input);
    } finally {
      busy.delete(slot);
    }
  }

  return {
    capacity: slots.length,
    get busy() {
      return busy.size;
    },
    status: () => slots.map(slot => slot.status()).find(status => status.state === 'ready') ?? first.status(),
    catalog: () => first.catalog(),
    run,
    onUsage(listener) {
      const unsubscribe = slots.map(slot => slot.onUsage(listener));
      return () => unsubscribe.forEach(off => off());
    },
    async close() {
      await Promise.all(slots.map(slot => slot.close()));
    },
  };
}

/** Routes each chat call to the engine frozen in its claim. A missing engine refuses the call; no other engine runs it. */
export type EngineRouter = EnginePool & {
  readonly defaultKind: EngineKind;
  /** The engines configured now. A provider added or removed from the PC changes it at once. */
  readonly kinds: readonly EngineKind[];
  /** The engine a character runs on: its pin, or the server default for null. Undefined when that engine is not configured here. */
  engineFor(kind: EngineKind | null): Engine | undefined;
  providers(): ProviderView[];
  /**
   * Adds or replaces the engine of `kind`. Usage listeners follow the new engine. The replaced one stops taking calls
   * now and closes once its running calls end: a turn that already left is never cut, and no other engine is touched.
   */
  setEngine(kind: EngineKind, next: Engine): Promise<void>;
  /** Removes the engine of `kind`, closed like a replaced one. The next call pinned on it is refused. The default engine stays. */
  removeEngine(kind: EngineKind): Promise<void>;
};

export function createEngineRouter(options: { defaultKind: EngineKind; engines: Partial<Record<EngineKind, Engine>>; capacity: number }): EngineRouter {
  const { defaultKind, capacity } = options;
  const engines: Partial<Record<EngineKind, Engine>> = { ...options.engines };
  const defaultEngine = engines[defaultKind];
  if (!defaultEngine) throw new Error('Le moteur par défaut doit être configuré.');
  const distinct = () => [...new Set(ENGINE_KINDS.map(kind => engines[kind]).filter(engine => engine !== undefined))];
  /** Each usage listener, with its subscription on each engine it follows. */
  const listeners = new Set<{ listener: Parameters<Engine['onUsage']>[0]; subscriptions: Map<Engine, () => void> }>();
  /** Calls running on each engine, so a retired engine closes after its last one. */
  const running = new Map<Engine, number>();
  /** Engines no kind uses any more, waiting for their running calls to end. */
  const retired = new Set<Engine>();
  /** Each engine closes once, whether its retirement or the router's own close gets there first. */
  const closing = new WeakMap<Engine, Promise<void>>();
  let busy = 0;

  function closeOnce(engine: Engine): Promise<void> {
    let done = closing.get(engine);
    if (!done) {
      done = engine.close().catch(() => undefined);
      closing.set(engine, done);
    }
    return done;
  }

  function follow(engine: Engine): void {
    for (const { listener, subscriptions } of listeners) {
      if (!subscriptions.has(engine)) subscriptions.set(engine, engine.onUsage(listener));
    }
  }

  function closeRetired(engine: Engine): Promise<void> {
    retired.delete(engine);
    for (const { subscriptions } of listeners) {
      subscriptions.get(engine)?.();
      subscriptions.delete(engine);
    }
    return closeOnce(engine);
  }

  /** Closes an engine no kind uses any more, at once when idle or after its last running call. That call's usage still reaches the listeners. */
  function retire(engine: Engine): Promise<void> {
    if (distinct().includes(engine)) return Promise.resolve();
    if (running.get(engine)) {
      retired.add(engine);
      return Promise.resolve();
    }
    return closeRetired(engine);
  }

  async function run(input: RunInput): Promise<EngineOutcome> {
    const kind = input.engine ?? defaultKind;
    const engine = engines[kind];
    if (!engine) {
      return engineFailure('provider_unavailable', `Le moteur « ${kind} » n’est pas configuré sur ce serveur. Mino n’a rien envoyé et n’a essayé aucun autre fournisseur.`);
    }
    busy += 1;
    running.set(engine, (running.get(engine) ?? 0) + 1);
    try {
      return await engine.run(input);
    } finally {
      busy -= 1;
      const left = (running.get(engine) ?? 1) - 1;
      if (left > 0) running.set(engine, left);
      else {
        running.delete(engine);
        if (retired.has(engine)) void closeRetired(engine);
      }
    }
  }

  return {
    capacity,
    get busy() {
      return busy;
    },
    defaultKind,
    get kinds() {
      return ENGINE_KINDS.filter(kind => engines[kind]);
    },
    engineFor: kind => engines[kind ?? defaultKind],
    providers: () => ENGINE_KINDS.map(kind => {
      const status = engines[kind]?.status();
      return {
        engine: kind, configured: status !== undefined, isDefault: kind === defaultKind, state: status?.state ?? null,
        models: status?.state === 'ready' ? status.models.map(model => model.id) : [],
      };
    }),
    status: () => defaultEngine.status(),
    catalog: () => defaultEngine.catalog(),
    run,
    onUsage(listener) {
      const entry = { listener, subscriptions: new Map<Engine, () => void>() };
      listeners.add(entry);
      for (const engine of [...distinct(), ...retired]) entry.subscriptions.set(engine, engine.onUsage(listener));
      return () => {
        entry.subscriptions.forEach(off => off());
        listeners.delete(entry);
      };
    },
    async setEngine(kind, next) {
      if (kind === defaultKind && next !== defaultEngine) throw new Error('Le moteur par défaut ne se remplace pas pendant que le serveur tourne.');
      const previous = engines[kind];
      if (previous === next) return;
      engines[kind] = next;
      follow(next);
      if (previous) await retire(previous);
    },
    async removeEngine(kind) {
      if (kind === defaultKind) throw new Error('Le moteur par défaut ne se retire pas pendant que le serveur tourne.');
      const previous = engines[kind];
      if (!previous) return;
      delete engines[kind];
      await retire(previous);
    },
    async close() {
      await Promise.all([...distinct(), ...retired].map(closeOnce));
    },
  };
}

export const isRouter = (engine: Engine): engine is EngineRouter => 'engineFor' in engine;

/** The engine whose catalog a character's choice must match: its pin, or the server default for null. */
export function choiceEngine(engine: Engine, kind: EngineKind | null): Engine | undefined {
  return isRouter(engine) ? engine.engineFor(kind) : engine;
}
