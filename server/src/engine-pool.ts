import { createCodexEngine, type Engine, type EngineOptions, type RunInput } from './engine.js';
import type { EngineOutcome } from './domain.js';

/** One engine that runs one turn at a time. A later adapter (Claude CLI) fills the same slot shape. */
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
