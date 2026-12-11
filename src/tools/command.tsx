import { useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { ToolCommand } from "../../server/src/tools-protocol";
import type { Port, ToolsOutcome } from "../port";

type Accepted = Extract<ToolsOutcome, { kind: "accepted" }>;

/** Runs one service command at a time, keeps an uncertain one to retry as is, and renders its feedback. */
export function useToolCommand(port: Port) {
  const lock = useRef(false),
    held = useRef<{
      command: ToolCommand;
      done?: (result: Accepted) => void;
    } | null>(null);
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
      const outcome = await port.run.tools(action.command);
      if (outcome.kind === "unknown") {
        setMessage(outcome.message);
        setUncertain(true);
        return;
      }
      held.current = null;
      setUncertain(false);
      if (outcome.kind === "accepted") action.done?.(outcome);
      else setMessage(outcome.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return {
    send(command: ToolCommand, done?: (result: Accepted) => void) {
      if (held.current) return;
      return execute({ command, done });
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
