import { Hand, Monitor } from "lucide-react";
import type { BrowserSessionView } from "../../server/src/browser-session-protocol";
import type { BotView, WorkView } from "../../server/src/protocol";
import type { Port } from "../port";
import { csrfToken } from "../api";
import { useBrowserSessionList } from "../browser-session";
import { MODE_LABELS } from "../browser-session/panel";
import { SessionPreview, type Call } from "../browser-session/preview";
import { botSessions } from "./bot-page-model";

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

function Closed({ text }: { text: string }) {
  return (
    <div className="ez-botpage-empty">
      <Monitor size={22} aria-hidden="true" />
      <p>{text}</p>
    </div>
  );
}

/**
 * The browser of this Bot, as OpenBot shows a Bot's computer on its page: the live screen of each session its tasks
 * opened. A step waiting for approval is decided in the thread card, never here, so it has one state. « Prendre la
 * main » opens the Bots' browser on that session, where taking control keeps its own confirmation.
 */
export function BrowserSegment({ port, bot }: { port: Port; bot: BotView }) {
  const token = csrfToken();
  const { sessions, unavailable, call, refresh } = useBrowserSessionList({
    csrfToken: token,
    baseUrl: "",
  });
  const mine = botSessions(sessions, port.view.works, bot.id);
  if (unavailable)
    return (
      <Closed text="Le navigateur des Bots n’est pas disponible sur ce PC." />
    );
  if (!mine.length)
    return (
      <Closed
        text={`Le navigateur de ${bot.name} est fermé. Il s’ouvre quand une de ses tâches en a besoin.`}
      />
    );
  const works = new Map(port.view.works.map((work) => [work.id, work]));
  const open = (sessionId: string) => port.go({ page: "browser", sessionId });
  return (
    <div className="ez-botpage-browser">
      <p className="ez-botpage-note">
        Le navigateur de {bot.name}. Chaque clic ou texte du Bot attend votre
        accord dans le fil. « Prendre la main » ouvre le navigateur des Bots sur
        la session, où vous confirmez la prise de main.
      </p>
      {mine.map((session) => (
        <Session
          key={session.id}
          session={session}
          work={session.origin ? works.get(session.origin.workId) : undefined}
          botName={bot.name}
          call={call}
          refresh={refresh}
          token={token}
          open={open}
          decide={(work) =>
            port.go({
              page: "chat",
              botId: work.threadBotId,
              messageId: work.requestMessageId,
            })
          }
        />
      ))}
    </div>
  );
}

function Session({
  session,
  work,
  botName,
  call,
  refresh,
  token,
  open,
  decide,
}: {
  session: BrowserSessionView;
  work: WorkView | undefined;
  botName: string;
  call: Call;
  refresh: () => Promise<void>;
  token: string;
  open: (sessionId: string) => void;
  decide: (work: WorkView) => void;
}) {
  return (
    <div className="ez-botpage-session">
      {work ? (
        <SessionPreview
          session={session}
          task={{
            workId: work.id,
            title: work.title.trim() || "Navigateur des Bots",
            botName,
          }}
          call={call}
          refresh={refresh}
          baseUrl=""
          csrfToken={token}
          onOpen={open}
          onDecide={() => decide(work)}
        />
      ) : (
        <p className="ez-botpage-url">
          <span className="ez-botpage-dot" aria-hidden="true" />
          {host(session.url)}
        </p>
      )}
      <div className="ez-botpage-take">
        <span>{MODE_LABELS[session.mode]}</span>
        <button
          type="button"
          className="ez-botpage-link"
          onClick={() => open(session.id)}
        >
          <Hand size={15} aria-hidden="true" />
          Prendre la main
        </button>
      </div>
    </div>
  );
}
