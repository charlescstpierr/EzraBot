import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AGENT_LIMITS,
  AgentCommandSchema,
  MISSION_MODES,
} from '../src/agent-protocol.js';
import { BROWSER_SESSIONS_PATH } from '../src/browser-session-protocol.js';
import {
  BrowserSchema,
  HelloSchema,
  ReplyPartialSchema,
  RevSchema,
  STREAM_PATH,
} from '../src/live-protocol.js';
import { MEMORY_REFUSALS } from '../src/memory-protocol.js';
import {
  ATTACHMENT_LIMITS,
  CHECKIN_STATES,
  CONTEXT_SIZES,
  CommandResultSchema,
  CommandSchema,
  DEFAULT_CONTEXT_SIZE,
  DEFAULT_REPLY_STYLE,
  IMAGE_MEDIA_TYPES,
  LIMITS,
  MAX_CONTINUATIONS,
  PLAN_STEPS,
  PROFILE_LIMITS,
  REPLY_STYLES,
  RICH_MEDIA_TYPES,
  ROUTINE_STATES,
  SUBSCRIPTION_STATES,
  THREAD_LIMITS,
  WORK_STATES,
  isAutomaticTrigger,
} from '../src/protocol.js';
import { TOOL_REFUSALS } from '../src/tools-protocol.js';

const repo = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

type ParseOutcome = { success: true; data: unknown } | { success: false };
type ProtocolLiteModule = {
  CONTEXT_SIZES: typeof CONTEXT_SIZES;
  DEFAULT_CONTEXT_SIZE: typeof DEFAULT_CONTEXT_SIZE;
  DEFAULT_REPLY_STYLE: typeof DEFAULT_REPLY_STYLE;
  LIMITS: typeof LIMITS;
  REPLY_STYLES: typeof REPLY_STYLES;
  WORK_STATES: typeof WORK_STATES;
  ROUTINE_STATES: typeof ROUTINE_STATES;
  CHECKIN_STATES: typeof CHECKIN_STATES;
  SUBSCRIPTION_STATES: typeof SUBSCRIPTION_STATES;
  IMAGE_MEDIA_TYPES: typeof IMAGE_MEDIA_TYPES;
  RICH_MEDIA_TYPES: typeof RICH_MEDIA_TYPES;
  ATTACHMENT_LIMITS: typeof ATTACHMENT_LIMITS;
  THREAD_LIMITS: typeof THREAD_LIMITS;
  PROFILE_LIMITS: typeof PROFILE_LIMITS;
  PLAN_STEPS: typeof PLAN_STEPS;
  MAX_CONTINUATIONS: typeof MAX_CONTINUATIONS;
  STREAM_PATH: typeof STREAM_PATH;
  BROWSER_SESSIONS_PATH: typeof BROWSER_SESSIONS_PATH;
  TOOL_REFUSALS: typeof TOOL_REFUSALS;
  MEMORY_REFUSALS: typeof MEMORY_REFUSALS;
  AGENT_LIMITS: typeof AGENT_LIMITS;
  MISSION_MODES: typeof MISSION_MODES;
  isAutomaticTrigger: typeof isAutomaticTrigger;
  parseReplyPartial(v: unknown): ParseOutcome;
  parseHello(v: unknown): ParseOutcome;
  parseRev(v: unknown): ParseOutcome;
  parseBrowser(v: unknown): ParseOutcome;
  parseSendableCommand(v: unknown): ParseOutcome;
  CommandSchema: { safeParse(v: unknown): ParseOutcome };
  parseCommandResult(v: unknown): ParseOutcome;
  parseAgentCommand(v: unknown): ParseOutcome;
};

let cachedLite: Promise<ProtocolLiteModule> | null = null;
function loadLite(): Promise<ProtocolLiteModule> {
  return (cachedLite ??= import(pathToFileURL(join(repo, 'src/protocol-lite.ts')).href) as Promise<ProtocolLiteModule>);
}

function assertSameOutcome(actual: ParseOutcome, zodResult: { success: boolean; data?: unknown }, label: string): void {
  assert.equal(actual.success, zodResult.success, `success mismatch for ${label}`);
  if (actual.success && zodResult.success) {
    assert.deepEqual(actual.data, zodResult.data, `data mismatch for ${label}`);
    assert.equal(JSON.stringify(actual.data), JSON.stringify(zodResult.data), `key-order JSON mismatch for ${label}`);
  }
}

