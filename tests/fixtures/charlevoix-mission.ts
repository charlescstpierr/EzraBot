// Synthetic coordinated mission for tests/missions-suivi.spec.ts: a two-day travel guide in Charlevoix.
// Every value is fictional. The same states feed the spec and the before/after captures of the mission record.
import type {
  AgentsView,
  AttemptView,
  DecisionView,
  MissionDetail,
  MissionStatus,
  MissionSummary,
  ProjectView,
} from "../../server/src/agent-protocol";

export type CharlevoixState = "cours" | "decision" | "resultat";

export const ROOT_ID = "cx-guide";
const AT = "2026-12-14T15:00:00.000Z";
const LEAD = { botId: "nova", name: "Nova", shape: "radish", color: "#5e6ad2" };

export const project: ProjectView = {
  id: "cx-projet",
  name: "Guide de Charlevoix",
  path: "/tmp/guide-charlevoix",
  git: true,
  checkCommand: ["npm", "test"],
  archived: false,
  createdAt: AT,
  leadBotId: "nova",
};

type StepSpec = { id: string; title: string; decision: number; goalRev: 1 | 2 };
const STEPS: StepSpec[] = [
  {
    id: "cx-journee",
    title: "Tracer un itinéraire d’une journée",
    decision: 1,
    goalRev: 1,
  },
  {
    id: "cx-arrets",
    title: "Recenser les arrêts à Baie-Saint-Paul",
    decision: 2,
    goalRev: 2,
  },
  {
    id: "cx-vues",
    title: "Choisir les points de vue de La Malbaie",
    decision: 3,
    goalRev: 2,
  },
  {
    id: "cx-trajets",
    title: "Calculer les trajets entre les arrêts",
    decision: 4,
    goalRev: 2,
  },
  {
    id: "cx-assembler",
    title: "Assembler le guide en deux journées",
    decision: 6,
    goalRev: 2,
  },
];

/** The status of each step in each state; a step absent here does not exist yet. */
const STEP_STATUS: Record<CharlevoixState, Record<string, MissionStatus>> = {
  cours: {
    "cx-journee": "outdated",
    "cx-arrets": "review",
    "cx-vues": "review",
    "cx-trajets": "running",
  },
  decision: {
    "cx-journee": "outdated",
    "cx-arrets": "review",
    "cx-vues": "review",
    "cx-trajets": "interrupted",
  },
  resultat: {
    "cx-journee": "outdated",
    "cx-arrets": "review",
    "cx-vues": "review",
    "cx-trajets": "review",
    "cx-assembler": "review",
  },
};
const TREE: Record<CharlevoixState, { used: number; max: number }> = {
  cours: { used: 6, max: 12 },
  decision: { used: 7, max: 12 },
  resultat: { used: 11, max: 12 },
};

function attempt(
  id: string,
  n: number,
  kind: AttemptView["kind"],
  state: AttemptView["state"],
  extra: Partial<AttemptView> = {},
): AttemptView {
  const ended = ["completed", "failed", "stopped", "interrupted"].includes(
    state,
  );
  return {
    id,
    n,
    kind,
    goalRev: 2,
    state,
    sandbox: kind === "lead" ? "read-only" : "workspace-write",
    threadId: null,
    turnId: null,
    model: "gpt-5-codex",
    effort: "medium",
    note: null,
    createdAt: AT,
    startedAt: AT,
    endedAt: ended ? AT : null,
    errorCode: null,
    errorMessage: null,
    finalText: null,
    usage: ended
      ? {
          input: 9000,
          cachedInput: 4000,
          output: 2100,
          reasoningOutput: 800,
          total: 11100,
        }
      : null,
    checkCommand: kind === "lead" ? null : ["npm", "test"],
    check: null,
    observed: null,
    input: null,
    trigger: null,
    ...extra,
  };
}

