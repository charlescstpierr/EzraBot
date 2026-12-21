import { useEffect, useState } from "react";
import { ChevronRight, FolderOpen } from "lucide-react";
import type {
  DesktopSettings,
  DesktopSettingsView,
} from "../../server/src/integrations-config-protocol";
import {
  fetchDesktopSettings,
  openDesktopLogs,
  saveDesktopSettings,
} from "./integrations-api";

const CHOICES: readonly [keyof DesktopSettings, string, string?][] = [
  ["keepInBackground", "Rester en arrière-plan à la fermeture"],
  ["notifications", "Notifications système"],
  ["startAtLogin", "Démarrer à la connexion"],
  [
    "localDictation",
    "Dictée locale dans le widget du mode bureau",
    "Le micro s’ouvre seulement quand vous choisissez « Dicter ». Le son reste sur ce PC : " +
      "le moteur Parakeet de Baruch le transcrit, et rien ne part sans « Envoyer ». Décochez pour arrêter la dictée.",
  ],
];

/**
 * The desktop app's window, tray and log settings. Outside the desktop app it renders nothing.
 * `rev` is the view's revision: a change from the tray bumps it, and the panel reads the settings again.
 */
export function DesktopSettingsPanel({ rev }: { rev: number }) {
  const [view, setView] = useState<DesktopSettingsView | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [done, setDone] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    fetchDesktopSettings(controller.signal).then(setView, () => {});
    return () => controller.abort();
  }, [rev]);
  async function act(work: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError("");
    setDone("");
    try {
      await work();
      setDone(message);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Échec.");
    } finally {
      setBusy(false);
    }
  }
  if (!view?.available || !view.settings) return null;
  const settings = view.settings;
  return (
    <section className="ez-desktop" aria-label="Application de bureau">
      <h3>Application de bureau</h3>
      {CHOICES.map(([key, label, hint]) => (
        <label key={key} className="ez-gov-check">
          <input
            type="checkbox"
            checked={settings[key]}
            disabled={busy}
            onChange={(event) => {
              const value = event.currentTarget.checked;
              // The box follows the click at once; a refusal puts it back.
              setView({ ...view, settings: { ...settings, [key]: value } });
              void act(async () => {
                try {
                  setView(await saveDesktopSettings({ [key]: value }));
                } catch (failure) {
                  setView(view);
                  throw failure;
                }
              }, "Réglage enregistré.");
            }}
          />
          {label}
          {hint && <small className="ez-desktop-hint">{hint}</small>}
        </label>
      ))}
      {view.logsDir && (
        <div className="info-row">
          <span>Journaux</span>
          <code>{view.logsDir}</code>
        </div>
      )}
      <button
        type="button"
        className="outline ez-pref-row"
        disabled={busy}
        onClick={() =>
          void act(openDesktopLogs, "Dossier des journaux ouvert.")
        }
      >
        <span className="ez-pref-icon" aria-hidden="true">
          <FolderOpen size={16} />
        </span>
        <span className="ez-pref-label">Ouvrir le dossier des journaux</span>
        <ChevronRight
          size={15}
          className="ez-pref-chevron"
          aria-hidden="true"
        />
      </button>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {done && (
        <p className="ez-desktop-status" role="status">
          {done}
        </p>
      )}
    </section>
  );
}
