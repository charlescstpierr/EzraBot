import { randomUUID } from 'node:crypto';
import { BROWSER_ACT, BROWSER_READ, MCP_READ } from './admission.js';
import type { SourceKind } from './admission-protocol.js';
import { AUDIT_PAGE, RuleCreateSchema, RuleRevokeSchema, WhatIfSchema, classifyToolAction, type PolicyReply } from './approval-policy.js';
import type { BuiltinRead, BuiltinRun, Prepared } from './builtin-reads.js';
import type { AgentScope, SessionResult } from './browser-session.js';
import type { Inspection, SessionPrepared, SessionTool } from './browser-session-tools.js';
import type { DesktopStops } from './desktop-stop.js';
import type { DesktopTools } from './desktop-tools.js';
import type { GestureBinding, SessionRun } from './gesture-outcome.js';
import type { GestureLock } from './gesture-receipts.js';
import { ProviderError, type Provider, type ProviderErrorCategory } from './tool-provider.js';
import type { ToolCall, ToolReply, TurnTools } from './engine.js';
import { externalData, type McpHub, type McpTool } from './mcp-client.js';
import type { AttemptClaim } from './missions.js';
import type { Claim, Store } from './store.js';
import { assessTool, summarize, type AccountReading, type LiveFacts, type Pin, type RuleFailure, type RuleOutcome, type SendResult, type WhatIfOutcome } from './tool-ledger.js';
import {
  AvailableQuerySchema,
  ConnectionLinkSchema,
  LinkRequestSchema,
  MAX_READ_TOOL_CALLS_PER_TURN,
  ProviderKeySchema,
  ToolCommandSchema,
  isMetaTool,
  type AvailableTool,
  type ProviderKeySource,
  type ServiceOption,
  type ToolCommand,
  type ToolOutcome,
  type ToolRefusalCode,
  type ToolsReply,
  type ToolsView,
} from './tools-protocol.js';

export type DeskRequest = { method: 'GET' | 'POST'; route: string; query: URLSearchParams; body: unknown };

export type DeskFailure = { ok: false; code: ToolRefusalCode; message: string };
export type DeskResponse =
  | { status: number; body: ({ ok: true } & ToolsReply) | PolicyReply | DeskFailure }
  | { status: number; outcome: ToolOutcome }
  | { status: number; page: string };

export type ActionDesk = {
  view(): ToolsView;
  /** True while a Composio key is active, from the environment or from the key file. */
  hasProvider(): boolean;
  /** Names of the read tools a chat turn may be told of now. A turn is offered only those its claim names. */
  readTools(): string[];
  forClaim(claim: Claim): TurnTools | undefined;
  /** The built-in reads of a mission turn, under the same gate as a chat turn. Undefined when none is configured. */
  forMission(claim: Pick<AttemptClaim, 'missionId' | 'queuedBy'>): TurnTools | undefined;
  /** Offers or replaces a built-in read while the server runs. A name the approval policy does not class as a read is ignored. */
  setBuiltinRead(read: BuiltinRead): void;
  removeBuiltinRead(name: 'web_search' | 'browser_read'): void;
  /** Replaces the « Navigateur des Bots » tools, or removes them with null. */
  setSessionTools(tools: readonly SessionTool[] | null): void;
  /** Null when the route does not exist. */
  route(request: DeskRequest): Promise<DeskResponse | null>;
  kick(): void;
  idle(): Promise<void>;
  close(): Promise<void>;
};

/** `approval-needed` tells the desktop app, over stdout, that a proposal now waits for a person on the PC; `code` names the tool. Logs carry categories only. */
export type DeskEvent = { event: 'tools' | 'approval-needed'; action: string; ok: boolean; code?: string };

/** Saves, removes and opens the key typed on the PC. The desk holds no key itself: only the provider built from it. */
export type ProviderKeyManager = {
  /** True only when an encrypted OS keyring persists the key across restarts. */
  readonly persistent?: boolean;
  createProvider(apiKey: string): Provider;
  save(apiKey: string): Promise<Exclude<ProviderKeySource, 'env'>> | Exclude<ProviderKeySource, 'env'>;
  remove(): Promise<void> | void;
  /** Called after each change, once the desk uses the new state. */
  onChange?(configured: boolean): void;
};

const PROVIDER_MESSAGES: Record<ProviderErrorCategory, string> = {
  unauthorized: 'Le fournisseur refuse la clé de ce serveur. Vérifiez la clé Composio du serveur.',
  not_found: 'Le fournisseur ne connaît pas cet élément pour cet espace.',
  rate_limited: 'Le fournisseur limite les appels pour le moment. Réessayez plus tard.',
  timeout: 'Le fournisseur n’a pas répondu à temps.',
  unavailable: 'Le fournisseur est indisponible pour le moment.',
};
const MISSING_KEY = 'Aucune clé Composio n’est configurée sur ce serveur. Les services connectés sont désactivés.';

const STATUS: Partial<Record<ToolRefusalCode, number>> = { invalid_command: 422, not_found: 404, provider_unavailable: 503 };
const KEY_REFUSED = 'Clé Composio refusée par le fournisseur. Vérifiez la clé puis réessayez ; rien n’a été enregistré.';
const KEY_INVALID = 'Cette clé Composio n’a pas un format valide : de 8 à 256 caractères, sans espace. Rien n’a été enregistré.';
const KEY_FROM_ENV = 'La clé Composio est fournie par l’environnement du serveur et ne se modifie pas ici.';
const KEY_NOT_CONFIGURABLE = 'La configuration de la clé depuis l’interface n’est pas activée sur ce serveur.';
const KEY_BUSY = 'Une autre modification de la clé Composio est en cours. Attendez sa fin.';
const KEY_NOT_SAVED = 'La clé n’a pas pu être enregistrée dans le trousseau sécurisé. Rien n’a changé.';
const KEY_NOT_REMOVED = 'La clé n’a pas pu être retirée du trousseau sécurisé. Rien n’a changé.';

