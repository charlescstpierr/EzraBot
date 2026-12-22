/**
 * How the clients read a successful JSON answer: for each route, the schema with which the PC page, the devices page or
 * the phone reads it, and the part of the answer that schema reads. The route probes and the HTTP helpers of the targeted
 * tests read each successful answer with it, so a field added to a strict object, a field removed or a field of another
 * type fails where the client would reject the answer. The answers that a client reads without a schema importable here
 * are listed in the README (« Sans schéma importable »): they keep the shape that `public-routes-replies.ts` records.
 */
import assert from 'node:assert/strict';
import { z } from 'zod';
import { ChannelsReplySchema } from '../../src/channel-protocol.js';
import { DesktopSettingsReplySchema, IntegrationsConfigReplySchema } from '../../src/integrations-config-protocol.js';
import { MemoryResultSchema, ProvenanceSchema } from '../../src/memory-protocol.js';
import {
  AccessKeyReplySchema, BrowserSessionStatusSchema, MobileReplySchema, MobileSnapshotSchema, PairGrantSchema, PairStatusSchema, PhoneBrowserReplySchema,
} from '../../src/mobile-protocol.js';
import { CommandResultSchema, DiagnosticsSchema } from '../../src/protocol.js';
import { DecisionCheckReplySchema, ProvidersConfigReplySchema, XaiOAuthReplySchema } from '../../src/provider-config-protocol.js';
import { ToolResultSchema, ToolsReplySchema } from '../../src/tools-protocol.js';

/**
 * A copy of `listSchema` of `web/device-admin.ts`, the schema of the devices page: a page script cannot be imported here.
 * `COPIED_SOURCES` keeps the fingerprint of its source.
 */
const DEVICE_LIST_SCHEMA = z.object({
  url: z.url(),
  browserEnabled: z.boolean(),
  browserWindowExpiresAt: z.string().nullable(),
  browserControlAvailable: z.boolean(),
  devices: z.array(z.object({
    id: z.string(), name: z.string(), pairingId: z.string(), confirmCode: z.string(), state: z.string(), browserControl: z.boolean(),
    accessKey: z.object({ state: z.enum(['pending', 'valid', 'expired']), reference: z.string(), expiresAt: z.string() }).nullable(), expiresAt: z.string(),
  })),
});
/**
 * A copy of what `web/device-admin.ts` reads in the answer of `POST /api/devices/browser-window` (`opened`): it counts down
 * to `Date.parse(expiresAt)`, so the date is read, and not passed yet.
 */
const BROWSER_WINDOW_SCHEMA = z.object({ expiresAt: z.string() })
  .refine(window => Date.parse(window.expiresAt) > Date.now(), 'Fenêtre Safari expirée ou illisible.');

/**
 * `all`: the client reads the whole answer. `withoutOk`: it reads the answer without `ok`, only when `ok` is true.
 * `result`: it reads `result` only when `ok` is true. A refusal comes with a 4xx status and is read by its `code`.
 */
export type Reader = { schema: z.ZodType; part: 'all' | 'withoutOk' | 'result' };

const all = (schema: z.ZodType): Reader => ({ schema, part: 'all' });
/**
 * A PC address as `safeBase` in `mobile/src/controller.ts` accepts it: HTTPS, no path, no query, no fragment and no
 * credentials. The phone and Safari refuse any other with « Adresse PC invalide. ». The server tests cannot import
 * `mobile/src`, a CommonJS package for their compiler: `COPIED_SOURCES` keeps the fingerprint of its source.
 */
const PC_ADDRESS = z.url().refine(raw => {
  const url = URL.parse(raw);
  return url?.protocol === 'https:' && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
}, 'Adresse PC invalide.');
/** The QR of the app, as `parseGrant` in `mobile/src/controller.ts` reads it: a PC address, and not expired yet. */
const PAIR_GRANT_READ = PairGrantSchema.extend({ url: PC_ADDRESS })
  .refine(grant => Date.parse(grant.expiresAt) > Date.now(), 'Association expirée. Recréez le QR sur le PC.');
/** A Safari session, as `checked` in `mobile/src/browser.ts` reads it: its address is a PC address. */
const BROWSER_STATUS_READ = BrowserSessionStatusSchema
  .refine(status => status.state === 'unpaired' || PC_ADDRESS.safeParse(status.session.url).success, 'Adresse PC invalide.');
const BROWSER_CLAIM_READ = BROWSER_STATUS_READ.refine(status => status.state !== 'unpaired');

/**
 * The client definitions that this file copies: the text from `start` to the first `end` after it, in `file` (from
 * `server/`), and its SHA-256. `public-contracts.test.ts` hashes each text again, so a change of a source fails there.
 */
