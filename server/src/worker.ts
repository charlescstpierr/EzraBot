import { engineFailure } from './domain.js';
import type { AgentText, Engine, TurnTools } from './engine.js';
import type { EnginePool } from './engine-pool.js';
import type { LiveHub, ReplySource } from './live.js';
import { LANES, type Lane } from './protocol.js';
import type { MemoryDesk } from './memory-desk.js';
import type { Claim, Store } from './store.js';

export type Worker = {
  /** Works whose engine run has not returned yet, in either lane, cancelled or not. */
  readonly activeWorkIds: readonly string[];
  kick(): void;
  /** Stops any running call the store no longer marks running, or that no longer holds its memory sources or event subscription, then looks for new work. */
  sync(): void;
  cancel(workId: string): void;
  idle(): Promise<void>;
  close(): Promise<void>;
};

export type WorkerEvent =
  | { event: 'job.claimed'; lane: Lane; workId: string; attempt: number }
  | { event: 'job.finished'; lane: Lane; workId: string; attempt: number; outcome: string; recorded: boolean }
  | { event: 'worker.error' };

const RECALL_PLANS = 3;

const STOP_REFUSAL = { ok: false as const, reason: 'Mino s’arrête. L’appel n’est pas parti.' };

/** Received text is written at most this often per call, plus a last write when the call ends. */
export const PROGRESS_INTERVAL_MS = 400;

type Active = { workId: string; attemptId: string; n: number; controller: AbortController };

type LaneRunner = {
  readonly active: readonly Active[];
  kick(): void;
  idle(): Promise<void>;
  close(): Promise<void>;
};

const replySource = ({ attemptId, workId, n, botId, threadBotId }: Claim): ReplySource => ({ attemptId, workId, n, botId, threadBotId });

const capacityOf = (engine: Engine | EnginePool): number => ('capacity' in engine ? engine.capacity : 1);

