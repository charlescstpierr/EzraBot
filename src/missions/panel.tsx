import { useEffect, useState } from "react";
import {
  AGENT_LIMITS,
  currentThreadRefusal,
  inspectionLimits,
  inspectionNotes,
  inspectionReport,
  inspectionToRead,
  continueCommand,
  resumeCommand,
  type AgentCommand,
  type AttemptView,
  type EvidenceView,
  type MissionDetail,
  type MissionStatus,
} from "../../server/src/agent-protocol";
import { getMission, statuses, uid } from "../api";
import { Markdown } from "../Markdown";
import { Mascot } from "../Mascot";
import type { MissionResponse, Port } from "../port";
import { CommandFeedback, useMissionCommand } from "./command";
import { StepTrack } from "./track-view";

function Evidence({
  evidence,
}: {
  evidence: Pick<EvidenceView, "check" | "checkCommand" | "observed">;
}) {
  return (
    <div className="missions-evidence">
      {evidence.check ? (
        <>
          <p>
            Contrôle · code de sortie {evidence.check.exitCode ?? "inconnu"}
          </p>
          <pre>{JSON.stringify(evidence.check.command)}</pre>
          <pre>{evidence.check.output}</pre>
          {evidence.check.error && <p>{evidence.check.error}</p>}
        </>
      ) : (
        <p>
          {evidence.checkCommand
            ? "Contrôle non confirmé."
            : "Aucune commande de contrôle pour cet essai."}
        </p>
      )}
      {evidence.observed ? (
        <>
          <p>
            {evidence.observed.git ? "Dépôt Git observé" : "Dossier sans Git"} ·{" "}
            {evidence.observed.at}
          </p>
          <pre>
            {evidence.observed.head ?? "HEAD non fourni"}
            {"\n"}
            {evidence.observed.status.join("\n")}
            {"\n"}
            {evidence.observed.diffStat}
          </pre>
          <p>Fichiers modifiés pendant l’essai</p>
          <pre>
            {evidence.observed.changedDuringAttempt.join("\n") ||
              "Aucun fichier signalé."}
          </pre>
          {evidence.observed.error && <p>{evidence.observed.error}</p>}
        </>
      ) : (
        <p>Observation du dossier non fournie.</p>
      )}
    </div>
  );
}

function Attempt({ attempt }: { attempt: AttemptView }) {
  const report = attempt.inspects
    ? inspectionReport(attempt)
    : attempt.finalText;
  return (
    <details className="missions-attempt">
      <summary>
        Essai {attempt.n} · {attempt.kind} ·{" "}
        {statuses[attempt.state] ?? attempt.state}
      </summary>
      <p>
        Objectif révision {attempt.goalRev} · {attempt.sandbox} ·{" "}
        {attempt.model ?? "Modèle non fourni"} ·{" "}
        {attempt.effort ?? "Effort non fourni"}
      </p>
      {attempt.note && <p>{attempt.note}</p>}
      {attempt.trigger && <p>{attempt.trigger}</p>}
      {attempt.errorMessage && (
        <p role="alert">
          {attempt.errorCode} · {attempt.errorMessage}
        </p>
      )}
      {report && <Markdown text={report} />}
      <p>
        {attempt.usage
          ? `${attempt.usage.total} tokens rapportés, dont ${attempt.usage.input} en entrée et ${attempt.usage.output} en sortie.`
          : "Consommation de tokens inconnue."}
      </p>
      <Evidence evidence={attempt} />
      {attempt.input && (
        <details>
          <summary>Consigne transmise</summary>
          <pre>{attempt.input}</pre>
        </details>
      )}
      {attempt.threadId && <p>Fil de l’exécutant · {attempt.threadId}</p>}
    </details>
  );
}

function MissionFacts({ mission }: { mission: MissionDetail }) {
  return (
    <>
      <p>
        {mission.mode === "coordinated"
          ? "Mission coordonnée"
          : "Mission directe"}{" "}
        · Objectif révision {mission.goalRev}
      </p>
      <Markdown text={mission.goals.at(-1)?.text ?? mission.title} />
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
    </>
  );
}

