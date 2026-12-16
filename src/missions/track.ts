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

export function runningText(mission: MissionDetail): string {
  const step = mission.children.find((child) => child.status === "running");
  if (step) return `Étape en cours · ${step.title}`;
  const own = mission.attempts.at(-1);
  if (own?.state === "verifying" || own?.kind === "final")
    return "Mino contrôle le dossier.";
  if (own?.kind === "lead") return "Le responsable prépare la suite.";
  return "L’exécutant travaille dans le dossier.";
}