export function createWorker(options: {
  store: Store;
  engines: { chat: Engine | EnginePool; doc: Engine | EnginePool };
  /** Service tools for a chat turn. The document lane never asks. */
  tools?: { forClaim(claim: Claim): TurnTools | undefined };
  /**
   * Honcho recall for a chat turn. Without it a character with a Honcho project answers without memory.
   * A function is read at each claim, so Honcho saved or removed from the PC applies to the next turn.
   */
  memory?: Pick<MemoryDesk, 'recall'> | (() => Pick<MemoryDesk, 'recall'> | null);
  /** Receives the chat reply text while it is written. Nothing of it is stored. */
  live?: Pick<LiveHub, 'publishReply' | 'endReply' | 'retire'>;
  log?: (entry: WorkerEvent) => void;
  onFatal?: () => void;
  progressIntervalMs?: number;
}): Worker {
  const { store, live } = options;
  const log = options.log ?? (() => {});
  const interval = options.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
  /**
   * `stopping`: no new claim, no departure, and no outcome written, so a restart finds the call as it was.
   * `broken`: a store write failed. Only then are the writes of running calls dropped; while stopping they still land,
   * so a request a provider already accepted keeps its usage row.
   */
  let stopping = false;
  let broken = false;
  const fatal = () => {
    if (broken) return;
    broken = true;
    stopping = true;
    log({ event: 'worker.error' });
    options.onFatal?.();
  };
  const guarded = (write: () => void) => {
    if (broken) return;
    try {
      write();
    } catch {
      fatal();
    }
  };

  function lane(name: Lane, engine: Engine | EnginePool): LaneRunner {
    const capacity = capacityOf(engine);
    const active = new Map<string, Active>();
    const running = new Set<Promise<void>>();
    /** The last run started for each work. A new attempt of a work waits until the engine has settled the previous one. */
    const settling = new Map<string, Promise<void>>();
    let filling: Promise<void> | null = null;
    let again = false;
    const unsubscribe = engine.onUsage(observation => guarded(() => store.observeUsage(observation)));

    /** Chat text goes to the live stream only. Document text is stored, at most once per interval, plus once when the call ends. */
    function textSink(claim: Claim, signal: AbortSignal): { onText?: (text: AgentText) => void; flush(): void } {
      if (name === 'chat') {
        if (!live) return { flush() {} };
        const source = replySource(claim);
        const superseded = () => [...active.values()].some(call => call.workId === claim.workId && call.n > claim.n);
        return {
          onText: text => {
            if (!signal.aborted && !superseded()) live.publishReply(source, text.text);
          },
          flush() {},
        };
      }
      let pending: AgentText | null = null;
      let timer: NodeJS.Timeout | null = null;
      const flush = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        const text = pending;
        pending = null;
        if (text) guarded(() => store.recordProgress(claim, text));
      };
      return {
        onText: text => {
          pending = text;
          if (text.final) flush();
          else timer ??= setTimeout(flush, interval);
        },
        flush,
      };
    }

    async function runClaim(claim: Claim, controller: AbortController): Promise<void> {
      log({ event: 'job.claimed', lane: name, workId: claim.workId, attempt: claim.n });
      const { onText, flush } = textSink(claim, controller.signal);
      const offered = name === 'chat' ? options.tools?.forClaim(claim) : undefined;
      let departed = false;
      const ran = await engine.run({
        ...(offered ? { tools: offered } : {}),
        turn: claim.turn,
        choice: claim.choice,
        engine: claim.engine,
        onBilled: request => guarded(() => store.recordBilled(claim, request)),
        signal: controller.signal,
        onStage: stage => guarded(() => store.setStage(claim, stage)),
        onThread: threadId => guarded(() => store.bindThread(claim, threadId)),
        onTurn: turnId => guarded(() => store.bindTurn(claim, turnId)),
        depart: () => {
          const departure = stopping ? STOP_REFUSAL : store.depart(claim);
          departed = departure.ok;
          return departure;
        },
        continueTurn: round => (stopping ? STOP_REFUSAL : store.departContinuation(claim, round)),
        ...(onText ? { onText } : {}),
      }).catch(() => engineFailure('engine_exited'));
      const outcome = ran.kind === 'succeeded' && !departed ? engineFailure('admission_refused', 'Le moteur a répondu sans prendre son permis de départ. Mino n’a rien enregistré.') : ran;
      flush();
      active.delete(claim.attemptId);
      if (!stopping) offered?.ended?.();
      const recorded = stopping ? null : store.finishJob(claim, outcome);
      live?.endReply(replySource(claim));
      if (recorded) log({ event: 'job.finished', lane: name, workId: claim.workId, attempt: claim.n, outcome: outcome.kind, recorded: recorded.kind === 'recorded' });
    }

    async function claimNext(): Promise<Claim | null> {
      const memory = name !== 'chat' ? undefined : typeof options.memory === 'function' ? options.memory() : options.memory;
      if (!memory) return store.claimNext(name);
      for (let plans = 0; plans < RECALL_PLANS; plans += 1) {
        const plan = store.planRecall();
        const recall = plan.kind === 'search' ? await memory.recall(plan) : plan;
        if (stopping) return null;
        const claim = store.claimNext(name, recall);
        if (claim !== 'replan') return claim;
      }
      const claim = store.claimNext(name, { kind: 'forced' });
      return claim === 'replan' ? null : claim;
    }

    /** Counts against capacity at once, but reaches the engine only after the previous run of the same work has settled. */
    function start(claim: Claim): void {
      const controller = new AbortController();
      live?.retire(claim.workId, claim.n - 1);
      active.set(claim.attemptId, { workId: claim.workId, attemptId: claim.attemptId, n: claim.n, controller });
      const previous = settling.get(claim.workId) ?? Promise.resolve();
      const run: Promise<void> = previous.then(() => runClaim(claim, controller)).catch(fatal).finally(() => {
        running.delete(run);
        if (settling.get(claim.workId) === run) settling.delete(claim.workId);
        kick();
      });
      running.add(run);
      settling.set(claim.workId, run);
    }

    async function fill(): Promise<void> {
      do {
        again = false;
        while (!stopping && active.size < capacity) {
          const claim = await claimNext();
          if (!claim || stopping) break;
          start(claim);
        }
      } while (again && !stopping);
    }

    function kick(): void {
      if (stopping) return;
      if (filling) {
        again = true;
        return;
      }
      filling = fill().catch(fatal).finally(() => {
        filling = null;
        if (again) kick();
      });
    }

    async function settled(): Promise<void> {
      while (filling || running.size) await Promise.all([filling, ...running]);
    }

    return {
      get active() {
        return [...active.values()];
      },
      kick,
      idle: settled,
      async close() {
        for (const call of active.values()) call.controller.abort();
        await settled();
        unsubscribe();
      },
    };
  }

  const runners = LANES.map(name => lane(name, options.engines[name]));
  const kickAll = () => {
    for (const runner of runners) runner.kick();
  };

  const calls = () => runners.flatMap(runner => runner.active);
  /** The live stream drops the call's text at once, before the engine has finished stopping it. */
  const stop = (call: Active) => {
    live?.retire(call.workId, call.n);
    call.controller.abort();
  };

  return {
    get activeWorkIds() {
      return calls().map(call => call.workId);
    },
    kick: kickAll,
    sync() {
      for (const call of calls()) {
        if (!store.attemptRunning(call.attemptId) || !store.holds(call.attemptId)) stop(call);
      }
      kickAll();
    },
    cancel(workId) {
      for (const call of calls()) if (call.workId === workId) stop(call);
    },
    async idle() {
      for (let settled = false; !settled;) {
        await Promise.all(runners.map(runner => runner.idle()));
        settled = runners.every(runner => !runner.active.length);
      }
    },
    async close() {
      stopping = true;
      await Promise.all(runners.map(runner => runner.close()));
    },
  };
}
