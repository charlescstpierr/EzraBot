import { useState } from "react";
import { statuses } from "../api";
import type { Port } from "../port";
import { MissionForm } from ".";

export function MissionList({ port }: { port: Port }) {
  const [creating, setCreating] = useState(false);
  return (
    <section className="missions-page">
      <header>
        <div>
          <h1>Missions</h1>
          <p>Un objectif, un dossier et les décisions de Mino.</p>
        </div>
        <button onClick={() => setCreating(true)}>Nouvelle mission</button>
      </header>
      {creating && (
        <section className="missions-card">
          <h2>Préparer une mission</h2>
          <MissionForm
            port={port}
            done={() => setCreating(false)}
            cancel={() => setCreating(false)}
          />
        </section>
      )}
      {!port.agents ? (
        <p>Chargement des missions…</p>
      ) : (
        <>
          {port.agents.engine.state === "unavailable" && (
            <p role="status">
              {port.agents.engine.message ?? "Exécutant indisponible."}
            </p>
          )}
          {!port.agents.missions.length && (
            <p>Aucune mission. Préparez un objectif pour commencer.</p>
          )}
          <div className="missions-list">
            {port.agents.missions
              .filter((mission) => !mission.parentId)
              .map((mission) => (
                <button
                  className="missions-card"
                  key={mission.id}
                  onClick={() =>
                    port.go({ page: "missions", missionId: mission.id })
                  }
                >
                  <strong>{mission.title}</strong>
                  <span>{statuses[mission.status] ?? mission.status}</span>
                  <small>
                    {port.agents?.projects.find(
                      (project) => project.id === mission.projectId,
                    )?.name ?? "Projet indisponible"}{" "}
                    ·{" "}
                    {mission.mode === "coordinated"
                      ? "Avec un responsable"
                      : "Un exécutant"}
                  </small>
                  {mission.waiting && <span>{mission.waiting}</span>}
                </button>
              ))}
          </div>
        </>
      )}
    </section>
  );
}
