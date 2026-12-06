import { useEffect, useState } from "react";
import { Play, Square } from "lucide-react";
import type { ChannelStatus } from "../../server/src/channel-protocol";
import { fetchChannels, setChannelRunning } from "../api";

const LABELS: Record<ChannelStatus["kind"], string> = {
  telegram: "Telegram",
  slack: "Slack",
};
const TRANSPORT: Record<ChannelStatus["kind"], string> = {
  telegram: "Long-polling sortant, aucun webhook.",
  slack: "Socket Mode sortant, aucune URL publique.",
};
const STATES: Record<ChannelStatus["state"], string> = {
  unconfigured: "Non configuré",
  disabled: "Désactivé",
  stopped: "Arrêté",
  running: "En marche",
  error: "En erreur",
};

/** Telegram and Slack, read from `/api/channels`. The page never receives a token or a full identifier. */
export function Channels() {
  const [channels, setChannels] = useState<ChannelStatus[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<ChannelStatus["kind"] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetchChannels(controller.signal).then(setChannels, (failure: unknown) => {
      if (!controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : "Échec.");
    });
    return () => controller.abort();
  }, []);
  async function toggle(channel: ChannelStatus) {
    setBusy(channel.kind);
    setError("");
    try {
      setChannels(await setChannelRunning(channel.kind, !channel.running));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Échec.");
    } finally {
      setBusy(null);
    }
  }
  return (
    <>
      <p className="ez-gov-lead">
        Telegram et Slack reçoivent des messages seulement des comptes de la
        liste autorisée. Les jetons restent dans les variables d’environnement
        du serveur. Un canal ne peut jamais approuver une action.
      </p>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {!channels ? (
        !error && <p className="ez-gov-empty">Lecture des canaux…</p>
      ) : (
        <div className="ez-gov-grid">
          {channels.map((channel) => (
            <article
              key={channel.kind}
              className="ez-gov-card"
              aria-label={`Canal ${LABELS[channel.kind]}`}
            >
              <h3>
                {LABELS[channel.kind]}{" "}
                <span
                  className={channel.running ? "badge running" : "badge"}
                >
                  {STATES[channel.state]}
                </span>
              </h3>
              <p className="ez-gov-hint">{TRANSPORT[channel.kind]}</p>
              <p className="ez-gov-figure">
                <strong>{channel.allowlistCount}</strong>{" "}
                {channel.allowlistCount > 1
                  ? "identifiants autorisés"
                  : "identifiant autorisé"}
              </p>
              {channel.maskedAllowlist.length > 0 && (
                <ul className="ez-gov-list" aria-label="Liste autorisée">
                  {channel.maskedAllowlist.map((id, index) => (
                    <li key={`${id}-${index}`}>
                      <code>{id}</code>
                    </li>
                  ))}
                </ul>
              )}
              {channel.reason && (
                <p className="ez-gov-hint">{channel.reason}</p>
              )}
              {channel.lastError && (
                <p className="notice">Dernière erreur : {channel.lastError}</p>
              )}
              {channel.configured && !channel.reason && (
                <button
                  className="outline"
                  disabled={busy !== null}
                  onClick={() => void toggle(channel)}
                >
                  {channel.running ? (
                    <>
                      <Square size={14} aria-hidden /> Arrêter
                    </>
                  ) : (
                    <>
                      <Play size={14} aria-hidden /> Démarrer
                    </>
                  )}
                </button>
              )}
            </article>
          ))}
        </div>
      )}
    </>
  );
}
