import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_LIMITS, type AttemptState, type CheckView, type ObservedView } from './agent-protocol.js';
import { clip, type AgentEngine, type AgentRunOutcome, type ExecInput, type ExecOutcome } from './agent-engine.js';
import type { TurnTools } from './engine.js';
import type { AttemptClaim, Missions } from './missions.js';
import { observeProject } from './project-guard.js';
import { sandboxFromEnv, type SandboxRuntime } from './sandbox.js';

export type AgentWorker = {
  kick(): void;
  /** Aborts the running turn or check when the registry marks the attempt stopping. */
  sync(): void;
  idle(): Promise<void>;
  close(): Promise<void>;
};

const OBSERVE_TIMEOUT_MS = 15_000;
const NOT_LEFT_ON_CLOSE = 'Mino s’arrête. La tentative n’est pas partie.';
const NOTHING_ATTRIBUTED = null;
type Observation = { observed: ObservedView } & ({ kind: 'complete' | 'cancelled' } | { kind: 'unknown'; message: string });
type CheckEnd = 'done' | 'cancelled' | 'unknown';
type Checked = { check: CheckView | null; end: CheckEnd; mayHaveChangedFolder: boolean; message?: string };

function mayHaveChangedFolder(state: AttemptState, departed: boolean, outcome: AgentRunOutcome): boolean {
  if (outcome.kind === 'stopped') return outcome.turnId !== null;
  return state === 'interrupted' || (departed && (outcome.kind !== 'failed' || outcome.effects));
}