function summary(
  spec: StepSpec,
  status: MissionStatus,
  state: CharlevoixState,
): MissionSummary {
  return {
    originMessageId: null,
    id: spec.id,
    projectId: project.id,
    title: spec.title,
    status,
    goalRev: 1,
    attemptsUsed: 1,
    maxAttempts: 3,
    threadId: null,
    acceptedAttemptId: null,
    createdAt: AT,
    updatedAt: AT,
    mode: "direct",
    parentId: ROOT_ID,
    lead: null,
    waiting: null,
    tree: TREE[state],
  };
}

const GOALS: MissionDetail["goals"] = [
  {
    rev: 1,
    text: "Un itinéraire d’une journée en voiture dans Charlevoix.",
    createdAt: AT,
    origin: "person",
    decisionId: null,
  },
  {
    rev: 2,
    text: "Un guide de deux jours à **Baie-Saint-Paul** et **La Malbaie** : un itinéraire par jour, avec les arrêts, les points de vue et les trajets.",
    createdAt: AT,
    origin: "person",
    decisionId: null,
  },
];

function decisions(state: CharlevoixState): DecisionView[] {
  const made = STEPS.filter((step) => STEP_STATUS[state][step.id]).map(
    (step): DecisionView => ({
      id: `cx-decision-${step.decision}`,
      n: step.decision,
      attemptId: `cx-lead-${step.decision}`,
      attemptN: step.decision,
      goalRev: step.goalRev,
      kind: "delegate",
      decision: { kind: "delegate", title: step.title },
      raw: JSON.stringify({ kind: "delegate", title: step.title }),
      outcome: "applied",
      refusal: null,
      childId: step.id,
      createdAt: AT,
    }),
  );
  if (state === "resultat")
    made.push({
      id: "cx-decision-7",
      n: 7,
      attemptId: "cx-lead-7",
      attemptN: 7,
      goalRev: 2,
      kind: "finish",
      decision: { kind: "finish" },
      raw: JSON.stringify({ kind: "finish" }),
      outcome: "applied",
      refusal: null,
      childId: null,
      createdAt: AT,
    });
  return made;
}

const CHECK = {
  command: ["npm", "test"],
  exitCode: 0,
  output: "guide: 2 journées, 9 arrêts, 0 lien brisé",
  at: AT,
  error: null,
};
const OBSERVED = {
  git: true,
  head: "a1b2c3d",
  status: [" M guide/jour-1.md", " M guide/jour-2.md"],
  diffStat: "2 files changed, 84 insertions(+)",
  at: AT,
  error: null,
  changedDuringAttempt: ["guide/jour-1.md", "guide/jour-2.md"],
};

