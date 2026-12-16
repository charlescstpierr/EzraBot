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
  MissionStatus,
} from "../../server/src/agent-protocol";
import { statuses } from "../api";
import { STATUS_TONES } from "../ui/work-list";
import { stepsOf, tallyOf, type Step } from "./track";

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
