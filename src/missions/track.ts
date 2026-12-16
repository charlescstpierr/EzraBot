import type {
  MissionDetail,
  MissionStatus,
  MissionSummary,
} from "../../server/src/agent-protocol";

export type Step = {
  mission: MissionSummary;
  decisionN: number | null;
  /** False when the step answers an earlier version of the goal. */
  current: boolean;
};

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

export function tallyOf(
  steps: Step[],
): { status: MissionStatus; count: number }[] {
  return TALLY_ORDER.map((status) => ({
    status,
    count: steps.filter((step) => step.mission.status === status).length,
  })).filter((entry) => entry.count > 0);
}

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

export function budgetReached(mission: MissionDetail): boolean {
  if (mission.tree) return mission.tree.used >= mission.tree.max;
  return mission.attemptsUsed >= mission.maxAttempts;
}

export function budgetBlocksNext(mission: MissionDetail): boolean {
  return (
    mission.status === "waiting" &&
    budgetReached(mission) &&
    !mission.children.some((child) => child.status === "interrupted")
  );
}

function runningText(mission: MissionDetail): string {
  const step = mission.children.find((child) => child.status === "running");
  if (step) return `Étape en cours · ${step.title}`;
  const own = mission.attempts.at(-1);
  if (own?.state === "verifying" || own?.kind === "final")
    return "Mino contrôle le dossier.";
  if (own?.kind === "lead") return "Le responsable prépare la suite.";
  return "L’exécutant travaille dans le dossier.";
}

export function nextOf(mission: MissionDetail): string {
  switch (mission.status) {
    case "waiting":
      return mission.waiting ?? "Le responsable attend votre décision.";
    case "review": {
      const subject =
        mission.mode === "coordinated" ? "la synthèse" : "le résultat";
      return mission.can.accept
        ? `Vérifiez ${subject} et les preuves avant de valider.`
        : `Consultez ${subject} et les preuves.`;
    }
    case "outdated":
      return mission.parent && !mission.parent.current
        ? "Cette étape répond à un objectif précédent de la mission coordonnée."
        : "Ce résultat correspond à un objectif précédent.";
    case "interrupted":
      return "Des fichiers ont pu changer. Vérifiez le dossier avant toute reprise.";
    case "failed":
      return "Consultez le détail des essais.";
    case "stopped":
      return "Le travail s’est arrêté.";
    case "accepted":
      return "Aucune décision en attente.";
    case "queued":
      return "Un essai attend son tour.";
    case "running":
      return runningText(mission);
    case "stopping":
      return "Mino attend la confirmation de l’arrêt.";
  }
}
