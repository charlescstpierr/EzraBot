import {
  ArrowRight,
  ChevronRight,
  Download,
  ExternalLink,
  Eye,
  Globe,
  KeyRound,
  LayoutGrid,
  Monitor,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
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
  openAccess,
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
  openAccess: () => void;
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
          className="outline ez-pref-row"
          onClick={() => go({ page: "governance", tab: "integrations" })}
        >
          <span className="ez-pref-icon" aria-hidden="true">
            <KeyRound size={17} />
          </span>
          <span className="ez-pref-label">Configurer l’accès HTTPS téléphone</span>
          <ChevronRight
            size={15}
            className="ez-pref-chevron"
            aria-hidden="true"
          />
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
      <div className="ez-pref-list">
        <a
          className="outline ez-pref-row"
          href={`/api/export?threadBotId=${encodeURIComponent(view?.activeBotId ?? "")}`}
        >
          <span className="ez-pref-icon" aria-hidden="true">
            <Download size={16} />
          </span>
          <span className="ez-pref-label">Exporter la conversation</span>
          <ChevronRight
            size={15}
            className="ez-pref-chevron"
            aria-hidden="true"
          />
        </a>
        {selectedBot && (
          <button
            className="outline ez-pref-row"
            onClick={() => go({ page: "characters", botId: selectedBot.id })}
          >
            <span className="ez-pref-icon" aria-hidden="true">
              <SlidersHorizontal size={16} />
            </span>
            <span className="ez-pref-label">
              Personnaliser {selectedBot.name}
            </span>
            <ChevronRight
              size={15}
              className="ez-pref-chevron"
              aria-hidden="true"
            />
          </button>
        )}
        <a className="outline ez-pref-row" href="/advanced">
          <span className="ez-pref-icon" aria-hidden="true">
            <ExternalLink size={16} />
          </span>
          <span className="ez-pref-label">Client de référence</span>
          <ChevronRight
            size={15}
            className="ez-pref-chevron"
            aria-hidden="true"
          />
        </a>
      </div>
      {port && <ToolConnections port={port} />}
      <div className="ez-pref-list">
        <button className="outline ez-pref-row" onClick={openAccess}>
          <span className="ez-pref-icon" aria-hidden="true">
            <Eye size={17} />
          </span>
          <span className="ez-pref-label">
            Droits et accès
            <span className="ez-pref-sub"> : ce qui peut quitter ce PC</span>
          </span>
          <ChevronRight
            size={15}
            className="ez-pref-chevron"
            aria-hidden="true"
          />
        </button>
        <button className="outline ez-pref-row" onClick={openComputer}>
          <span className="ez-pref-icon" aria-hidden="true">
            <Monitor size={17} />
          </span>
          <span className="ez-pref-label">
            Ordinateur et connexion téléphone
          </span>
          <ChevronRight
            size={15}
            className="ez-pref-chevron"
            aria-hidden="true"
          />
        </button>
        <button
          className="outline ez-pref-row"
          onClick={() => go({ page: "governance" })}
        >
          <span className="ez-pref-icon" aria-hidden="true">
            <ShieldCheck size={17} />
          </span>
          <span className="ez-pref-label">
            Gouvernance
            <span className="ez-pref-sub"> : droits, journal et coûts</span>
          </span>
          <ChevronRight
            size={15}
            className="ez-pref-chevron"
            aria-hidden="true"
          />
        </button>
        <button
          className="outline ez-pref-row"
          onClick={() => go({ page: "governance", tab: "providers" })}
        >
          <span className="ez-pref-icon" aria-hidden="true">
            <KeyRound size={17} />
          </span>
          <span className="ez-pref-label">
            Fournisseurs IA
            <span className="ez-pref-sub">
              {" "}
              : OpenAI, Anthropic, Gemini, Ollama
            </span>
          </span>
          <ChevronRight
            size={15}
            className="ez-pref-chevron"
            aria-hidden="true"
          />
        </button>
        <button
          className="outline ez-pref-row"
          onClick={() => go({ page: "governance", tab: "integrations" })}
        >
          <span className="ez-pref-icon" aria-hidden="true">
            <LayoutGrid size={17} />
          </span>
          <span className="ez-pref-label">
            Intégrations
            <span className="ez-pref-sub">
              {" "}
              : Honcho, recherche web, Podman, téléphone
            </span>
          </span>
          <ChevronRight
            size={15}
            className="ez-pref-chevron"
            aria-hidden="true"
          />
        </button>
        <button
          className="outline ez-pref-row"
          onClick={() => go({ page: "browser" })}
        >
          <span className="ez-pref-icon" aria-hidden="true">
            <Globe size={17} />
          </span>
          <span className="ez-pref-label">Navigateur des Bots</span>
          <ChevronRight
            size={15}
            className="ez-pref-chevron"
            aria-hidden="true"
          />
        </button>
      </div>
      <p className="notice">
        Les animations suivent le mouvement réduit du système. Aucun secret
        n’est stocké dans le client.
      </p>
    </>
  );
}
