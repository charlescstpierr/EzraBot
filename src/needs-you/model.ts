import type { ActionClass, PcView } from "../../server/src/tools-protocol";
import type {
  AgentsView,
  MissionStatus,
  MissionSummary,
} from "../../server/src/agent-protocol";
import type { WorkView } from "../../server/src/protocol";
import type { Route } from "../port";
import { activity } from "../results/model";

export type AttentionKind =
  | "tool-approval"
  | "mission-waiting"
  | "publication-approval"
  | "mission-review"
  | "work-review"
  | "work-failed"
  | "mission-failed"
  | "working";

/**
 * Who or where a known action reaches, from its address fields only. `values` is empty when one of them holds
 * something else than an address: the target cannot be checked here.
 */
export type Target = { label: string; values: string[] };

/**
 * What one open proposal will change, from the server's facts only: never from the Bot's message.
 * `id` of its item is `<kind>:<proposalId>`.
 */
export type Decision =
  | {
      type: "action";
      proposalId: string;
      account: string;
      effect: ActionClass;
      /** Null for an action whose address fields are not known. */
      target: Target | null;
    }
  | {
      type: "publication";
      proposalId: string;
      versionN: number;
      /** The newest version of this document already in the Carnet. */
      carnetN: number | null;
    };

export type AttentionItem = {
  id: string;
  kind: AttentionKind;
  priority: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  section: "attention" | "working";
  title: string;
  detail: string;
  badge: string;
  botId: string | null;
  actorName: string;
  date: string;
  destination: Route;
  actionLabel: string;
  /** Set on the cards of an open action or publication: those that can wait « Plus tard ». */
  decision: Decision | null;
};

export type NeedsYouSummary = {
  attention: AttentionItem[];
  working: AttentionItem[];
  actionableCount: number;
};

type Found = Pick<
  AttentionItem,
  "title" | "detail" | "botId" | "actorName" | "date" | "destination"
> & { sourceId: string; decision?: Decision };

/** One kind of thing the person may have to look at, and where it is found in the views. */
type Rule = Pick<
  AttentionItem,
  "kind" | "priority" | "section" | "badge" | "actionLabel"
> & { find(view: PcView, missions: MissionSummary[]): Found[] };

const botName = (view: PcView, botId: string) =>
  view.bots.find((bot) => bot.id === botId)?.name ?? "Bot supprimé";

const fromWork = (view: PcView, work: WorkView, detail: string): Found => ({
  sourceId: work.id,
  title: work.title,
  detail,
  botId: work.botId,
  actorName: botName(view, work.botId),
  date: work.updatedAt,
  destination: {
    page: "chat",
    botId: work.threadBotId,
    messageId: work.requestMessageId,
  },
});

const missionBotId = (view: PcView, mission: MissionSummary): string | null => {
  if (mission.lead?.botId) return mission.lead.botId;
  if (!mission.originMessageId) return null;
  const origin = view.messages?.find((m) => m.id === mission.originMessageId);
  return origin ? (origin.threadBotId ?? origin.botId ?? null) : null;
};

const fromMission = (
  view: PcView,
  mission: MissionSummary,
  detail: string,
): Found => ({
  sourceId: mission.id,
  title: mission.title,
  detail,
  botId: missionBotId(view, mission),
  actorName: mission.lead?.name ?? "Exécutant de mission",
  date: mission.updatedAt,
  destination: { page: "missions", missionId: mission.id },
});

const missionsIn = (
  view: PcView,
  missions: MissionSummary[],
  details: Partial<Record<MissionStatus, string>>,
) =>
  missions.flatMap((mission) => {
    const detail = details[mission.status];
    return detail === undefined ? [] : [fromMission(view, mission, detail)];
  });

function carnetN(view: PcView, workId: string): number | null {
  const published = view.carnet
    .filter((publication) => publication.workId === workId)
    .map((publication) => publication.versionN);
  return published.length ? Math.max(...published) : null;
}

const EMAIL = /^[^\s@,;<>"]{1,64}@[^\s@,;<>"]{1,253}$/;
const CHANNEL = /^#?[\w.-]{1,80}$/;

/** The address fields of known actions. Never their subject, their text or anything else the Bot wrote freely. */
const TARGETS: Partial<
  Record<string, { label: string; fields: readonly string[]; shape: RegExp }>
> = {
  GMAIL_SEND_EMAIL: {
    label: "Destinataires",
    fields: ["recipient_email", "to", "extra_recipients", "cc", "bcc"],
    shape: EMAIL,
  },
  SLACK_SEND_MESSAGE: { label: "Canal", fields: ["channel"], shape: CHANNEL },
};

function targetOf(
  toolSlug: string,
  args: Record<string, unknown>,
): Target | null {
  const known = TARGETS[toolSlug];
  if (!known) return null;
  const values = known.fields.flatMap((field): unknown[] => {
    const value: unknown = args[field] ?? [];
    const items: unknown[] = Array.isArray(value) ? value : [value];
    return items.filter((item) => item !== "");
  });
  const checked = values.every(
    (value): value is string =>
      typeof value === "string" && known.shape.test(value),
  );
  return { label: known.label, values: checked ? values : [] };
}

const openProposal = (work: WorkView) =>
  work.proposals.some((proposal) => proposal.state === "open");

