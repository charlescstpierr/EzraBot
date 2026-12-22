import { test } from 'node:test';
import assert from 'node:assert/strict';
import { userMessageAuthor } from '../src/profile';
import { filterThreads, inRoom, projectThreads, roomThreadIds, type ThreadAgents, type ThreadSnapshot } from '../src/threads';

const bot = (id: string, name: string) => ({ id, name, shape: 'sprout', color: '#8de343' });
const message = (id: string, threadBotId: string, botId: string, role: 'user' | 'assistant', text: string, createdAt = '2026-11-07T02:00:00Z'): ThreadSnapshot['messages'][number] => ({ id, threadBotId, botId, role, text, createdAt });
const work = (id: string, threadBotId: string, state: ThreadSnapshot['works'][number]['state'], updatedAt = '2026-11-07T03:00:00Z'): ThreadSnapshot['works'][number] => ({ id, threadBotId, state, updatedAt });
const snapshot = (over: Partial<ThreadSnapshot> = {}): ThreadSnapshot => ({ bots: [bot('mino', 'Mino'), bot('nova', 'Nova'), bot('atlas', 'Atlas')], messages: [], works: [], ...over });
const agents = (status: ThreadAgents['missions'][number]['status']): ThreadAgents => ({
  projects: [{ id: 'project-1', name: 'Café Boréal' }],
  missions: [{ id: 'mino', projectId: 'project-1', goalRev: 3, title: 'Préparer la page de préouverture', status, updatedAt: '2026-11-07T04:00:00Z' }],
});

test('conversation shows only its own latest exchange and actual assistant authors, even for guests', () => {
  const source = snapshot({ messages: [
    message('m-2', 'mino', 'nova', 'assistant', 'Le café est prêt.\nOn ouvre demain.'),
    message('m-3', 'nova', 'atlas', 'assistant', 'Texte privé du fil Nova', '2026-11-07T05:00:00Z'),
    message('m-1', 'mino', 'mino', 'user', '@Atlas pourrais-tu relire ?', '2026-11-07T01:00:00Z'),
    message('m-0', 'mino', 'mino', 'assistant', 'Ancienne réponse', '2026-11-06T01:00:00Z'),
  ] });
  const rows = projectThreads(source);
  const mino = rows.find(row => row.key === 'conversation:mino');
  assert.ok(mino);
  assert.equal(mino.preview, 'Le café est prêt. On ouvre demain.');
  assert.deepEqual(mino.participants, [{ id: 'mino', name: 'Mino' }, { id: 'nova', name: 'Nova' }]);
  assert.equal(mino.title, 'Mino');
  assert.equal(mino.updatedAt, '2026-11-07T02:00:00Z');
  assert.equal(filterThreads([mino], 'Texte privé').length, 0);
  assert.deepEqual(source.messages.map(m => m.id), ['m-2', 'm-3', 'm-1', 'm-0']);
});

test('empty conversation has no invented exchange, date or project', () => {
  const mino = projectThreads(snapshot())[0];
  assert.equal(mino?.kind, 'conversation');
  assert.equal(mino?.preview, null);
  assert.equal(mino?.updatedAt, null);
  assert.equal(mino?.status.state, 'idle');
  assert.equal(mino?.project, null);
  assert.deepEqual(mino?.participants, [{ id: 'mino', name: 'Mino' }]);
});

test('conversation state preserves actionable work before concurrent or older completed work', () => {
  const source = snapshot({ works: [work('w1', 'mino', 'done'), work('w2', 'mino', 'running'), work('w3', 'mino', 'review'), work('w4', 'nova', 'failed')] });
  const rows = projectThreads(source);
  assert.deepEqual(rows.find(r => r.key === 'conversation:mino')?.status, { state: 'review', label: 'Votre avis attendu', group: 'attention' });
  assert.equal(rows.find(r => r.key === 'conversation:nova')?.status.state, 'failed');
  const withoutReview = projectThreads({ ...source, works: source.works.filter(w => w.id !== 'w3') });
  assert.equal(withoutReview.find(r => r.key === 'conversation:mino')?.status.state, 'running');
});

