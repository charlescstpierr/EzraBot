import {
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
import { Fragment, type ReactNode } from "react";
import type {
  MissionDetail,
  MissionStatus,
  MissionSummary,
} from "../../server/src/agent-protocol";
import { statuses } from "../api";
import { STATUS_TONES } from "../ui/work-list";
import { stepsOf } from "./track";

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

function StepRow({
  mission,
  open,
}: {
  mission: MissionSummary;
  open: (id: string) => void;
}) {
  const Icon = ICONS[mission.status];
  const live = tone(mission.status) === "active";
  return (
    <li className={`missions-step ez-tone-${tone(mission.status)}`}>
      <button
        type="button"
        aria-current={live ? "step" : undefined}
        onClick={() => open(mission.id)}
      >
        <Icon
          size={17}
          aria-hidden="true"
          className={mission.status === "running" ? "missions-spin" : undefined}
        />
        <span className="missions-step-title">{mission.title}</span>
        <span className="missions-step-state">{label(mission.status)}</span>
      </button>
    </li>
  );
}

export function StepTrack({
  mission,
  running,
  open,
  children,
}: {
  mission: MissionDetail;
  running: boolean;
  open: (id: string) => void;
  children: ReactNode;
}) {
  const { current, earlier } = stepsOf(mission);
  const empty = !current.length && !earlier.length;
  const steps = (
    <Fragment key="steps">
      {(running || !empty) && (
        <div className="missions-track-head">
          {running ? (
            <strong className="missions-run-state">
              {label(mission.status)}
            </strong>
          ) : (
            <h2>Étapes</h2>
          )}
          {!empty && (
            <span>
              {current.length} confiée{current.length > 1 ? "s" : ""} pour
              l’objectif {mission.goalRev}
            </span>
          )}
        </div>
      )}
      {current.length > 0 && (
        <>
          <div className="missions-marks" aria-hidden="true">
            {current.map((step) => (
              <i key={step.id} className={`ez-tone-${tone(step.status)}`} />
            ))}
          </div>
          <ol
            className="missions-steplist"
            aria-label="Étapes de l’objectif courant"
          >
            {current.map((step) => (
              <StepRow key={step.id} mission={step} open={open} />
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
              <StepRow key={step.id} mission={step} open={open} />
            ))}
          </ol>
        </details>
      )}
    </Fragment>
  );
  return (
    <section className={`missions-track${running ? " missions-run" : ""}`}>
      {running && steps}
      {children}
      {!running && steps}
    </section>
  );
}