export const COPIED_SOURCES = [
  {
    copy: 'DEVICE_LIST_SCHEMA', file: 'web/device-admin.ts', start: 'const listSchema = ', end: ';\n',
    sha256: 'ab14e432eab1bd4412e8f13eba4c604575e28746afdae6d9cbabd60f606f6164',
  },
  {
    copy: 'BROWSER_WINDOW_SCHEMA', file: 'web/device-admin.ts', start: 'const opened = ', end: ';\n',
    sha256: '8174cb21c442449cdb110919b907b90f0c183a1f49b194a02b45c8e0d0883150',
  },
  {
    copy: 'PC_ADDRESS', file: 'mobile/src/controller.ts', start: 'export function safeBase(', end: '\n}\n',
    sha256: 'be8d7bd53b6f72470b4875558fb7f77d5c1281d0e31f1d57144eb2aaaabc73df',
  },
  {
    copy: 'PAIR_GRANT_READ', file: 'mobile/src/controller.ts', start: 'export function parseGrant(', end: '\n}\n',
    sha256: '1d6df2f5bbe6379ef431f1501aa4c1fb73ee5a5917fd97f6010adc2909bc649b',
  },
  {
    copy: 'BROWSER_STATUS_READ', file: 'mobile/src/browser.ts', start: '  const sameOrigin = ', end: ';\n',
    sha256: 'e048b6d2b53c3427365f52540b64e5eb3616e2d4f5188ed5deaa23be42da3297',
  },
  {
    copy: 'BROWSER_STATUS_READ', file: 'mobile/src/browser.ts', start: '  function checked(', end: '\n  }\n',
    sha256: 'a52a5dceb111cf8546c3f528c93bf3fad45f98e911de4e29a94c0cc61dccd3ac',
  },
  {
    copy: 'BROWSER_CLAIM_READ', file: 'mobile/src/browser.ts', start: '    async claim(', end: '\n    },\n',
    sha256: '796a179c4624c582ae91cbc403e8a0b9c12b1374df886d112e79953ecd1bae31',
  },
] as const;
const TOOLS = 'catalog|available|link|connections/[^/]+/link|links/[^/]+/check|provider-key|provider-key/remove';

/** `METHOD path` without the query, then how the client reads it. `src/api.ts` reads the tools answers without `ok`. */
const READERS: readonly (readonly [RegExp, Reader])[] = [
  [new RegExp(`^(GET|POST) /api/tools/(${TOOLS})$`), { schema: ToolsReplySchema, part: 'withoutOk' }],
  [/^POST \/api\/tools\/commands$/, { schema: ToolResultSchema, part: 'result' }],
  [/^POST \/api\/memory\/commands$/, { schema: MemoryResultSchema, part: 'result' }],
  // The PC reads it with `parseCommandResult` (`src/protocol-lite.ts`); `protocol-lite.test.ts` keeps it equal to this schema.
  [/^POST \/api\/commands$/, { schema: CommandResultSchema, part: 'result' }],
  // `src/api.ts` takes `ok` off the provenance without reading its value; this test asks for `ok: true` on purpose.
  [/^GET \/api\/memory\/provenance$/, { schema: ProvenanceSchema, part: 'withoutOk' }],
  [/^GET \/api\/diagnostics$/, all(DiagnosticsSchema)],
  [/^(GET \/api\/channels|POST \/api\/channels\/[a-z]+\/(start|stop|config|release-unknown))$/, all(ChannelsReplySchema)],
  [/^(GET|POST) \/api\/providers\/config$|^POST \/api\/providers\/config\/(remove|refresh)$/, all(ProvidersConfigReplySchema)],
  [/^POST \/api\/providers\/config\/decision(\/remove)?$/, all(ProvidersConfigReplySchema)],
  [/^POST \/api\/providers\/config\/decision\/check$/, all(DecisionCheckReplySchema)],
  [/^GET \/api\/providers\/oauth\/xai\/status$|^POST \/api\/providers\/oauth\/xai\/(start|cancel|disconnect)$/, all(XaiOAuthReplySchema)],
  [/^(GET|POST) \/api\/integrations\/config$|^POST \/api\/integrations\/config\/(remove|podman\/check)$/, all(IntegrationsConfigReplySchema)],
  [/^(GET|POST) \/api\/desktop\/settings$/, all(DesktopSettingsReplySchema)],
  [/^GET \/api\/devices$/, all(DEVICE_LIST_SCHEMA)],
  [/^POST \/api\/devices\/pairings$/, all(PAIR_GRANT_READ)],
  [/^POST \/api\/devices\/browser-window$/, all(BROWSER_WINDOW_SCHEMA)],
  [/^GET \/m\/view$/, all(MobileSnapshotSchema)],
  [/^GET \/m\/catalog\/pinned$/, all(MobileSnapshotSchema.shape.engine)],
  [/^POST \/m\/commands$/, all(MobileReplySchema)],
  [/^(POST \/m\/pair\/claim|GET \/m\/pair\/status)$/, all(PairStatusSchema)],
  [/^GET \/m\/browser\/session$/, all(BROWSER_STATUS_READ)],
  [/^POST \/m\/browser\/claim$/, all(BROWSER_CLAIM_READ)],
  [/^POST \/m\/browser-sessions\/(list|acquire|heartbeat|input|release|confirm-options|confirm)$/, all(PhoneBrowserReplySchema)],
  [/^POST \/m\/access-key\/(status|options|register)$/, all(AccessKeyReplySchema)],
];

