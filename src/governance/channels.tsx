import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Play, Square } from "lucide-react";
import type { ChannelStatus } from "../../server/src/channel-protocol";
import type {
  ChannelsCredentialsView,
  IntegrationSaveInput,
  IntegrationsConfigView,
} from "../../server/src/integrations-config-protocol";
import {
  ChannelRequestRefused,
  configureChannel,
  designateChannelSenders,
  fetchChannels,
  releaseUnknownSends,
  setChannelRunning,
} from "../api";
import {
  ConfigForm,
  ENV_LOCK,
  SourceBadge,
  VaultNotice,
  field,
  takeSecret,
} from "./config-kit";
import { PersonalContext } from "./channel-personal";
import { fetchIntegrationsConfig } from "./integrations-api";

const LABELS: Record<ChannelStatus["kind"], string> = {
  telegram: "Telegram",
  slack: "Slack",
};
const TRANSPORT: Record<ChannelStatus["kind"], string> = {
  telegram: "Connexion sortante seulement, aucune adresse publique.",
  slack: "Connexion sortante seulement, aucune adresse publique.",
};
const IDENTIFYING_READ_MS = 1_000;
const STATES: Record<ChannelStatus["state"], string> = {
  unconfigured: "Non configuré",
  disabled: "Désactivé",
  stopped: "Arrêté",
  running: "En marche",
  error: "En erreur",
};

type ChannelAction = "configuration" | "account";

type ActionError = {
  target: ChannelStatus["kind"] | "configuration" | "session";
  message: string;
};

function channelActionError(kind: ChannelStatus["kind"], action: ChannelAction, failure: unknown): ActionError {
  if (failure instanceof ChannelRequestRefused && (failure.status === 401 || failure.status === 403)) {
    return { target: "session", message: failure.message };
  }
  if (action === "configuration" && failure instanceof TypeError) {
    return { target: "configuration", message: "Le PC n’a pas confirmé l’enregistrement." };
  }
  return {
    target: action === "configuration" ? "configuration" : kind,
    message: failure instanceof Error ? failure.message : "Échec.",
  };
}

/**
 * Telegram and Slack, read from `/api/channels`. The page never receives a token or a full identifier: it can save or
 * remove the tokens, replace the whole allowlist, designate who uses the personal context, aim the channel at a
 * character, and release the sends whose outcome is uncertain. A token field is emptied as soon as it is sent. While a
 * running channel identifies its account, the channels are read again until it is known.
 */
