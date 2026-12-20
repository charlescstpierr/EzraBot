import type { BotView, RoutineView, WorkView } from "../../server/src/protocol";
import type { BrowserSessionView } from "../../server/src/browser-session-protocol";
import type { PcView, ToolProposalView } from "../../server/src/tools-protocol";
import type { Route } from "../port";
import { activity } from "../results/model";

export { SEGMENTS, type SegmentId } from "./segments";

export type Tone = "success" | "danger" | "waiting" | "active" | "neutral";
export type Badge = { label: string; tone: Tone };

/** One line of a segment, and what its detail sheet shows. Built from the served views only. */
export type BotRow = {
  id: string;
  title: string;
  detail: string;
  /** ISO date shown under the line and in the sheet, or null when the server gives none. */
  date: string | null;
  /** What the date is, when it is not the date of the fact itself. */
  dateLabel?: string;
  badge: Badge | null;
  /** The text of the detail sheet. */
  body: string;
  /** Where the sheet leads. Decisions stay where they are made today: the sheet only opens them. */
  links: { label: string; to: Route }[];
};

const byDate = (a: BotRow, b: BotRow) =>
  (b.date ?? "").localeCompare(a.date ?? "") || a.id.localeCompare(b.id);

const WORK_BADGES: Record<WorkView["state"], Badge> = {
  pending: { label: "En attente", tone: "active" },
  running: { label: "En cours", tone: "active" },
  review: { label: "À examiner", tone: "waiting" },
  done: { label: "Terminé", tone: "success" },
  failed: { label: "Échec", tone: "danger" },
  cancelled: { label: "Annulé", tone: "neutral" },
};

/**
 * What the Bot does now, or « Connecté » when it waits for a request. `waiting` marks a request that has not started
 * yet, so a card can tell it apart from work in progress.
 */
export function botStatus(
  view: Pick<PcView, "works" | "engine">,
  bot: Pick<BotView, "id" | "engine">,
): { busy: boolean; waiting: boolean; text: string } {
  const mine = view.works.filter((work) => work.botId === bot.id);
  const running = mine.find((work) => work.state === "running");
  if (running) return { busy: true, waiting: false, text: activity(running) };
  if (mine.some((work) => work.state === "pending"))
    return { busy: true, waiting: true, text: "Demande en attente" };
  if (!bot.engine && view.engine.state === "unavailable")
    return { busy: false, waiting: false, text: "Moteur indisponible" };
  if (!bot.engine && view.engine.state === "starting")
    return { busy: false, waiting: false, text: "Démarrage du moteur" };
  return { busy: false, waiting: false, text: "Connecté" };
}

/** The requests this Bot answered or works on, newest first. */
export function activityRows(
  view: Pick<PcView, "works">,
  botId: string,
): BotRow[] {
  return view.works
    .filter((work) => work.botId === botId)
    .map((work): BotRow => {
      const links: BotRow["links"] = [
        {
          label: "Voir dans le fil",
          to: {
            page: "chat",
            botId: work.threadBotId,
            messageId: work.requestMessageId,
          },
        },
      ];
      if (work.versions.length)
        links.push({
          label: "Ouvrir le document",
          to: { page: "document", workId: work.id },
        });
      const next = work.next.kind === "retry" ? "" : work.next.reason;
      const version = work.versions.at(-1);
      let detail = "Réponse dans le fil";
      if (work.state === "running" || work.state === "pending")
        detail = activity(work);
      else if (version) detail = `Document · version ${version.n}`;
      return {
        id: work.id,
        title: work.title.trim() || "Demande sans titre",
        detail,
        date: work.updatedAt,
        badge: WORK_BADGES[work.state],
        body: next || activity(work),
        links,
      };
    })
    .sort(byDate);
}

const PROPOSAL_BADGES: Record<ToolProposalView["state"], Badge> = {
  open: { label: "En attente", tone: "waiting" },
  approved: { label: "Approuvé", tone: "success" },
  refused: { label: "Refusé", tone: "danger" },
  stale: { label: "Périmé", tone: "neutral" },
};
const PUBLICATION_BADGES: Record<
  WorkView["proposals"][number]["state"],
  Badge
> = {
  open: { label: "En attente", tone: "waiting" },
  approved: { label: "Approuvé", tone: "success" },
  rejected: { label: "Refusé", tone: "danger" },
  stale: { label: "Périmé", tone: "neutral" },
};
const EXECUTION_LABELS: Record<
  NonNullable<ToolProposalView["execution"]>["state"],
  string
> = {
  approved: "Action approuvée, pas encore envoyée.",
  dispatching: "Action en cours d’envoi.",
  completed: "Action terminée.",
  failed: "L’action a échoué.",
  blocked: "L’action a été bloquée.",
  unknown: "Le service n’a pas confirmé. L’action a peut-être eu lieu.",
  voided: "L’action a été annulée avant l’envoi.",
};

/**
 * The history of what this Bot asked to approve: service actions and publications to the Carnet. The decision itself
 * stays in the thread card and in « À votre tour », with their confirmations.
 */