/** How a client reads the successful answer of `method url`, or nothing when no client reads it with an importable schema. */
export function readerOf(method: string, url: string): Reader | undefined {
  const key = `${method} ${url.split('?')[0]}`;
  return READERS.find(([pattern]) => pattern.test(key))?.[1];
}

/**
 * What `reader` finds wrong in a successful `body`: the issues of its schema, as `path: message`. Empty when the client
 * reads the answer. A `withoutOk` or `result` answer without `ok: true` is wrong: the client does not read it.
 */
export function readIssues(reader: Reader, body: unknown): string[] {
  const record = body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
  if (reader.part !== 'all' && record?.ok !== true) return ['ok: la réponse n’a pas ok: true'];
  const { ok: _ok, ...withoutOk } = record ?? {};
  const read = reader.part === 'all' ? body : reader.part === 'withoutOk' ? withoutOk : record?.result;
  const parsed = reader.schema.safeParse(read);
  return parsed.success ? [] : parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`);
}

/**
 * Like `createTransport` in `mobile/src/network.ts`: the refusals of `/m/commands` that the phone and Safari read with
 * `MobileReplySchema`, and the codes they treat as an error instead. A refusal read this way marks the command `refused`
 * and applies its `view`; any other refusal leaves the command `unknown`, and the app sends it again.
 */
const COMMAND_REFUSALS = [400, 403, 409, 413, 415, 422];
const SESSION_CODES = ['space_mismatch', 'device_unauthorized', 'pairing_pending'];
/** A real phone or Safari sends its own origin: it never receives `origin_refused`, so that refusal keeps its own shape. */
const UNREAD_CODES = [...SESSION_CODES, 'origin_refused'];

/**
 * Fails when a client reads the successful answer of `method url` with a schema that rejects `body`. On a refusal, the
 * phone and Safari (`network.ts`, `browser.ts`) read no other `/m/` answer than a refused command: a refusal that still
 * reads as a success fails, so a test that reads a status from it cannot pass.
 */
export function assertClientRead(method: string, url: string, status: number, body: unknown): void {
  const reader = readerOf(method, url);
  if (!reader) return;
  const path = url.split('?')[0];
  if (status >= 200 && status < 300) {
    assert.deepEqual(readIssues(reader, body), [], `${method} ${url} : le client rejette cette réponse ${status}.`);
  } else if (path === '/m/commands') {
    const code = (body as { code?: unknown } | null)?.code;
    if (!COMMAND_REFUSALS.includes(status) || UNREAD_CODES.includes(String(code))) return;
    const refusal = MobileReplySchema.safeParse(body);
    assert.ok(refusal.success && !refusal.data.ok, `${method} ${url} : le téléphone ne lit pas ce refus ${status}.`);
  } else if (path?.startsWith('/m/')) {
    assert.notDeepEqual(readIssues(reader, body), [], `${method} ${url} : le client ne lit pas une réponse ${status}.`);
  }
}

/** `response`, after its JSON body was read as the client reads it. The body stays unread for the caller. */
export async function readAsClient(method: string, url: string, response: Response): Promise<Response> {
  if (!response.ok || !readerOf(method, url)) return response;
  assertClientRead(method, url, response.status, await response.clone().json());
  return response;
}

/**
 * Like `apply` in `mobile/src/controller.ts`: the app and Safari drop their pairing when a view names another space.
 * Checks the view of `/m/view` and the `view` of a `/m/commands` answer, accepted or refused.
 */
export function assertSameSpace(path: string, body: unknown, spaceId: string): void {
  const record = body !== null && typeof body === 'object' ? body as { spaceId?: unknown; view?: { spaceId?: unknown } } : {};
  const named = path.startsWith('/m/view') ? record.spaceId : path === '/m/commands' ? record.view?.spaceId : undefined;
  if (named !== undefined) assert.equal(named, spaceId, `${path}: the view names the space of the pairing`);
}
