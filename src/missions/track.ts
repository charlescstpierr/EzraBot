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
