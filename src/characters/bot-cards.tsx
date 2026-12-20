import { useId, type CSSProperties, type RefObject } from "react";
import { Mic, Pencil, Plus } from "lucide-react";
import type { BotView } from "../../server/src/protocol";
import type { Port } from "../port";
import { Mascot } from "../Mascot";
import { SEGMENTS, botStatus, pendingApprovals } from "./bot-page-model";
import { ICONS } from "./bot-page-rows";

/**
 * « Mes Bots » as in Muse: one floating card per Bot, with what it does now, a pencil for a new thread, a microphone
 * to speak to it, and a shortcut to each segment of its page. The list ends with the card that creates a Bot.
 */
export function BotCards({
  port,
  onCreate,
  newBot,
  newThread,
  creatingThread = false,
  talk,
}: {
  port: Port;
  onCreate: () => void;
  /** The card « Nouveau Bot », which takes the focus back when the sheet closes. */
  newBot?: RefObject<HTMLButtonElement | null>;
  /** Creates and opens a new thread with this Bot. */
  newThread?: (botId: string) => void;
  /** A thread is being created: the pencils wait, so a double click makes one thread. */
  creatingThread?: boolean;
  /** Opens the thread of this Bot with the dictation started. */
  talk?: (botId: string) => void;
}) {
  return (
    <ul className="ez-bot-cards" aria-label="Bots">
      {port.view.bots.map((bot) => (
        <BotCard
          key={bot.id}
          port={port}
          bot={bot}
          newThread={newThread}
          creatingThread={creatingThread}
          talk={talk}
        />
      ))}
      <li>
        <button
          ref={newBot}
          type="button"
          className="ez-bot-card-new"
          onClick={onCreate}
        >
          <Plus size={20} aria-hidden="true" />
          Nouveau Bot
        </button>
      </li>
    </ul>
  );
}

function BotCard({
  port,
  bot,
  newThread,
  creatingThread,
  talk,
}: {
  port: Port;
  bot: BotView;
  newThread?: (botId: string) => void;
  creatingThread: boolean;
  talk?: (botId: string) => void;
}) {
  const base = useId();
  return (
    <li
      className="ez-bot-card"
      style={{ "--ez-bot-color": bot.color } as CSSProperties}
    >
      <div role="group" aria-labelledby={`${base}-name`}>
        <div className="ez-bot-card-top">
          <span className="ez-bot-card-mascot">
            <Mascot shape={bot.shape} color={bot.color} size={34} />
          </span>
          <Who port={port} bot={bot} base={base} />
          {talk && (
            <button
              type="button"
              className="ez-bot-card-round"
              aria-label={`Parler à ${bot.name}`}
              title={`Parler à ${bot.name}`}
              onClick={() => talk(bot.id)}
            >
              <Mic size={16} aria-hidden="true" />
            </button>
          )}
          {newThread && (
            <button
              type="button"
              className="ez-bot-card-round"
              aria-label={`Nouveau fil avec ${bot.name}`}
              disabled={creatingThread}
              title={`Nouveau fil avec ${bot.name}`}
              onClick={() => newThread(bot.id)}
            >
              <Pencil size={16} aria-hidden="true" />
            </button>
          )}
        </div>
        <Shortcuts port={port} bot={bot} />
      </div>
    </li>
  );
}

/** The name, which opens the page of the Bot, what the Bot does now, and its role. */
function Who({ port, bot, base }: { port: Port; bot: BotView; base: string }) {
  const status = botStatus(port.view, bot);
  let tone = "";
  if (status.waiting) tone = "waiting";
  else if (status.busy) tone = "working";
  const about = bot.title ? `${base}-state ${base}-role` : `${base}-state`;
  return (
    <div className="ez-bot-card-who">
      {/* The name opens the page of the Bot. Its hit area covers the whole card, under the other buttons. */}
      <button
        type="button"
        id={`${base}-name`}
        className="ez-bot-card-open"
        aria-describedby={about}
        onClick={() => port.go({ page: "characters", botId: bot.id })}
      >
        {bot.name}
      </button>
      <span id={`${base}-state`} className="ez-bot-card-state">
        {tone && (
          <span className={`ez-bot-card-dot ${tone}`} aria-hidden="true" />
        )}
        {status.text}
      </span>
      {bot.title && (
        <small id={`${base}-role`} className="ez-bot-card-role">
          {bot.title}
        </small>
      )}
    </div>
  );
}

/** « de Pixel », « d’Atlas »: the name after « de », elided before a vowel. */
const of = (name: string) =>
  /^[aeiouyàâäéèêëîïôöùûü]/i.test(name) ? `d’${name}` : `de ${name}`;

/** One named button per segment of the page of the Bot. Approbations counts what waits for a decision. */
function Shortcuts({ port, bot }: { port: Port; bot: BotView }) {
  const pending = pendingApprovals(port.view, bot.id);
  return (
    <div className="ez-bot-card-links">
      {SEGMENTS.map((item) => {
        const Icon = ICONS[item.id];
        const count = item.id === "approvals" ? pending : 0;
        const name = `${item.label} ${of(bot.name)}`;
        return (
          <button
            key={item.id}
            type="button"
            aria-label={count ? `${name}, ${count} en attente` : name}
            title={item.label}
            onClick={() =>
              port.go({ page: "characters", botId: bot.id, segment: item.id })
            }
          >
            <Icon size={18} aria-hidden="true" />
            {count > 0 && (
              <span className="ez-bot-card-badge" aria-hidden="true">
                {count > 9 ? "9+" : count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