/** One executor at a time, taken from the global queue. The registry owns state; this loop only drives Codex. */
export function createAgentWorker(options: {
  missions: Missions;
  engine: AgentEngine;
  /** Runs the observation and the project check. Undefined reads `MINO_SANDBOX_IMAGE`; null keeps the Codex sandbox. */
  sandbox?: SandboxRuntime | null;
  /** The read tools one model turn of this attempt may call. Absent: the turns have none. */
  tools?: (claim: AttemptClaim) => TurnTools | undefined;
  log?: (entry: Record<string, unknown>) => void;
  onFatal?: () => void;
  now?: () => string;
}): AgentWorker {
  const { missions, engine } = options;
  const sandbox = options.sandbox === undefined ? sandboxFromEnv(process.env) : options.sandbox;
  const log = options.log ?? (() => {});
  const now = options.now ?? (() => new Date().toISOString());
  let closed = false;
  let registryWriteFailed = false;
  /** Requests cancellation of observations outside an attempt when Mino closes. */
  const closing = new AbortController();
  let draining: Promise<void> | null = null;
  let again = false;
  let active: { claim: AttemptClaim; controller: AbortController } | null = null;
  let runner: Promise<'podman' | 'codex-fallback'> | null = null;
  const linkedWorktrees = new Set<string>();
  const deferredObservations = new Set<string>();
  /** Removes the containers a crashed run of this installation left, before any command can start one. */
  const swept = sandbox?.sweep().catch(() => 'unknown' as const).then(sweep => log({ event: 'agents.sandbox_swept', sweep }));

  /** Chosen once, at the first command, and logged: a missing Podman never hides behind a silent fallback. */
  async function pickRunner(): Promise<'podman' | 'codex-fallback'> {
    await swept;
    if (!sandbox) {
      log({ event: 'agents.exec_runner', runner: 'codex-fallback', reason: 'MINO_SANDBOX_IMAGE n’est pas défini.' });
      return 'codex-fallback';
    }
    const status = await sandbox.status();
    if (status.state !== 'ready') {
      log({ event: 'agents.exec_runner', runner: 'codex-fallback', reason: status.reason });
      return 'codex-fallback';
    }
    log({ event: 'agents.exec_runner', runner: 'podman', image: status.image });
    return 'podman';
  }

  /** A linked worktree keeps its git metadata outside the folder Podman mounts, so git runs in Codex there; the parent repository is never mounted. */
  async function gitExec(input: ExecInput): Promise<ExecOutcome> {
    const chosen = await (runner ??= pickRunner());
    if (input.signal.aborted) return { kind: 'cancelled' };
    if (chosen !== 'podman' || !sandbox) return engine.exec(input);
    if (!isLinkedWorktree(input.cwd)) return sandbox.exec(input);
    if (!linkedWorktrees.has(input.cwd)) {
      linkedWorktrees.add(input.cwd);
      log({ event: 'agents.exec_runner', runner: 'codex-fallback', reason: 'linked-git-worktree', cwd: input.cwd });
    }
    return engine.exec(input);
  }

  const withTools = (claim: AttemptClaim): { tools?: TurnTools } => {
    const tools = options.tools?.(claim);
    return tools ? { tools } : {};
  };

  const guarded = (write: () => void) => {
    if (registryWriteFailed) return;
    try { write(); } catch (error) {
      log({ event: 'agents.error', message: error instanceof Error ? error.message : 'unknown' });
      registryWriteFailed = true;
      closed = true;
      options.onFatal?.();
    }
  };

  /** Git runs read-only; a later successful listing cannot confirm an earlier command's unknown stop. */
  async function observe(path: string, baseline: string[] | null, signal: AbortSignal): Promise<Observation> {
    const outcomes: ExecOutcome[] = [];
    const observed = await observeProject(path, baseline, now, async (argv, env) => {
      const result = await gitExec({ cwd: path, argv, env, sandbox: 'read-only', signal, timeoutMs: OBSERVE_TIMEOUT_MS });
      outcomes.push(result);
      return result;
    });
    const unknown = outcomes.find(result => result.kind === 'unknown');
    if (unknown) return { kind: 'unknown', observed, message: unknown.message };
    return { kind: signal.aborted && outcomes.some(result => result.kind !== 'exited') ? 'cancelled' : 'complete', observed };
  }

  async function projectCheck(claim: AttemptClaim, signal: AbortSignal): Promise<Checked> {
    const command = claim.checkCommand;
    if (!command) return { check: null, end: 'done', mayHaveChangedFolder: false };
    const notStarted: Checked = { check: null, end: 'cancelled', mayHaveChangedFolder: false };
    if (signal.aborted) return notStarted;
    const chosen = await (runner ??= pickRunner());
    if (signal.aborted) return notStarted;
    const executor = chosen === 'podman' && sandbox ? sandbox : engine;
    missions.setLive(claim.attemptId, `Contrôle de Mino : ${clip(command.join(' '), 160)}`, '');
    guarded(() => missions.departCheck(claim));
    if (registryWriteFailed) return notStarted;
    const result = await executor.exec({ cwd: claim.cwd, argv: command, sandbox: 'workspace-write', signal, timeoutMs: AGENT_LIMITS.checkTimeoutMs });
    const at = now();
    if (result.kind === 'exited') {
      const output = clip(`${result.stdout}${result.stderr ? `\n${result.stderr}` : ''}`, AGENT_LIMITS.eventOutputChars);
      return { check: { command, exitCode: result.exitCode, output, at, error: null }, end: 'done', mayHaveChangedFolder: true };
    }
    if (result.kind === 'cancelled') {
      if (result.beforeStart) return notStarted;
      const check = { command, exitCode: null, output: '', at, error: 'Contrôle arrêté avant sa fin.' };
      return { check, end: 'cancelled', mayHaveChangedFolder: true };
    }
    const check = { command, exitCode: null, output: '', at, error: result.message };
    if (result.kind === 'refused') return { check, end: 'done', mayHaveChangedFolder: false };
    return {
      check, end: 'unknown', mayHaveChangedFolder: true,
      message: `Le contrôle « ${command.join(' ')} » n’a pas confirmé sa fin. ${result.message}`,
    };
  }

  async function observeAfterEnd(attemptId: string, path: string, baseline: string[] | null, signal = closing.signal): Promise<void> {
    const result = await observe(path, baseline, signal);
    if (result.kind === 'complete') guarded(() => missions.setObserved(attemptId, result.observed));
    else deferredObservations.add(attemptId);
  }

  function closeBeforeCheck(claim: AttemptClaim): void {
    if (claim.kind === 'final') guarded(() => missions.verified(claim, { check: null, observed: null, end: 'cancelled' }));
  }

  /** The project check, then the observation after it: the attempt stays active and stoppable until both are over. */
  async function verify(claim: AttemptClaim, signal: AbortSignal): Promise<void> {
    if (closed) return closeBeforeCheck(claim);
    const checked = await projectCheck(claim, signal);
    const { check } = checked;
    guarded(() => missions.recordCheck(claim, check, checked.mayHaveChangedFolder));
    let { end, message } = checked;
    if (closed) {
      if (end !== 'done') guarded(() => missions.verified(claim, { check, observed: null, end, ...(message ? { message } : {}) }));
      return;
    }
    missions.setLive(claim.attemptId, 'Mino constate le dossier', '');
    const baseline = claim.kind === 'final' && !checked.mayHaveChangedFolder ? NOTHING_ATTRIBUTED : missions.baseline(claim.attemptId);
    const observation = await observe(claim.cwd, baseline, signal);
    if (closed && end === 'done' && observation.kind !== 'unknown') {
      if (observation.kind === 'complete') guarded(() => missions.setObserved(claim.attemptId, observation.observed));
      return;
    }
    if (observation.kind === 'unknown') {
      end = 'unknown';
      message = [message, `Le constat du dossier n’a pas confirmé sa fin. ${observation.message}`].filter(Boolean).join(' ');
    } else if (observation.kind === 'cancelled' && end === 'done') end = 'cancelled';
    guarded(() => missions.verified(claim, { check, observed: completedObservation(observation), end, ...(message ? { message } : {}) }));
    if (observation.kind !== 'complete' && !closed) await observeAfterEnd(claim.attemptId, claim.cwd, baseline);
  }

  async function withQuotedObservations(claim: AttemptClaim, signal: AbortSignal): Promise<AttemptClaim> {
    const quoted = missions.unobservedQuotes(claim.attemptId);
    for (const attemptId of quoted) {
      if (signal.aborted || closed) break;
      await observeAfterEnd(attemptId, claim.cwd, NOTHING_ATTRIBUTED, signal);
    }
    if (quoted.length && !signal.aborted && !closed) guarded(() => { claim = missions.requote(claim); });
    return claim;
  }

  function stoppedDuringPreparation(claim: AttemptClaim): boolean {
    if (registryWriteFailed) return true;
    if (!closed && !missions.stopRequested(claim.attemptId)) return false;
    guarded(() => missions.finish(claim, closed && claim.kind !== 'final'
      ? { kind: 'failed', code: 'admission_refused', message: NOT_LEFT_ON_CLOSE, effects: false }
      : { kind: 'stopped', threadId: null, turnId: null }));
    return true;
  }

  function failureBeforeDeparture(claim: AttemptClaim, before: Observation): Parameters<Missions['finish']>[1] | null {
    if (before.kind === 'unknown') {
      return { kind: 'failed', code: 'tools_alive', message: `Le constat initial n’a pas confirmé sa fin. ${before.message}`, effects: false };
    }
    if (claim.kind === 'final') return null;
    if (closed) return { kind: 'failed', code: 'admission_refused', message: NOT_LEFT_ON_CLOSE, effects: false };
    return missions.stopRequested(claim.attemptId) ? { kind: 'stopped', threadId: null, turnId: null } : null;
  }

  async function finishClaim(claim: AttemptClaim, controller: AbortController, ran: AgentRunOutcome, departed: boolean): Promise<void> {
    const outcome: AgentRunOutcome = ran.kind === 'completed' && claim.kind !== 'final' && !departed
      ? { kind: 'failed', code: 'admission_refused', message: 'L’exécutant a répondu sans prendre son permis de départ.', effects: true } : ran;
    const unconfirmed = outcome.kind === 'interrupted' || (outcome.kind === 'failed' && departed);
    if (closed && unconfirmed) return;
    let state: ReturnType<Missions['finish']> = null;
    guarded(() => { state = missions.finish(claim, outcome); });
    log({ event: 'agents.finished', missionId: claim.missionId, attempt: claim.n, outcome: outcome.kind, recorded: state !== null });
    if (state === 'verifying') {
      if (missions.stopRequested(claim.attemptId)) controller.abort();
      await verify(claim, controller.signal);
    } else if (state !== null && !closed) {
      const baseline = mayHaveChangedFolder(state, departed, outcome) ? missions.baseline(claim.attemptId) : NOTHING_ATTRIBUTED;
      await observeAfterEnd(claim.attemptId, claim.cwd, baseline);
    }
  }

  async function runClaim(claim: AttemptClaim): Promise<void> {
    const controller = new AbortController();
    active = { claim, controller };
    try {
      log({ event: 'agents.claimed', missionId: claim.missionId, attempt: claim.n, kind: claim.kind });
      claim = await withQuotedObservations(claim, controller.signal);
      if (stoppedDuringPreparation(claim)) return;
      const before = await observe(claim.cwd, null, controller.signal);
      if (before.kind === 'cancelled' && stoppedDuringPreparation(claim)) return;
      guarded(() => missions.setBaseline(claim, before.observed));
      if (missions.stopRequested(claim.attemptId)) controller.abort();
      let departed = false;
      const ran: Parameters<Missions['finish']>[1] = failureBeforeDeparture(claim, before) ?? (claim.kind === 'final' ? finalCheck(controller.signal)
        : await engine.run({
          cwd: claim.cwd,
          sandbox: claim.sandbox,
          threadId: claim.threadId,
          model: claim.model,
          effort: claim.effort,
          developerInstructions: claim.developerInstructions,
          input: claim.input,
          outputSchema: claim.outputSchema,
          ...withTools(claim),
          signal: controller.signal,
          depart: () => {
            const departure = closed ? { ok: false as const, reason: NOT_LEFT_ON_CLOSE } : missions.depart(claim);
            departed = departure.ok;
            return departure;
          },
          onThread: (threadId, model, effort) => guarded(() => missions.bindThread(claim, threadId, model, effort)),
          onTurn: turnId => guarded(() => missions.bindTurn(claim, turnId)),
          onEvent: event => guarded(() => missions.recordEvent(claim, event)),
          onActivity: (activity, text) => missions.setLive(claim.attemptId, activity, text),
          onUsage: usage => guarded(() => missions.recordUsage(claim, usage)),
        }).catch((): Parameters<Missions['finish']>[1] => ({ kind: 'interrupted', message: 'L’exécutant a rencontré une erreur interne. Le résultat est inconnu.' })));
      await finishClaim(claim, controller, ran, departed);
    } finally {
      active = null;
    }
  }

  async function drain(): Promise<void> {
    const due = missions.unobserved().filter(id => !deferredObservations.has(id));
    for (const attemptId of due) {
      if (closed) return;
      const path = missions.attemptPath(attemptId);
      if (path) await observeAfterEnd(attemptId, path, NOTHING_ATTRIBUTED);
    }
    do {
      again = false;
      for (let claim = closed ? null : missions.claimNext(); claim; claim = closed ? null : missions.claimNext()) await runClaim(claim);
    } while (again && !closed);
  }

  function kick(): void {
    if (closed) return;
    if (draining) { again = true; return; }
    draining = drain().catch(error => {
      log({ event: 'agents.error', message: error instanceof Error ? error.message : 'unknown' });
    }).finally(() => {
      draining = null;
      if (again) kick();
    });
  }

  return {
    kick,
    sync() {
      if (active && missions.stopRequested(active.claim.attemptId)) active.controller.abort();
      kick();
    },
    async idle() {
      while (draining) await draining;
    },
    async close() {
      closed = true;
      closing.abort();
      active?.controller.abort();
      await draining;
      if (!sandbox) return;
      await swept;
      log({ event: 'agents.sandbox_closed', sweep: await sandbox.sweep() });
    },
  };
}

function completedObservation(observation: Observation): ObservedView | null {
  return observation.kind === 'complete' ? observation.observed : null;
}

function finalCheck(signal: AbortSignal): Parameters<Missions['finish']>[1] {
  return signal.aborted ? { kind: 'stopped', threadId: null, turnId: null } : { kind: 'completed', finalText: null, threadId: '', turnId: '' };
}

function isLinkedWorktree(path: string): boolean {
  try { return lstatSync(join(path, '.git')).isFile(); } catch { return false; }
}