function MissionHead({
  mission,
  project,
  running,
}: {
  mission: MissionDetail;
  project: string;
  running: boolean;
}) {
  return running ? (
    <div className="missions-run-head">
      <h1>{mission.title}</h1>
      <p className="missions-context">
        {project}
        {mission.lead && ` · avec ${mission.lead.name}`}
      </p>
    </div>
  ) : (
    <>
      <header>
        <div>
          <p className="missions-eyebrow">
            {project}
            {" ·"} {statuses[mission.status] ?? mission.status}
          </p>
          <h1>{mission.title}</h1>
        </div>
        {mission.lead && (
          <div className="missions-lead">
            <Mascot shape={mission.lead.shape} color={mission.lead.color} />
            <span>Responsable · {mission.lead.name}</span>
          </div>
        )}
      </header>
      <MissionFacts mission={mission} />
    </>
  );
}

function InspectionActions({
  mission,
  locked,
  send,
}: {
  mission: MissionDetail;
  locked: boolean;
  send: (input: AgentCommand) => Promise<void>;
}) {
  const inspection = inspectionToRead(mission);
  const { inspect: unknownId, authorize: inspectionId } = mission.can;
  return (
    <>
      {inspection && (
        <section className="missions-card">
          <h2>Constat en lecture seule · essai {inspection.n}</h2>
          <Markdown
            text={inspectionReport(inspection) ?? "Aucun rapport fourni."}
          />
          <p>{inspectionLimits(inspection)}</p>
        </section>
      )}
      {inspectionNotes(mission).map((note) => (
        <p key={note}>{note}</p>
      ))}
      {unknownId && (
        <button
          disabled={locked}
          onClick={() =>
            void send({
              type: "mission.inspect",
              requestId: uid(),
              missionId: mission.id,
              unknownId,
            })
          }
        >
          {inspection ? "Refaire" : "Faire"} un constat en lecture seule
        </button>
      )}
      {inspectionId && (
        <button
          disabled={locked}
          onClick={() =>
            void send({
              type: "mission.authorize",
              requestId: uid(),
              missionId: mission.id,
              inspectionId,
            })
          }
        >
          {mission.mode === "coordinated"
            ? "Autoriser le responsable à reprendre"
            : "Autoriser la reprise en écriture"}
        </button>
      )}
    </>
  );
}

function MissionActions({
  mission,
  locked,
  send,
  edit,
}: {
  mission: MissionDetail;
  locked: boolean;
  send: (input: AgentCommand) => Promise<void>;
  edit: (kind: "continue" | "revise") => void;
}) {
  const missionId = mission.id;
  const order = (
    type:
      "mission.stop" | "mission.review" | "mission.budget",
    label: string,
  ) => (
    <button
      disabled={locked}
      onClick={() => void send({ type, requestId: uid(), missionId })}
    >
      {label}
    </button>
  );
  return (
    <div className="missions-actions">
      {mission.can.stop && order("mission.stop", "Arrêter")}
      {mission.can.resume && !mission.can.inspect && (
        <button
          disabled={locked}
          onClick={() =>
            void send({ ...resumeCommand(mission), requestId: uid() })
          }
        >
          Reprendre après vérification du dossier
        </button>
      )}
      <InspectionActions mission={mission} locked={locked} send={send} />
      {mission.can.continue && (
        <button disabled={locked} onClick={() => edit("continue")}>
          Préciser à Mino
        </button>
      )}
      {mission.can.revise && (
        <button disabled={locked} onClick={() => edit("revise")}>
          Modifier l’objectif
        </button>
      )}
      {mission.can.review && order("mission.review", "Demander une relecture")}
      {mission.can.budget &&
        order(
          "mission.budget",
          `Accorder ${mission.mode === "coordinated" ? AGENT_LIMITS.coordinatedStep : AGENT_LIMITS.budgetStep} essais`,
        )}
      {mission.can.accept && (
        <button
          disabled={locked}
          onClick={() => {
            if (mission.can.accept)
              void send({
                type: "mission.accept",
                requestId: uid(),
                missionId,
                attemptId: mission.can.accept,
              });
          }}
        >
          {mission.mode === "coordinated"
            ? "Valider la synthèse"
            : "Valider ce résultat"}
        </button>
      )}
    </div>
  );
}

