import { takeBootRead } from "./boot-reads";
import type {
  ApiEngineKind,
  Command,
  DiagnosticsSnapshot,
  FileView,
  ImageMediaType,
  ProfileView,
  RefusalCode,
  RichMediaType,
} from "../server/src/protocol";
import type {
  ApprovalRule,
  AuditEntry,
  RuleCreate,
  WhatIf,
  WhatIfRequest,
} from "../server/src/approval-policy";
import type {
  PcView,
  ToolCommand,
  ToolRefusalCode,
  ToolsReply,
  ToolsReplyOf,
} from "../server/src/tools-protocol";
import type {
  MemoryCommand,
  MemoryRefusalCode,
  Provenance,
} from "../server/src/memory-protocol";
import type {
  AgentsView,
  AgentCommand,
  AgentRefusalCode,
} from "../server/src/agent-protocol";
import type { ReplyPartial } from "../server/src/live-protocol";
import type {
  DecisionCheck,
  DecisionInput,
  ProviderConfigInput,
  ProvidersConfigView,
  RefreshableProvider,
} from "../server/src/provider-config-protocol";
import type { ChannelStatus } from "../server/src/channel-protocol";
import type { CommandRunner, MissionResponse } from "./port";
import {
  MEMORY_REFUSALS,
  STREAM_PATH,
  TOOL_REFUSALS,
  parseBrowser,
  parseCommandResult,
  parseHello,
  parseReplyPartial,
  parseRev,
} from "./protocol-lite";

let schemasPromise: Promise<typeof import("./api-schemas")> | null = null;
const loadSchemas = () =>
  (schemasPromise ??= import("./api-schemas").catch((error) => {
    schemasPromise = null;
    throw error;
  }));

function raceAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(
      signal.reason ?? new DOMException("The operation was aborted.", "AbortError"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(
        signal.reason ??
          new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** The page's early read of `name`, unless `signal` already ended. Null when it failed: the caller reads again. */
async function bootRead(
  name: "view" | "agents",
  signal?: AbortSignal,
): Promise<Response | null> {
  if (signal?.aborted) {
    signal.throwIfAborted();
  }
  const pending = takeBootRead(name);
  if (!pending) return null;
  return (await raceAbort(pending, signal)) ?? null;
}
async function getJson(
  url: string,
  signal?: AbortSignal,
  early: Response | null = null,
): Promise<unknown> {
  const response = early ?? (await fetch(url, { signal }));
  signal?.throwIfAborted();
  if (!response.ok)
    throw Error(
      `Service indisponible (${response.status}). Vos données restent sur le PC.`,
    );
  return raceAbort(response.json(), signal);
}
/** The last view read and the tag the server gave it. A `304` answer means the view is still this one. */
let lastView: { etag: string; view: PcView } | null = null;
export async function getAppView(
  signal?: AbortSignal,
  after?: number,
): Promise<PcView> {
  const known = lastView;
  const early =
    after === undefined && known === null
      ? await bootRead("view", signal)
      : null;
  const response =
    early ??
    (await fetch(
      after === undefined ? "/api/view" : `/api/view?after=${after}`,
      { signal, headers: known ? { "if-none-match": known.etag } : {} },
    ));
  signal?.throwIfAborted();
  if (response.status === 304 && known) return known.view;
  if (response.status === 401) {
    location.replace("/login");
    throw Error("Connexion requise. Ouvrez EzraBot avec votre lien de connexion.");
  }
  if (!response.ok)
    throw Error(
      `Service indisponible (${response.status}). Vos données restent sur le PC.`,
    );
  const view = (await raceAbort(response.json(), signal)) as PcView;
  const etag = response.headers.get("etag");
  lastView = etag ? { etag, view } : null;
  return view;
}
/** The last missions view read and its tag, as for the app view. The early read's tag counts too. */
let lastAgentsView: { etag: string; view: AgentsView } | null = null;
export async function getAgentsView(signal?: AbortSignal): Promise<AgentsView> {
  const known = lastAgentsView;
  const response =
    (await bootRead("agents", signal)) ??
    (await fetch("/api/agents/view", {
      signal,
      headers: known ? { "if-none-match": known.etag } : {},
    }));
  if (response.status === 304 && known) return known.view;
  const view = (await getJson(
    "/api/agents/view",
    signal,
    response,
  )) as AgentsView;
  const etag = response.headers.get("etag");
  lastAgentsView = etag ? { etag, view } : null;
  return view;
}
export const getMission = async (id: string, signal?: AbortSignal) =>
  (await getJson(
    `/api/agents/missions/${encodeURIComponent(id)}`,
    signal,
  )) as MissionResponse;
export const uid = () => crypto.randomUUID();

export type LiveHandlers = {
  hello(rev: number, partials: ReplyPartial[]): void;
  rev(rev: number): void;
  reply(partial: ReplyPartial): void;
  browser?(): void;
  /** The stream is cut or refused. The browser may retry; a new `hello` says it is back. */
  down(): void;
};
/**
 * Listens to `GET /api/stream`. The browser reconnects by itself after a cut, and each reconnection starts with `hello`.
 * Without the stream the page still polls `/api/view`.
 */
export function openLive(on: LiveHandlers): () => void {
  if (typeof EventSource === "undefined") {
    on.down();
    return () => {};
  }
  const source = new EventSource(STREAM_PATH);
  source.addEventListener("error", () => on.down());
  const listen = <T>(
    name: string,
    parse: (value: unknown) => { success: true; data: T } | { success: false },
    use: (value: T) => void,
  ) =>
    source.addEventListener(name, (event) => {
      let value: unknown;
      try {
        value = JSON.parse((event as MessageEvent<string>).data);
      } catch {
        return;
      }
      const parsed = parse(value);
      if (parsed.success) use(parsed.data);
    });
  listen("hello", parseHello, (hello) => on.hello(hello.rev, hello.partials));
  listen("rev", parseRev, (event) => on.rev(event.rev));
  listen("reply", parseReplyPartial, on.reply);
  listen("browser", parseBrowser, () => on.browser?.());
  return () => source.close();
}
const appCodes = {
  invalid_command: true,
  request_conflict: true,
  not_found: true,
  invalid_transition: true,
  stale_base: true,
  cross_work: true,
  not_current: true,
  proposal_closed: true,
  approval_mismatch: true,
  limit_reached: true,
  unknown_shape: true,
  choice_unavailable: true,
  busy: true,
} satisfies Record<RefusalCode, true>;
const agentCodes = {
  invalid_command: true,
  not_found: true,
  path_refused: true,
  busy: true,
  budget: true,
  stale: true,
  state: true,
  unavailable: true,
  duplicate: true,
} satisfies Record<AgentRefusalCode, true>;
const isToolCode = (code: unknown): code is ToolRefusalCode =>
  TOOL_REFUSALS.some((known) => known === code);
const isMemoryCode = (code: unknown): code is MemoryRefusalCode =>
  MEMORY_REFUSALS.some((known) => known === code);
/** The sources one reply was composed with, as the server reads them now. */
export async function getProvenance(
  messageId: string,
  signal?: AbortSignal,
): Promise<Provenance> {
  const data = await getJson(
    `/api/memory/provenance?messageId=${encodeURIComponent(messageId)}`,
    signal,
  );
  if (!isRecord(data)) throw Error("Réponse inattendue du service.");
  const { ok: _ok, ...provenance } = data;
  const { ProvenanceSchema } = await loadSchemas();
  const parsed = ProvenanceSchema.safeParse(provenance);
  if (!parsed.success) throw Error("Réponse inattendue du service.");
  return parsed.data;
}
export const csrfToken = () =>
  document.querySelector<HTMLMetaElement>('meta[name="mino-csrf"]')?.content ??
  "";
export type UploadOutcome =
  { ok: true; file: FileView } | { ok: false; message: string };
/** Stages one binary file for a later message. The server reads its bytes to decide its type; `mediaType` must agree. */
export async function uploadAttachment(
  file: Blob,
  name: string,
  mediaType: RichMediaType,
): Promise<UploadOutcome> {
  let response: Response;
  try {
    response = await fetch("/api/attachments", {
      method: "POST",
      cache: "no-store",
      headers: {
        "content-type": mediaType,
        "x-mino-csrf": csrfToken(),
        "x-mino-filename": encodeURIComponent(name),
      },
      body: file,
    });
  } catch {
    return {
      ok: false,
      message: "Connexion interrompue. Le fichier n’a pas été joint.",
    };
  }
  const data: unknown = await response.json().catch(() => null);
  if (isRecord(data) && data.ok === true && isRecord(data.file)) {
    const file = data.file;
    if (typeof file.id === "string" && typeof file.name === "string")
      return { ok: true, file: file as FileView };
  }
  return {
    ok: false,
    message:
      isRecord(data) && typeof data.message === "string"
        ? data.message
        : `Le fichier n’a pas été joint (${response.status}).`,
  };
}
export type ProfilePhotoOutcome =
  | { ok: true; profile: ProfileView; view: PcView }
  | { ok: false; message: string };
/** Replaces the profile photo. The server reads its bytes to decide its type; `mediaType` must agree. */
export async function uploadProfilePhoto(
  file: Blob,
  mediaType: ImageMediaType,
): Promise<ProfilePhotoOutcome> {
  let response: Response;
  try {
    response = await fetch("/api/profile/photo", {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": mediaType, "x-mino-csrf": csrfToken() },
      body: file,
    });
  } catch {
    return {
      ok: false,
      message: "Connexion interrompue. La photo n’a pas été enregistrée.",
    };
  }
  const data: unknown = await response.json().catch(() => null);
  if (
    isRecord(data) &&
    data.ok === true &&
    isRecord(data.profile) &&
    isRecord(data.view)
  )
    return {
      ok: true,
      profile: data.profile as ProfileView,
      view: data.view as PcView,
    };
  return {
    ok: false,
    message:
      isRecord(data) && typeof data.message === "string"
        ? data.message
        : `La photo n’a pas été enregistrée (${response.status}).`,
  };
}
/** The version in the address makes each new photo a new image for the page. */
export const profilePhotoUrl = (photo: ProfileView["photo"]) =>
  photo ? `/api/profile/photo?v=${photo.sha256}` : null;
/** Erases a staged file on the server, which frees its place at once. Best effort: a failure leaves it to expire after 24 hours. */
export async function discardAttachment(fileId: string): Promise<void> {
  await fetch(`/api/attachments/${encodeURIComponent(fileId)}`, {
    method: "DELETE",
    cache: "no-store",
    headers: { "x-mino-csrf": csrfToken() },
  }).catch(() => undefined);
}
export const attachmentUrl = (fileId: string) =>
  `/api/attachments/${encodeURIComponent(fileId)}/download`;
/** One exchange with the PC-only tools routes. Returns the answer without its `ok` field; a refusal throws its message. */
async function toolsFetch(
  route: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(`/api/tools/${route}`, {
    signal,
    cache: "no-store",
    headers: {
      "x-mino-csrf": csrfToken(),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined
      ? {}
      : { method: "POST", body: JSON.stringify(body) }),
  });
  const data: unknown = await response.json().catch(() => null);
  if (!isRecord(data) || data.ok !== true) {
    throw Error(
      isRecord(data) && typeof data.message === "string"
        ? data.message
        : `Service indisponible (${response.status}).`,
    );
  }
  const { ok: _ok, ...reply } = data;
  return reply;
}
/**
 * The answer is parsed against the server's own schema.
 * A connection address in a `link` answer is returned to the caller only: nothing here keeps it.
 */
export async function toolsRequest<K extends ToolsReply["kind"]>(
  kind: K,
  route: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<ToolsReplyOf<K>> {
  const [reply, { ToolsReplySchema }] = await Promise.all([
    toolsFetch(route, body, signal),
    loadSchemas(),
  ]);
  const parsed = ToolsReplySchema.safeParse(reply);
  if (!parsed.success || parsed.data.kind !== kind)
    throw Error("Réponse inattendue du service.");
  return parsed.data as ToolsReplyOf<K>;
}
/**
 * Sends a Composio key to this PC's server, which checks it with the provider before saving it.
 * The key leaves only in this request body: nothing here keeps it, and the answer never contains it.
 */
export const saveProviderKey = (apiKey: string) =>
  toolsRequest("provider-key", "provider-key", { apiKey });
export const removeProviderKey = () =>
  toolsRequest("provider-key", "provider-key/remove", {});
async function policyRequest<T>(
  kind: "rules" | "rule" | "audit" | "what-if",
  field: "rules" | "rule" | "entries" | "whatIf",
  route: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const reply = await toolsFetch(route, body, signal);
  if (reply.kind !== kind || reply[field] === undefined)
    throw Error("Réponse inattendue du service.");
  return reply[field] as T;
}
/** Approval rules, active and revoked, oldest first. */
export const fetchToolRules = (signal?: AbortSignal) =>
  policyRequest<ApprovalRule[]>("rules", "rules", "rules", undefined, signal);
export const createToolRule = (input: RuleCreate) =>
  policyRequest<ApprovalRule>("rule", "rule", "rules", input);
export const revokeToolRule = (ruleId: string) =>
  policyRequest<ApprovalRule>("rule", "rule", "rules/revoke", { ruleId });
/** A dry run of the approval policy: the server writes nothing and calls no provider. */
export const simulateToolRule = (input: WhatIfRequest) =>
  policyRequest<WhatIf>("what-if", "whatIf", "rules/what-if", input);
/** The newest audit rows first. The server caps `limit` at 500. */
export const fetchToolAudit = (limit: number, signal?: AbortSignal) =>
  policyRequest<AuditEntry[]>(
    "audit",
    "entries",
    `audit?limit=${limit}`,
    undefined,
    signal,
  );
/**
 * What `/api/skills` returns, as the page reads it. `server/src/skills.ts` holds the source types; it uses Node
 * modules, so the browser build cannot import it.
 */
export type SkillStatus =
  "draft" | "approved" | "tampered" | "revoked" | "invalid" | "missing";
export type SkillApproval = {
  sha256: string;
  allowedTools: string[];
  approvedAt: string;
  revokedAt: string | null;
};
export type SkillState = {
  slug: string;
  status: SkillStatus;
  reason: string | null;
  approval: SkillApproval | null;
};
export type SkillReview = SkillState & {
  skill: {
    name: string;
    description: string;
    version: string;
    allowedTools: string[];
    sha256: string;
  } | null;
  text: string | null;
};
/** One exchange with the PC-only skills routes. A refusal throws its message. */
async function skillsFetch(
  route: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(`/api/skills${route}`, {
    signal,
    cache: "no-store",
    headers: {
      "x-mino-csrf": csrfToken(),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined
      ? {}
      : { method: "POST", body: JSON.stringify(body) }),
  });
  const data: unknown = await response.json().catch(() => null);
  if (!isRecord(data) || data.ok !== true)
    throw Error(
      isRecord(data) && typeof data.message === "string"
        ? data.message
        : `Service indisponible (${response.status}).`,
    );
  return data;
}
/** Every skill folder and approval, with what the next chat turn would do with it. */
export const fetchSkills = async (signal?: AbortSignal) =>
  (await skillsFetch("", undefined, signal)).skills as SkillState[];
/** The whole `SKILL.md` text and the SHA-256 an approval must name. */
export const fetchSkill = async (slug: string, signal?: AbortSignal) =>
  (await skillsFetch(`/${encodeURIComponent(slug)}`, undefined, signal))
    .skill as SkillReview;
export const createSkillDraft = (slug: string, text: string) =>
  skillsFetch("/drafts", { slug, text });
/** A `SKILL.md` draft built from one thread, without any model call. Nothing is written until `createSkillDraft`. */
export const captureThreadSkill = async (botId: string, threadId: string) =>
  (await skillsFetch("/drafts/from-thread", { botId, threadId })) as {
    slug: string;
    text: string;
  };
/** Refused when the file no longer hashes to `sha256`, the text the person read. */
export const approveSkill = async (
  slug: string,
  allowedTools: string[],
  sha256: string,
) =>
  (await skillsFetch("/approve", { slug, allowedTools, sha256 }))
    .approval as SkillApproval;
export const revokeSkill = async (slug: string) =>
  (await skillsFetch("/revoke", { slug })).approval as SkillApproval;
export async function fetchDiagnostics(
  signal?: AbortSignal,
): Promise<DiagnosticsSnapshot> {
  const [data, { DiagnosticsSchema }] = await Promise.all([
    getJson("/api/diagnostics", signal),
    loadSchemas(),
  ]);
  const parsed = DiagnosticsSchema.safeParse(data);
  if (!parsed.success) throw Error("Réponse inattendue du service.");
  return parsed.data;
}
/** Telegram and Slack status. No token or full identifier ever reaches the page. */
export async function fetchChannels(
  signal?: AbortSignal,
): Promise<ChannelStatus[]> {
  return channelsFetch("/api/channels", undefined, signal);
}
export const setChannelRunning = (
  kind: ChannelStatus["kind"],
  running: boolean,
) => channelsFetch(`/api/channels/${kind}/${running ? "start" : "stop"}`, {});
/** Replaces the whole allowlist, or aims the channel at a character (null: the active one). Tokens never travel. */
export const configureChannel = (
  kind: ChannelStatus["kind"],
  change: { allowlist?: string[]; botId?: string | null },
) => channelsFetch(`/api/channels/${kind}/config`, change);
/**
 * The operator action: each send whose outcome is uncertain may be tried once more. `accountRef` names the account the
 * card shows; the server refuses it, and releases nothing, once the channel has another account.
 */
export const releaseUnknownSends = (
  kind: ChannelStatus["kind"],
  accountRef: string,
) => channelsFetch(`/api/channels/${kind}/release-unknown`, { accountRef });
/**
 * Replaces the people whose private chats reach the personal context, on the account the card shows. An empty list
 * removes them all. The server refuses it, and changes nothing, once the channel has another account.
 */
export const designateChannelSenders = (
  kind: ChannelStatus["kind"],
  accountRef: string,
  senderIds: string[],
) => channelsFetch(`/api/channels/${kind}/personal`, { accountRef, senderIds });
/**
 * The AI providers configured on this PC. A key leaves only in the body of a save request:
 * nothing here keeps it, and no answer ever contains it.
 */
async function providersFetch(
  url: string,
  body?: object,
  signal?: AbortSignal,
): Promise<ProvidersConfigView> {
  const response = await fetch(url, {
    signal,
    cache: "no-store",
    headers: {
      "x-mino-csrf": csrfToken(),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined
      ? {}
      : { method: "POST", body: JSON.stringify(body) }),
  });
  const data: unknown = await response.json().catch(() => null);
  const { ProvidersConfigReplySchema } = await loadSchemas();
  const parsed = ProvidersConfigReplySchema.safeParse(data);
  if (parsed.success) {
    const { ok: _ok, ...view } = parsed.data;
    return view;
  }
  throw Error(
    isRecord(data) && typeof data.message === "string"
      ? data.message
      : `Service indisponible (${response.status}).`,
  );
}
export const fetchProviderConfig = (signal?: AbortSignal) =>
  providersFetch("/api/providers/config", undefined, signal);
export const saveProviderConfig = (input: ProviderConfigInput) =>
  providersFetch("/api/providers/config", input);
export const removeProviderConfig = (provider: ApiEngineKind) =>
  providersFetch("/api/providers/config/remove", { provider });
/** Asks the local server (by default), xAI or the gateway again for its models. */
export const refreshProviderConfig = (provider?: RefreshableProvider) =>
  providersFetch("/api/providers/config/refresh", { provider });
/** Saves the decision model. Its key leaves only in this body; an empty key keeps the one saved for the same address. */
export const saveDecisionModel = (input: DecisionInput) =>
  providersFetch("/api/providers/config/decision", input);
export const removeDecisionModel = () =>
  providersFetch("/api/providers/config/decision/remove", {});
/** « Vérifier »: one request with a fixed fictitious page. */
export async function checkDecisionModel(): Promise<DecisionCheck> {
  const response = await fetch("/api/providers/config/decision/check", {
    method: "POST",
    cache: "no-store",
    headers: { "x-mino-csrf": csrfToken(), "content-type": "application/json" },
    body: "{}",
  });
  const data: unknown = await response.json().catch(() => null);
  const { DecisionCheckReplySchema } = await loadSchemas();
  const parsed = DecisionCheckReplySchema.safeParse(data);
  if (parsed.success) {
    const { ok: _ok, ...check } = parsed.data;
    return check;
  }
  throw Error(
    isRecord(data) && typeof data.message === "string"
      ? data.message
      : `Service indisponible (${response.status}).`,
  );
}
export class ChannelRequestRefused extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function channelsFetch(
  url: string,
  body?: object,
  signal?: AbortSignal,
): Promise<ChannelStatus[]> {
  const response = await fetch(url, {
    signal,
    cache: "no-store",
    headers: {
      "x-mino-csrf": csrfToken(),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined
      ? {}
      : { method: "POST", body: JSON.stringify(body) }),
  });
  const data: unknown = await response.json().catch(() => null);
  const { ChannelsReplySchema } = await loadSchemas();
  const parsed = ChannelsReplySchema.safeParse(data);
  if (response.ok) {
    if (parsed.success) return parsed.data.channels;
    throw Error("Réponse inattendue du service.");
  }
  const message =
    isRecord(data) && typeof data.message === "string"
      ? data.message
      : `Service indisponible (${response.status}).`;
  if (response.status >= 500 || response.status === 408 || response.status === 429)
    throw Error(message);
  throw new ChannelRequestRefused(message, response.status);
}
const isAppCode = (code: unknown): code is RefusalCode =>
  typeof code === "string" && Object.hasOwn(appCodes, code);
const isAgentCode = (code: unknown): code is AgentRefusalCode =>
  typeof code === "string" && Object.hasOwn(agentCodes, code);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export function createRunner(
  apply: { app(view: PcView): void; agents(view: AgentsView): void },
  transport: typeof fetch = fetch,
  csrf: () => string = csrfToken,
): CommandRunner {
  async function post(
    command: Command | AgentCommand | ToolCommand | MemoryCommand,
    url:
      | "/api/commands"
      | "/api/agents/commands"
      | "/api/tools/commands"
      | "/api/memory/commands",
    extraHeaders?: Record<string, string>,
  ): Promise<
    | { kind: "unknown"; message: string }
    | { kind: "response"; data: Record<string, unknown>; status: number }
  > {
    try {
      const response = await transport(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-mino-csrf": csrf(),
          ...extraHeaders,
        },
        body: JSON.stringify(command),
      });
      let data: unknown;
      try {
        data = await response.json();
      } catch {
        return {
          kind: "unknown",
          message: "Réponse illisible. Réessayez avec le même envoi.",
        };
      }
      if (response.status >= 500)
        return {
          kind: "unknown",
          message:
            isRecord(data) && typeof data.message === "string"
              ? data.message
              : "Le service ne confirme pas le résultat. Réessayez avec le même envoi.",
        };
      if (!isRecord(data))
        return {
          kind: "unknown",
          message: "Réponse inattendue du service.",
        };
      return { kind: "response", data, status: response.status };
    } catch {
      return {
        kind: "unknown",
        message:
          "Connexion interrompue. Le résultat est inconnu. Réessayez avec le même envoi.",
      };
    }
  }
  return {
    async app(input, options) {
      const extra =
        options?.desktopModeRef
          ? { "x-mino-desktop-mode": options.desktopModeRef }
          : undefined;
      const received = await post(input, "/api/commands", extra);
      if (received.kind === "unknown") return received;
      const { data, status } = received;
      const view = isRecord(data.view) ? (data.view as PcView) : null;
      if (view) apply.app(view);
      if (data.ok === true && view) {
        const result = parseCommandResult(data.result);
        if (result.success)
          return {
            kind: "accepted",
            view,
            result: result.data,
            replayed: data.replayed === true,
          };
      }
      if (data.ok === false && typeof data.message === "string") {
        if (view && isAppCode(data.code))
          return {
            kind: "refused",
            view,
            code: data.code,
            message: data.message,
          };
        if (status >= 400)
          return { kind: "rejected", status, message: data.message };
      }
      return {
        kind: "unknown",
        message:
          "Le service ne confirme pas cette commande. Conservez cet envoi pour réessayer.",
      };
    },
    async tools(input) {
      let ToolResultSchema: (typeof import("./api-schemas"))["ToolResultSchema"];
      try {
        ({ ToolResultSchema } = await loadSchemas());
      } catch {
        return {
          kind: "unknown",
          message:
            "Le module de validation de la page n’a pas pu se charger. Rechargez la page puis réessayez.",
        };
      }
      const received = await post(input, "/api/tools/commands");
      if (received.kind === "unknown") return received;
      const { data, status } = received;
      const view = isRecord(data.view) ? (data.view as PcView) : null;
      if (view) apply.app(view);
      if (data.ok === true && view) {
        const result = ToolResultSchema.safeParse(data.result);
        if (result.success)
          return {
            kind: "accepted",
            view,
            result: result.data,
            replayed: data.replayed === true,
          };
      }
      if (data.ok === false && typeof data.message === "string") {
        if (view && isToolCode(data.code))
          return {
            kind: "refused",
            view,
            code: data.code,
            message: data.message,
          };
        if (status >= 400)
          return { kind: "rejected", status, message: data.message };
      }
      return {
        kind: "unknown",
        message:
          "Le service ne confirme pas cette décision. Réessayez la même action : elle ne sera pas appliquée deux fois.",
      };
    },
    async memory(input) {
      let MemoryResultSchema: (typeof import("./api-schemas"))["MemoryResultSchema"];
      try {
        ({ MemoryResultSchema } = await loadSchemas());
      } catch {
        return {
          kind: "unknown",
          message:
            "Le module de validation de la page n’a pas pu se charger. Rechargez la page puis réessayez.",
        };
      }
      const received = await post(input, "/api/memory/commands");
      if (received.kind === "unknown") return received;
      const { data, status } = received;
      const view = isRecord(data.view) ? (data.view as PcView) : null;
      if (view) apply.app(view);
      if (data.ok === true && view) {
        const result = MemoryResultSchema.safeParse(data.result);
        if (result.success)
          return {
            kind: "accepted",
            view,
            result: result.data,
            replayed: data.replayed === true,
          };
      }
      if (data.ok === false && typeof data.message === "string") {
        if (view && isMemoryCode(data.code))
          return {
            kind: "refused",
            view,
            code: data.code,
            message: data.message,
          };
        if (status >= 400)
          return { kind: "rejected", status, message: data.message };
      }
      return {
        kind: "unknown",
        message:
          "Le service ne confirme pas cette commande. Réessayez la même action : elle ne sera pas appliquée deux fois.",
      };
    },
    async agents(input) {
      const received = await post(input, "/api/agents/commands");
      if (received.kind === "unknown") return received;
      const { data, status } = received;
      const view = isRecord(data.view) ? (data.view as AgentsView) : null;
      if (view) apply.agents(view);
      if (data.ok === true && view && typeof data.id === "string")
        return {
          kind: "accepted",
          view,
          result: { id: data.id },
          replayed: data.replayed === true,
        };
      if (data.ok === false && typeof data.message === "string") {
        if (view && isAgentCode(data.code))
          return {
            kind: "refused",
            view,
            code: data.code,
            message: data.message,
          };
        if (status >= 400)
          return { kind: "rejected", status, message: data.message };
      }
      return {
        kind: "unknown",
        message:
          "Le service ne confirme pas cette commande. Conservez cet envoi pour réessayer.",
      };
    },
  };
}
export const statuses: Record<string, string> = {
  pending: "En attente",
  queued: "En attente",
  running: "En cours",
  review: "À examiner",
  done: "Terminé",
  accepted: "Validé",
  failed: "Échec",
  cancelled: "Annulé",
  stopping: "Arrêt demandé",
  stopped: "Arrêté",
  interrupted: "Résultat inconnu",
  outdated: "Objectif modifié",
  waiting: "Décision attendue",
};