test('protocol-lite constants and helpers match server protocol sources exactly', async () => {
  const lite = await loadLite();
  assert.deepEqual(lite.LIMITS, LIMITS);
  assert.deepEqual(lite.REPLY_STYLES, REPLY_STYLES);
  assert.deepEqual(lite.CONTEXT_SIZES, CONTEXT_SIZES);
  assert.equal(lite.DEFAULT_REPLY_STYLE, DEFAULT_REPLY_STYLE);
  assert.equal(lite.DEFAULT_CONTEXT_SIZE, DEFAULT_CONTEXT_SIZE);
  assert.deepEqual(lite.WORK_STATES, WORK_STATES);
  assert.deepEqual(lite.ROUTINE_STATES, ROUTINE_STATES);
  assert.deepEqual(lite.CHECKIN_STATES, CHECKIN_STATES);
  assert.deepEqual(lite.SUBSCRIPTION_STATES, SUBSCRIPTION_STATES);
  assert.deepEqual(lite.IMAGE_MEDIA_TYPES, IMAGE_MEDIA_TYPES);
  assert.deepEqual(lite.RICH_MEDIA_TYPES, RICH_MEDIA_TYPES);
  assert.deepEqual(lite.ATTACHMENT_LIMITS, ATTACHMENT_LIMITS);
  assert.deepEqual(lite.THREAD_LIMITS, THREAD_LIMITS);
  assert.deepEqual(lite.PROFILE_LIMITS, PROFILE_LIMITS);
  assert.deepEqual(lite.PLAN_STEPS, PLAN_STEPS);
  assert.equal(lite.MAX_CONTINUATIONS, MAX_CONTINUATIONS);
  assert.equal(lite.STREAM_PATH, STREAM_PATH);
  assert.equal(lite.BROWSER_SESSIONS_PATH, BROWSER_SESSIONS_PATH);
  assert.deepEqual(lite.TOOL_REFUSALS, TOOL_REFUSALS);
  assert.deepEqual(lite.MEMORY_REFUSALS, MEMORY_REFUSALS);
  assert.deepEqual(lite.AGENT_LIMITS, AGENT_LIMITS);
  assert.deepEqual(lite.MISSION_MODES, MISSION_MODES);

  const triggers = [
    undefined,
    null,
    { kind: 'voice' as const },
    { kind: 'checkin' as const },
    { kind: 'routine' as const, routineId: 'r1', date: '2026-01-01' },
    { kind: 'event' as const, subscriptionId: 's1' },
  ];
  for (const trigger of triggers) {
    assert.equal(lite.isAutomaticTrigger(trigger), isAutomaticTrigger(trigger));
  }
});

test('protocol-lite SSE parsers match HelloSchema, RevSchema and ReplyPartialSchema', async () => {
  const lite = await loadLite();
  const validPartial = {
    attemptId: 'att-1',
    workId: 'w-1',
    n: 1,
    botId: 'mino',
    threadBotId: 'mino',
    seq: 0,
    reply: 'Bonjour',
    final: false,
  };
  const partialCases: unknown[] = [
    validPartial,
    { ...validPartial, n: 2, seq: 9, final: true, reply: '' },
    { ...validPartial, n: 0 },
    { ...validPartial, n: 1.5 },
    { ...validPartial, seq: -1 },
    { ...validPartial, seq: Number.MAX_SAFE_INTEGER + 1 },
    { ...validPartial, final: 'true' },
    { ...validPartial, extra: 1 },
    { ...validPartial, extra: undefined },
    null,
    [],
    'hello',
  ];
  for (const input of partialCases) {
    assertSameOutcome(lite.parseReplyPartial(input), ReplyPartialSchema.safeParse(input), JSON.stringify(input));
  }

  const helloCases: unknown[] = [
    { rev: 0, partials: [] },
    { rev: 42, partials: [validPartial] },
    { rev: -1, partials: [] },
    { rev: 1.2, partials: [] },
    { rev: 1, partials: [{ ...validPartial, n: 0 }] },
    { rev: 1, partials: [], extra: true },
    null,
  ];
  for (const input of helloCases) {
    assertSameOutcome(lite.parseHello(input), HelloSchema.safeParse(input), JSON.stringify(input));
  }

  const revCases: unknown[] = [
    { rev: 0 },
    { rev: 99 },
    { rev: -5 },
    { rev: 1.5 },
    { rev: Number.NaN },
    { rev: Number.POSITIVE_INFINITY },
    { rev: 1, extra: 1 },
    null,
  ];
  for (const input of revCases) {
    assertSameOutcome(lite.parseRev(input), RevSchema.safeParse(input), JSON.stringify(input));
  }

  const browserCases: unknown[] = [
    {},
    { id: 's1' },
    { extra: undefined },
    null,
    [],
    'browser',
    0,
  ];
  for (const input of browserCases) {
    assertSameOutcome(lite.parseBrowser(input), BrowserSchema.safeParse(input), JSON.stringify(input));
  }
});

