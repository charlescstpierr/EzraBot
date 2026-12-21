import type { MobileBot, MobileSnapshot } from './generated/mobile-protocol';
import type { MissionStatus, MissionSummary, ProjectView } from './generated/agent-protocol';

type WorkState = MobileSnapshot['works'][number]['state'];
export type ThreadFilter = 'all' | 'attention' | 'working' | 'done';
export type ThreadStatus = {
  state: WorkState | MissionStatus | 'idle';
  label: string;
  group: Exclude<ThreadFilter, 'all'> | 'quiet';
};
export type ThreadParticipant = { id: string; name: string };
type CommonRow = {
  key: string;
  title: string;
  updatedAt: string | null;
  status: ThreadStatus;
};
type Exchange = {
  botId: string;
  bot: Pick<MobileBot, 'id' | 'name' | 'shape' | 'color'>;
  project: null;
  preview: string | null;
  participants: ThreadParticipant[];
};
export type ConversationRow = CommonRow & Exchange & { kind: 'conversation'; primary: boolean };
export type ChannelThread = 'room' | 'private';
export type RoomRow = CommonRow & Exchange & { kind: 'room'; threadId: string; channel: ChannelThread };
export type MissionRow = CommonRow & {
  kind: 'mission';
  missionId: string;
  projectId: string;
  goalRev: number;
  project: Pick<ProjectView, 'id' | 'name'> | null;
  projectLabel: string;
  preview: null;
  participants: null;
};
export type ThreadRow = ConversationRow | RoomRow | MissionRow;
export type ThreadSnapshot = {
  bots: Pick<MobileBot, 'id' | 'name' | 'shape' | 'color' | 'threads'>[];
  messages: Pick<MobileSnapshot['messages'][number], 'id' | 'threadBotId' | 'threadId' | 'botId' | 'role' | 'text' | 'createdAt'>[];
  works: Pick<MobileSnapshot['works'][number], 'id' | 'threadBotId' | 'threadId' | 'state' | 'updatedAt'>[];
};
export type ThreadAgents = {
  projects: Pick<ProjectView, 'id' | 'name'>[];
  missions: Pick<MissionSummary, 'id' | 'projectId' | 'goalRev' | 'title' | 'status' | 'updatedAt'>[];
};

const conversationStatus: Record<WorkState, Omit<ThreadStatus, 'state'>> = {
  review: { label: 'Votre avis attendu', group: 'attention' },
  running: { label: 'Travail en cours', group: 'working' },
  pending: { label: 'En attente', group: 'working' },
  failed: { label: 'Échoué', group: 'attention' },
  cancelled: { label: 'Annulé', group: 'quiet' },
  done: { label: 'Terminé', group: 'done' },
};
const workPriority: WorkState[] = ['review', 'running', 'pending'];
const missionStatus: Record<MissionStatus, Omit<ThreadStatus, 'state'>> = {
  queued: { label: 'En attente', group: 'working' },
  running: { label: 'Travail en cours', group: 'working' },
  stopping: { label: 'Arrêt demandé', group: 'working' },
  review: { label: 'Votre avis attendu', group: 'attention' },
  outdated: { label: 'Objectif modifié', group: 'attention' },
  accepted: { label: 'Validée', group: 'done' },
  failed: { label: 'Échoué', group: 'attention' },
  stopped: { label: 'Arrêtée', group: 'quiet' },
  interrupted: { label: 'Résultat inconnu', group: 'attention' },
  waiting: { label: 'Décision requise', group: 'attention' },
};
const timestamp = (value: string | null) => value === null ? 0 : Date.parse(value) || 0;
const normalized = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('fr').trim();

/** How the phone names a channel thread: by its mark, never by its title. */
export const CHANNEL_THREADS = {
  room: { name: 'Salon', section: 'Salons · lecture seule', open: 'le salon', source: 'd’un salon Telegram ou Slack', target: 'le salon' },
  private: {
    name: 'Conversation privée', section: 'Conversations privées · lecture seule', open: 'la conversation privée',
    source: 'd’une conversation privée Telegram ou Slack', target: 'cette conversation',
  },
} as const satisfies Record<ChannelThread, Record<string, string>>;
export const channelThreadOf = (thread: { privateChat?: true | undefined }): ChannelThread => (thread.privateChat ? 'private' : 'room');

export function roomThreadIds(bots: readonly Pick<MobileBot, 'threads'>[]): ReadonlySet<string> {
  return new Set(bots.flatMap(bot => bot.threads?.filter(thread => thread.room).map(thread => thread.id) ?? []));
}
export const inRoom = (item: { threadId?: string }, rooms: ReadonlySet<string>) => item.threadId !== undefined && rooms.has(item.threadId);
const roomKey = (threadId: string) => `room:${threadId}`;

