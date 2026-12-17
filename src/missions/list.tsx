import { useState } from "react";
import { Sparkles } from "lucide-react";
import { statuses } from "../api";
import type { Port } from "../port";
import { STATUS_TONES, ShortDate, WorkRow } from "../ui/work-list";
import { MissionForm } from ".";

export function MissionList({ port }: { port: Port }) {
  const [creating, setCreating] = useState(false);
  const missions =
    port.agents?.missions.filter((mission) => !mission.parentId) ?? [];
  return (
    <section className="missions-page content-page">
      <header>
        <h1>Missions</h1>
        <button className="ez-btn-primary" onClick={() => setCreating(true)}>
          Nouvelle mission
        </button>
      </header>
      {creating && (
        <section className="missions-card">
          <h2>Nouvelle mission</h2>
          <MissionForm
            port={port}
            done={() => setCreating(false)}
            cancel={() => setCreating(false)}
          />
        </section>
      )}
      {!port.agents ? (
        <p className="ez-empty">Chargement des missions…</p>
      ) : (
        <>
          {port.agents.engine.state === "unavailable" && (
            <p className="ez-notice" role="status">
              {port.agents.engine.message ?? "Exécutant indisponible."}
            </p>
          )}
          {!missions.length && !creating && (
            <p className="ez-empty">Aucune mission pour le moment.</p>
          )}
          {missions.length > 0 && (
            <ul className="ez-work-list" aria-label="Missions">
              {missions.map((mission) => (
                <li key={mission.id}>
                  <WorkRow
                    icon={Sparkles}
                    tone={STATUS_TONES[mission.status]}
                    title={mission.title}
                    detail={mission.waiting}
                    meta={
                      <>
                        {port.agents?.projects.find(
                          (project) => project.id === mission.projectId,
                        )?.name ?? "Projet indisponible"}{" "}
                        ·{" "}
                        {mission.mode === "coordinated"
                          ? "Avec un responsable"
                          : "Un exécutant"}{" "}
                        · <ShortDate date={mission.updatedAt} />
                      </>
                    }
                    state={statuses[mission.status] ?? mission.status}
                    onOpen={() =>
                      port.go({ page: "missions", missionId: mission.id })
                    }
                  />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