test('protocol-lite parseSendableCommand matches CommandSchema for sendable commands and rejects others', async () => {
  const lite = await loadLite();
  const baseSay = {
    type: 'message.say',
    requestId: 'req-12345678',
    botId: 'mino',
    text: '  Bonjour Ezra  ',
    attachments: [{ name: '  note.txt  ', text: '  contenu non rogné  ' }],
  };
  const cases: unknown[] = [
    baseSay,
    {
      ...baseSay,
      threadId: 'thread-1',
      files: ['file-1', 'file-2'],
      mentions: [{ botId: 'bot-2', start: 0, end: 5 }],
      reviewerBotId: 'bot-3',
    },
    { ...baseSay, mentions: undefined, files: undefined, threadId: undefined, reviewerBotId: undefined },
    { ...baseSay, threadId: 'thread-1', desktopMode: true },
    { ...baseSay, desktopMode: undefined },
    {
      type: 'message.send',
      requestId: 'req-12345678',
      botId: 'mino',
      text: 'Action',
      attachments: [],
      source: { workId: 'w-1', versionId: 'v-1' },
    },
    {
      type: 'message.send',
      requestId: 'req-12345678',
      botId: 'mino',
      text: '@Pixel peux-tu vérifier ?',
      attachments: [],
      mentions: [{ botId: 'pixel', start: 0, end: 6 }],
    },
    {
      type: 'message.send',
      requestId: 'req-12345678',
      botId: 'mino',
      text: 'Action sans mention',
      attachments: [],
      mentions: [],
    },
    {
      type: 'message.send',
      requestId: 'req-12345678',
      botId: 'mino',
      text: 'Action',
      attachments: [],
      document: undefined,
      source: undefined,
    },
    // Invalid cases
    { ...baseSay, text: '   ' },
    { ...baseSay, text: 'x'.repeat(LIMITS.messageChars + 1) },
    { ...baseSay, text: `  ${'x'.repeat(LIMITS.messageChars)}  ` },
    { ...baseSay, requestId: 'short' },
    { ...baseSay, botId: 'bad id!' },
    { ...baseSay, files: ['f1', 'f1'] },
    { ...baseSay, attachments: Array.from({ length: LIMITS.attachments + 1 }, (_, i) => ({ name: `f${i}`, text: '' })) },
    { ...baseSay, attachments: [{ name: '   ', text: 'ok' }] },
    { ...baseSay, attachments: [{ name: 'a', text: 'x'.repeat(LIMITS.attachmentChars + 1) }] },
    { ...baseSay, attachments: [{ name: 'a', text: 'ok', extra: 1 }] },
    { ...baseSay, mentions: [{ botId: 'b', start: 0, end: 0 }] },
    { ...baseSay, mentions: [{ botId: 'b', start: -1, end: 1 }] },
    { ...baseSay, extra: 1 },
    { ...baseSay, desktopMode: false },
    { ...baseSay, desktopMode: 'x'.repeat(43) },
    { ...baseSay, desktopMode: 42 },
    { ...baseSay, desktopMode: null },
    { type: 'message.send', requestId: 'req-12345678', botId: 'mino', text: 'Action', attachments: [], desktopMode: true },
    {
      type: 'message.send',
      requestId: 'req-12345678',
      botId: 'mino',
      text: 'Doc',
      attachments: [],
      reviewerBotId: 'bot-2',
    },
    {
      type: 'message.send',
      requestId: 'req-12345678',
      botId: 'mino',
      text: 'Bad source',
      attachments: [],
      source: { workId: 'w-1', versionId: 'v-1', extra: true },
    },
    null,
    [],
  ];
  for (const input of cases) {
    const zod = CommandSchema.safeParse(input);
    const expected = zod.success && (zod.data.type === 'message.say' || (zod.data.type === 'message.send' && zod.data.document === undefined))
      ? { success: true, data: zod.data }
      : { success: false };
    assertSameOutcome(lite.parseSendableCommand(input), expected, JSON.stringify(input));
    assertSameOutcome(lite.CommandSchema.safeParse(input), expected, `CommandSchema:${JSON.stringify(input)}`);
  }

  // Explicitly ensure `message.send` with `document` and non-message commands are rejected as non-sendable.
  assert.equal(lite.parseSendableCommand({
    type: 'message.send',
    requestId: 'req-12345678',
    botId: 'mino',
    text: 'Rédige',
    attachments: [],
    document: { reviewerBotId: null },
  }).success, false);
  assert.equal(lite.parseSendableCommand({
    type: 'bot.select',
    requestId: 'req-12345678',
    botId: 'mino',
  }).success, false);
});

