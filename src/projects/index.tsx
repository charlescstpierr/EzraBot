import { useEffect, useRef, useState } from "react";
import {
  AGENT_LIMITS,
  type AgentCommand,
  type ProjectView,
} from "../../server/src/agent-protocol";
import type { AgentsOutcome, Port } from "../port";
import { statuses, uid } from "../api";
import { AgentCommandFeedback, useAgentCommand } from "../agent-outbox";
import { Folder, GitBranch, ListChecks, Sparkles } from "lucide-react";
import { STATUS_TONES, ShortDate, WorkRow } from "../ui/work-list";
import "./projects.css";

function commandText(command: ProjectView["checkCommand"]) {
  return command?.join(" ") ?? "";
}

export function ProjectsPage({ port }: { port: Port }) {
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [check, setCheck] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [editCheck, setEditCheck] = useState("");
  const [archiving, setArchiving] = useState<string | null>(null);
  const command = useAgentCommand(port);
  const { sending, locked } = command;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (adding) dialog.current?.showModal();
  }, [adding]);
  function settle(result: AgentsOutcome | null) {
    if (result?.kind !== "accepted") return;
    setAdding(false);
    setPath("");
    setName("");
    setCheck("");
    setEditing(null);
    setArchiving(null);
  }
  function send(input: AgentCommand) {
    void command.send(input).then(settle);
  }
  const active =
    port.agents?.projects.filter((project) => !project.archived) ?? [];
  const archived =
    port.agents?.projects.filter((project) => project.archived) ?? [];
  const missionsOf = (projectId: string) =>
    port.agents?.missions.filter(
      (mission) => mission.projectId === projectId && !mission.parentId,
    ) ?? [];
  return (
    <section className="projects-page">
      <header>
        <h1>Projets</h1>
        <button
          className="ez-btn-primary"
          disabled={locked}
          onClick={() => setAdding(true)}
        >
          Ajouter un dossier
        </button>
      </header>
      {!adding && (
        <AgentCommandFeedback
          command={command}
          afterRetry={settle}
          className="projects-error"
        />
      )}
      {!port.agents ? (
        <p className="ez-empty">Chargement des projets…</p>
      ) : (
        <>
          {port.agents.engine.state === "unavailable" && (
            <p className="ez-notice" role="status">
              {port.agents.engine.message ?? "Exécutant indisponible."}
            </p>
          )}
          {!active.length && (
            <p className="ez-empty">
              Aucun dossier. Les missions travaillent seulement dans les
              dossiers ajoutés ici.
            </p>
          )}
          <div className="projects-list">
            {active.map((project) => (
              <article className="projects-card" key={project.id}>
                <div className="projects-card-head">
                  <span className="projects-icon" aria-hidden="true">
                    <Folder size={20} />
                  </span>
                  <div>
                    <h2>{project.name}</h2>
                    <p className="projects-path">{project.path}</p>
                  </div>
                </div>
                <ul className="projects-facts">
                  <li>
                    <GitBranch size={15} aria-hidden="true" />
                    {project.git
                      ? "Dépôt Git détecté"
                      : "Pas un dépôt Git · fichiers changés non listés"}
                  </li>
                  <li>
                    <ListChecks size={15} aria-hidden="true" />
                    {project.checkCommand ? (
                      <span>
                        Contrôle après chaque essai ·{" "}
                        <code>{commandText(project.checkCommand)}</code>
                      </span>
                    ) : (
                      "Sans commande de contrôle"
                    )}
                  </li>
                </ul>
                <div className="projects-actions">
                  <button
                    className="ez-btn-primary"
                    onClick={() => port.go({ page: "missions" })}
                  >
                    Préparer une mission
                  </button>
                  <button
                    disabled={locked}
                    onClick={() => {
                      setEditing(project.id);
                      setEditCheck(commandText(project.checkCommand));
                    }}
                  >
                    Modifier le contrôle
                  </button>
                  <button
                    disabled={locked}
                    onClick={() => setArchiving(project.id)}
                  >
                    Archiver
                  </button>
                </div>
                {editing === project.id && (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      send({
                        type: "project.update",
                        requestId: uid(),
                        projectId: project.id,
                        checkCommand: editCheck.trim(),
                      });
                    }}
                  >
                    <fieldset disabled={locked}>
                      <label>
                        Commande de contrôle
                        <input
                          maxLength={AGENT_LIMITS.checkCommandChars}
                          value={editCheck}
                          onChange={(event) => setEditCheck(event.target.value)}
                        />
                      </label>
                      <p className="projects-hint">
                        Commande lancée sans shell. Pas de pipes ni de
                        redirections. Laissez vide pour ne pas effectuer de
                        contrôle.
                      </p>
                      <div className="projects-actions">
                        <button type="submit" className="ez-btn-primary">
                          Enregistrer le contrôle
                        </button>
                        <button type="button" onClick={() => setEditing(null)}>
                          Annuler
                        </button>
                      </div>
                    </fieldset>
                  </form>
                )}
                {archiving === project.id && (
                  <section
                    className="projects-confirm"
                    role="group"
                    aria-label="Confirmer l’archivage"
                  >
                    <p>
                      Archiver « {project.name} » ? Le dossier et ses fichiers
                      restent sur le PC.
                    </p>
                    <div className="projects-actions">
                      <button
                        className="ez-btn-primary"
                        disabled={locked}
                        onClick={() =>
                          send({
                            type: "project.archive",
                            requestId: uid(),
                            projectId: project.id,
                          })
                        }
                      >
                        Confirmer l’archivage
                      </button>
                      <button
                        disabled={locked}
                        onClick={() => setArchiving(null)}
                      >
                        Garder le projet
                      </button>
                    </div>
                  </section>
                )}
                {missionsOf(project.id).length > 0 && (
                  <ul
                    className="ez-work-list"
                    aria-label={`Missions de ${project.name}`}
                  >
                    {missionsOf(project.id).map((mission) => (
                      <li key={mission.id}>
                        <WorkRow
                          icon={Sparkles}
                          tone={STATUS_TONES[mission.status]}
                          title={mission.title}
                          meta={<ShortDate date={mission.updatedAt} />}
                          state={statuses[mission.status] ?? mission.status}
                          onOpen={() =>
                            port.go({ page: "missions", missionId: mission.id })
                          }
                        />
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            ))}
          </div>
          {archived.length > 0 && (
            <details className="projects-archived">
              <summary>Projets archivés · {archived.length}</summary>
              {archived.map((project) => (
                <p key={project.id}>
                  {project.name} · {project.path}
                </p>
              ))}
            </details>
          )}
        </>
      )}
      {adding && (
        <dialog
          ref={dialog}
          onCancel={(event) => {
            event.preventDefault();
            if (!sending) setAdding(false);
          }}
          aria-labelledby="projects-add-title"
          className="projects-dialog"
        >
          <h2 id="projects-add-title">Ajouter un dossier</h2>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (path.trim())
                send({
                  type: "project.add",
                  requestId: uid(),
                  path: path.trim(),
                  name: name.trim(),
                  checkCommand: check.trim(),
                });
            }}
          >
            <fieldset disabled={locked}>
              <label>
                Chemin complet du dossier
                <input
                  autoFocus
                  required
                  maxLength={AGENT_LIMITS.pathChars}
                  value={path}
                  onChange={(event) => setPath(event.target.value)}
                />
              </label>
              <label>
                Nom affiché
                <input
                  maxLength={AGENT_LIMITS.projectNameChars}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label>
                Commande de contrôle
                <input
                  maxLength={AGENT_LIMITS.checkCommandChars}
                  placeholder="npm test"
                  value={check}
                  onChange={(event) => setCheck(event.target.value)}
                />
              </label>
              <p>
                Commande lancée sans shell. Pas de pipes ni de redirections. Un
                champ vide signifie aucun contrôle.
              </p>
              <p>
                L’exécutant pourra modifier ce dossier dans les permissions
                actuelles du moteur PC.
              </p>
              <button type="submit" className="ez-btn-primary">
                Confier ce dossier
              </button>
            </fieldset>
          </form>
          <button disabled={sending} onClick={() => setAdding(false)}>
            Fermer
          </button>
          <AgentCommandFeedback command={command} afterRetry={settle} />
        </dialog>
      )}
    </section>
  );
}
