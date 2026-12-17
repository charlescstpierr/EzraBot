import { useEffect, useRef, useState, type MouseEvent } from "react";
import { ArrowLeft, ArrowRight, Folder, Target, Users } from "lucide-react";
import type { MissionMode, ProjectView } from "../../server/src/agent-protocol";
import { AGENT_LIMITS } from "../protocol-lite";
import type { BotView, MessageView } from "../../server/src/protocol";
import { statuses, uid } from "../api";
import type { AgentsOutcome, Port } from "../port";
import { Mascot } from "../Mascot";
import { Landscape } from "../ui/landscape";
import { CommandFeedback, useMissionCommand } from "./command";
import "./missions.css";
import "./proposal.css";

type MissionDraft = {
  projectId: string;
  goal: string;
  mode: MissionMode;
  leadBotId: string;
};
const STAGES = [
  { id: "prepare", step: "Préparer", title: "Préparer la mission" },
  { id: "verify", step: "Vérifier", title: "Vérifier avant de confier" },
] as const;
type Stage = (typeof STAGES)[number]["id"];
type Tap = { x: number; y: number; at: number };
const REPEAT_MS = 500,
  REPEAT_PX = 48;
const tapOf = (event: MouseEvent): Tap | null =>
  event.detail
    ? { x: event.clientX, y: event.clientY, at: event.timeStamp }
    : null;

