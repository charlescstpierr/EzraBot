import { useEffect, useState, type FormEvent } from "react";
import { Play, Square } from "lucide-react";
import type { ChannelStatus } from "../../server/src/channel-protocol";
import {
  configureChannel,
  fetchChannels,
  releaseUnknownSends,
  setChannelRunning,
} from "../api";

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

/**
 * Telegram and Slack, read from `/api/channels`. The page never receives a token or a full identifier: it can only
 * replace the whole allowlist, aim the channel at a character, and release the sends whose outcome is uncertain.
 */
export function Channels({
  bots,
}: {
  bots: readonly { id: string; name: string }[];
}) {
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
  async function act(
    kind: ChannelStatus["kind"],
    request: () => Promise<ChannelStatus[]>,
  ): Promise<boolean> {
    setBusy(kind);
    setError("");
    try {
      setChannels(await request());
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Échec.");
      return false;
    } finally {
      setBusy(null);
    }
  }
  async function replaceAllowlist(
    event: FormEvent<HTMLFormElement>,
    kind: ChannelStatus["kind"],
  ) {
    event.preventDefault();
    const form = event.currentTarget;
    const field = form.elements.namedItem("allowlist") as HTMLInputElement;
    const allowlist = field.value.split(/[\s,]+/).filter(Boolean);
    // Cleared even on a refusal: a token pasted by mistake must not stay in the page.
    form.reset();
    await act(kind, () => configureChannel(kind, { allowlist }));
  }
  return (
    <>
      <p className="ez-gov-lead">
        Telegram et Slack reçoivent des messages seulement des comptes de la
        liste autorisée. Les jetons restent dans les variables d’environnement
        du serveur, jamais dans la base ni dans cette page. Un canal ne peut
        jamais approuver une action.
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
                <span className={channel.running ? "badge running" : "badge"}>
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
              {channel.unknownOutboxCount > 0 && (
                <div className="notice" role="status">
                  <p>
                    {channel.unknownOutboxCount}{" "}
                    {channel.unknownOutboxCount > 1
                      ? "réponses bloquées : leur envoi a peut-être abouti."
                      : "réponse bloquée : son envoi a peut-être abouti."}{" "}
                    Vérifiez dans {LABELS[channel.kind]} avant d’autoriser une
                    nouvelle tentative.
                  </p>
                  <button
                    className="outline"
                    disabled={busy !== null}
                    onClick={() =>
                      void act(channel.kind, () =>
                        releaseUnknownSends(channel.kind),
                      )
                    }
                  >
                    Autoriser une nouvelle tentative
                  </button>
                </div>
              )}
              <label className="ez-gov-hint ez-gov-field">
                Personnage qui répond{" "}
                <select
                  value={channel.botId ?? ""}
                  disabled={busy !== null}
                  onChange={(event) =>
                    void act(channel.kind, () =>
                      configureChannel(channel.kind, {
                        botId: event.target.value || null,
                      }),
                    )
                  }
                >
                  <option value="">Personnage actif</option>
                  {bots.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.name}
                    </option>
                  ))}
                </select>
              </label>
              <form
                className="ez-gov-field"
                onSubmit={(event) => void replaceAllowlist(event, channel.kind)}
              >
                <label className="ez-gov-hint ez-gov-field">
                  Nouvelle liste autorisée (remplace toute la liste)
                  <input
                    name="allowlist"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="chat:-100… user:42"
                  />
                </label>
                <button className="outline" disabled={busy !== null}>
                  Remplacer la liste
                </button>
              </form>
              {channel.configured && !channel.reason && (
                <button
                  className="outline"
                  disabled={busy !== null}
                  onClick={() =>
                    void act(channel.kind, () =>
                      setChannelRunning(channel.kind, !channel.running),
                    )
                  }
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
