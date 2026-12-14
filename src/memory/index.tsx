import { useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { MessageView } from "../../server/src/protocol";
import type {
  MemoryCommand,
  Provenance,
  ScopeView,
} from "../../server/src/memory-protocol";
import { getProvenance, uid } from "../api";
import type { Port } from "../port";
import { PreferenceProposal } from "./proposal-card";
import { useProposal } from "./proposals";
import "./style.css";

type Identity = { requestId: string; botId: string };

export function useMemoryCommand(port: Port, botId: string) {
  const lock = useRef(false),
    held = useRef<{ command: MemoryCommand; done?: () => void } | null>(null);
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [uncertain, setUncertain] = useState(false);
  async function execute(action: NonNullable<typeof held.current>) {
    if (lock.current) return;
    held.current = action;
    lock.current = true;
    setBusy(true);
    setMessage("");
    try {
      const outcome = await port.run.memory(action.command);
      if (outcome.kind === "unknown") {
        setMessage(outcome.message);
        setUncertain(true);
        return;
      }
      held.current = null;
      setUncertain(false);
      if (outcome.kind === "accepted") action.done?.();
      else setMessage(outcome.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return {
    send(build: (identity: Identity) => MemoryCommand, done?: () => void) {
      if (held.current) return;
      void execute({ command: build({ requestId: uid(), botId }), done });
    },
    locked: busy || uncertain,
    feedback: (
      <>
        {message && (
          <p className="notice" role="alert">
            {message}
          </p>
        )}
        {uncertain && (
          <button
            type="button"
            className="outline"
            disabled={busy}
            onClick={() => {
              if (held.current) void execute(held.current);
            }}
          >
            Réessayer la même action
            <RefreshCw size={15} />
          </button>
        )}
      </>
    ),
  };
}

export const plural = (n: number, one: string, many: string) =>
  `${n} ${n > 1 ? many : one}`;


const RECALLS: Record<
  Exclude<Provenance["recall"], "none" | "used">,
  string
> = {
  empty: "Mémoire consultée : aucune source retenue pour cette réponse.",
  unavailable:
    "Réponse composée sans mémoire : Honcho n’a pas pu être consulté.",
  suspended: "Réponse composée sans mémoire : elle est suspendue.",
};

function Sources({
  port,
  message,
  count,
}: {
  port: Port;
  message: MessageView;
  count: number;
}) {
  const [shown, setShown] = useState<Provenance | null>(null),
    [error, setError] = useState("");
  const action = useMemoryCommand(port, message.threadBotId);
  async function load() {
    setError("");
    try {
      setShown(await getProvenance(message.id));
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "Lecture impossible.",
      );
    }
  }
  return (
    <div className="ez-memory-trace">
      <button
        className="outline"
        aria-expanded={shown !== null}
        onClick={() => (shown ? setShown(null) : void load())}
      >
        Mémoire utilisée : {plural(count, "source", "sources")}
      </button>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {shown && (
        <ol aria-label="Sources de mémoire de cette réponse">
          {shown.sources.map((source, index) => (
            <li key={index}>
              {source.state === "withdrawn" ? (
                <p>
                  {source.kind === "declaration"
                    ? "Déclaration"
                    : "Demande antérieure"}{" "}
                  retirée depuis. Son texte n’est plus affiché.
                </p>
              ) : (
                <>
                  <small>
                    {source.kind === "declaration"
                      ? `Déclaration, révision ${source.revision}`
                      : `Votre demande du ${new Date(source.createdAt).toLocaleDateString("fr-CA")}`}
                  </small>
                  <p>{source.text}</p>
                  {source.messageId !== null && (
                    <button
                      className="outline"
                      onClick={() =>
                        port.go({
                          page: "chat",
                          botId: message.threadBotId,
                          messageId: source.messageId ?? undefined,
                        })
                      }
                    >
                      Ouvrir la demande d’origine
                    </button>
                  )}
                  {source.declarationId !== null && (
                    <button
                      className="outline"
                      onClick={() =>
                        port.go({
                          page: "characters",
                          botId: message.threadBotId,
                        })
                      }
                    >
                      Ouvrir les déclarations
                    </button>
                  )}
                  <button
                    className="outline"
                    disabled={action.locked}
                    onClick={() =>
                      action.send(
                        (id) => ({
                          ...id,
                          type: "memory.exclude",
                          target:
                            source.declarationId !== null
                              ? {
                                  kind: "declaration",
                                  declarationId: source.declarationId,
                                }
                              : {
                                  kind: "message",
                                  messageId: source.messageId ?? "",
                                },
                        }),
                        () => void load(),
                      )
                    }
                  >
                    Exclure de la mémoire
                  </button>
                </>
              )}
            </li>
          ))}
          {!!shown.omitted && (
            <li>
              {plural(
                shown.omitted,
                "autre source rappelée n’a pas été incluse",
                "autres sources rappelées n’ont pas été incluses",
              )}{" "}
              : la mémoire envoyée est bornée.
            </li>
          )}
        </ol>
      )}
      {action.feedback}
    </div>
  );
}

function Exclusion({
  port,
  message,
  scope,
}: {
  port: Port;
  message: MessageView;
  scope: ScopeView;
}) {
  const [asked, setAsked] = useState(false);
  const action = useMemoryCommand(port, message.threadBotId);
  if (scope.excludedMessageIds.includes(message.id))
    return (
      <small className="ez-memory-trace">
        Demande exclue de la mémoire Honcho.
      </small>
    );
  if (
    (scope.state !== "preparing" && scope.state !== "active") ||
    !scope.authorizedMessageIds.includes(message.id)
  )
    return null;
  return (
    <div className="ez-memory-trace">
      {asked ? (
        <>
          <p>
            Exclure cette demande de la mémoire ? Elle ne sera plus rappelée ni
            relue, et les réponses composées avec elle quittent le contexte.
          </p>
          <button
            className="black"
            disabled={action.locked}
            onClick={() =>
              action.send(
                (id) => ({
                  ...id,
                  type: "memory.exclude",
                  target: { kind: "message", messageId: message.id },
                }),
                () => setAsked(false),
              )
            }
          >
            Confirmer l’exclusion
          </button>
          <button className="outline" onClick={() => setAsked(false)}>
            Conserver
          </button>
        </>
      ) : (
        <button className="ez-memory-quiet" onClick={() => setAsked(true)}>
          Exclure de la mémoire
        </button>
      )}
      {action.feedback}
    </div>
  );
}

function Request({ port, message }: { port: Port; message: MessageView }) {
  const proposal = useProposal(message.id);
  const scope = port.view.memory.scopes.find(
    (s) => s.botId === message.threadBotId,
  );
  return (
    <>
      {proposal && proposal.botId === message.threadBotId && (
        <PreferenceProposal port={port} proposal={proposal} />
      )}
      {scope && <Exclusion port={port} message={message} scope={scope} />}
    </>
  );
}

/**
 * Under a message of a thread: for a request, the preference it proposes to keep and its exclusion from a Honcho project;
 * for a reply, how its recall ended.
 */
export function MemoryTrace({
  port,
  message,
}: {
  port: Port;
  message: MessageView;
}) {
  if (message.role === "user") return <Request port={port} message={message} />;
  const recall = port.view.memory.recalls[message.id];
  if (!recall) return null;
  return recall.state === "used" ? (
    <Sources port={port} message={message} count={recall.sources} />
  ) : (
    <small className="ez-memory-trace">{RECALLS[recall.state]}</small>
  );
}
