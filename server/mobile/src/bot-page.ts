import type { MobileBot, MobileEngine, MobileRoutine, MobileSnapshot, MobileWork } from './generated/mobile-protocol';

/** The five parts of a Bot page, in the order of its icon bar. */
export const BOT_SEGMENTS = [
  { id: 'activity', label: 'Activité' },
  { id: 'approvals', label: 'Approbations' },
  { id: 'browser', label: 'Navigateur' },
  { id: 'routines', label: 'Routines' },
  { id: 'memory', label: 'Mémoire' },
] as const;
export type BotSegment = (typeof BOT_SEGMENTS)[number]['id'];

export type Tone = 'success' | 'danger' | 'waiting' | 'active' | 'neutral';
export type Badge = { label: string; tone: Tone };

/** One line of a segment and what its detail sheet shows. Read from the PC snapshot only. */
export type PhoneBotRow = {
  id: string;
  title: string;
  detail: string;
  /** ISO date, or null when the snapshot gives none. */
  date: string | null;
  /** What the date is, when it is not the date of the fact itself. */
  dateLabel?: string;
  badge: Badge | null;
  body: string;
  /** The result to open on the phone, where its decisions already live. */
  workId?: string;
  routine?: MobileRoutine;
  memory?: true;
};

const byDate = (a: PhoneBotRow, b: PhoneBotRow) => (b.date ?? '').localeCompare(a.date ?? '') || a.id.localeCompare(b.id);

const WORK_BADGES: Record<MobileWork['state'], Badge> = {
  pending: { label: 'En attente', tone: 'active' },
  running: { label: 'En cours', tone: 'active' },
  review: { label: 'À examiner', tone: 'waiting' },
  done: { label: 'Terminé', tone: 'success' },
  failed: { label: 'Échec', tone: 'danger' },
  cancelled: { label: 'Annulé', tone: 'neutral' },
};
const STAGES: Record<string, string> = { starting: 'Démarrage', thinking: 'Réflexion en cours', writing: 'Rédaction en cours' };

function activity(work: MobileWork): string {
  if (work.attempt?.state === 'running') return STAGES[work.attempt.stage ?? ''] ?? 'Tentative en cours';
  if (work.state === 'pending') return 'En attente';
  if (work.state === 'running') return 'Travail en cours';
  const version = work.versions.at(-1);
  return version ? `Document · version ${version.n}` : 'Réponse dans le fil';
}

/**
 * What the Bot does now, « Connecté » while it waits, or the PC being out of reach. `waiting` marks a request that has
 * not started yet, so a card can tell it apart from work in progress.
 */
export function phoneBotStatus(snapshot: Pick<MobileSnapshot, 'works'>, botId: string, online: boolean): { busy: boolean; waiting: boolean; text: string } {
  if (!online) return { busy: false, waiting: false, text: 'Ordinateur hors ligne' };
  const mine = snapshot.works.filter(work => work.botId === botId);
  const running = mine.find(work => work.state === 'running');
  if (running) return { busy: true, waiting: false, text: activity(running) };
  if (mine.some(work => work.state === 'pending')) return { busy: true, waiting: true, text: 'Demande en attente' };
  return { busy: false, waiting: false, text: 'Connecté' };
}

export function phoneActivityRows(snapshot: Pick<MobileSnapshot, 'works'>, botId: string): PhoneBotRow[] {
  return snapshot.works
    .filter(work => work.botId === botId)
    .map(work => ({
      id: work.id,
      title: work.title.trim() || 'Demande sans titre',
      detail: activity(work),
      date: work.updatedAt,
      badge: WORK_BADGES[work.state],
      body: work.next.kind === 'retry' ? activity(work) : work.next.reason || activity(work),
      workId: work.id,
    }))
    .sort(byDate);
}

const PUBLICATION_BADGES: Record<MobileWork['proposals'][number]['state'], Badge> = {
  open: { label: 'En attente', tone: 'waiting' },
  approved: { label: 'Approuvé', tone: 'success' },
  rejected: { label: 'Refusé', tone: 'danger' },
  stale: { label: 'Périmé', tone: 'neutral' },
};

/**
 * The publications to the Carnet this Bot asked to approve. The phone does not receive the service actions: they are
 * approved on the PC. The decision stays in the result, with its existing checks.
 */