test('mission and conversation identities cannot collide and mission does not gain fictional chat metadata', () => {
  const rows = projectThreads(snapshot(), agents('review'));
  const mission = rows.find(row => row.kind === 'mission');
  assert.equal(new Set(rows.map(row => row.key)).size, rows.length);
  assert.equal(mission?.key, 'mission:mino');
  assert.equal(mission?.projectId, 'project-1');
  assert.equal(mission?.goalRev, 3);
  assert.equal(mission?.projectLabel, 'Café Boréal');
  assert.equal(mission?.preview, null);
  assert.equal(mission?.participants, null);
  assert.equal(mission?.title, 'Préparer la page de préouverture');
  assert.equal(rows[0]?.key, 'conversation:mino');
});

test('unknown mission project never borrows another project by name or position', () => {
  const source = agents('queued');
  source.projects = [{ id: 'other-project', name: 'Café Boréal' }];
  const mission = projectThreads(snapshot(), source).find(row => row.kind === 'mission');
  assert.equal(mission?.project, null);
  assert.equal(mission?.projectId, 'project-1');
  assert.equal(mission?.projectLabel, 'Projet indisponible');
});

test('mission stop requested, stopped, unknown and accepted remain distinct user-visible facts', () => {
  for (const [state, label, group] of [
    ['stopping', 'Arrêt demandé', 'working'],
    ['stopped', 'Arrêtée', 'quiet'],
    ['interrupted', 'Résultat inconnu', 'attention'],
    ['accepted', 'Validée', 'done'],
  ] satisfies [ThreadAgents['missions'][number]['status'], string, string][]) {
    const mission = projectThreads(snapshot(), agents(state)).find(row => row.kind === 'mission');
    assert.deepEqual(mission?.status, { state, label, group });
  }
});

test('search ignores accents and case and intersects the selected state filter', () => {
  const source = snapshot({ works: [work('w1', 'mino', 'done')], messages: [message('m1', 'mino', 'mino', 'user', 'Préparer le séjour à Québec')] });
  const rows = projectThreads(source, agents('running'));
  assert.deepEqual(filterThreads(rows, 'quebec', 'done').map(r => r.key), ['conversation:mino']);
  assert.deepEqual(filterThreads(rows, 'CAFE BOREAL', 'working').map(r => r.key), ['mission:mino']);
  assert.deepEqual(filterThreads(rows, 'cafe boreal', 'attention'), []);
  assert.deepEqual(filterThreads(rows, ' MÍNO ').map(r => r.key), ['conversation:mino']);
});

test('main thread stays first and remaining rows sort by recorded dates with stable ties', () => {
  const source = snapshot({ messages: [message('m1', 'nova', 'nova', 'user', 'Plus récent', '2026-11-07T05:00:00Z')] });
  const expected = ['conversation:mino', 'conversation:nova', 'mission:mino', 'conversation:atlas'];
  assert.deepEqual(projectThreads(source, agents('queued')).map(r => r.key), expected);
  assert.deepEqual(projectThreads({ ...source, bots: [...source.bots].reverse() }, agents('queued')).map(r => r.key), expected);
  const empty = projectThreads(snapshot({ bots: [bot('z', 'Z'), bot('a', 'A')] }));
  assert.deepEqual(empty.map(r => r.key), ['conversation:a', 'conversation:z']);
});

test('deleted bot gets no conversation and its preserved guest attribution stays anonymous', () => {
  const source = snapshot({ bots: [bot('mino', 'Mino')], messages: [message('m1', 'mino', 'nova', 'assistant', 'Réponse conservée')] });
  const rows = projectThreads(source);
  assert.deepEqual(rows.map(r => r.key), ['conversation:mino']);
  assert.deepEqual(rows[0]?.participants, [{ id: 'mino', name: 'Mino' }, { id: 'nova', name: 'Bot supprimé' }]);
  assert.equal(filterThreads(rows, 'Nova').length, 0);
});

test('messages sharing a recorded timestamp keep the server order for the last exchange', () => {
  const rows = projectThreads(snapshot({ messages: [
    message('z', 'mino', 'mino', 'user', 'Premier'),
    message('a', 'mino', 'mino', 'assistant', 'Dernier'),
  ] }));
  assert.equal(rows[0]?.preview, 'Dernier');
});


test('a successful later work replaces the old terminal error badge without hiding active work', () => {
  const source = snapshot({ works: [work('old', 'mino', 'failed', '2026-11-06T01:00:00Z'), work('new', 'mino', 'done', '2026-11-07T01:00:00Z')] });
  assert.equal(projectThreads(source)[0]?.status.state, 'done');
  source.works.push(work('active', 'mino', 'pending', '2026-11-07T02:00:00Z'));
  assert.equal(projectThreads(source)[0]?.status.state, 'pending');
});

