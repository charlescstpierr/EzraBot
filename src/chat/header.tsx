import type { AppView, BotView } from "../../server/src/protocol";
import { Mascot, type MascotLive } from "../Mascot";

/** What the Bot of the thread does now, from the replies in flight. Null while it waits for nothing. */
export type ThreadActivity = {
  /** Shown under the name: « Réfléchit… », « Écrit… », « En attente… ». */
  label: string;
  /** The eyes of the header mascot, or undefined when no reply moves. */
  live: MascotLive | undefined;
};

/** The model the Bot answers with, by its display name when the server engine lists it (#14). */
export function modelLabel(view: AppView, bot: BotView): string | undefined {
  const model = bot.choice.model;
  if (!model) return undefined;
  const listed =
    !bot.engine && view.engine.state === "ready"
      ? view.engine.models.find((m) => m.id === model)?.displayName
      : undefined;
  return listed || model;
}

/**
 * Floats over the top of the thread: the Bot in a round, its name, its model and what it does. It is the only
 * mascot at the top of the thread, and the shortcut to the Bot's settings and model (#14).
 */
export function ThreadHeader({
  bot,
  model,
  activity,
  open,
}: {
  bot: BotView;
  model: string | undefined;
  activity: ThreadActivity | null;
  open: () => void;
}) {
  return (
    <div className="ez-chat-head">
      <button
        type="button"
        className="ez-chat-head-bot"
        aria-label={
          model
            ? `Ouvrir les réglages de ${bot.name} (modèle ${model})`
            : `Ouvrir les réglages et le modèle de ${bot.name}`
        }
        title={bot.name}
        onClick={open}
      >
        <span className="ez-chat-head-ring">
          <Mascot
            shape={bot.shape}
            color={bot.color}
            size={46}
            live={activity?.live}
          />
        </span>
        <span className="ez-chat-head-name">
          {bot.name}
          {model && <small>{model}</small>}
        </span>
      </button>
      <p className="ez-chat-head-status" role="status">
        {activity && (
          <>
            <span className="ez-chat-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {activity.label}
          </>
        )}
      </p>
    </div>
  );
}
