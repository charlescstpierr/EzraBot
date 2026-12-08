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
    super('MINO_CHAT_ENGINE doit valoir codex, claude, openai, anthropic, gemini ou local.');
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
  readonly kinds: readonly EngineKind[];
  /** The engine a character runs on: its pin, or the server default for null. Undefined when that engine is not configured here. */
  engineFor(kind: EngineKind | null): Engine | undefined;
  providers(): ProviderView[];
};

export function createEngineRouter(options: { defaultKind: EngineKind; engines: Partial<Record<EngineKind, Engine>>; capacity: number }): EngineRouter {
  const { defaultKind, engines, capacity } = options;
  const defaultEngine = engines[defaultKind];
  if (!defaultEngine) throw new Error('Le moteur par défaut doit être configuré.');
  const kinds = ENGINE_KINDS.filter(kind => engines[kind]);
  const distinct = [...new Set(kinds.map(kind => engines[kind]).filter(engine => engine !== undefined))];
  let busy = 0;

  async function run(input: RunInput): Promise<EngineOutcome> {
    const kind = input.engine ?? defaultKind;
    const engine = engines[kind];
    if (!engine) {
      return engineFailure('provider_unavailable', `Le moteur « ${kind} » n’est pas configuré sur ce serveur. Mino n’a rien envoyé et n’a essayé aucun autre fournisseur.`);
    }
    busy += 1;
    try {
      return await engine.run(input);
    } finally {
      busy -= 1;
    }
  }

  return {
    capacity,
    get busy() {
      return busy;
    },
    defaultKind,
    kinds,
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
      const unsubscribe = distinct.map(engine => engine.onUsage(listener));
      return () => unsubscribe.forEach(off => off());
    },
    async close() {
      await Promise.all(distinct.map(engine => engine.close()));
    },
  };
}

export const isRouter = (engine: Engine): engine is EngineRouter => 'engineFor' in engine;

/** The engine whose catalog a character's choice must match: its pin, or the server default for null. */
export function choiceEngine(engine: Engine, kind: EngineKind | null): Engine | undefined {
  return isRouter(engine) ? engine.engineFor(kind) : engine;
}