export function approvalRows(
  view: Pick<PcView, "tools" | "works">,
  botId: string,
): BotRow[] {
  const rows: BotRow[] = view.tools.proposals
    .filter((proposal) => proposal.botId === botId)
    .map((proposal) => ({
      id: proposal.id,
      title: `${proposal.toolSlug} · ${proposal.toolkit}`,
      detail: `Sur le compte ${proposal.accountAlias}`,
      date: proposal.createdAt,
      badge: PROPOSAL_BADGES[proposal.state],
      body: [
        `Action sur le compte ${proposal.accountAlias}.`,
        proposal.state === "open"
          ? "Rien ne part sans votre accord. Décidez dans le fil."
          : "",
        proposal.execution ? EXECUTION_LABELS[proposal.execution.state] : "",
      ]
        .filter(Boolean)
        .join(" "),
      links: [
        {
          label:
            proposal.state === "open"
              ? "Décider dans le fil"
              : "Voir dans le fil",
          to: {
            page: "chat",
            botId: proposal.threadBotId,
            messageId: proposal.messageId,
          },
        },
      ],
    }));
  for (const work of view.works) {
    if (work.botId !== botId) continue;
    for (const proposal of work.proposals)
      rows.push({
        id: proposal.id,
        title: proposal.title.trim() || work.title.trim() || "Publication",
        detail: `Publication au carnet · version ${proposal.versionN}`,
        date: proposal.createdAt,
        badge: PUBLICATION_BADGES[proposal.state],
        body: `Version ${proposal.versionN} proposée pour le carnet.`,
        links: [
          {
            label:
              proposal.state === "open"
                ? "Décider dans le document"
                : "Ouvrir le document",
            to: {
              page: "document",
              workId: work.id,
              versionId: proposal.versionId,
            },
          },
        ],
      });
  }
  return rows.sort(byDate);
}

/** How many approvals of this Bot wait for a decision: open service actions and open publications to the Carnet. */
export function pendingApprovals(
  view: Pick<PcView, "tools" | "works">,
  botId: string,
): number {
  let count = view.tools.proposals.filter(
    (proposal) => proposal.botId === botId && proposal.state === "open",
  ).length;
  for (const work of view.works)
    if (work.botId === botId)
      count += work.proposals.filter((p) => p.state === "open").length;
  return count;
}

const WEEKDAYS = ["lun.", "mar.", "mer.", "jeu.", "ven.", "sam.", "dim."];
const ROUTINE_BADGES: Record<RoutineView["state"], Badge> = {
  inactive: { label: "Inactive", tone: "neutral" },
  active: { label: "Active", tone: "success" },
  paused: { label: "En pause", tone: "neutral" },
  held: { label: "À vérifier", tone: "waiting" },
  ended: { label: "Terminée", tone: "neutral" },
};

export function routineSchedule(
  routine: Pick<RoutineView, "time" | "weekdays" | "repeat">,
): string {
  const days =
    routine.weekdays.length === 7
      ? "Chaque jour"
      : routine.weekdays.map((day) => WEEKDAYS[day - 1]).join(" ");
  if (routine.repeat?.kind === "interval")
    return `${days} · toutes les ${routine.repeat.everyMinutes} min dès ${routine.time}`;
  if (routine.repeat?.kind === "cron")
    return `${days} · selon ${routine.repeat.expression}`;
  return `${days} · ${routine.time}`;
}

export function routineRows(
  view: Pick<PcView, "routines">,
  botId: string,
): BotRow[] {
  return view.routines
    .filter((routine) => routine.botId === botId)
    .map((routine): BotRow => {
      const next = routine.upcoming.find((slot) => slot.kind === "due");
      return {
        id: routine.id,
        title: routine.text.split("\n")[0]?.trim() || "Routine",
        detail: routineSchedule(routine),
        date: next?.kind === "due" ? next.at : null,
        dateLabel: "Prochain passage :",
        badge: ROUTINE_BADGES[routine.state],
        body: [
          routine.text,
          routine.heldOn
            ? `${routine.heldOn.label} La vérification se fait dans Routines.`
            : "",
          `${routine.admitted} sur ${routine.cap} demandes faites.`,
        ]
          .filter(Boolean)
          .join("\n"),
        links: [
          {
            label: "Ouvrir dans Routines",
            to: { page: "routines", routineId: routine.id },
          },
        ],
      };
    })
    .sort(
      (a, b) =>
        (a.date ?? "￿").localeCompare(b.date ?? "￿") ||
        a.id.localeCompare(b.id),
    );
}

const SYNC_LABELS: Record<string, string> = {
  pending: "En cours d’envoi à Honcho",
  verified: "Gardé par Honcho",
  uncertain: "Envoi à Honcho incertain",
  failed: "Envoi à Honcho échoué",
};

/** Local memories, or the declarations of its Honcho project once it has one. */
export function memoryRows(
  view: Pick<PcView, "memory">,
  bot: Pick<BotView, "id" | "memories" | "memoryScope">,
): BotRow[] {
  if (bot.memoryScope) {
    const scope = view.memory.scopes.find((item) => item.botId === bot.id);
    return (scope?.declarations ?? [])
      .map((declaration) => ({
        id: declaration.declarationId,
        title: declaration.text,
        detail: SYNC_LABELS[declaration.sync] ?? declaration.sync,
        date: declaration.createdAt,
        badge: null,
        body: declaration.text,
        links: [],
      }))
      .sort(byDate);
  }
  return bot.memories
    .map((memory) => ({
      id: memory.id,
      title: memory.text,
      detail: "Souvenir local",
      date: memory.updatedAt,
      badge: null,
      body: memory.text,
      links: [],
    }))
    .sort(byDate);
}

/**
 * The browser sessions of this Bot that are still open: one a task of this Bot opened, or one the person gave to
 * one of its threads.
 */
export function botSessions(
  sessions: readonly BrowserSessionView[],
  works: readonly Pick<WorkView, "id" | "botId">[],
  botId: string,
): BrowserSessionView[] {
  const owners = new Map(works.map((work) => [work.id, work.botId]));
  return sessions.filter(
    (session) =>
      session.mode !== "closed" &&
      (session.origin
        ? owners.get(session.origin.workId) === botId
        : session.thread?.botId === botId),
  );
}
