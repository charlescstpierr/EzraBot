import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CircleStop,
  CircleX,
  Clock,
  Eye,
  History,
  LoaderCircle,
  type LucideIcon,
} from "lucide-react";
import type {
  MissionDetail,
  MissionResponse,
  MissionStatus,
} from "../../server/src/agent-protocol";
import { statuses } from "../api";
import { Mascot } from "../Mascot";
import { STATUS_TONES } from "../ui/work-list";
import type { ReactNode } from "react";
import {
  budgetReached,
  kindOf,
  nextOf,
  nowOf,
  stepsOf,
  tallyOf,
  type Step,
} from "./track";

/** One distinct mark per status, so a result to review, a validation, a stop, an error and a changed goal never look alike. */
const ICONS: Record<MissionStatus, LucideIcon> = {
  queued: Clock,
  running: LoaderCircle,
  stopping: CircleStop,
  waiting: CircleAlert,
  review: Eye,
  outdated: History,
  interrupted: CircleHelp,
  failed: CircleX,
  stopped: CircleStop,
  accepted: CircleCheck,
};

const label = (status: MissionStatus) => statuses[status] ?? status;
const tone = (status: MissionStatus) => STATUS_TONES[status] ?? "neutral";

export function StatusPill({ status }: { status: MissionStatus }) {
  const Icon = ICONS[status];
  return (
    <span className={`missions-pill ez-tone-${tone(status)}`}>
      <Icon size={15} aria-hidden="true" />
      {label(status)}
    </span>
  );
}

function StepRow({ step, open }: { step: Step; open: (id: string) => void }) {
  const { mission } = step;
  const Icon = ICONS[mission.status];
  return (
    <li className={`missions-step ez-tone-${tone(mission.status)}`}>
      <button type="button" onClick={() => open(mission.id)}>
        <span className="missions-step-mark" aria-hidden="true">
          <Icon
            size={17}
            className={
              mission.status === "running" ? "missions-spin" : undefined
            }
          />
        </span>
        <span className="missions-step-body">
          <strong>{mission.title}</strong>
          <small>
            {step.decisionN === null
              ? "Décision non fournie"
              : `Décision ${step.decisionN}`}
            {!step.current && " · Objectif précédent"}
          </small>
        </span>
        <span className="missions-step-state">{label(mission.status)}</span>
        <ChevronRight
          className="missions-step-go"
          size={18}
          aria-hidden="true"
        />
      </button>
    </li>
  );
}