/** The projection as it was before the single-pass grouping, kept as the oracle for parity. */
function quadraticProjection(source: ThreadSnapshot) {
  const time = (value: string | null) => value === null ? 0 : Date.parse(value) || 0;
  const names = new Map(source.bots.map(b => [b.id, b.name]));
  return source.bots.map(b => {
    const messages = source.messages.filter(m => m.threadBotId === b.id);
    const works = source.works.filter(w => w.threadBotId === b.id);
    const newest = [...messages].sort((x, y) => time(x.createdAt) - time(y.createdAt)).at(-1);
    const updatedAt = [...messages.map(m => m.createdAt), ...works.map(w => w.updatedAt)].sort((x, y) => time(y) - time(x))[0] ?? null;
    const participants = new Map([[b.id, b.name]]);
    for (const m of messages) if (m.role === 'assistant' && !participants.has(m.botId)) participants.set(m.botId, names.get(m.botId) ?? 'Bot supprimé');
    const state = (['review', 'running', 'pending'] as const).find(s => works.some(w => w.state === s))
      ?? [...works].sort((x, y) => time(x.updatedAt) - time(y.updatedAt)).at(-1)?.state ?? 'idle';
    return { botId: b.id, preview: newest?.text.replace(/\s+/gu, ' ').trim() || null, updatedAt, participants: [...participants.keys()], state };
  });
}

test('single-pass projection matches the per-bot filters on 50 bots and 2,000 messages with tied dates', () => {
  const bots = Array.from({ length: 50 }, (_, i) => bot(i ? `bot-${i}` : 'mino', `Bot ${i}`));
  const states = ['done', 'failed', 'cancelled', 'running', 'review', 'pending'] as const;
  const at = (n: number) => `2026-11-07T0${n % 4}:00:00${n % 3 ? 'Z' : '.000Z'}`;
  const messages = Array.from({ length: 2000 }, (_, i) => message(`m-${i}`, bots[(i * 7) % 50].id, i % 3 ? bots[(i * 11) % 50].id : 'deleted', i % 2 ? 'assistant' : 'user', `Texte ${i}\n suite`, at(i * 13)));
  const works = Array.from({ length: 400 }, (_, i) => work(`w-${i}`, bots[(i * 3) % 50].id, states[i % 6 === 5 && i % 4 ? 0 : i % 6], at(i)));
  const source = snapshot({ bots, messages, works });
  const rows = new Map(projectThreads(source).flatMap(row => row.kind === 'conversation'
    ? [[row.botId, { botId: row.botId, preview: row.preview, updatedAt: row.updatedAt, participants: row.participants.map(p => p.id), state: row.status.state }]]
    : []));
  const expected = quadraticProjection(source);
  assert.equal(rows.size, 50);
  assert.deepEqual(expected.map(row => rows.get(row.botId)), expected);
});

