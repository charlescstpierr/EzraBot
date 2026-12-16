import type {
  MissionDetail,
  MissionStatus,
  MissionSummary,
} from "../../server/src/agent-protocol";
import type { Tone } from "../ui/work-list";

/** A step of a coordinated mission, with the lead decision that created it. */
export type Step = {
  mission: MissionSummary;
  decisionN: number | null;
  /** False when the step answers an earlier version of the goal. */
  current: boolean;
};

/** The steps the server listed, split by the goal version they answer. Order stays oldest first. */
export function stepsOf(mission: MissionDetail): {
  current: Step[];
  earlier: Step[];
} {
  const current: Step[] = [];
  const earlier: Step[] = [];
  for (const child of mission.children) {
    const decision = mission.decisions.find((d) => d.childId === child.id);
    const step = {
      mission: child,
      decisionN: decision?.n ?? null,
      current: decision ? decision.goalRev === mission.goalRev : true,
    };
    (step.current ? current : earlier).push(step);
  }
  return { current, earlier };
}

/** Work first, then what asks for the person, then what is settled. */
const TALLY_ORDER: MissionStatus[] = [
  "running",
  "queued",
  "stopping",
  "waiting",
  "review",
  "outdated",
  "interrupted",
  "failed",
  "stopped",
  "accepted",
];

/** How many steps are in each observed status. Statuses no step has are left out. */
export function tallyOf(
  steps: Step[],
): { status: MissionStatus; count: number }[] {
  return TALLY_ORDER.map((status) => ({
    status,
    count: steps.filter((step) => step.mission.status === status).length,
  })).filter((entry) => entry.count > 0);
}

/** What kind of mission this is, with the decision and goal version a step answers. */
export function kindOf(mission: MissionDetail): string {
  const { parent } = mission;
  if (parent) {
    const goal = parent.current ? "objectif courant" : "objectif précédent";
    return `Étape · décision ${parent.decisionN ?? "non fournie"} · ${goal}`;
  }
  return mission.mode === "coordinated"
    ? "Mission coordonnée"
    : "Mission directe";
}

/** True when no attempt can start before the person grants more. */
export function budgetReached(mission: MissionDetail): boolean {
  if (mission.tree) return mission.tree.used >= mission.tree.max;
  return mission.attemptsUsed >= mission.maxAttempts;
}

/** What the record shows now, in one sentence. It never announces more than the statuses say. */
export function nowOf(mission: MissionDetail): string {
  const coordinated = mission.mode === "coordinated";
  const own = mission.attempts.at(-1);
  switch (mission.status) {
    case "queued":
      return "Un essai attend son tour. Rien n’a encore démarré.";
    case "running": {
      const step = mission.children.find((child) => child.status === "running");
      if (step) return `Une étape est en cours : « ${step.title} ».`;
      if (own?.state === "verifying" || own?.kind === "final")
        return "Mino contrôle le dossier et note ce qu’il observe.";
      if (own?.kind === "lead")
        return "Le responsable lit le dossier et choisit la suite.";
      return "L’exécutant travaille dans le dossier.";
    }
    case "stopping":
      return "Arrêt demandé. Mino attend sa confirmation.";
    case "waiting":
      return "Le responsable attend ta décision.";
    case "review":
      return coordinated
        ? "La synthèse est proposée. Elle n’est pas encore validée."
        : "Le résultat est prêt. Il n’est pas encore validé.";
    case "outdated":
      return `L’objectif a changé. Ce résultat répond à une version antérieure à la version ${mission.goalRev}.`;
    case "accepted":
      return coordinated
        ? "Tu as validé la synthèse."
        : "Tu as validé ce résultat.";
    case "interrupted":
      return coordinated
        ? "Une étape s’est arrêtée sans résultat confirmé."
        : "Le travail s’est arrêté sans résultat confirmé.";
    case "stopped":
      return "Arrêt confirmé. Ce qui est fait reste dans le dossier.";
    case "failed":
      return "Le travail a échoué.";
  }
}

export type NextMove = { tone: Tone; title: string; text: string };

/** What the person is expected to do next, or that nothing is expected. */
export function nextOf(mission: MissionDetail): NextMove {
  const subject =
    mission.mode === "coordinated" ? "la synthèse" : "le résultat";
  switch (mission.status) {
    case "waiting":
      return {
        tone: "warning",
        title: "Décision attendue",
        text: mission.waiting ?? "Le responsable attend ta décision.",
      };
    case "review":
      return {
        tone: "warning",
        title: "À examiner",
        text: `Relis ${subject} et les preuves avant de valider. Rien n’est validé sans toi.`,
      };
    case "outdated":
      return {
        tone: "warning",
        title: "Objectif modifié",
        text: `Ce résultat ne répond pas à la version ${mission.goalRev} de l’objectif.`,
      };
    case "interrupted":
      return {
        tone: "danger",
        title: "Résultat inconnu",
        text: "Des fichiers ont pu changer. Vérifie ce que Mino a constaté avant de reprendre.",
      };
    case "failed":
      return {
        tone: "danger",
        title: "Échec",
        text: "Consulte le détail des essais avant de choisir la suite.",
      };
    case "stopped":
      return {
        tone: "neutral",
        title: "Arrêtée",
        text: "Rien ne repart sans toi.",
      };
    case "accepted":
      return {
        tone: "success",
        title: "Validée",
        text: "Rien à décider.",
      };
    case "queued":
    case "running":
    case "stopping":
      return {
        tone: "active",
        title: "Rien à décider pour l’instant",
        text: mission.can.stop
          ? "Tu peux suivre le travail ou l’arrêter."
          : "Tu peux suivre le travail.",
      };
  }
}