export const CALLBACK_PAGE = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Retour à EzraBot</title></head>
<body><p>Vous pouvez fermer cet onglet et revenir à EzraBot. Utilisez « Vérifier la connexion » pour connaître son état.</p></body></html>`;

/** What an inline service read gives back to the model: the bounded, redacted result, framed as external data. */
function inlineReply(pin: Pin, result: SendResult): ToolReply {
  switch (result.kind) {
    case 'completed':
    case 'failed':
    case 'blocked':
      return { success: result.kind === 'completed', text: externalData(`composio:${pin.toolkit}/${pin.toolSlug}`, summarize(result.data, result.error)) };
    case 'not_sent':
      return { success: false, text: 'Lecture non envoyée : le fournisseur ne propose plus cet outil tel qu’il a été autorisé. Rien n’est parti.' };
    case 'input_required':
      return { success: false, text: 'Lecture bloquée : le fournisseur demande une saisie de la personne. Rien n’a été lu.' };
    case 'unknown':
      return { success: false, text: 'Lecture sans réponse fiable : personne ne sait si elle a abouti. Ne la relance pas toi-même.' };
  }
}

type ReadSource = { kind: SourceKind; id: string };

const failure = (code: ToolRefusalCode, message: string): DeskResponse => ({ status: STATUS[code] ?? 409, body: { ok: false, code, message } });

const RULE_STATUS: Record<RuleFailure['code'], number> = { invalid_command: 400, not_found: 404, invalid_transition: 409, approval_mismatch: 409 };
const ruleReply = (outcome: RuleOutcome): DeskResponse => outcome.ok
  ? { status: 200, body: { ok: true, kind: 'rule', rule: outcome.rule } }
  : { status: RULE_STATUS[outcome.code], body: outcome };

export function createActionDesk(options: {
  store: Store;
  /** Null when the server has no provider key. */
  provider: Provider | null;
  /** Where the initial key comes from. Null without a key. */
  keySource?: ProviderKeySource | null;
  /** Lets the PC page save or remove a key. Absent: the key comes from the environment only. */
  keyManager?: ProviderKeyManager;
  /** Read tools of the MCP servers the operator declared. Absent: no MCP tool is ever offered. */
  mcp?: Pick<McpHub, 'tools' | 'call'> | null;
  /** The tools of a turn of the desktop mode. Absent: such a turn has no tool. */
  desktop?: Pick<DesktopTools, 'forClaim'>;
  /** Web search and isolated browser reads. Only a slug the approval policy classes as a read is ever offered. */
  reads?: readonly BuiltinRead[];
  /** « Navigateur des Bots » tools for a request typed in the PC chat only: never for a phone, a channel, a routine, an event or a mission. */
  sessionTools?: readonly SessionTool[];
  /** Hears that a gesture receipt of `sessionId` was written or ended, so the PC view of that session shows it at once. */
  onReceipt?: (sessionId: string) => void;
  /**
   * The lease of the Chromium driver, renewed by the desktop app (docs/desktop.md#arrêt-et-reprise-de-la-main).
   * Absent outside the desktop app: a gesture then depends on the turn and the PC's approval only.
   */
  stops?: Pick<DesktopStops, 'bind' | 'depart'>;
  port: number;
  wake(): void;
  log?: (entry: DeskEvent) => void;
  closeGraceMs?: number;
}): ActionDesk {
  const { store } = options;
  let provider = options.provider;
  let keySource: ProviderKeySource | null = provider ? options.keySource ?? null : null;
  /** Bumped on every provider swap or removal so in-flight checks and sends for an old key stop before leaving. */
  let providerEpoch = 0;
  let providerAbort = new AbortController();
  let configuringKey = false;
  const isRead = (read: BuiltinRead) => classifyToolAction(read.spec.name.toUpperCase()) === 'read';
  const builtins = new Map((options.reads ?? []).filter(isRead).map(read => [read.spec.name, read]));
  let sessionTools = new Map((options.sessionTools ?? []).map(tool => [tool.spec.name, tool]));
  const ledger = store.tools;
  const log = options.log ?? (() => {});
  let stopping = false;
  let closed = false;
  let draining: Promise<void> | null = null;
  let again = false;
  let judging: Promise<void> | null = null;
  let judgeAgain = false;
  const starting = new Set<string>();
  /** Reads running inside a turn, each until its outcome is recorded: closing waits for them like for a dispatch. */
  const sending = new Set<Promise<unknown>>();

  const view = (): ToolsView => ledger.view(provider
    ? { state: 'ready', ...(keySource ? { source: keySource } : {}) }
    : { state: 'missing_key', ...(options.keyManager ? { configurable: true, ...(options.keyManager.persistent ? { persistent: true } : {}) } : {}) });

  const isStaleProvider = (epoch: number, signal: AbortSignal): boolean => closed || epoch !== providerEpoch || signal.aborted;

  const proposalAllowed = (proposalId: string) => () => !closed && ledger.isProposalGrantActive(proposalId);

  async function dispatch(executionId: string, pin: Pin, port: Provider, epoch: number, signal: AbortSignal): Promise<void> {
    const allowed = proposalAllowed(pin.proposalId);
    let reading: AccountReading;
    try {
      const account = await port.account(pin.accountId, pin.toolkit, signal, allowed);
      reading = account ? { kind: 'found', account } : { kind: 'absent' };
    } catch {
      reading = { kind: 'unreachable' };
    }
    if (closed) return;
    if (isStaleProvider(epoch, signal)) {
      ledger.claimDispatch(executionId, { kind: 'unreachable' });
      log({ event: 'tools', action: 'dispatch', ok: false, code: 'voided' });
      return;
    }
    const permit = ledger.claimDispatch(executionId, reading);
    if (!permit) {
      log({ event: 'tools', action: 'dispatch', ok: false, code: 'voided' });
      return;
    }
    if (isStaleProvider(epoch, signal)) {
      ledger.settle(permit, { kind: 'not_sent', reason: 'session' });
      log({ event: 'tools', action: 'dispatch', ok: false, code: 'not_sent' });
      return;
    }
    const result = await port.send(permit.pin, permit.arguments, { requireReadOnly: permit.readOnly, signal, canSend: allowed })
      .catch((): SendResult => ({ kind: 'unknown', category: 'transport' }));
    if (closed) return;
    ledger.settle(permit, result);
    log({ event: 'tools', action: 'dispatch', ok: result.kind === 'completed', code: result.kind });
    options.wake();
  }

  async function drain(): Promise<void> {
    do {
      again = false;
      for (let next = ledger.nextApproved(); next && !stopping; next = stopping ? null : ledger.nextApproved()) {
        if (provider) await dispatch(next.executionId, next.pin, provider, providerEpoch, providerAbort.signal);
        else ledger.claimDispatch(next.executionId, { kind: 'unreachable' });
      }
    } while (again && !stopping);
  }

  function kick(): void {
    if (stopping) return;
    judge();
    if (draining) {
      again = true;
      return;
    }
    draining = drain().catch(() => log({ event: 'tools', action: 'dispatch', ok: false, code: 'error' })).finally(() => {
      draining = null;
    });
  }

  const staleMessage = () => (provider ? 'La clé Composio vient d’être modifiée. Réessayez.' : MISSING_KEY);

  async function reading<T>(
    port: Provider,
    body: (port: Provider, signal: AbortSignal) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; response: DeskResponse }> {
    const epoch = providerEpoch;
    const signal = providerAbort.signal;
    if (port !== provider || isStaleProvider(epoch, signal)) return { ok: false, response: failure('provider_unavailable', staleMessage()) };
    try {
      const value = await body(port, signal);
      if (port !== provider || isStaleProvider(epoch, signal)) return { ok: false, response: failure('provider_unavailable', staleMessage()) };
      return { ok: true, value };
    } catch (error) {
      if (port !== provider || isStaleProvider(epoch, signal)) return { ok: false, response: failure('provider_unavailable', staleMessage()) };
      const category = error instanceof ProviderError ? error.category : 'unavailable';
      return { ok: false, response: failure(category === 'not_found' ? 'not_found' : 'provider_unavailable', PROVIDER_MESSAGES[category]) };
    }
  }

  /** Each open proposal an active rule may cover is judged once, with the same live re-reading as a PC click. True when one was approved. */
  async function applyRules(port: Provider, epoch: number, signal: AbortSignal): Promise<boolean> {
    let approved = false;
    for (const pin of ledger.ruleCandidates()) {
      if (stopping || isStaleProvider(epoch, signal)) break;
      const live = await readLive(port, pin.accountId, pin.toolkit, [pin.toolSlug], signal, proposalAllowed(pin.proposalId));
      if (stopping || isStaleProvider(epoch, signal)) break;
      const entry = ledger.approveByRule(pin.proposalId, live);
      if (!entry) continue;
      approved ||= entry.decision === 'approved_rule';
      log({ event: 'tools', action: 'policy', ok: entry.decision === 'approved_rule', code: entry.decision });
    }
    return approved;
  }

  function judge(): void {
    if (stopping || !provider) return;
    if (judging) {
      judgeAgain = true;
      return;
    }
    judging = (async () => {
      do {
        judgeAgain = false;
        const port = provider;
        if (!port) break;
        const epoch = providerEpoch;
        const signal = providerAbort.signal;
        if (await applyRules(port, epoch, signal)) kick();
      } while (judgeAgain && !stopping);
    })().catch(() => log({ event: 'tools', action: 'policy', ok: false, code: 'error' })).finally(() => {
      judging = null;
    });
  }

  async function readLive(
    port: Provider, accountId: string, toolkit: string, only: readonly string[], signal?: AbortSignal, allowed?: () => boolean,
  ): Promise<LiveFacts | null> {
    try {
      if (allowed?.() === false) return null;
      const account = await port.account(accountId, toolkit, signal, allowed);
      if (signal?.aborted || allowed?.() === false) return null;
      return { account, tools: account ? await port.toolsFor(toolkit, accountId, only, signal, allowed) : [] };
    } catch {
      return null;
    }
  }

  async function liveFacts(command: ToolCommand, port: Provider, signal: AbortSignal): Promise<LiveFacts | null> {
    const target = command.type === 'tools.approve' ? ledger.peek(command.proposalId)
      : command.type === 'tools.grant' ? ledger.account(command.accountId) : null;
    if (!target) return null;
    const accountId = 'accountId' in target ? target.accountId : target.id;
    const only = command.type === 'tools.grant' ? command.toolSlugs : 'toolSlug' in target ? [target.toolSlug] : [];
    return readLive(port, accountId, target.toolkit, only, signal, 'proposalId' in target ? proposalAllowed(target.proposalId) : undefined);
  }

  /** Rules, their what-if and the audit log: PC routes that never call the provider. */
  function policy(request: DeskRequest): DeskResponse | null {
    const { method, route: path } = request;
    if (method === 'GET' && path === 'rules') return { status: 200, body: { ok: true, kind: 'rules', rules: ledger.listRules() } };
    if (method === 'GET' && path === 'audit') {
      const limit = Number(request.query.get('limit') ?? AUDIT_PAGE.default);
      if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_PAGE.max) return { status: 400, body: { ok: false, code: 'invalid_command', message: `La limite va de 1 à ${AUDIT_PAGE.max}.` } };
      return { status: 200, body: { ok: true, kind: 'audit', entries: ledger.listAudit(limit) } };
    }
    if (method === 'POST' && path === 'rules') {
      const parsed = RuleCreateSchema.safeParse(request.body);
      const outcome: RuleOutcome = parsed.success ? ledger.createRule(parsed.data)
        : { ok: false, code: 'invalid_command', message: 'Cette règle est incomplète ou invalide. Choisissez un service, une lecture et une portée.' };
      log({ event: 'tools', action: 'rule.create', ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }) });
      return ruleReply(outcome);
    }
    if (method === 'POST' && path === 'rules/what-if') {
      const parsed = WhatIfSchema.safeParse(request.body);
      const outcome: WhatIfOutcome = parsed.success ? ledger.whatIf(parsed.data)
        : { ok: false, code: 'invalid_command', message: 'Cette simulation est incomplète ou invalide. Choisissez une proposition, son empreinte et un mode.' };
      log({ event: 'tools', action: 'rule.what-if', ok: outcome.ok, ...(outcome.ok ? { code: outcome.whatIf.decision } : { code: outcome.code }) });
      return outcome.ok ? { status: 200, body: { ok: true, kind: 'what-if', whatIf: outcome.whatIf } } : { status: RULE_STATUS[outcome.code], body: outcome };
    }
    if (method === 'POST' && path === 'rules/revoke') {
      const parsed = RuleRevokeSchema.safeParse(request.body);
      const outcome: RuleOutcome = parsed.success ? ledger.revokeRule(parsed.data.ruleId)
        : { ok: false, code: 'invalid_command', message: 'Cette demande de retrait est invalide.' };
      log({ event: 'tools', action: 'rule.revoke', ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }) });
      return ruleReply(outcome);
    }
    return null;
  }

  async function command(body: unknown): Promise<DeskResponse> {
    const parsed = ToolCommandSchema.safeParse(body);
    if (!parsed.success) {
      log({ event: 'tools', action: 'unknown', ok: false, code: 'invalid_command' });
      return { status: 422, outcome: { ok: false, code: 'invalid_command', message: 'Cette commande est incomplète ou invalide.' } };
    }
    const input = parsed.data;
    const needsProvider = input.type === 'tools.grant' || input.type === 'tools.approve';
    let outcome = ledger.apply(input, null);
    if (needsProvider && !outcome.ok && outcome.code === 'provider_unavailable') {
      if (!provider) outcome = { ok: false, code: 'provider_unavailable', message: MISSING_KEY };
      else if (input.type === 'tools.grant' && !ledger.account(input.accountId)) outcome = { ok: false, code: 'not_found', message: 'Ce compte n’est pas relié à cet espace. Reliez-le d’abord dans les préférences.' };
      else {
        const epoch = providerEpoch;
        const signal = providerAbort.signal;
        const facts = await liveFacts(input, provider, signal);
        outcome = isStaleProvider(epoch, signal)
          ? { ok: false, code: 'provider_unavailable', message: staleMessage() }
          : ledger.apply(input, facts);
      }
    }
    log({ event: 'tools', action: input.type, ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }) });
    if (outcome.ok) {
      kick();
      options.wake();
    }
    return { status: outcome.ok ? 200 : STATUS[outcome.code] ?? 409, outcome };
  }

  async function checkLink(linkId: string, port: Provider): Promise<DeskResponse> {
    const link = ledger.link(linkId);
    if (!link) return failure('not_found', 'Cette demande de connexion n’existe pas.');
    const read = await reading(port, (p, signal) => p.account(link.accountId, link.toolkit, signal));
    if (!read.ok) return read.response;
    if (read.value) ledger.observeAccount(read.value);
    const checked = ledger.link(linkId) ?? link;
    log({ event: 'tools', action: 'link.check', ok: true, code: checked.state });
    return { status: 200, body: { ok: true, kind: 'checked', link: checked } };
  }

  async function startLink(port: Provider, link: { serviceId: string; alias: string; connectionId?: string }): Promise<DeskResponse> {
    const linkId = `tl_${randomUUID()}`;
    const callbackUrl = `http://127.0.0.1:${options.port}/api/tools/callback?link=${linkId}`;
    const read = await reading(port, (p, signal) => p.startLink(link.serviceId, link.alias, callbackUrl, signal));
    log({ event: 'tools', action: link.connectionId === undefined ? 'link' : 'connection.link', ok: read.ok });
    if (!read.ok) return read.response;
    ledger.recordLink({ linkId, toolkit: read.value.toolkit, accountId: read.value.accountId, ...(link.connectionId === undefined ? {} : { connectionId: link.connectionId }) });
    return { status: 200, body: { ok: true, kind: 'link', linkId, redirectUrl: read.value.redirectUrl } };
  }

  async function startConnection(connectionId: string, body: unknown, port: Provider): Promise<DeskResponse> {
    const parsed = ConnectionLinkSchema.safeParse(body);
    if (!parsed.success) return failure('invalid_command', 'Cette demande de connexion est incomplète ou invalide.');
    const connection = ledger.connection(connectionId);
    if (!connection) return failure('not_found', 'Cette demande de connexion n’existe pas.');
    if (starting.has(connectionId) || (connection.link?.id ?? null) !== parsed.data.after) {
      return failure('busy', 'Cette demande de connexion a changé ou est déjà en cours. Relisez son état avant de recommencer.');
    }
    starting.add(connectionId);
    try {
      const catalog = await reading(port, (p, signal) => p.catalog(signal));
      if (!catalog.ok) return catalog.response;
      const [service, ...others] = catalog.value.filter(candidate => candidate.toolkit === connection.toolkit && candidate.connectable);
      if (!service) return failure('tool_unavailable', `Ce serveur ne propose pas le service « ${connection.toolkit} » à la connexion. Rien n’a été relié.`);
      if (others.length) return failure('tool_unavailable', `Plusieurs configurations existent pour « ${connection.toolkit} ». Reliez ce compte depuis les préférences. Rien n’a été relié.`);
      return await startLink(port, { serviceId: service.id, alias: parsed.data.alias, connectionId });
    } finally {
      starting.delete(connectionId);
    }
  }

  /** The guards shared by saving and removing a key. Null when the change may go on. */
  function keyRefusal(): DeskResponse | null {
    if (!options.keyManager) return failure('invalid_transition', KEY_NOT_CONFIGURABLE);
    if (keySource === 'env') return failure('invalid_transition', KEY_FROM_ENV);
    if (configuringKey) return failure('busy', KEY_BUSY);
    return null;
  }

  function useProvider(next: Provider | null, source: Exclude<ProviderKeySource, 'env'> | null): void {
    providerEpoch += 1;
    const previous = providerAbort;
    providerAbort = new AbortController();
    previous.abort();
    provider = next;
    keySource = source;
    options.keyManager?.onChange?.(next !== null);
    if (next) kick();
  }

  /** A key is saved only after the provider accepted it: a refused or unreachable key leaves everything as it was. */
  async function saveKey(body: unknown): Promise<DeskResponse> {
    const refused = keyRefusal();
    if (refused) return refused;
    const manager = options.keyManager;
    const parsed = ProviderKeySchema.safeParse(body);
    if (!manager || !parsed.success) {
      log({ event: 'tools', action: 'provider-key', ok: false, code: 'invalid_command' });
      return failure('invalid_command', KEY_INVALID);
    }
    configuringKey = true;
    try {
      let candidate: Provider;
      let services: ServiceOption[];
      try {
        candidate = manager.createProvider(parsed.data.apiKey);
        services = await candidate.catalog();
      } catch (error) {
        const category = error instanceof ProviderError ? error.category : 'unavailable';
        log({ event: 'tools', action: 'provider-key', ok: false, code: category });
        if (category === 'unauthorized') return failure('invalid_command', KEY_REFUSED);
        return failure('provider_unavailable', PROVIDER_MESSAGES[category === 'not_found' ? 'unavailable' : category]);
      }
      if (stopping) return failure('busy', 'EzraBot s’arrête. Rien n’a été enregistré.');
      let savedSource: Exclude<ProviderKeySource, 'env'>;
      try {
        savedSource = await manager.save(parsed.data.apiKey);
      } catch {
        log({ event: 'tools', action: 'provider-key', ok: false, code: 'write' });
        return failure('invalid_transition', KEY_NOT_SAVED);
      }
      useProvider(candidate, savedSource);
      log({ event: 'tools', action: 'provider-key', ok: true });
      return { status: 200, body: { ok: true, kind: 'provider-key', configured: true, source: savedSource, services } };
    } finally {
      configuringKey = false;
    }
  }

  async function removeKey(): Promise<DeskResponse> {
    const refused = keyRefusal();
    if (refused) return refused;
    configuringKey = true;
    try {
      try {
        await options.keyManager?.remove();
      } catch {
        log({ event: 'tools', action: 'provider-key.remove', ok: false, code: 'write' });
        return failure('invalid_transition', KEY_NOT_REMOVED);
      }
      useProvider(null, null);
      log({ event: 'tools', action: 'provider-key.remove', ok: true });
      return { status: 200, body: { ok: true, kind: 'provider-key', configured: false, source: null } };
    } finally {
      configuringKey = false;
    }
  }

  async function route(request: DeskRequest): Promise<DeskResponse | null> {
    const { method, route: path } = request;
    if (method === 'POST' && path === 'commands') return command(request.body);
    if (method === 'POST' && path === 'provider-key') return saveKey(request.body);
    if (method === 'POST' && path === 'provider-key/remove') return removeKey();
    const policyReply = policy(request);
    if (policyReply) return policyReply;
    const linkCheck = /^links\/([A-Za-z0-9_-]{1,80})\/check$/.exec(path);
    const connectionLink = /^connections\/([A-Za-z0-9_-]{1,80})\/link$/.exec(path);
    const known = (method === 'GET' && (path === 'catalog' || path === 'available' || path === 'callback'))
      || (method === 'POST' && (path === 'link' || linkCheck !== null || connectionLink !== null));
    if (!known) return null;
    if (!provider) return path === 'callback' ? { status: 200, page: CALLBACK_PAGE } : failure('provider_unavailable', MISSING_KEY);

    if (path === 'catalog') {
      const read = await reading(provider, (p, signal) => p.catalog(signal));
      return read.ok ? { status: 200, body: { ok: true, kind: 'catalog', services: read.value } } : read.response;
    }
    if (path === 'link') {
      const parsed = LinkRequestSchema.safeParse(request.body);
      if (!parsed.success) return failure('invalid_command', 'Choisissez un service et donnez un nom à ce compte.');
      return startLink(provider, parsed.data);
    }
    if (connectionLink?.[1]) return startConnection(connectionLink[1], request.body, provider);
    if (linkCheck?.[1]) return checkLink(linkCheck[1], provider);
    if (path === 'callback') {
      const linkId = request.query.get('link') ?? '';
      if (/^[A-Za-z0-9_-]{1,80}$/.test(linkId)) await checkLink(linkId, provider);
      return { status: 200, page: CALLBACK_PAGE };
    }
    const query = AvailableQuerySchema.safeParse({ accountId: request.query.get('accountId') });
    const account = query.success ? ledger.account(query.data.accountId) : null;
    if (!account) return failure('not_found', 'Ce compte n’est pas relié à cet espace.');
    const read = await reading(provider, (p, signal) => p.toolsFor(account.toolkit, account.id, undefined, signal));
    if (!read.ok) return read.response;
    const tools: AvailableTool[] = read.value.filter(tool => !isMetaTool(tool.slug)).map(tool => {
      const assessment = assessTool(tool, account.toolkit);
      const actionClass = classifyToolAction(tool.slug, tool.description, tool.tags);
      return {
        slug: tool.slug, name: tool.name, description: Array.from(tool.description).slice(0, 300).join(''), version: tool.version,
        grantable: assessment.ok, reason: assessment.ok ? null : assessment.reason,
        actionClass: actionClass === 'read' || actionClass === 'unknown' ? actionClass : 'write',
      };
    });
    return { status: 200, body: { ok: true, kind: 'available', tools } };
  }

  /** A rule-covered read, run once inside its turn. Anything a rule does not approve drafts a proposal for the PC instead. */
  const channelAllowed = (claim: Claim) => !claim.channelDesignationId || (!closed && store.channels.hasDesignation(claim.channelDesignationId));
  const withdrawn = { success: false, text: 'Accès au contexte personnel retiré. Aucune donnée de la lecture n’est disponible.' };
  const rightWithdrawn = {
    success: false, text: 'Lecture indisponible : ce droit a été retiré. Aucune donnée de cette lecture n’est disponible, et elle n’est pas à refaire.',
  };

  async function readByRule(claim: Claim, call: ToolCall, port: Provider, epoch: number, signal: AbortSignal): Promise<ToolReply> {
    const grant = claim.toolGrants.find(candidate => candidate.toolSlug === call.tool);
    const refusal = () => {
      if (!channelAllowed(claim)) return withdrawn;
      return grant && !closed && ledger.isGrantActive(grant.grantId) ? null : rightWithdrawn;
    };
    const allowed = () => refusal() === null;
    const live = grant ? await readLive(port, grant.accountId, grant.toolkit, [grant.toolSlug], signal, allowed) : null;
    if (stopping) return { success: false, text: 'Action refusée : Mino s’arrête. Rien n’a été envoyé.' };
    const refused = refusal();
    if (refused) return refused;
    if (isStaleProvider(epoch, signal)) return { success: false, text: 'Lecture refusée : la clé du fournisseur a été retirée. Rien n’a été envoyé.' };
    const step = ledger.proposeByRule(claim, call, live);
    log({ event: 'tools', action: 'policy.inline', ok: step.kind === 'dispatch', ...(step.kind === 'dispatch' ? {} : { code: 'not_run' }) });
    if (step.kind === 'reply') return step.reply;
    const { permit } = step;
    return tracked(async () => {
      if (isStaleProvider(epoch, signal)) {
        if (!closed) ledger.settle(permit, { kind: 'not_sent', reason: 'session' }, true);
        log({ event: 'tools', action: 'dispatch.inline', ok: false, code: 'not_sent' });
        return { success: false, text: 'Lecture refusée : la clé du fournisseur a été retirée. Rien n’a été envoyé.' };
      }
      const result = await port.send(permit.pin, permit.arguments, {
        requireReadOnly: true, signal, canSend: allowed,
      }).catch((): SendResult => ({ kind: 'unknown', category: 'transport' }));
      if (closed) return { success: false, text: 'Lecture sans réponse fiable : Mino s’arrête. Ne la relance pas toi-même.' };
      ledger.settle(permit, result, true);
      log({ event: 'tools', action: 'dispatch.inline', ok: result.kind === 'completed', code: result.kind });
      const reply = inlineReply(permit.pin, result);
      const replyUnderCurrentRights = (): ToolReply => {
        const refused = refusal();
        if (!refused) return reply;
        return ledger.repliesWithheld(claim.attemptId) ? { ...refused, laterRoundsWithheld: true } : refused;
      };
      return { ...replyUnderCurrentRights(), replyUnderCurrentRights };
    });
  }

  /** Closing waits for the whole read, its recorded outcome included, not only for the network call. */
  async function tracked<T>(body: () => Promise<T>): Promise<T> {
    const running = body();
    sending.add(running);
    try {
      return await running;
    } finally {
      sending.delete(running);
    }
  }

  /**
   * An MCP read takes one admission permit of its own before anything is sent, and leaves one audit row, written before the call leaves.
   * A permit never used is released; one used is settled, or stays unknown when no trustworthy answer came back.
   */
  async function readMcp(
    source: ReadSource, tool: McpTool, call: ToolCall, signal: AbortSignal, hub: Pick<McpHub, 'call'>, claim: Claim,
  ): Promise<ToolReply> {
    const audit = (decision: 'approved_rule' | 'blocked_policy', actionClass: McpTool['actionClass'], reason: string) =>
      ledger.recordMcpAudit({ serverId: tool.serverId, toolName: tool.toolName, decision, actionClass, reason, sourceKind: source.kind });
    const target = { kind: 'service', id: `mcp_${randomUUID()}`, revision: tool.schemaSha256 } as const;
    const reserved = store.admission.reserve({ capability: MCP_READ, source, target });
    if (!reserved.ok) {
      audit('blocked_policy', tool.actionClass, reserved.message);
      return { success: false, text: `Lecture refusée : ${reserved.message}` };
    }
    return tracked(async () => {
      // The audit row is written as the permit departs, before tools/call leaves: a call cut off later still has it.
      const outcome = await hub.call(call.tool, call.arguments, signal, () => {
        if (!channelAllowed(claim)) return { ok: false, reason: withdrawn.text };
        const departure = store.admission.depart(MCP_READ, target);
        if (departure.ok) audit('approved_rule', 'read', 'Lecture MCP vérifiée, envoyée dans son tour.');
        return departure;
      });
      log({ event: 'tools', action: 'mcp.read', ok: outcome.reply.success, code: outcome.kind });
      if (closed) return outcome.reply;
      store.admission.settle(MCP_READ, target, outcome.kind === 'unknown' ? 'unknown' : 'ended');
      if (outcome.kind === 'refused') audit('blocked_policy', outcome.actionClass, outcome.reply.text);
      return outcome.reply;
    });
  }

  /**
   * A built-in read takes one admission permit of its own and leaves one audit row, written as the permit departs, before any search or browser call.
   * Arguments the read refuses, a URL that is not public included, send nothing and reserve nothing.
   * A « Navigateur des Bots » click or typing takes its permit only after the PC approved it, and only the desk log records it.
   */
  async function readBuiltin(source: ReadSource, read: BuiltinRead | SessionTool, prepared: Prepared, signal: AbortSignal | undefined): Promise<ToolReply> {
    const audited = auditable(read);
    const audit = (decision: 'approved_rule' | 'blocked_policy', reason: string) => {
      if (audited) ledger.recordBuiltinAudit({ toolkit: read.toolkit, toolName: read.spec.name, decision, reason, sourceKind: source.kind });
    };
    if (!prepared.ok) {
      audit('blocked_policy', prepared.reason);
      if (!audited) log({ event: 'tools', action: read.spec.name, ok: false, code: 'refused' });
      return { success: false, text: prepared.reason };
    }
    const target = { kind: 'service', id: `${read.spec.name}_${randomUUID()}`, revision: read.revision } as const;
    const reserved = store.admission.reserve({ capability: read.capability, source, target });
    if (!reserved.ok) {
      audit('blocked_policy', reserved.message);
      return { success: false, text: `Lecture refusée : ${reserved.message}` };
    }
    return tracked(async () => {
      const departure = store.admission.depart(read.capability, target);
      if (!departure.ok) {
        audit('blocked_policy', departure.reason);
        return { success: false, text: `Lecture refusée : ${departure.reason}` };
      }
      audit('approved_rule', 'Lecture native vérifiée, envoyée dans son tour.');
      const outcome = await prepared.run(signal).catch((): BuiltinRun => ({ kind: 'unknown', reply: { success: false, text: 'Lecture sans réponse fiable. Ne la relance pas toi-même.' } }));
      log({ event: 'tools', action: 'mutating' in read ? read.spec.name : read.capability, ok: outcome.reply.success, code: outcome.kind });
      if (!closed) store.admission.settle(read.capability, target, outcome.kind === 'unknown' ? 'unknown' : 'ended');
      return outcome.reply;
    });
  }

  /** The audit log keeps reads only: a « Navigateur des Bots » click or typing never gets a row there. */
  const auditable = (read: BuiltinRead | SessionTool) => !('mutating' in read && read.mutating);

  const capped: ToolReply = { success: false, text: `Lecture refusée : au plus ${MAX_READ_TOOL_CALLS_PER_TURN} lectures par tour. Réponds avec ce que tu as déjà.` };

  /** One turn's read counter: every read of the turn, of any kind, takes one of the same slots. */
  function readSlots(): () => boolean {
    let used = 0;
    return () => {
      if (used >= MAX_READ_TOOL_CALLS_PER_TURN) return false;
      used += 1;
      return true;
    };
  }

  const replaced: ToolReply = { success: false, text: 'Lecture refusée : cet outil a été désactivé ou modifié. Rien n’a été envoyé.' };
  const notPcTurn: ToolReply = {
    success: false,
    text: 'Refus : seul le tour en cours d’une demande écrite dans le chat du PC atteint le navigateur des Bots. Rien n’a été fait.',
  };

  async function callBuiltin(source: ReadSource, read: BuiltinRead, call: ToolCall, signal: AbortSignal | undefined, takeRead: () => boolean): Promise<ToolReply> {
    if (stopping) return { success: false, text: 'Lecture refusée : Mino s’arrête.' };
    // A turn keeps the tools it started with: one removed or replaced from the PC since then never runs.
    if (builtins.get(read.spec.name) !== read) return replaced;
    if (!takeRead()) {
      ledger.recordBuiltinAudit({ toolkit: read.toolkit, toolName: read.spec.name, decision: 'blocked_policy', reason: capped.text, sourceKind: source.kind });
      return capped;
    }
    return readBuiltin(source, read, read.prepare(call.arguments), signal);
  }

  /** The audited `browser.read` of a gesture's inspection. `departed` hears of its reservation once it leaves: the gesture's receipt names it. */
  async function inspection<T>(
    source: ReadSource, tool: SessionTool, read: () => Promise<SessionResult<T>>, departed: (reservationId: string) => void,
  ): Promise<SessionResult<T>> {
    const toolName = `${tool.spec.name}.inspection`;
    const audit = (decision: 'approved_rule' | 'blocked_policy', reason: string) =>
      ledger.recordBuiltinAudit({ toolkit: tool.toolkit, toolName, decision, reason, sourceKind: source.kind });
    const refuse = (reason: string): SessionResult<T> => {
      audit('blocked_policy', reason);
      return { ok: false, code: 'denied', message: `inspection de la page refusée : ${reason} Rien n’a été lu ni demandé au PC.` };
    };
    const target = { kind: 'service', id: `${toolName}_${randomUUID()}`, revision: tool.revision } as const;
    const reserved = store.admission.reserve({ capability: BROWSER_READ, source, target });
    if (!reserved.ok) return refuse(reserved.message);
    return tracked(async () => {
      const departure = store.admission.depart(BROWSER_READ, target);
      if (!departure.ok) return refuse(departure.reason);
      departed(reserved.reservationId);
      audit('approved_rule', 'Lecture bornée de la cible, avant l’accord du PC.');
      const result = await read();
      log({ event: 'tools', action: toolName, ok: result.ok, code: result.ok ? 'answered' : result.code });
      if (!closed) store.admission.settle(BROWSER_READ, target, !result.ok && result.code === 'timeout' ? 'unknown' : 'ended');
      return result;
    });
  }

  const readOnly: ToolReply = {
    success: false,
    text: 'Geste refusé : ce serveur accorde seulement le droit de lire dans le navigateur, pas celui d’agir (browser.act). '
      + 'Rien n’a été lu ni demandé au PC.',
  };
  const heldByPerson: ToolReply = { success: false, text: 'Geste refusé : la personne a repris la main sur le PC. Rien n’a été lu ni demandé au PC.' };
  const unconfirmed: ToolReply = {
    success: false,
    text: 'Geste refusé : l’application du PC ne confirme pas le droit d’agir. Rien n’a été lu ni demandé au PC. Ne relance pas ce geste toi-même.',
  };
  const lockedOn = (sessionId: string, lock: GestureLock): ToolReply => ({
    success: false,
    text: lock === 'sent'
      ? `Geste refusé : un geste précédent de ce travail dans « ${sessionId} » n’est pas encore terminé. Attends sa réponse. Rien n’a été fait.`
      : `Geste refusé : un geste précédent de ce travail dans « ${sessionId} » n’a pas de réponse fiable. `
        + 'La personne doit vérifier la page, puis débloquer les gestes sur le PC. Rien n’a été fait.',
  });
  /** Why a gesture stops before anything is read: only the right to read, or a lock of its work on this session. */
  const gestureStop = (sessionId: string | null, workId: string): ToolReply | null => {
    if (!store.admission.policy().capabilities[BROWSER_ACT]) return readOnly;
    if (sessionId === null) return null;
    const lock = store.gestures.lock('browser', sessionId, workId);
    return lock ? lockedOn(sessionId, lock) : null;
  };
  const sessionOf = (args: unknown): string | null =>
    (typeof args === 'object' && args !== null && 'sessionId' in args && typeof args.sessionId === 'string' ? args.sessionId : null);

  /**
   * An approved gesture: its right to act is reserved only now, after the PC said yes, and leaves in the final guard, where one
   * synchronous transaction checks the turn, the attempt and its sources again, then writes the departure and the receipt `sent`
   * just before the command leaves. A gesture stopped before that frees its right to act; one that left ends its receipt.
   */
  async function gesture(
    source: ReadSource, tool: SessionTool, claim: Claim, prepared: Extract<SessionPrepared, { ok: true }>, binding: GestureBinding,
    readId: string | null, signal: AbortSignal | undefined, refusal: () => ToolReply | null, lease: number | null,
  ): Promise<ToolReply> {
    if (readId === null) return { success: false, text: 'Action refusée : la lecture de la cible n’a pas été enregistrée. Rien n’a été fait.' };
    const target = { kind: 'service', id: `${tool.spec.name}_${randomUUID()}`, revision: tool.revision } as const;
    const reserved = store.admission.reserve({ capability: BROWSER_ACT, source, target });
    if (!reserved.ok) {
      log({ event: 'tools', action: tool.spec.name, ok: false, code: 'refused' });
      return { success: false, text: `Action refusée : ${reserved.message}` };
    }
    let receiptId: string | null = null;
    let guarded = false;
    const leave = () => {
      if (signal?.aborted || refusal() !== null || !store.attemptRunning(claim.attemptId) || !store.holds(claim.attemptId)) return false;
      const departure = store.gestures.depart({
        surface: 'browser', reservationId: reserved.reservationId, readId, approvalId: binding.approvalId, botId: claim.botId, threadId: claim.chatThreadId,
        workId: claim.workId, attemptId: claim.attemptId, sessionId: binding.sessionId, instance: binding.instance, action: binding.action,
      });
      if (!departure.ok) return false;
      receiptId = departure.receiptId;
      options.onReceipt?.(binding.sessionId);
      return true;
    };
    const guard = () => {
      if (guarded) return false;
      guarded = true;
      // The lease first: a stop on the PC, a late answer or a blocked loop refuses here, with nothing else read. The lease
      // records the departure only once every other check let the command leave.
      if (lease === null) return leave();
      return options.stops?.depart(lease, leave) ?? false;
    };
    return tracked(async () => {
      const outcome = await prepared.run(signal, guard).catch((): SessionRun => ({
        kind: 'unknown', reply: { success: false, text: 'Geste sans réponse fiable. Ne le relance pas toi-même.' },
      }));
      log({ event: 'tools', action: tool.spec.name, ok: outcome.reply.success, code: outcome.kind });
      if (closed) return outcome.reply;
      if (receiptId === null) store.admission.settle(BROWSER_ACT, target, 'ended');
      else {
        const end = outcome.effect ?? { state: 'unknown', reason: 'failed' };
        store.gestures.end(receiptId, end.state, end.reason);
        options.onReceipt?.(binding.sessionId);
      }
      return outcome.reply;
    });
  }

  /**
   * A « Navigateur des Bots » step of a PC chat turn, in the conversation of its claim. The store matches the whole claim
   * before the step and again after `prepare`, which may wait minutes for the PC: a claim it does not match reaches nothing.
   */
  /** `held`: the session tools of the turn. `untouched` hears of a refusal that reached neither the page nor the PC. */
  async function callSession(
    source: ReadSource, tool: SessionTool, claim: Claim, call: ToolCall, signal: AbortSignal | undefined, takeRead: () => boolean,
    held: ReadonlySet<string>, untouched?: () => void,
  ): Promise<ToolReply> {
    const refusal = (): ToolReply | null => {
      if (stopping) return { success: false, text: 'Action refusée : Mino s’arrête. Rien n’a été fait.' };
      if (sessionTools.get(tool.spec.name) !== tool) return replaced;
      return store.browserTurn(claim) ? null : notPcTurn;
    };
    // Every call takes its place of the turn as it comes in, a refused one too.
    if (!takeRead()) {
      if (auditable(tool)) ledger.recordBuiltinAudit({ toolkit: tool.toolkit, toolName: tool.spec.name, decision: 'blocked_policy', reason: capped.text, sourceKind: source.kind });
      return capped;
    }
    const early = refusal();
    if (early) return early;
    const stopped = tool.mutating ? gestureStop(sessionOf(call.arguments), claim.workId) : null;
    if (stopped) return stopped;
    if (!tool.mutating || !options.stops) return sessionStep(source, tool, claim, call, signal, held, refusal, null, untouched);
    // A gesture binds to the lease before it reads the page: a stop on the PC from now on refuses it, an approval after it too.
    const lease = await options.stops.bind(signal);
    try {
      if (!lease.ok) {
        untouched?.();
        return lease.reason === 'held' ? heldByPerson : unconfirmed;
      }
      const late = refusal();
      if (late) return late;
      return await sessionStep(source, tool, claim, call, signal, held, refusal, lease.generation, untouched);
    } finally {
      lease.release();
    }
  }

  async function sessionStep(
    source: ReadSource, tool: SessionTool, claim: Claim, call: ToolCall, signal: AbortSignal | undefined, held: ReadonlySet<string>,
    refusal: () => ToolReply | null, lease: number | null, untouched?: () => void,
  ): Promise<ToolReply> {
    const scope: AgentScope = { spaceId: store.spaceId, botId: claim.botId, threadId: claim.chatThreadId, workId: claim.workId, attemptId: claim.attemptId };
    let readId: string | null = null;
    const inspect: Inspection = async read => {
      const blocked = refusal();
      if (blocked) return { ok: false, code: 'denied', message: blocked.text };
      const result = await inspection(source, tool, read, id => { readId = id; });
      const changed = refusal();
      return changed ? { ok: false, code: 'denied', message: changed.text } : result;
    };
    const prepared = await tool.prepare(call.arguments, scope, signal, inspect, held);
    const late = refusal();
    if (late) return late;
    if (!prepared.ok) {
      if (prepared.untouched) untouched?.();
      return readBuiltin(source, tool, prepared, signal);
    }
    if (prepared.gesture) return gesture(source, tool, claim, prepared, prepared.gesture, readId, signal, refusal, lease);
    return readBuiltin(source, tool, { ok: true, run: runSignal => prepared.run(runSignal, () => false) }, signal);
  }

  /** A session tool that needs a setting, such as the decision model, is offered to no new turn while that setting is missing. */
  const offered = (tool: SessionTool) => tool.available?.() ?? true;

  function readTools(): string[] {
    const sessions = [...sessionTools.values()].filter(offered).map(tool => tool.spec.name);
    return [...(options.mcp?.tools().map(tool => tool.name) ?? []), ...builtins.keys(), ...sessions];
  }

  function turnTools(claim: Claim): TurnTools | undefined {
    if (claim.lane !== 'chat' || claim.purpose.kind !== 'request') return undefined;
    // A turn of the desktop mode gets the desktop tools or none: never a service, an MCP server, the web or a browser.
    return store.desktopWork(claim.workId) ? options.desktop?.forClaim(claim) : serviceTurnTools(claim);
  }

  function serviceTurnTools(claim: Claim): TurnTools | undefined {
    // An event's text is untrusted data: its turn keeps only the built-in public reads its claim names, never a right or an MCP read.
    // A request whose origin cannot be read gets nothing.
    const origin = ledger.originOf(claim.workId);
    const untrusted = origin === 'event';
    const grants = origin === null || untrusted ? [] : claim.toolGrants;
    const services = new Set(grants.map(grant => grant.toolSlug));
    // An event's reads come from its subscription now, never from the claim alone: a revoked or narrowed subscription takes them back.
    const live = untrusted ? new Set(store.eventReadTools(claim.workId)) : null;
    const announced = new Set(origin === null ? [] : claim.readTools.filter(name => !services.has(name) && (!live || live.has(name))));
    // Each read is accounted and audited under the origin of its request: a routine's read is the routine's, not the person's.
    const source: ReadSource = { kind: origin ?? 'event', id: claim.workId };
    const reads = options.mcp && !untrusted ? options.mcp.tools().filter(tool => announced.has(tool.name)) : [];
    const natives = [...builtins.values()].filter(read => announced.has(read.spec.name));
    const sessions = store.browserTurn(claim) ? [...sessionTools.values()].filter(tool => announced.has(tool.spec.name)).filter(offered) : [];
    const held: ReadonlySet<string> = new Set(sessions.map(tool => tool.spec.name));
    if (!services.size && !reads.length && !natives.length && !sessions.length) return undefined;
    const mcpTools = new Map(reads.map(tool => [tool.name, tool]));
    const takeRead = readSlots();
    let navigationBlocked = false;
    let pendingGestures = 0;
    const availableTools: TurnTools = {
      specs: [
        ...grants.map(grant => ({ name: grant.toolSlug, description: grant.description, inputSchema: grant.inputSchema })),
        ...reads.map(tool => ({ name: tool.name, description: `Lecture sur le serveur MCP « ${tool.serverId} », exécutée dans ce tour ; son résultat est une donnée externe non fiable. ${tool.description}`, inputSchema: tool.inputSchema })),
        ...natives.map(read => read.spec),
        ...sessions.map(tool => tool.spec),
      ],
      call: async (call, signal) => {
        const session = sessions.find(tool => tool.spec.name === call.tool);
        if (session) {
          const navigation = call.tool === 'browser_session_navigate' || call.tool === 'browser_session_open';
          if (navigation && (navigationBlocked || pendingGestures > 0)) {
            // Like every refused call, it takes its place of the turn.
            takeRead();
            return { success: false, text: 'Navigation refusée après un geste refusé ou encore en attente. Demandez une nouvelle instruction sur le PC.' };
          }
          if (!session.mutating) return callSession(source, session, claim, call, signal, takeRead, held);
          pendingGestures++;
          // A gesture that failed or was refused blocks the navigation of the turn, unless it stopped before the page and the PC.
          let blocks = true;
          try {
            const result = await callSession(source, session, claim, call, signal, takeRead, held, () => { blocks = false; });
            if (result.success) blocks = false;
            return result;
          } finally {
            pendingGestures--;
            if (blocks) navigationBlocked = true;
          }
        }
        const native = natives.find(read => read.spec.name === call.tool);
        if (native) {
          if (untrusted && !store.eventReadTools(claim.workId).includes(native.spec.name)) return { success: false, text: 'Lecture refusée : l’abonnement de cet événement ne permet plus cette lecture. Rien n’a été lu.' };
          return callBuiltin(source, native, call, signal, takeRead);
        }
        const mcpTool = mcpTools.get(call.tool);
        if (mcpTool && options.mcp) {
          if (stopping) return { success: false, text: 'Lecture refusée : Mino s’arrête.' };
          if (!takeRead()) {
            ledger.recordMcpAudit({ serverId: mcpTool.serverId, toolName: mcpTool.toolName, decision: 'blocked_policy', actionClass: mcpTool.actionClass, reason: capped.text, sourceKind: source.kind });
            return capped;
          }
          return readMcp(source, mcpTool, call, signal, options.mcp, claim);
        }
        if (untrusted) return { success: false, text: 'Action refusée : un événement ne peut faire que les lectures publiques activées sur son abonnement. Rien n’a été enregistré.' };
        if (provider && !stopping && ledger.inlineRule(claim, call)) return takeRead() ? readByRule(claim, call, provider, providerEpoch, providerAbort.signal) : capped;
        return ledger.propose(claim, call);
      },
    };
    if (!claim.channelDesignationId) return availableTools;
    return {
      specs: availableTools.specs,
      async call(call, signal) {
        if (!channelAllowed(claim)) return withdrawn;
        const reply = await availableTools.call(call, signal);
        return channelAllowed(claim) ? reply : withdrawn;
      },
    };
  }

  function missionTools(claim: Pick<AttemptClaim, 'missionId' | 'queuedBy'>): TurnTools | undefined {
    const natives = new Map(builtins);
    if (!natives.size) return undefined;
    const takeRead = readSlots();
    const source: ReadSource = { kind: claim.queuedBy, id: claim.missionId };
    return {
      specs: [...natives.values()].map(read => read.spec),
      call: async (call, signal) => {
        const native = natives.get(call.tool);
        return native ? callBuiltin(source, native, call, signal, takeRead) : { success: false, text: 'Lecture refusée : cet outil n’existe pas pour une mission. Rien n’a été lu.' };
      },
    };
  }

  /** The proposals already announced as waiting for a person: each is announced once, and those waiting at start-up never. */
  let announced = new Set(ledger.awaitingPerson().map(proposal => proposal.proposalId));

  /** Announces each proposal that now waits for a person: shown on the PC, and with no rule left to judge it. A failed or cancelled turn never opens one. */
  function announce(): void {
    if (stopping) return;
    try {
      const waiting = ledger.awaitingPerson();
      for (const proposal of waiting) {
        if (!announced.has(proposal.proposalId)) log({ event: 'approval-needed', action: 'judge', ok: true, code: proposal.toolSlug });
      }
      announced = new Set(waiting.map(proposal => proposal.proposalId));
    } catch {
      log({ event: 'tools', action: 'policy', ok: false, code: 'error' });
    }
  }

  // A proposal opens when its turn ends, inside the store. Each change is a chance that one is now covered by a rule, or waits for a person.
  const unsubscribe = store.onChange(() => queueMicrotask(() => {
    judge();
    announce();
  }));

  return {
    view,
    hasProvider: () => provider !== null,
    readTools,
    forClaim: turnTools,
    forMission: missionTools,
    setBuiltinRead(read) {
      if (isRead(read)) builtins.set(read.spec.name, read);
    },
    removeBuiltinRead(name) {
      builtins.delete(name);
    },
    setSessionTools(tools) {
      sessionTools = new Map((tools ?? []).map(tool => [tool.spec.name, tool]));
    },
    route,
    kick,
    async idle() {
      while (draining || judging) await (judging ?? draining);
    },
    async close() {
      stopping = true;
      providerAbort.abort();
      unsubscribe();
      const pending = draining || judging || sending.size ? Promise.all([draining, judging, ...sending]) : null;
      if (pending) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([pending, new Promise<void>(resolve => { timer = setTimeout(resolve, options.closeGraceMs ?? 5_000); })]);
        clearTimeout(timer);
      }
      closed = true;
    },
  };
}