export function Channels({
  bots,
}: {
  bots: readonly { id: string; name: string }[];
}) {
  const [read, setRead] = useState<{
    mode: "now" | "follow" | "refused";
    channels?: ChannelStatus[];
  }>({ mode: "now" });
  const [integrations, setIntegrations] =
    useState<IntegrationsConfigView | null>(null);
  const [configError, setConfigError] = useState("");
  const [actionError, setActionError] = useState<ActionError | null>(null);
  const [readError, setReadError] = useState("");
  const credentialsRevision = useRef({ telegram: 0, slack: 0 });
  const [busy, setBusy] = useState<"sending" | "credentialsChanged" | null>(null);
  const pauseReading = busy === "sending";
  useEffect(() => {
    const controller = new AbortController();
    const failed = (failure: unknown) => {
      if (!controller.signal.aborted)
        setConfigError(failure instanceof Error ? failure.message : "Échec.");
    };
    fetchIntegrationsConfig(controller.signal).then(setIntegrations, failed);
    return () => controller.abort();
  }, []);
  const showChannels = useCallback((status: ChannelStatus[]) => {
    setRead({ mode: "follow", channels: status });
    setReadError("");
  }, []);
  useEffect(() => {
    const identifying = read.channels?.some(
      (channel) => channel.running && channel.accountRef === null,
    );
    if (pauseReading || read.mode === "refused" || (read.mode === "follow" && !identifying)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function readAccount() {
      try {
        const status = await fetchChannels(controller.signal);
        if (!controller.signal.aborted) showChannels(status);
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (failure instanceof ChannelRequestRefused) {
          setRead((current) => ({ ...current, mode: "refused" }));
          setReadError(failure.message);
          return;
        }
        setReadError("Lecture des canaux interrompue. Nouvelle tentative en cours.");
        timer = setTimeout(readAccount, IDENTIFYING_READ_MS);
      }
    }
    if (read.mode === "now") void readAccount();
    else timer = setTimeout(readAccount, IDENTIFYING_READ_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [pauseReading, read, showChannels]);
  const notice = [...new Set([configError, actionError?.message, readError])].filter(Boolean).join(" ");
  /** New tokens start or stop a channel: its status is read again at once. */
  function credentialsSaved(kind: ChannelStatus["kind"], view: IntegrationsConfigView) {
    const previous = credentialsRevision.current;
    credentialsRevision.current = { ...previous, [kind]: previous[kind] + 1 };
    setBusy((current) => current === null ? null : "credentialsChanged");
    setIntegrations(view);
    setActionError((error) => error?.target === kind || error?.target === "session" ? null : error);
    setReadError("");
    setRead((current) => ({ ...current, mode: "now" }));
  }
  async function act(
    kind: ChannelStatus["kind"],
    action: ChannelAction,
    request: () => Promise<ChannelStatus[]>,
  ): Promise<void> {
    const revision = credentialsRevision.current;
    const refresh = () => setRead((current) =>
      current.mode === "refused" && revision !== credentialsRevision.current
        ? current
        : { ...current, mode: "now" },
    );
    setBusy("sending");
    if (read.mode !== "refused") setReadError("");
    setActionError(null);
    try {
      const channels = await request();
      if (revision === credentialsRevision.current) showChannels(channels);
      else refresh();
    } catch (failure) {
      const error = channelActionError(kind, action, failure);
      if (error.target === "session") {
        if (revision !== credentialsRevision.current) return refresh();
        setRead((current) => ({ ...current, mode: "refused" }));
      }
      if (error.target !== kind || revision[kind] === credentialsRevision.current[kind]) {
        setActionError(error);
      }
      if (!(failure instanceof ChannelRequestRefused) || failure.status === 409) refresh();
    } finally {
      setBusy(null);
    }
  }
  async function release({ kind, accountRef }: ChannelStatus) {
    if (accountRef) await act(kind, "account", () => releaseUnknownSends(kind, accountRef));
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
    await act(kind, "configuration", () => configureChannel(kind, { allowlist }));
  }
  return (
    <>
      <p className="ez-gov-lead">
        Telegram et Slack n’acceptent que les comptes de la liste autorisée. Un
        canal ne peut jamais approuver une action. Les jetons ne sont jamais
        réaffichés. Une valeur fixée sur le serveur reste prioritaire.
      </p>
      <p className="ez-gov-lead">
        Être autorisé à écrire au Bot ne donne pas accès à votre contexte
        personnel. Seules les personnes que vous désignez sur un compte du Bot
        l’utilisent, et seulement en conversation privée avec ce compte. Toute
        autre conversation privée a son propre fil, comme un salon, sans votre
        profil, ses consignes, sa mémoire, vos documents ni vos services.
      </p>
      <p className="ez-gov-lead">
        Chaque groupe ou salon a son propre fil. Le Bot y voit seulement les
        échanges de ce salon : jamais votre profil, ses consignes, sa mémoire,
        vos documents, vos fichiers ni vos services connectés. Tout le salon
        peut lire ses réponses. Une conversation privée avec une personne
        désignée rejoint le fil principal du Bot. Sur le PC et le téléphone, le
        fil d’un salon ou d’une conversation privée à part reste en lecture
        seule : rien ne part de l’application vers le canal.
      </p>
      {notice && (
        <p className="notice" role="alert">
          {notice}
        </p>
      )}
      {integrations && (
        <VaultNotice persistent={integrations.vaultPersistent} />
      )}
      {!read.channels ? (
        !notice && <p className="ez-gov-empty">Lecture des canaux…</p>
      ) : (
        <div className="ez-gov-grid">
          {read.channels.map((channel) => (
            <article
              key={channel.kind}
              className="ez-gov-card"
              aria-label={`Canal ${LABELS[channel.kind]}`}
            >
              <h3>
                {LABELS[channel.kind]}{" "}
                <span className={channel.running ? "badge running" : "badge"}>
                  {STATES[channel.state]}
                </span>{" "}
                <SourceBadge
                  source={integrations?.channels[channel.kind].source ?? null}
                />
              </h3>
              <p className="ez-gov-hint">{TRANSPORT[channel.kind]}</p>
              {integrations && (
                <Credentials
                  kind={channel.kind}
                  view={integrations.channels}
                  onView={(view) => credentialsSaved(channel.kind, view)}
                />
              )}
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
                    onClick={() => void release(channel)}
                  >
                    Autoriser une nouvelle tentative
                  </button>
                </div>
              )}
              <PersonalContext
                channel={channel}
                busy={busy !== null}
                onDesignate={(accountRef, senderIds) =>
                  void act(channel.kind, "account", () =>
                    designateChannelSenders(channel.kind, accountRef, senderIds),
                  )
                }
              />
              <label className="ez-gov-hint ez-gov-field">
                Bot qui répond{" "}
                <select
                  value={channel.botId ?? ""}
                  disabled={busy !== null}
                  onChange={(event) =>
                    void act(channel.kind, "configuration", () =>
                      configureChannel(channel.kind, {
                        botId: event.target.value || null,
                      }),
                    )
                  }
                >
                  <option value="">Bot actif</option>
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
                    void act(channel.kind, "account", () =>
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

function Credentials({
  kind,
  view,
  onView,
}: {
  kind: ChannelStatus["kind"];
  view: ChannelsCredentialsView;
  onView(view: IntegrationsConfigView): void;
}) {
  const credential = view[kind];
  const locked = credential.source === "env" ? ENV_LOCK : null;
  const removable =
    credential.configured &&
    (credential.source === "vault" || credential.source === "session");
  const secret = (name: string, label: string, placeholder: string) => (
    <label className="ez-gov-hint ez-gov-field">
      {label}
      <input
        name={name}
        type="password"
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="off"
        maxLength={1024}
        placeholder={placeholder}
        required={!credential.configured}
      />
    </label>
  );
  if (kind === "telegram")
    return (
      <ConfigForm
        label="Jeton Telegram"
        locked={locked}
        submit={
          credential.configured
            ? "Mettre à jour le jeton"
            : "Enregistrer le jeton"
        }
        done="Jeton Telegram enregistré."
        removal={
          removable
            ? {
                input: { section: "telegram" },
                label: "Retirer le jeton",
                done: "Jeton Telegram retiré.",
                warning:
                  "Telegram s’arrête tout de suite et ne reçoit plus de message jusqu’à un nouveau jeton.",
              }
            : null
        }
        build={(form) => ({
          section: "telegram",
          token: takeSecret(form, "token"),
        })}
        onView={onView}
      >
        {secret(
          "token",
          credential.configured ? "Nouveau jeton du bot" : "Jeton du bot",
          "123456:ABC…",
        )}
      </ConfigForm>
    );
  return (
    <ConfigForm
      label="Jetons Slack"
      locked={locked}
      submit={
        credential.configured ? "Mettre à jour Slack" : "Enregistrer Slack"
      }
      done="Jetons Slack enregistrés."
      removal={
        removable
          ? {
              input: { section: "slack" },
              label: "Retirer les jetons",
              done: "Jetons Slack retirés.",
              warning:
                "Slack s’arrête tout de suite et ne reçoit plus de message jusqu’à de nouveaux jetons.",
            }
          : null
      }
      build={(form) => {
        const appToken = takeSecret(form, "appToken");
        const botToken = takeSecret(form, "botToken");
        const botUserId = field(form, "botUserId");
        const input: IntegrationSaveInput = {
          section: "slack",
          ...(appToken ? { appToken } : {}),
          ...(botToken ? { botToken } : {}),
          ...(botUserId !== (view.slack.botUserId ?? "") ? { botUserId } : {}),
        };
        if (!appToken && !botToken && input.botUserId === undefined)
          throw Error("Indiquez au moins un champ Slack.");
        return input;
      }}
      onView={onView}
    >
      {secret("appToken", "Jeton d’application", "xapp-…")}
      {secret("botToken", "Jeton du bot", "xoxb-…")}
      <label className="ez-gov-hint ez-gov-field">
        Identifiant du bot (facultatif)
        <input
          name="botUserId"
          autoComplete="off"
          spellCheck={false}
          maxLength={64}
          placeholder="U012ABCDEF"
          defaultValue={view.slack.botUserId ?? ""}
        />
      </label>
    </ConfigForm>
  );
}