/** The steps of a coordinated mission as recorded, with their observed states. Nothing is shown before a step exists. */
export function StepTrack({
  mission,
  open,
}: {
  mission: MissionDetail;
  open: (id: string) => void;
}) {
  const { current, earlier } = stepsOf(mission);
  if (!current.length && !earlier.length) return null;
  const tally = tallyOf(current);
  return (
    <section className="missions-track" aria-labelledby="missions-track-title">
      <div className="missions-track-head">
        <h2 id="missions-track-title">Étapes</h2>
        <span>
          {current.length} confiée{current.length > 1 ? "s" : ""} pour
          l’objectif {mission.goalRev}
        </span>
      </div>
      {current.length > 0 && (
        <>
          <div className="missions-marks" aria-hidden="true">
            {current.map((step) => (
              <i
                key={step.mission.id}
                className={`ez-tone-${tone(step.mission.status)}`}
              />
            ))}
          </div>
          <ul className="missions-tally" aria-label="États observés">
            {tally.map((entry) => (
              <li
                key={entry.status}
                className={`ez-tone-${tone(entry.status)}`}
              >
                {label(entry.status)} · {entry.count}
              </li>
            ))}
          </ul>
          <ol
            className="missions-steplist"
            aria-label="Étapes de l’objectif courant"
          >
            {current.map((step) => (
              <StepRow key={step.mission.id} step={step} open={open} />
            ))}
          </ol>
        </>
      )}
      {earlier.length > 0 && (
        <details className="missions-earlier" open={!current.length}>
          <summary>Étapes d’un objectif précédent · {earlier.length}</summary>
          <ol
            className="missions-steplist"
            aria-label="Étapes d’un objectif précédent"
          >
            {earlier.map((step) => (
              <StepRow key={step.mission.id} step={step} open={open} />
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

/** What the person is expected to decide, with the reasons it may be blocked and the commands the server admits now. */
export function NextCard({
  mission,
  children,
}: {
  mission: MissionDetail;
  children: ReactNode;
}) {
  const next = nextOf(mission);
  return (
    <section
      className={`missions-next ez-tone-${next.tone}`}
      aria-labelledby="missions-next-title"
    >
      <h2 id="missions-next-title">{next.title}</h2>
      <p>{next.text}</p>
      {mission.acceptBlocked && (
        <p role="status">Validation bloquée · {mission.acceptBlocked}</p>
      )}
      {budgetReached(mission) && (
        <p role="status" className="missions-warning">
          Budget d’essais atteint ·{" "}
          {mission.tree
            ? `${mission.tree.used}/${mission.tree.max} pour toute la mission`
            : `${mission.attemptsUsed}/${mission.maxAttempts}`}
          . Rien ne repart sans ton accord.
        </p>
      )}
      {children}
    </section>
  );
}

/** Where the mission belongs, its title, its observed status and its lead. */
export function MissionHead({
  mission,
  project,
}: {
  mission: MissionDetail;
  project: MissionResponse["project"];
}) {
  return (
    <header className="missions-head">
      <div>
        <p className="missions-eyebrow">
          {project?.name ?? "Projet indisponible"} · {kindOf(mission)}
        </p>
        <h1>{mission.title}</h1>
        <div className="missions-status">
          <StatusPill status={mission.status} />
          <p>{nowOf(mission)}</p>
        </div>
      </div>
      {mission.lead && (
        <div className="missions-lead">
          <Mascot shape={mission.lead.shape} color={mission.lead.color} />
          <span>Responsable · {mission.lead.name}</span>
        </div>
      )}
    </header>
  );
}

/** Attempt and token counters and tool activity: folded, with the counters kept in the summary line. */
export function TechDetails({ mission }: { mission: MissionDetail }) {
  return (
    <details className="missions-tech">
      <summary>
        Détails techniques · essais{" "}
        {mission.tree
          ? `${mission.tree.used}/${mission.tree.max}`
          : `${mission.attemptsUsed}/${mission.maxAttempts}`}{" "}
        · {mission.tokens.total} tokens
        {mission.tokens.unknownAttempts > 0 &&
          ` · inconnus pour ${mission.tokens.unknownAttempts} essai(s)`}
      </summary>
      <div className="missions-budget">
        <p>
          Essais locaux · {mission.attemptsUsed}/{mission.maxAttempts}
        </p>
        {mission.tree && (
          <p>
            Budget partagé de l’arbre · {mission.tree.used}/{mission.tree.max}
          </p>
        )}
        <p>
          Tokens rapportés · {mission.tokens.total}
          {mission.tokens.unknownAttempts > 0 &&
            ` · consommation inconnue pour ${mission.tokens.unknownAttempts} essai(s)`}
        </p>
      </div>
      <details className="missions-card">
        <summary>
          Activité des outils · {mission.events.length} événements
        </summary>
        {mission.eventsOmitted > 0 && (
          <p>{mission.eventsOmitted} événements anciens omis par le serveur.</p>
        )}
        {!mission.events.length && <p>Aucun événement rapporté.</p>}
        {mission.events.map((event) => (
          <details key={event.id}>
            <summary>
              {event.kind} · {event.at} · #{event.seq}
            </summary>
            <p>Essai · {event.attemptId}</p>
            <pre>{JSON.stringify(event.data, null, 2)}</pre>
          </details>
        ))}
      </details>
    </details>
  );
}