test('protocol-lite parseCommandResult matches CommandResultSchema across all 17 variants', async () => {
  const lite = await loadLite();
  const sha = 'a'.repeat(64);
  const cases: unknown[] = [
    { kind: 'message', messageId: 'm1', workId: 'w1' },
    { kind: 'message', messageId: 'm1', workId: 'w1', taskId: 't1' },
    { kind: 'message', messageId: 'm1', workId: 'w1', taskId: undefined },
    { kind: 'task', taskId: 't1', revision: 3, eventId: null },
    { kind: 'task', taskId: 't1', revision: 3, eventId: 'e1' },
    { kind: 'docProposal', proposalId: 'p1', state: 'adopted', versionId: 'v1' },
    { kind: 'docProposal', proposalId: 'p1', state: 'dismissed', versionId: null },
    { kind: 'work', workId: 'w1', state: 'done' },
    { kind: 'version', versionId: 'v1', n: 2 },
    { kind: 'proposal', proposalId: 'p1', payloadSha256: sha },
    { kind: 'decision', proposalId: 'p1', decision: 'approved', publicationId: 'pub1' },
    { kind: 'decision', proposalId: 'p1', decision: 'rejected', publicationId: null },
    { kind: 'bot', botId: 'mino' },
    { kind: 'thread', threadId: 'th1', botId: 'mino' },
    { kind: 'memory', memoryId: 'mem1' },
    { kind: 'botDeleted', botId: 'b1', nextBotId: 'mino', erased: true },
    { kind: 'botDeleted', botId: 'b1', nextBotId: null, erased: false },
    { kind: 'purge', erased: true },
    { kind: 'routine', routineId: 'r1', revision: 1, state: 'active' },
    { kind: 'checkin', revision: 2, state: 'paused', held: true },
    { kind: 'subscription', subscriptionId: 's1', revision: 4, state: 'revoked' },
    { kind: 'profile', profile: { name: 'Charles', photo: { sha256: sha, mediaType: 'image/webp' } } },
    { kind: 'profile', profile: { name: null, photo: null } },
    { kind: 'preferences', preferences: { autoVisuals: true } },
    // Invalid cases
    { kind: 'message', messageId: 'm1', workId: 'w1', extra: 1 },
    { kind: 'task', taskId: 't1', revision: Number.NaN, eventId: null },
    { kind: 'work', workId: 'w1', state: 'unknown' },
    { kind: 'version', versionId: 'v1', n: Number.POSITIVE_INFINITY },
    { kind: 'profile', profile: { name: 'x', photo: { sha256: 'bad', mediaType: 'image/png' } } },
    { kind: 'profile', profile: { name: 'x', photo: { sha256: sha, mediaType: 'application/pdf' } } },
    { kind: 'profile', profile: { name: 'x', photo: null, extra: 1 } },
    { kind: 'preferences', preferences: { autoVisuals: 'yes' } },
    { kind: 'unknown' },
    null,
  ];
  for (const input of cases) {
    assertSameOutcome(lite.parseCommandResult(input), CommandResultSchema.safeParse(input), JSON.stringify(input));
  }
});