function groupByBotOrRoom<T extends { threadBotId: string; threadId?: string }>(items: readonly T[], rooms: ReadonlySet<string>) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = item.threadId !== undefined && rooms.has(item.threadId) ? roomKey(item.threadId) : item.threadBotId;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}
/** The last item with the greatest date, as a stable sort by date would leave it at the end. */
function latest<T>(items: readonly T[], date: (item: T) => string | null): T | undefined {
  let best: T | undefined;
  let bestTime = -Infinity;
  for (const item of items) {
    const time = timestamp(date(item));
    if (time >= bestTime) { best = item; bestTime = time; }
  }
  return best;
}

export function projectThreads(snapshot: ThreadSnapshot, agents: ThreadAgents | null = null): ThreadRow[] {
  const bots = new Map(snapshot.bots.map(bot => [bot.id, bot]));
  const rooms = roomThreadIds(snapshot.bots);
  const messagesByBotOrRoom = groupByBotOrRoom(snapshot.messages, rooms);
  const worksByBotOrRoom = groupByBotOrRoom(snapshot.works, rooms);
  const exchange = (bot: ThreadSnapshot['bots'][number], key: string): Exchange & Pick<CommonRow, 'updatedAt' | 'status'> => {
    const messages = messagesByBotOrRoom.get(key) ?? [];
    const works = worksByBotOrRoom.get(key) ?? [];
    const newest = latest(messages, message => message.createdAt);
    const dates = [...messages.map(message => message.createdAt), ...works.map(work => work.updatedAt)];
    const updatedAt = latest(dates.reverse(), date => date) ?? null;
    const participants = new Map<string, ThreadParticipant>([[bot.id, { id: bot.id, name: bot.name }]]);
    for (const message of messages) {
      if (message.role !== 'assistant' || participants.has(message.botId)) continue;
      participants.set(message.botId, { id: message.botId, name: bots.get(message.botId)?.name ?? 'Bot supprimé' });
    }
    const state = workPriority.find(state => works.some(work => work.state === state))
      ?? latest(works, work => work.updatedAt)?.state;
    return {
      botId: bot.id, bot: { id: bot.id, name: bot.name, shape: bot.shape, color: bot.color }, project: null,
      preview: newest?.text.replace(/\s+/gu, ' ').trim() || null,
      updatedAt, participants: [...participants.values()],
      status: state ? { state, ...conversationStatus[state] } : { state: 'idle', label: 'Aucun travail', group: 'quiet' },
    };
  };
  const conversations: ConversationRow[] = snapshot.bots.map(bot => ({
    ...exchange(bot, bot.id), kind: 'conversation', key: `conversation:${bot.id}`, title: bot.name, primary: bot.id === 'mino',
  }));
  const roomRows: RoomRow[] = snapshot.bots.flatMap(bot => (bot.threads ?? []).filter(thread => rooms.has(thread.id)).map(thread => ({
    ...exchange(bot, roomKey(thread.id)), kind: 'room', key: roomKey(thread.id), threadId: thread.id, title: thread.title, channel: channelThreadOf(thread),
  })));
  const projects = new Map(agents?.projects.map(project => [project.id, project]) ?? []);
  const missions: MissionRow[] = agents?.missions.map(mission => {
    const project = projects.get(mission.projectId);
    return {
      kind: 'mission', key: `mission:${mission.id}`, missionId: mission.id, projectId: mission.projectId,
      goalRev: mission.goalRev, title: mission.title, updatedAt: mission.updatedAt,
      project: project ? { id: project.id, name: project.name } : null,
      projectLabel: project?.name ?? 'Projet indisponible',
      preview: null, participants: null,
      status: { state: mission.status, ...missionStatus[mission.status] },
    };
  }) ?? [];
  return [...conversations, ...roomRows, ...missions].sort((a, b) => {
    const primaryA = a.kind === 'conversation' && a.primary;
    const primaryB = b.kind === 'conversation' && b.primary;
    return Number(primaryB) - Number(primaryA) || timestamp(b.updatedAt) - timestamp(a.updatedAt) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  });
}

export function filterThreads(rows: readonly ThreadRow[], query: string, filter: ThreadFilter = 'all'): ThreadRow[] {
  const needle = normalized(query);
  return rows.filter(row => {
    if (filter !== 'all' && row.status.group !== filter) return false;
    const searchable = row.kind === 'mission'
      ? [row.title, row.projectLabel]
      : [row.title, row.preview ?? '', ...row.participants.map(person => person.name)];
    return !needle || searchable.some(text => normalized(text).includes(needle));
  });
}