const RULES: readonly Rule[] = [
  {
    kind: "tool-approval",
    priority: 1,
    section: "attention",
    badge: "Action à approuver",
    actionLabel: "Examiner l’action",
    find: (view) =>
      view.tools.proposals
        .filter((proposal) => proposal.state === "open")
        .map((proposal) => ({
          sourceId: proposal.id,
          title: `${proposal.toolSlug} · ${proposal.toolkit}`,
          detail: `Sur le compte ${proposal.accountAlias}. Rien ne part sans votre accord.`,
          botId: proposal.botId,
          actorName: botName(view, proposal.botId),
          date: proposal.createdAt,
          destination: {
            page: "chat",
            botId: proposal.threadBotId,
            messageId: proposal.messageId,
          },
          decision: {
            type: "action",
            proposalId: proposal.id,
            account: proposal.accountAlias,
            effect: proposal.actionClass,
            target: targetOf(proposal.toolSlug, proposal.arguments),
          },
        })),
  },
  {
    kind: "mission-waiting",
    priority: 2,
    section: "attention",
    badge: "Mission en attente",
    actionLabel: "Répondre à la mission",
    find: (view, missions) =>
      missions
        .filter((mission) => mission.status === "waiting")
        .map((mission) =>
          fromMission(
            view,
            mission,
            mission.waiting ?? "La mission attend votre décision.",
          ),
        ),
  },
  {
    kind: "publication-approval",
    priority: 3,
    section: "attention",
    badge: "Publication à approuver",
    actionLabel: "Examiner la publication",
    find: (view) =>
      view.works.flatMap((work) =>
        work.proposals
          .filter((proposal) => proposal.state === "open")
          .map((proposal) => ({
            ...fromWork(
              view,
              work,
              `Version ${proposal.versionN} proposée pour le carnet.`,
            ),
            sourceId: proposal.id,
            title: proposal.title,
            date: proposal.createdAt,
            destination: {
              page: "document",
              workId: work.id,
              versionId: proposal.versionId,
            },
            decision: {
              type: "publication",
              proposalId: proposal.id,
              versionN: proposal.versionN,
              carnetN: carnetN(view, work.id),
            },
          })),
      ),
  },
  {
    kind: "mission-review",
    priority: 4,
    section: "attention",
    badge: "Mission à examiner",
    actionLabel: "Examiner la mission",
    find: (view, missions) =>
      missionsIn(view, missions, {
        review: "Le résultat attend votre examen.",
      }),
  },
  {
    kind: "work-review",
    priority: 5,
    section: "attention",
    badge: "Document à relire",
    actionLabel: "Relire le document",
    // A work with an open publication already has its card above.
    find: (view) =>
      view.works
        .filter((work) => work.state === "review" && !openProposal(work))
        .map((work) => ({
          ...fromWork(view, work, "Le document attend votre relecture."),
          destination: { page: "document", workId: work.id },
        })),
  },
  {
    kind: "work-failed",
    priority: 6,
    section: "attention",
    badge: "Demande échouée",
    actionLabel: "Voir la demande",
    find: (view) =>
      view.works
        .filter((work) => work.state === "failed")
        .map((work) =>
          fromWork(
            view,
            work,
            work.attempt?.error ?? "La demande n’a pas abouti.",
          ),
        ),
  },
  {
    kind: "mission-failed",
    priority: 7,
    section: "attention",
    badge: "Mission à reprendre",
    actionLabel: "Ouvrir la mission",
    find: (view, missions) =>
      missionsIn(view, missions, {
        failed: "La mission a échoué.",
        interrupted: "La mission a été interrompue.",
      }),
  },
  {
    kind: "working",
    priority: 8,
    section: "working",
    badge: "En cours",
    actionLabel: "Voir la demande",
    find: (view) =>
      view.works
        .filter((work) => work.state === "running" || work.state === "pending")
        .map((work) => fromWork(view, work, activity(work))),
  },
  {
    kind: "working",
    priority: 8,
    section: "working",
    badge: "En cours",
    actionLabel: "Suivre la mission",
    find: (view, missions) =>
      missionsIn(view, missions, {
        queued: "Mission en file d’attente.",
        running: "Mission en cours.",
        stopping: "Arrêt en cours.",
      }),
  },
];

const byUrgency = (a: AttentionItem, b: AttentionItem) =>
  a.priority - b.priority ||
  b.date.localeCompare(a.date) ||
  a.id.localeCompare(b.id);

/** What waits for the person, most urgent first, and what is still running. */
export function buildNeedsYou(
  view: PcView,
  agents: AgentsView | null,
): NeedsYouSummary {
  // Steps of a coordinated mission are followed from their parent, as in the mission list.
  const missions = (agents?.missions ?? []).filter(
    (mission) => !mission.parentId,
  );
  const items = RULES.flatMap(({ find, ...rule }) =>
    find(view, missions).map(({ sourceId, decision = null, ...found }) => ({
      ...rule,
      ...found,
      decision,
      id: `${rule.kind}:${sourceId}`,
    })),
  ).sort(byUrgency);
  const attention = items.filter((item) => item.section === "attention");
  return {
    attention,
    working: items.filter((item) => item.section === "working"),
    actionableCount: attention.length,
  };
}
