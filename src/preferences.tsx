import {
  ArrowRight,
  Download,
  Globe,
  KeyRound,
  LayoutGrid,
  Monitor,
  Settings,
  ShieldCheck,
} from "lucide-react";
import type { PcView } from "../server/src/tools-protocol";
import { DesktopSettingsPanel } from "./governance/desktop-settings";
import type { CommandRunner, Port, Route } from "./port";
import { ProfileSection, VisualPreferences } from "./profile";
import type { ThemePreference } from "./theme";
import { ToolConnections } from "./tools/settings";

const THEME_CHOICES: [ThemePreference, string][] = [
  ["system", "Système"],
  ["light", "Clair"],
  ["dark", "Sombre"],
];

/** The body of the Préférences window and of its Ordinateur page. It loads with the pages outside the chat. */
export function PreferencesModalContent({
  dialog,
  view,
  port,
  offline,
  run,
  apply,
  theme,
  selectedBot,
  go,
  openComputer,
}: {
  dialog: "computer" | "settings";
  view: PcView | null;
  port: Port | null;
  offline: boolean;
  run: CommandRunner["app"];
  apply(view: PcView): void;
  theme: {
    preference: ThemePreference;
    setPreference(preference: ThemePreference): void;
  };
  selectedBot: { id: string; name: string } | undefined;
  go(next: Route): void;
  openComputer(): void;
}) {
  if (dialog === "computer")
    return (
      <>
        <Monitor size={32} />
        <h2>Votre ordinateur, votre espace.</h2>
        <p>
          Le PC conserve les échanges et exécute les missions acceptées. Il doit
          rester allumé pendant le travail.
        </p>
        <div className="info-row">
          <span>Service PC</span>
          <strong>{offline ? "Déconnecté" : "Connecté en local"}</strong>
        </div>
        <div className="info-row">
          <span>Moteur Codex</span>
          <strong>
            {view?.engine.state === "ready" ? "Disponible" : "Indisponible"}
          </strong>
        </div>
        {view?.engine.state === "unavailable" && (
          <p className="notice">{view.engine.message}</p>
        )}
        <a className="black" href="/devices">
          Connecter mon téléphone
          <ArrowRight size={16} />
        </a>
        <small>
          Connexion privée HTTPS et Tailscale requise. L’association doit être
          approuvée sur le PC.
        </small>
        <button
          className="outline"
          onClick={() => go({ page: "governance", tab: "integrations" })}
        >
          <KeyRound size={17} aria-hidden="true" /> Configurer l’accès HTTPS
          téléphone
        </button>
        <DesktopSettingsPanel rev={view?.rev ?? 0} />
      </>
    );
  return (
    <>
      <Settings size={28} />
      <h2>Votre espace personnel</h2>
      {port && (
        <>
          <ProfileSection view={port.view} run={run} apply={apply} />
          <VisualPreferences view={port.view} run={run} />
        </>
      )}
      <p>React et Three.js avec les données conservées sur votre PC.</p>
      <div className="theme-switch" role="group" aria-label="Apparence">
        {THEME_CHOICES.map(([choice, label]) => (
          <button
            key={choice}
            aria-pressed={theme.preference === choice}
            onClick={() => theme.setPreference(choice)}
          >
            {label}
          </button>
        ))}
      </div>
      <a
        className="outline"
        href={`/api/export?threadBotId=${encodeURIComponent(view?.activeBotId ?? "")}`}
      >
        <Download size={16} />
        Exporter la conversation
      </a>
      {selectedBot && (
        <button
          className="outline"
          onClick={() => go({ page: "characters", botId: selectedBot.id })}
        >
          Personnaliser {selectedBot.name}
          <ArrowRight size={16} />
        </button>
      )}
      <a className="outline" href="/advanced">
        Client de référence
        <ArrowRight size={16} />
      </a>
      {port && <ToolConnections port={port} />}
      <button className="outline" onClick={openComputer}>
        <Monitor size={17} aria-hidden="true" /> Ordinateur et connexion
        téléphone
      </button>
      <button className="outline" onClick={() => go({ page: "governance" })}>
        <ShieldCheck size={17} aria-hidden="true" /> Gouvernance : droits,
        journal et coûts
      </button>
      <button
        className="outline"
        onClick={() => go({ page: "governance", tab: "providers" })}
      >
        <KeyRound size={17} aria-hidden="true" /> Fournisseurs IA : OpenAI,
        Anthropic, Gemini, Ollama
      </button>
      <button
        className="outline"
        onClick={() => go({ page: "governance", tab: "integrations" })}
      >
        <LayoutGrid size={17} aria-hidden="true" /> Intégrations : Honcho,
        recherche web, Podman, téléphone
      </button>
      <button className="outline" onClick={() => go({ page: "browser" })}>
        <Globe size={17} aria-hidden="true" /> Navigateur des Bots
      </button>
      <p className="notice">
        Les animations suivent le mouvement réduit du système. Aucun secret
        n’est stocké dans le client.
      </p>
    </>
  );
}