test('each room gets its own read-only row, apart from the main chat, the other rooms and the other Bots', () => {
  const thread = (id: string, botId: string, title: string, room = false) => ({
    id, botId, title, isDefault: id === botId, createdAt: '2026-12-21T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z', archivedAt: null, ...(room ? { room: true as const } : {}),
  });
  const inThread = (threadId: string, item: ThreadSnapshot['messages'][number]) => ({ ...item, threadId });
  const source = snapshot({
    bots: [
      { ...bot('mino', 'Mino'), threads: [thread('mino', 'mino', 'Fil principal'), thread('th-a', 'mino', 'Programme du quartier', true), thread('th-b', 'mino', 'Salon Telegram -1••••22', true), thread('th-p', 'mino', 'Recherche')] },
      { ...bot('nova', 'Nova'), threads: [thread('nova', 'nova', 'Fil principal'), thread('th-n', 'nova', 'Salon Slack C0••••NA', true)] },
    ],
    messages: [
      message('m-1', 'mino', 'mino', 'user', 'Notre répétition privée aura lieu à huit heures.', '2026-12-21T10:01:00Z'),
      inThread('th-p', message('m-2', 'mino', 'mino', 'assistant', 'Note du fil Recherche', '2026-12-21T10:02:00Z')),
      inThread('th-a', message('m-3', 'mino', 'mino', 'user', '[Telegram · Camille] À quelle heure commence le concert ?', '2026-12-21T10:03:00Z')),
      inThread('th-a', message('m-4', 'mino', 'nova', 'assistant', 'Le concert commence à dix-neuf heures.', '2026-12-21T10:04:00Z')),
      inThread('th-b', message('m-5', 'mino', 'mino', 'user', '[Telegram · Ada] Le marché ouvre-t-il dimanche ?', '2026-12-21T10:05:00Z')),
      inThread('th-n', message('m-6', 'nova', 'nova', 'assistant', 'Réponse du salon Slack', '2026-12-21T10:06:00Z')),
    ],
    works: [{ ...work('w-a', 'mino', 'running', '2026-12-21T10:07:00Z'), threadId: 'th-a' }],
  });
  const rows = projectThreads(source);
  const mino = rows.find(row => row.key === 'conversation:mino');
  assert.ok(mino?.kind === 'conversation');
  assert.equal(mino.preview, 'Note du fil Recherche', 'a private side thread still feeds the conversation of its Bot');
  assert.deepEqual(mino.participants, [{ id: 'mino', name: 'Mino' }], 'a reply in a room adds no participant to the main chat');
  assert.equal(mino.status.state, 'idle', 'work in a room never shows as work of the main chat');
  assert.equal(rows.find(row => row.key === 'conversation:nova')?.preview, null, 'the room of another Bot stays out of its conversation');

  const rooms = rows.filter(row => row.kind === 'room');
  assert.deepEqual(rooms.map(row => [row.title, row.botId, row.bot.name, row.preview, row.status.state]), [
    ['Programme du quartier', 'mino', 'Mino', 'Le concert commence à dix-neuf heures.', 'running'],
    ['Salon Slack C0••••NA', 'nova', 'Nova', 'Réponse du salon Slack', 'idle'],
    ['Salon Telegram -1••••22', 'mino', 'Mino', '[Telegram · Ada] Le marché ouvre-t-il dimanche ?', 'idle'],
  ]);
  assert.deepEqual(rooms.map(row => row.kind === 'room' && row.threadId), ['th-a', 'th-n', 'th-b']);
  assert.deepEqual(filterThreads(rows, 'quartier').map(row => row.key), ['room:th-a'], 'a renamed room is found by its new title');
  assert.deepEqual(filterThreads(rows, 'concert').map(row => row.key), ['room:th-a'], 'its exchanges never surface in the main chat');

  const roomIds = roomThreadIds(source.bots);
  assert.deepEqual(source.messages.filter(item => item.threadBotId === 'mino' && !inRoom(item, roomIds)).map(item => item.id), ['m-1', 'm-2']);
});

test('a snapshot without the room mark keeps every thread in the conversation of its Bot', () => {
  const thread = { id: 'th-old', botId: 'mino', title: 'Salon Telegram -1••••02', isDefault: false, createdAt: '2026-12-21T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z', archivedAt: null };
  const source = snapshot({
    bots: [{ ...bot('mino', 'Mino'), threads: [thread] }],
    messages: [{ ...message('m-1', 'mino', 'mino', 'user', 'Message d’un ancien PC'), threadId: 'th-old' }],
  });
  assert.deepEqual(projectThreads(source).map(row => [row.key, row.preview]), [['conversation:mino', 'Message d’un ancien PC']]);
  assert.equal(inRoom(source.messages[0]!, roomThreadIds(source.bots)), false);
});

test('a private chat kept apart is named apart from the rooms, by its mark and not by its title', () => {
  const thread = (id: string, title: string, privateChat: boolean) => ({
    id, botId: 'mino', title, isDefault: false, createdAt: '2026-12-21T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z', archivedAt: null,
    room: true as const, ...(privateChat ? { privateChat: true as const } : {}),
  });
  const rows = projectThreads({
    bots: [{ ...bot('mino', 'Mino'), threads: [thread('th-p', 'Salon du quartier', true), thread('th-r', 'Privé Telegram 51••••51', false)] }],
    messages: [], works: [],
  });
  assert.deepEqual(rows.flatMap(row => row.kind === 'room' ? [[row.threadId, row.channel]] : []), [['th-p', 'private'], ['th-r', 'room']]);
  assert.equal(userMessageAuthor({}, { name: 'Ada', photo: null }, 'private').label, 'Conversation privée');
  assert.equal(userMessageAuthor({}, { name: 'Ada', photo: null }, 'room').label, 'Salon');
});
