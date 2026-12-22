import { useRef, useState } from "react";
import type { CommandOf } from "../server/src/protocol";
import type { PcView } from "../server/src/tools-protocol";
import type { AppOutcome, CommandRunner } from "./port";

type Select = CommandOf<"bot.select">;
/**
 * The last Bot chosen on this page and not yet decided by the server.
 * - `sent`: its answer is awaited.
 * - `unanswered`: its answer is missing. The choice still shows.
 * - `overtaken`: its answer is missing and the server's Bot has changed since. Only the retry remains.
 */
type Choice = { command: Select; state: "sent" | "unanswered" | "overtaken" };
type Line = { wanted: Select | null; sending: boolean };

/**
 * Sends one selection at a time, so an older one never reaches the server after the last one.
 * Returns the outcome of the last one, or null when the server already shows the Bot wanted.
 */
async function sendLast(
  line: Line,
  runner: Pick<CommandRunner, "app">,
): Promise<AppOutcome | null> {
  let sent: Select | null = null;
  let outcome: AppOutcome | null = null;
  while (line.wanted && line.wanted !== sent) {
    if (
      outcome &&
      "view" in outcome &&
      outcome.view.activeBotId === line.wanted.botId
    )
      return null;
    sent = line.wanted;
    outcome = await runner.app(sent);
  }
  return outcome;
}

export function useBotSelection(
  view: PcView | null,
  runner: Pick<CommandRunner, "app">,
  onSettled: (botId: string, outcome: AppOutcome | null) => void,
) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const line = useRef<Line>({ wanted: null, sending: false });
  const serverBotId = view?.activeBotId;
  const [seenBotId, setSeenBotId] = useState(serverBotId);
  if (seenBotId !== serverBotId) {
    setSeenBotId(serverBotId);
    if (choice?.state === "unanswered")
      setChoice({ ...choice, state: "overtaken" });
  }

  async function select(command: Select) {
    const current = line.current;
    current.wanted = command;
    setChoice({ command, state: "sent" });
    if (current.sending) return;
    current.sending = true;
    const outcome = await sendLast(current, runner);
    current.sending = false;
    const last = current.wanted;
    if (!last) return;
    setChoice(
      outcome?.kind === "unknown"
        ? { command: last, state: "unanswered" }
        : null,
    );
    onSettled(last.botId, outcome);
  }

  /** Drops the choice, and any answer still to come, when the page changes space. */
  function forget() {
    line.current.wanted = null;
    line.current = { wanted: null, sending: false };
    setChoice(null);
  }

  const kept =
    choice &&
    choice.state !== "overtaken" &&
    view?.bots.some((bot) => bot.id === choice.command.botId);
  return {
    /** The Bot of the menu and of « Fil »: the choice awaiting its decision, else the server's. */
    botId: kept ? choice.command.botId : serverBotId,
    /** The selection whose answer is missing, to send again as it was. */
    unanswered: choice && choice.state !== "sent" ? choice.command : null,
    select,
    forget,
  };
}