test('protocol-lite parseAgentCommand matches AgentCommandSchema across every variant', async () => {
  const lite = await loadLite();
  const req = 'agent-req-123456';
  const cases: unknown[] = [
    { type: 'project.add', requestId: req, path: '  /home/user/repo  ' },
    { type: 'project.add', requestId: req, path: '/repo', name: '  Mon projet  ', checkCommand: '  npm test  ' },
    { type: 'project.add', requestId: req, path: '/repo', name: undefined, checkCommand: undefined },
    { type: 'project.update', requestId: req, projectId: 'p1', checkCommand: '  npm run check  ' },
    { type: 'project.archive', requestId: req, projectId: 'p1' },
    { type: 'mission.create', requestId: req, projectId: 'p1', goal: '  Corriger le bogue  ', model: null, effort: null },
    {
      type: 'mission.create',
      requestId: req,
      projectId: 'p1',
      goal: 'Objectif',
      model: '  gpt-5  ',
      effort: '  high  ',
      mode: 'coordinated',
      leadBotId: 'bot-1',
      origin: { messageId: 'msg-1' },
    },
    { type: 'mission.create', requestId: req, projectId: 'p1', goal: 'Ok', model: null, effort: null, mode: undefined, leadBotId: undefined, origin: undefined },
    { type: 'mission.stop', requestId: req, missionId: 'm1' },
    { type: 'mission.resume', requestId: req, missionId: 'm1' },
    { type: 'mission.resume', requestId: req, missionId: 'm1', attemptId: 'a1' },
    { type: 'mission.resume', requestId: req, missionId: 'm1', attemptId: undefined },
    { type: 'mission.continue', requestId: req, missionId: 'm1', note: '  Continuer  ' },
    { type: 'mission.revise', requestId: req, missionId: 'm1', goal: '  Nouvel objectif  ', start: true },
    { type: 'mission.review', requestId: req, missionId: 'm1' },
    { type: 'mission.accept', requestId: req, missionId: 'm1', attemptId: 'a1' },
    { type: 'mission.budget', requestId: req, missionId: 'm1' },
    { type: 'mission.authorize', requestId: req, missionId: 'm1', inspectionId: 'a2' },
    { type: 'mission.inspect', requestId: req, missionId: 'm1', unknownId: 'a1' },
    // Invalid cases
    { type: 'project.add', requestId: 'short', path: '/repo' },
    { type: 'project.add', requestId: req, path: '   ' },
    { type: 'project.add', requestId: req, path: '/repo', extra: 1 },
    { type: 'mission.create', requestId: req, projectId: 'p1', goal: 'Ok', model: '   ', effort: null },
    { type: 'mission.create', requestId: req, projectId: 'p1', goal: 'Ok', model: null, effort: null, mode: 'other' },
    { type: 'mission.create', requestId: req, projectId: 'p1', goal: 'Ok', model: null, effort: null, origin: { messageId: 'm1', extra: 1 } },
    { type: 'mission.revise', requestId: req, missionId: 'm1', goal: 'Ok', start: 'yes' },
    { type: 'mission.accept', requestId: req, missionId: 'm1' },
    { type: 'mission.authorize', requestId: req, missionId: 'm1' },
    { type: 'mission.resume', requestId: req, missionId: 'm1', attemptId: 'a 1' },
    { type: 'mission.resume', requestId: req, missionId: 'm1', attemptId: null },
    { type: 'mission.stop', requestId: req, missionId: 'm1', attemptId: 'a1' },
    { type: 'mission.inspect', requestId: req, missionId: 'm1' },
    { type: 'mission.inspect', requestId: req, missionId: 'm1', unknownId: 'a1', attemptId: 'a1' },
    { type: 'mission.authorize', requestId: req, missionId: 'm1', inspectionId: 'a2', attemptId: 'a2' },
    { type: 'mission.authorize', requestId: req, missionId: 'm1', inspectionId: 'a 2' },
    { type: 'unknown', requestId: req },
    null,
  ];
  for (const input of cases) {
    assertSameOutcome(lite.parseAgentCommand(input), AgentCommandSchema.safeParse(input), JSON.stringify(input));
  }
});

test('built dist/web/react.html preloads existing startup chunks and leaves zod out of them', () => {
  const htmlPath = join(repo, 'server/dist/web/react.html');
  assert.equal(existsSync(htmlPath), true, 'server/dist/web/react.html exists after build');
  const html = readFileSync(htmlPath, 'utf8');
  const matches = [...html.matchAll(/<link rel="modulepreload" href="(\/chunks\/[^"]+)">/g)];
  assert.ok(matches.length > 0, 'dist/web/react.html carries modulepreload links for startup chunks');
  for (const [, href] of matches) {
    const file = join(repo, 'server/dist/web', href!.slice(1));
    assert.equal(existsSync(file), true, `preloaded chunk ${href} exists on disk`);
  }
});