export function phoneApprovalRows(snapshot: Pick<MobileSnapshot, 'works'>, botId: string): PhoneBotRow[] {
  return snapshot.works
    .filter(work => work.botId === botId)
    .flatMap(work => work.proposals.map(proposal => ({
      id: proposal.id,
      title: proposal.title.trim() || work.title.trim() || 'Publication',
      detail: `Publication au carnet · version ${proposal.versionN}`,
      date: work.updatedAt,
      dateLabel: 'Mis à jour',
      badge: PUBLICATION_BADGES[proposal.state],
      body: `Version ${proposal.versionN} proposée pour le carnet.`,
      workId: work.id,
    })))
    .sort(byDate);
}

const WEEKDAYS = ['lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.', 'dim.'];
const ROUTINE_BADGES: Record<MobileRoutine['state'], Badge> = {
  inactive: { label: 'Inactive', tone: 'neutral' },
  active: { label: 'Active', tone: 'success' },
  paused: { label: 'En pause', tone: 'neutral' },
  held: { label: 'À vérifier', tone: 'waiting' },
  ended: { label: 'Terminée', tone: 'neutral' },
};

export function phoneRoutineSchedule(routine: Pick<MobileRoutine, 'time' | 'weekdays' | 'repeat'>): string {
  const days = routine.weekdays.length === 7 ? 'Chaque jour' : routine.weekdays.map(day => WEEKDAYS[day - 1]).join(' ');
  if (routine.repeat?.kind === 'interval') return `${days} · toutes les ${routine.repeat.everyMinutes} min dès ${routine.time}`;
  if (routine.repeat?.kind === 'cron') return `${days} · selon ${routine.repeat.expression}`;
  return `${days} · ${routine.time}`;
}

export function phoneRoutineRows(snapshot: Pick<MobileSnapshot, 'routines'>, botId: string): PhoneBotRow[] {
  return (snapshot.routines ?? [])
    .filter(routine => routine.botId === botId)
    .map(routine => {
      const next = routine.upcoming.find(slot => slot.kind === 'due');
      return {
        id: routine.id,
        title: routine.text.split('\n')[0]?.trim() || 'Routine',
        detail: phoneRoutineSchedule(routine),
        date: next?.kind === 'due' ? next.at : null,
        dateLabel: 'Prochain passage',
        badge: ROUTINE_BADGES[routine.state],
        body: [
          routine.text,
          routine.heldOn ? `${routine.heldOn.label} La vérification et la reprise se font sur l’ordinateur.` : '',
          `${routine.admitted} sur ${routine.cap} demandes faites.`,
        ].filter(Boolean).join('\n'),
        routine,
      };
    })
    .sort((a, b) => (a.date ?? '￿').localeCompare(b.date ?? '￿') || a.id.localeCompare(b.id));
}

/** Local memories. A Bot with a Honcho project shows none: its memory is managed on the PC. */
export function phoneMemoryRows(bot: Pick<MobileBot, 'memories' | 'memoryScope'>): PhoneBotRow[] {
  if (bot.memoryScope) return [];
  return bot.memories
    .map(memory => ({
      id: memory.id,
      title: memory.text,
      detail: 'Souvenir local',
      date: memory.updatedAt,
      dateLabel: 'Mis à jour',
      badge: null,
      body: memory.text,
      memory: true as const,
    }))
    .sort(byDate);
}

/** A short date in French, as the PC shows it: the hour today, the day and the hour otherwise. */
export function shortDate(iso: string, now = new Date()): string {
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return '';
  return value.toLocaleString('fr-CA', {
    hour: '2-digit',
    minute: '2-digit',
    ...(value.toDateString() === now.toDateString() ? {} : { day: 'numeric', month: 'short' }),
    ...(value.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

export type PinnedRead = { spaceId: string; botId: string; engine: NonNullable<MobileBot['engine']>; catalog: MobileEngine };

export function settingsEngine(snapshot: MobileSnapshot, bot: MobileBot, read: PinnedRead | null, online: boolean): MobileEngine {
  if (!bot.engine) return snapshot.engine;
  if (!online) return { state: 'unavailable', message: 'Catalogue indisponible.' };
  const same = read?.spaceId === snapshot.spaceId && read.botId === bot.id && read.engine === bot.engine;
  return same ? read.catalog : { state: 'starting' };
}
