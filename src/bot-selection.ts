import { useRef, useState } from "react";
import type { CommandOf } from "../server/src/protocol";
import type { PcView } from "../server/src/tools-protocol";
import type { AppOutcome, CommandRunner } from "./port";

type Select = CommandOf<"bot.select">;
type Pending = { command: Select; state: "sending" | "unconfirmed" };
export type SelectionOutcome = AppOutcome | { kind: "already-active" };

export function useBotSelection(
  view: PcView | null,
  runner: Pick<CommandRunner, "app">,
  onSettled: (command: Select, outcome: SelectionOutcome) => void,
) {
  const [pending, setPending] = useState<Pending | null>(null);
  const queue = useRef<{ latest: Select } | null>(null);
  const serverBotId = view?.activeBotId;
  const [previousBotId, setPreviousBotId] = useState(serverBotId);
  if (serverBotId !== previousBotId) {
    setPreviousBotId(serverBotId);
    if (
      pending?.state === "unconfirmed" &&
      pending.command.botId !== serverBotId
    )
      setPending(null);
  }

  async function select(command: Select) {
    setPending({ command, state: "sending" });
    if (queue.current) {
      queue.current.latest = command;
      return;
    }
    const active = { latest: command };
    queue.current = active;
    for (;;) {
      const sent = active.latest;
      const outcome = await runner.app(sent);
      if (queue.current !== active) return;
      if (active.latest === sent) {
        queue.current = null;
        setPending(
          outcome.kind === "unknown"
            ? { command: sent, state: "unconfirmed" }
            : null,
        );
        onSettled(sent, outcome);
        return;
      }
      if (
        "view" in outcome &&
        outcome.view.activeBotId === active.latest.botId
      ) {
        queue.current = null;
        setPending(null);
        onSettled(active.latest, { kind: "already-active" });
        return;
      }
    }
  }

  function resetForSpace() {
    queue.current = null;
    setPending(null);
  }

  const displayed =
    pending && view?.bots.some((bot) => bot.id === pending.command.botId)
      ? pending
      : null;
  return {
    displayedBotId: displayed?.command.botId ?? serverBotId,
    retryCommand: displayed?.state === "unconfirmed" ? displayed.command : null,
    select,
    resetForSpace,
  };
}