export function MissionForm({
  port,
  message,
  done,
  cancel,
}: {
  port: Port;
  message?: MessageView;
  done?: () => void;
  cancel?: () => void;
}) {
  const [draft, setDraft] = useState<MissionDraft>({
    projectId: "",
    goal: message?.handoff?.goal ?? "",
    mode: message?.handoff?.coordinated ? "coordinated" : "direct",
    leadBotId: "",
  });
  const [stage, setStage] = useState<Stage>("prepare");
  const form = useRef<HTMLFormElement>(null),
    heading = useRef<HTMLHeadingElement>(null),
    goalField = useRef<HTMLTextAreaElement>(null),
    moved = useRef(false),
    stageTap = useRef<Tap | null>(null);
  useEffect(() => {
    if (moved.current) heading.current?.focus();
  }, [stage]);
  const command = useMissionCommand(port);
  const projects =
    port.agents?.projects.filter((project) => !project.archived) ?? [];
  const candidates = port.view.bots.filter((bot) => bot.id !== "mino");
  const project = projects.find((p) => p.id === draft.projectId);
  const lead = candidates.find((bot) => bot.id === draft.leadBotId);
  const goal = draft.goal.trim();
  // The verification can outlive its choices: a folder archived or a Bot deleted elsewhere.
  let problem: string | null = null;
  if (!project)
    problem = "Ce dossier n’est plus disponible. Revenez en choisir un autre.";
  else if (draft.mode === "coordinated" && !lead)
    problem =
      "Ce responsable n’est plus disponible. Revenez en choisir un autre.";
  const index = STAGES.findIndex((s) => s.id === stage);
  const set = (patch: Partial<MissionDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const go = (next: Stage, event?: MouseEvent) => {
    moved.current = true;
    stageTap.current = event ? tapOf(event) : null;
    setStage(next);
  };
  function completed(outcome: AgentsOutcome) {
    if (outcome.kind === "accepted") {
      done?.();
      port.go({ page: "missions", missionId: outcome.result.id });
    }
  }
  // Only the fields of the prepare stage are in the form, so the browser checks only them.
  function verify(event?: MouseEvent) {
    goalField.current?.setCustomValidity(
      draft.goal && !goal ? "Écrivez l’objectif." : "",
    );
    if (form.current?.reportValidity()) go("verify", event);
  }
  return (
    <form
      ref={form}
      className="missions-form"
      onClickCapture={(event) => {
        const tap = tapOf(event),
          last = stageTap.current;
        if (
          !tap ||
          !last ||
          tap.at - last.at > REPEAT_MS ||
          Math.hypot(tap.x - last.x, tap.y - last.y) > REPEAT_PX
        )
          return;
        stageTap.current = tap;
        event.preventDefault();
        event.stopPropagation();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (stage === "prepare") return verify();
        if (command.locked || problem) return;
        void command
          .send({
            type: "mission.create",
            requestId: uid(),
            projectId: draft.projectId,
            goal,
            mode: draft.mode,
            model: null,
            effort: null,
            ...(draft.mode === "coordinated"
              ? { leadBotId: draft.leadBotId }
              : {}),
            ...(message ? { origin: { messageId: message.id } } : {}),
          })
          .then((outcome) => {
            if (outcome) completed(outcome);
          });
      }}
    >
      <ol className="missions-steps">
        {STAGES.map((s, i) => (
          <li
            key={s.id}
            className={i <= index ? "reached" : undefined}
            aria-current={s.id === stage ? "step" : undefined}
          >
            {s.step}
          </li>
        ))}
      </ol>
      <h3 ref={heading} tabIndex={-1}>
        Étape {index + 1} sur {STAGES.length} · {STAGES[index]?.title}
      </h3>
      {stage === "prepare" && !projects.length && (
        <p className="missions-hint">
          Ajoutez d’abord un dossier dans{" "}
          <button type="button" onClick={() => port.go({ page: "projects" })}>
            Projets
          </button>
          .
        </p>
      )}
      <fieldset disabled={command.locked}>
        {stage === "prepare" ? (
          <>
            <label>
              Objectif à confier
              <textarea
                ref={goalField}
                required
                maxLength={AGENT_LIMITS.goalChars}
                rows={3}
                value={draft.goal}
                onChange={(event) => {
                  event.target.setCustomValidity("");
                  set({ goal: event.target.value });
                }}
              />
            </label>
            <label>
              Dossier de la mission
              <select
                required
                value={draft.projectId}
                onChange={(event) =>
                  set({
                    projectId: event.target.value,
                    leadBotId:
                      projects.find((p) => p.id === event.target.value)
                        ?.leadBotId ?? "",
                  })
                }
              >
                <option value="">Choisir un dossier</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="missions-row">
              <label>
                Organisation de la mission
                <select
                  value={draft.mode}
                  onChange={(event) =>
                    set({
                      mode:
                        event.target.value === "coordinated"
                          ? "coordinated"
                          : "direct",
                    })
                  }
                >
                  <option value="direct">Un exécutant</option>
                  <option value="coordinated">Avec un responsable</option>
                </select>
              </label>
              {draft.mode === "coordinated" && (
                <label>
                  Responsable de la mission
                  <select
                    required
                    value={draft.leadBotId}
                    onChange={(event) => set({ leadBotId: event.target.value })}
                  >
                    <option value="">Choisir un Bot</option>
                    {candidates.map((bot) => (
                      <option key={bot.id} value={bot.id}>
                        {bot.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {draft.mode === "coordinated" && !candidates.length && (
              <p className="missions-hint">
                Créez un Bot autre que Mino pour coordonner la mission.
              </p>
            )}
          </>
        ) : (
          <MissionReview
            goal={goal}
            project={project}
            mode={draft.mode}
            lead={lead}
          />
        )}
      </fieldset>
      {stage === "verify" &&
        (problem ? (
          <p className="ez-notice" role="status">
            {problem}
          </p>
        ) : (
          <p className="missions-hint">
            Le travail commence après « Confier la mission ». Vous le suivrez
            ensuite dans sa fiche.
          </p>
        ))}
      <CommandFeedback command={command} afterRetry={completed} />
      <div className="missions-nav">
        {cancel && (
          <button
            type="button"
            className="missions-close"
            disabled={command.sending}
            onClick={cancel}
          >
            Fermer la préparation
          </button>
        )}
        {stage === "prepare" ? (
          <button
            type="button"
            className="missions-primary"
            disabled={!projects.length}
            onClick={verify}
          >
            Vérifier
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={command.locked}
              onClick={(event) => go("prepare", event)}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              Modifier
            </button>
            <button
              type="submit"
              className="missions-primary"
              disabled={command.locked || Boolean(problem)}
            >
              Confier la mission
              <ArrowRight size={16} aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </form>
  );
}

function MissionReview({
  goal,
  project,
  mode,
  lead,
}: {
  goal: string;
  project: ProjectView | undefined;
  mode: MissionMode;
  lead: BotView | undefined;
}) {
  return (
    <div className="missions-review">
      <div className="missions-review-goal">
        <span>
          <Target size={15} aria-hidden="true" /> Objectif
        </span>
        <p>{goal}</p>
      </div>
      <dl>
        <div>
          <dt>
            <Folder size={15} aria-hidden="true" /> Dossier
          </dt>
          <dd>
            <strong>{project?.name ?? "Indisponible"}</strong>
            {project && <code>{project.path}</code>}
          </dd>
        </div>
        <div>
          <dt>
            <Users size={15} aria-hidden="true" /> Organisation
          </dt>
          <dd>
            {mode === "direct" ? (
              <strong>Un exécutant</strong>
            ) : (
              <span className="missions-review-lead">
                {lead && (
                  <Mascot shape={lead.shape} color={lead.color} size={24} />
                )}
                <span>
                  <strong>{lead?.name ?? "Indisponible"}</strong> responsable
                </span>
              </span>
            )}
          </dd>
        </div>
      </dl>
    </div>
  );
}

export function MissionProposal({
  port,
  message,
}: {
  port: Port;
  message: MessageView;
}) {
  const [preparing, setPreparing] = useState(false);
  const body = useRef<HTMLDivElement>(null),
    toggled = useRef(false);
  useEffect(() => {
    if (!toggled.current) return;
    const target = body.current?.querySelector<HTMLElement>(
      preparing ? ".missions-form h3" : ".mission-offer-open",
    );
    target?.focus();
    if (preparing)
      body.current
        ?.querySelector("select")
        ?.scrollIntoView({ block: "nearest" });
  }, [preparing]);
  if (!message.handoff) return null;
  const existing = port.agents?.missions.find(
    (mission) => mission.originMessageId === message.id && !mission.parentId,
  );
  const prepare = (next: boolean) => {
    toggled.current = true;
    setPreparing(next);
  };
  let offer = (
    <div className="mission-offer-actions">
      <button
        type="button"
        className="mission-offer-open"
        onClick={() => prepare(true)}
      >
        Préparer la mission
        <ArrowRight size={16} aria-hidden="true" />
      </button>
    </div>
  );
  if (!port.agents)
    offer = <p className="mission-offer-why">Chargement des dossiers…</p>;
  else if (preparing)
    offer = (
      <MissionForm
        key={message.id}
        port={port}
        message={message}
        cancel={() => prepare(false)}
      />
    );
  return (
    <section
      className="missions-proposal mission-offer"
      aria-label="Mission avec Mino"
      data-origin-message-id={message.id}
    >
      <Landscape />
      <div className="mission-offer-body" ref={body}>
        <p className="mission-offer-cap">Mission proposée</p>
        <h3>{message.handoff.goal}</h3>
        <p className="mission-offer-why">{message.handoff.why}</p>
        {existing ? (
          <div className="mission-offer-actions">
            <button
              type="button"
              onClick={() =>
                port.go({ page: "missions", missionId: existing.id })
              }
            >
              Consulter la mission ·{" "}
              {statuses[existing.status] ?? existing.status}
            </button>
          </div>
        ) : (
          offer
        )}
      </div>
    </section>
  );
}