function root(state: CharlevoixState): MissionDetail {
  const children = STEPS.filter((step) => STEP_STATUS[state][step.id]).map(
    (step) =>
      summary(step, STEP_STATUS[state][step.id] as MissionStatus, state),
  );
  const status: MissionStatus =
    state === "cours" ? "running" : state === "decision" ? "waiting" : "review";
  const final = attempt("cx-final", 8, "final", "completed", {
    check: CHECK,
    observed: OBSERVED,
    usage: null,
  });
  return {
    originMessageId: null,
    id: ROOT_ID,
    projectId: project.id,
    title: "Guide de voyage · Baie-Saint-Paul et La Malbaie",
    status,
    goalRev: 2,
    attemptsUsed: state === "resultat" ? 8 : 4,
    maxAttempts: 12,
    threadId: null,
    acceptedAttemptId: null,
    createdAt: AT,
    updatedAt: AT,
    mode: "coordinated",
    parentId: null,
    lead: LEAD,
    waiting:
      state === "decision"
        ? "« Calculer les trajets entre les arrêts » s’est arrêtée sans résultat confirmé. Vérifiez ce que Mino a constaté dans le dossier, puis reprenez-la."
        : null,
    tree: TREE[state],
    goals: GOALS,
    attempts: [1, 2, 3, 4]
      .map((n) =>
        attempt(`cx-lead-${n}`, n, "lead", "completed", {
          finalText: `Décision ${n} rendue.`,
        }),
      )
      .concat(state === "resultat" ? [final] : []),
    events: [
      {
        id: "cx-event-1",
        attemptId: "cx-lead-4",
        seq: 1,
        at: AT,
        kind: "command",
        data: { command: "ls guide", exitCode: 0 },
      },
    ],
    eventsOmitted: 0,
    can: {
      stop: state !== "resultat",
      resume: false,
      continue: false,
      revise: true,
      review: false,
      accept: state === "resultat" ? final.id : null,
      budget: true,
    },
    acceptBlocked: null,
    live: null,
    children,
    decisions: decisions(state),
    origin: null,
    parent: null,
    tokens: { total: 48210, unknownAttempts: state === "decision" ? 1 : 0 },
    synthesis:
      state === "resultat"
        ? {
            decisionId: "cx-decision-7",
            summary:
              "Deux journées prêtes : Baie-Saint-Paul le samedi, La Malbaie le dimanche, avec neuf arrêts et les trajets.",
            limits: "Les horaires du traversier ne sont pas vérifiés.",
            evidence: [
              {
                childId: "cx-trajets",
                childTitle: "Calculer les trajets entre les arrêts",
                attemptId: "cx-trajets-2",
                attemptN: 2,
                check: CHECK,
                checkCommand: ["npm", "test"],
                observed: OBSERVED,
              },
            ],
            final,
          }
        : null,
  };
}

/** The record of one step, as the server would serve it to its own page. */
function step(id: string, state: CharlevoixState): MissionDetail {
  const spec = STEPS.find((item) => item.id === id);
  const status = spec && STEP_STATUS[state][id];
  if (!spec || !status) throw Error(`Étape inconnue : ${id}`);
  const current = spec.goalRev === 2;
  const working = attempt(
    `${id}-1`,
    1,
    "start",
    status === "running"
      ? "running"
      : status === "interrupted"
        ? "interrupted"
        : "completed",
    {
      goalRev: 1,
      errorCode: status === "interrupted" ? "process_lost" : null,
      errorMessage:
        status === "interrupted"
          ? "Le processus s’est arrêté sans confirmer la fin du tour."
          : null,
      finalText:
        status === "review" || status === "outdated"
          ? "Liste rédigée dans le dossier du guide."
          : null,
    },
  );
  return {
    ...summary(spec, status, state),
    goals: [
      {
        rev: 1,
        text: `${spec.title}.`,
        createdAt: AT,
        origin: "lead",
        decisionId: `cx-decision-${spec.decision}`,
      },
    ],
    attempts: [working],
    events: [],
    eventsOmitted: 0,
    can: {
      stop: status === "running",
      resume: status === "interrupted",
      continue: false,
      revise: false,
      review: status === "review",
      accept: null,
      budget: false,
    },
    acceptBlocked:
      "Les étapes sont validées avec la synthèse de leur mission coordonnée.",
    live:
      status === "running"
        ? {
            attemptId: working.id,
            activity: "Lecture de horaires-traversier.md",
            text: "Je calcule les durées entre les neuf arrêts.",
          }
        : null,
    children: [],
    decisions: [],
    origin: null,
    parent: {
      id: ROOT_ID,
      title: root(state).title,
      lead: LEAD,
      decisionN: spec.decision,
      current,
    },
    tokens: { total: 11100, unknownAttempts: status === "interrupted" ? 1 : 0 },
    synthesis: null,
  };
}

/** The mission a page asks for by id, in the given state. */
export function missionOf(id: string, state: CharlevoixState): MissionDetail {
  return id === ROOT_ID ? root(state) : step(id, state);
}

export function viewOf(state: CharlevoixState): AgentsView {
  const top = root(state);
  return {
    rev: 1,
    projects: [project],
    missions: [top, ...top.children],
    engine: { state: "ready" },
    queue: [],
  };
}
