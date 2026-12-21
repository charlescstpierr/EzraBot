import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MobileSnapshotSchema } from '../src/generated/mobile-protocol';
import { phoneActivityRows, phoneApprovalRows, phoneBotStatus, phoneMemoryRows, phoneRoutineRows, settingsEngine } from '../src/bot-page';

const work = (id: string, botId: string, state: string, updatedAt: string, proposals: object[] = []) => ({
  next: { kind: 'none', reason: '' }, lastFact: { kind: 'none' }, id, threadBotId: botId, botId, taskId: null, requestMessageId: `m_${id}`,
  state, title: `Travail ${id}`, createdAt: updatedAt, updatedAt, attempt: null, versions: [], proposals,
});
const proposal = (id: string, state: string) => ({
  id, versionId: `v_${id}`, versionN: 2, action: 'publish', destination: 'carnet', payloadSha256: 'x', state, title: `Publication ${id}`, body: 'Texte',
});
const routine = (id: string, botId: string, at: string | null) => ({
  id, botId, revision: 1, text: `Routine ${id}\nDétail`, time: '08:00', weekdays: [1, 3], zone: 'America/Toronto', endsOn: '2027-01-31', cap: 10,
  admitted: 2, state: 'active', endedBecause: null, heldOn: null, upcoming: at ? [{ kind: 'due', date: at.slice(0, 10), at, offsetMinutes: -300, repeated: false }] : [], last: null,
});
const snapshot = MobileSnapshotSchema.parse({
  schemaVersion: 1, rev: 1, spaceId: 's', erasure: 'complete', purged: { botIds: [], workIds: [] }, messages: [], tasks: [], carnet: [],
  engine: { state: 'starting' },
  bots: [{
    id: 'mino', name: 'Mino', title: '', shape: 'sprout', color: '#8de343', instructions: '', replyStyle: 'normal', contextSize: 'standard',
    choice: { model: null, effort: null, speed: 'standard' },
    memories: [{ id: 'm1', text: 'Ancien', updatedAt: '2026-12-01T10:00:00Z' }, { id: 'm2', text: 'Récent', updatedAt: '2026-12-10T10:00:00Z' }],
    memoryChars: 12, memoryScope: null,
    deletion: { messages: 0, files: 0, deliverables: 0, publications: 0, memories: 2, waiting: 0, keptReplies: 0, keptDeliverables: 0, keptMentions: 0, tasks: 0, routines: 0, subscriptions: 0 },
  }],
  works: [
    work('w1', 'mino', 'done', '2026-12-02T10:00:00Z', [proposal('p1', 'approved'), proposal('p2', 'open')]),
    work('w2', 'pixel', 'done', '2026-12-05T10:00:00Z', [proposal('p3', 'rejected')]),
    work('w3', 'mino', 'running', '2026-12-04T10:00:00Z'),
  ],
  routines: [routine('r1', 'mino', '2026-12-22T13:00:00Z'), routine('r2', 'mino', null), routine('r3', 'pixel', '2026-12-20T13:00:00Z')],
});

test('each segment of the phone Bot page lists only this Bot, newest first, with its badge', () => {
  assert.deepEqual(phoneActivityRows(snapshot, 'mino').map(r => [r.id, r.badge?.label]), [['w3', 'En cours'], ['w1', 'Terminé']]);
  assert.deepEqual(phoneApprovalRows(snapshot, 'mino').map(r => [r.id, r.badge?.label, r.workId]).sort(), [['p1', 'Approuvé', 'w1'], ['p2', 'En attente', 'w1']]);
  assert.deepEqual(phoneRoutineRows(snapshot, 'mino').map(r => [r.id, r.title, r.detail]), [['r1', 'Routine r1', 'lun. mer. · 08:00'], ['r2', 'Routine r2', 'lun. mer. · 08:00']]);
  assert.deepEqual(phoneMemoryRows(snapshot.bots[0]!).map(r => r.title), ['Récent', 'Ancien']);
});

test('the status says what the Bot does now, « Connecté » at rest, and the PC out of reach first', () => {
  assert.deepEqual(phoneBotStatus(snapshot, 'mino', true), { busy: true, waiting: false, text: 'Travail en cours' });
  assert.deepEqual(phoneBotStatus(snapshot, 'pixel', true), { busy: false, waiting: false, text: 'Connecté' });
  assert.deepEqual(phoneBotStatus(snapshot, 'mino', false), { busy: false, waiting: false, text: 'Ordinateur hors ligne' });
});

test('a Bot whose memory moved to Honcho lists no local memory on the phone', () => {
  assert.deepEqual(phoneMemoryRows({ ...snapshot.bots[0]!, memoryScope: { label: 'Projet', state: 'active' } }), []);
});

test('the model settings of a Bot offer the default catalog only when it follows the default engine', () => {
  const ready = (id: string) => MobileSnapshotSchema.shape.engine.parse({ state: 'ready', account: 'chatgpt', models: [{ id, displayName: id, isDefault: true, efforts: [], defaultEffort: 'low', speeds: [] }] });
  const codex = ready('codex-test');
  const opus = ready('opus-test');
  const view = { ...snapshot, engine: codex };
  const mino = view.bots[0]!;
  assert.equal(settingsEngine(view, mino, null, true), codex, 'a PC that sends no pin');
  assert.equal(settingsEngine(view, { ...mino, engine: null }, null, true), codex);
  const claude = { ...mino, engine: 'claude' as const };
  const read = { spaceId: 's', botId: 'mino', engine: 'claude' as const, catalog: opus };
  assert.equal(settingsEngine(view, claude, read, true), opus);
  assert.equal(settingsEngine(view, claude, read, false).state, 'unavailable', 'a disconnected phone cannot reuse an earlier read');
  for (const other of [null, { ...read, engine: 'codex' as const }, { ...read, botId: 'nova' }, { ...read, spaceId: 'autre' }]) {
    assert.deepEqual(settingsEngine(view, claude, other, true), { state: 'starting' }, JSON.stringify(other));
  }
});