function MissionLog({
  mission,
  running,
  open,
}: {
  mission: MissionDetail;
  running: boolean;
  open: (id: string) => void;
}) {
  return (
    <details
      className={running ? "missions-more" : undefined}
      open={!running || undefined}
    >
      <summary hidden={!running}>Détails</summary>
      {running && <MissionFacts mission={mission} />}
      {mission.decisions.length > 0 && (
        <section>
          <h2>Décisions du responsable</h2>
          {mission.decisions.map((decision) => (
            <details className="missions-card" key={decision.id}>
              <summary>
                Décision {decision.n} · {decision.kind ?? "illisible"} ·{" "}
                {decision.outcome === "applied" ? "appliquée" : "refusée"}
              </summary>
              <p>
                Essai {decision.attemptN} · objectif {decision.goalRev}
              </p>
              {decision.refusal && <p>{decision.refusal}</p>}
              <pre>{decision.raw}</pre>
              {decision.childId && (
                <button onClick={() => open(decision.childId ?? "")}>
                  Consulter l’étape
                </button>
              )}
            </details>
          ))}
        </section>
      )}
      <section>
        <h2>Essais</h2>
        {mission.attempts.map((attempt) => (
          <Attempt key={attempt.id} attempt={attempt} />
        ))}
      </section>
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

const RUNNING: MissionStatus[] = ["queued", "running", "stopping"];

export function MissionPanel({
  port,
  missionId,
}: {
  port: Port;
  missionId: string;
}) {
  return <MissionContent key={missionId} port={port} missionId={missionId} />;
}

function MissionContent({
  port,
  missionId,
}: {
  port: Port;
  missionId: string;
}) {
  const [response, setResponse] = useState<MissionResponse | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState<"continue" | "revise" | null>(null);
  const [draft, setDraft] = useState<ReturnType<typeof continueCommand> | null>(null);
  const [goal, setGoal] = useState("");
  const [start, setStart] = useState(false);
  const command = useMissionCommand(port);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const result = await getMission(missionId, controller.signal);
        if (!controller.signal.aborted) {
          setResponse(result);
          setError("");
        }
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(
            cause instanceof Error
              ? cause.message
              : "Impossible de charger la mission.",
          );
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(() => {
            void load();
          }, 2500);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [missionId, port.agents?.rev, refresh]);
  async function send(input: AgentCommand) {
    if (command.locked || error) return;
    const result = await command.send(input);
    if (result?.kind === "accepted") {
      setEditing(null);
      setDraft(null);
    }
    if (result) setRefresh((value) => value + 1);
  }
  const mission = response?.mission;
  const refusal = mission && currentThreadRefusal(mission);
  const locked = command.locked || Boolean(error);
  const running = mission ? RUNNING.includes(mission.status) : false;
  const openMission = (id: string) =>
    port.go({ page: "missions", missionId: id });
  return (
    <section className={`missions-page${running ? " is-running" : ""}`}>
      <button onClick={() => port.go({ page: "missions" })}>
        Toutes les missions
      </button>
      {error && (
        <div role="alert">
          <p>{error}</p>
          <button onClick={() => setRefresh((value) => value + 1)}>
            Actualiser la mission
          </button>
        </div>
      )}
      {!mission ? (
        <p>Chargement de la mission…</p>
      ) : (
        <>
          <MissionHead
            mission={mission}
            project={response.project?.name ?? "Projet indisponible"}
            running={running}
          />
          {refusal && <p role="alert">{refusal}</p>}
          {mission.waiting && (
            <section className="missions-card">
              <h2>Décision attendue</h2>
              <p>{mission.waiting}</p>
            </section>
          )}
          {mission.acceptBlocked && (
            <p role="status">Validation bloquée · {mission.acceptBlocked}</p>
          )}
          <StepTrack mission={mission} running={running} open={openMission}>
            <MissionActions
              mission={mission}
              locked={locked}
              send={send}
              edit={(kind) => {
                if (kind === "revise") {
                  setGoal(mission.goals.at(-1)?.text ?? "");
                  setStart(false);
                }
                setEditing(kind);
              }}
            />
            <CommandFeedback
              command={command}
              afterRetry={(result) => {
                if (result.kind === "accepted") {
                  setEditing(null);
                  setDraft(null);
                }
                setRefresh((value) => value + 1);
              }}
            />
            {editing && (
              <form
                className="missions-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (editing === "continue" && mission.can.continue)
                    void send({
                      ...(draft ?? continueCommand(mission, "")),
                      note: draft?.note.trim() ?? "",
                      requestId: uid(),
                    });
                  if (editing === "revise" && mission.can.revise && goal.trim())
                    void send({
                      type: "mission.revise",
                      requestId: uid(),
                      missionId,
                      goal: goal.trim(),
                      start,
                    });
                }}
              >
                <fieldset
                  disabled={
                    locked ||
                    (editing === "continue"
                      ? !mission.can.continue
                      : !mission.can.revise)
                  }
                >
                  {editing === "continue" ? (
                    <label>
                      Précision pour Mino
                      <textarea
                        maxLength={AGENT_LIMITS.noteChars}
                        value={draft?.note ?? ""}
                        onChange={(event) => setDraft(continueCommand(mission, event.target.value))}
                      />
                    </label>
                  ) : (
                    <>
                      <label>
                        Nouvel objectif
                        <textarea
                          required
                          maxLength={AGENT_LIMITS.goalChars}
                          value={goal}
                          onChange={(event) => setGoal(event.target.value)}
                        />
                      </label>
                      <label className="missions-check">
                        <input
                          type="checkbox"
                          checked={start}
                          onChange={(event) => setStart(event.target.checked)}
                        />
                        Relancer après enregistrement
                      </label>
                    </>
                  )}
                  <button type="submit">
                    {editing === "continue"
                      ? "Envoyer la précision"
                      : "Enregistrer l’objectif"}
                  </button>
                </fieldset>
                <button
                  type="button"
                  disabled={command.sending}
                  onClick={() => setEditing(null)}
                >
                  Annuler la modification
                </button>
              </form>
            )}
          </StepTrack>
          {mission.parent && (
            <section className="missions-card">
              <h2>Mission parente</h2>
              <button
                onClick={() =>
                  port.go({ page: "missions", missionId: mission.parent?.id })
                }
              >
                {mission.parent.title}
              </button>
              <p>
                Décision {mission.parent.decisionN ?? "non fournie"} ·{" "}
                {mission.parent.current
                  ? "Objectif courant"
                  : "Objectif précédent"}
              </p>
            </section>
          )}
          {mission.origin && (
            <details>
              <summary>Demande d’origine</summary>
              <Markdown text={mission.origin.text} />
              <p>Message · {mission.origin.messageId}</p>
              {port.view.messages.find(
                (message) => message.id === mission.origin?.messageId,
              ) && (
                <button
                  onClick={() => {
                    const message = port.view.messages.find(
                      (item) => item.id === mission.origin?.messageId,
                    );
                    if (message)
                      port.go({
                        page: "chat",
                        botId: message.threadBotId,
                        messageId: message.id,
                      });
                  }}
                >
                  Ouvrir le message
                </button>
              )}
            </details>
          )}
          {mission.synthesis && (
            <section className="missions-card">
              <h2>Synthèse</h2>
              <Markdown text={mission.synthesis.summary} />
              <h3>Limites signalées</h3>
              <Markdown
                text={mission.synthesis.limits || "Aucune limite fournie."}
              />
              <h3>Preuves vérifiées par le PC</h3>
              {mission.synthesis.evidence.map((evidence, index) => (
                <details
                  key={`${evidence.childId}-${evidence.attemptId}-${index}`}
                >
                  <summary>
                    {evidence.childTitle} · essai{" "}
                    {evidence.attemptN ?? "inconnu"}
                  </summary>
                  <button
                    onClick={() =>
                      port.go({ page: "missions", missionId: evidence.childId })
                    }
                  >
                    Consulter cette étape
                  </button>
                  <Evidence evidence={evidence} />
                </details>
              ))}
              {mission.synthesis.final && (
                <Attempt attempt={mission.synthesis.final} />
              )}
            </section>
          )}
          {mission.live && (
            <section>
              <h2>Texte en cours</h2>
              {mission.live.activity && <p>{mission.live.activity}</p>}
              <Markdown text={mission.live.text} />
            </section>
          )}
          <MissionLog mission={mission} running={running} open={openMission} />
        </>
      )}
    </section>
  );
}
