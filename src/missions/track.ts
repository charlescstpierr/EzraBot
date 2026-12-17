import type {
  MissionDetail,
  MissionSummary,
} from "../../server/src/agent-protocol";

/** Splits the steps between the current goal and earlier ones. A step without a decision counts as current. */
export function stepsOf(mission: MissionDetail): {
  current: MissionSummary[];
  earlier: MissionSummary[];
} {
  const current: MissionSummary[] = [];
  const earlier: MissionSummary[] = [];
  for (const child of mission.children) {
    const decision = mission.decisions.find((d) => d.childId === child.id);
    (!decision || decision.goalRev === mission.goalRev
      ? current
      : earlier
    ).push(child);
  }
  return { current, earlier };
}
