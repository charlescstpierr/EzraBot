import { useEffect, useId, useRef, type ReactNode, type Ref } from "react";
import {
  ArrowRight,
  ChevronRight,
  Compass,
  Download,
  ExternalLink,
  Eye,
  Globe,
  KeyRound,
  Monitor,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Type,
} from "lucide-react";
import type { PcView } from "../server/src/tools-protocol";
import { DiscoveryTour } from "./discovery-tour";
import { DesktopSettingsPanel } from "./governance/desktop-settings";
import type { CommandRunner, Port, Route } from "./port";
import { ProfileSection, VisualPreferences } from "./profile";
import type { ThemePreference } from "./theme";
import { ToolConnections } from "./tools/settings";
import "./ui/item.css";
import "./preferences.css";

const THEME_CHOICES: [ThemePreference, string][] = [
  ["system", "Système"],
  ["light", "Clair"],
  ["dark", "Sombre"],
];

function PrefRow({
  icon,
  label,
  sub,
  href,
  onClick,
  ref,
}: {
  icon: ReactNode;
  label: string;
  sub?: string;
  href?: string;
  onClick?: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  const body = (
    <>
      <span className="ez-pref-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="ez-item-text">
        <strong>{label}</strong>
        {sub && (
          <>
            {" "}
            <small>{sub}</small>
          </>
        )}
      </span>
      <ChevronRight size={18} className="ez-pref-chevron" aria-hidden="true" />
    </>
  );
  return href ? (
    <a className="ez-item ez-pref-row" href={href}>
      {body}
    </a>
  ) : (
    <button className="ez-item ez-pref-row" onClick={onClick} ref={ref}>
      {body}
    </button>
  );
}

function PrefGroup({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="ez-pref-group" aria-label={title}>
      <h3>{title}</h3>
      <div className="ez-pref-list">{children}</div>
    </section>
  );
}

export function PreferencesModalContent({
  dialog,
  view,
  port,
  offline,
  run,
  apply,
  theme,
  largeText,
  selectedBot,
  go,
  touring,
  setTouring,
  openComputer,
  openAccess,
  returnToChat,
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
  largeText: { on: boolean; setOn(on: boolean): void };
  selectedBot: { id: string; name: string } | undefined;
  go(next: Route): void;
  /** The « Découvrir EzraBot » visit hides the page without leaving it, so an unsaved name stays. */
  touring: boolean;
  setTouring: (touring: boolean) => void;
  openComputer(): void;
  openAccess: () => void;
  returnToChat: () => void;
}) {
  const textPreview = useId();
  const tourEntry = useRef<HTMLButtonElement>(null);
  const leftTour = useRef(false);
  // Back from the visit, focus returns to the row that opened it.
  useEffect(() => {
    if (!touring && leftTour.current) tourEntry.current?.focus();
    leftTour.current = touring;
  }, [touring]);
  if (dialog === "computer")
    return (
      <>
        <h1>Ordinateur</h1>
        <p>
          Ce PC conserve votre historique et doit rester allumé pendant les
          missions. Le moteur choisi reçoit les données nécessaires à sa
          réponse.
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
          Exige une adresse HTTPS privée, par exemple Tailscale. Vous approuvez
          chaque téléphone sur le PC.
        </small>
        <div className="ez-pref-list">
          <PrefRow
            icon={<KeyRound size={17} />}
            label="Configurer l’accès HTTPS téléphone"
            onClick={() => go({ page: "governance", tab: "integrations" })}
          />
        </div>
        <DesktopSettingsPanel rev={view?.rev ?? 0} />
      </>
    );
  return (
    <>
      {touring && (
        <DiscoveryTour
          onBack={() => setTouring(false)}
          hasChat={Boolean(view)}
          onChat={returnToChat}
          name={port?.view.profile.name}
        />
      )}
      <div style={{ display: touring ? "none" : "contents" }}>
        <h1 className="ez-prefs-title">Préférences</h1>
        <section className="ez-pref-list" aria-label="Réglages courants">
          {selectedBot && (
            <PrefRow
              icon={<SlidersHorizontal size={18} />}
              label={`Personnaliser ${selectedBot.name}`}
              sub="Nom, rôle et moteur"
              onClick={() =>
                go({ page: "characters", botId: selectedBot.id, settings: true })
              }
            />
          )}
          <PrefRow
            icon={<Eye size={18} />}
            label="Droits et accès"
            sub="Ce qui peut quitter ce PC"
            onClick={openAccess}
          />
          <PrefRow
            icon={<Globe size={18} />}
            label="Navigateur des Bots"
            sub="Chaque clic ou saisie du Bot exige votre accord"
            onClick={() => go({ page: "browser" })}
          />
          <PrefRow
            ref={tourEntry}
            icon={<Compass size={18} />}
            label="Découvrir EzraBot"
            sub="Visite en trois étapes"
            onClick={() => setTouring(true)}
          />
        </section>
        <section className="ez-pref-group" aria-label="Apparence">
          <h3>Apparence</h3>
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
          <button
            type="button"
            role="switch"
            aria-checked={largeText.on}
            aria-describedby={textPreview}
            className="outline ez-pref-row ez-pref-switch"
            onClick={() => largeText.setOn(!largeText.on)}
          >
            <span className="ez-pref-icon" aria-hidden="true">
              <Type size={16} />
            </span>
            <span className="ez-pref-label">Agrandir le texte</span>
            <span className="ez-switch" aria-hidden="true" />
          </button>
          <p id={textPreview} className="ez-text-preview">
            Messages, documents et Carnet s’affichent ainsi.
          </p>
          <small>Les animations suivent le mouvement réduit du système.</small>
        </section>
        {port && (
          <>
            <ProfileSection view={port.view} run={run} apply={apply} />
            <VisualPreferences view={port.view} run={run} />
          </>
        )}
        <PrefGroup title="Conversation">
          <PrefRow
            icon={<Download size={18} />}
            label="Exporter la conversation"
            href={`/api/export?threadBotId=${encodeURIComponent(view?.activeBotId ?? "")}`}
          />
        </PrefGroup>
        {port && <ToolConnections port={port} />}
        <PrefGroup title="Droits et sécurité">
          <PrefRow
            icon={<ShieldCheck size={18} />}
            label="Gouvernance"
            sub="Droits, journal et coûts"
            onClick={() => go({ page: "governance" })}
          />
        </PrefGroup>
        <PrefGroup title="Connexion et moteurs">
          <PrefRow
            icon={<Monitor size={18} />}
            label="Ordinateur et connexion téléphone"
            onClick={openComputer}
          />
          <PrefRow
            icon={<KeyRound size={18} />}
            label="Fournisseurs IA"
            sub="Clés et modèles"
            onClick={() => go({ page: "governance", tab: "providers" })}
          />
          <PrefRow
            icon={<Settings size={18} />}
            label="Intégrations"
            sub="Mémoire, recherche web, Podman, téléphone"
            onClick={() => go({ page: "governance", tab: "integrations" })}
          />
          <PrefRow
            icon={<ExternalLink size={18} />}
            label="Client de référence"
            href="/advanced"
          />
        </PrefGroup>
        <p className="notice">Aucun secret n’est stocké dans ce navigateur.</p>
      </div>
    </>
  );
}
