import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Monitor } from "lucide-react";
import type { WorkView } from "../../server/src/protocol";
import {
  DESKTOP_GESTURES_PATH,
  DESKTOP_GESTURES_UNLOCK_PATH,
  type DesktopGestureReceipt,
} from "../../server/src/desktop-gestures-protocol";
import { csrfToken } from "../api";

/** The receipt keeps only the kind of gesture: never the text, the keys, the place or the image. */
export const ACTION_WORDS: Record<string, string> = {
  move: "Déplacement du pointeur",
  click: "Clic",
  double_click: "Double clic",
  right_click: "Clic droit",
  scroll: "Défilement",
  keys: "Touches",
  type: "Saisie de texte",
};

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString("fr-CA", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

/** The desktop pilot and its gestures exist only beside the desktop app (docs/desktop.md#agir-sur-mon-bureau). */
export const inDesktopApp = () =>
  typeof window !== "undefined" &&
  (window as { ezrabotDesktop?: unknown }).ezrabotDesktop !== undefined;

const message = (body: unknown, fallback: string) =>
  typeof body === "object" &&
  body !== null &&
  typeof (body as { message?: unknown }).message === "string"
    ? (body as { message: string }).message
    : fallback;

/** Reads the desktop gestures with no reliable answer again at each new revision of the view. */
function useDesktopLocks(rev: number) {
  const [locks, setLocks] = useState<DesktopGestureReceipt[]>([]);
  useEffect(() => {
    if (!inDesktopApp()) return;
    const abort = new AbortController();
    fetch(DESKTOP_GESTURES_PATH, {
      headers: { "x-mino-csrf": csrfToken() },
      signal: abort.signal,
    })
      .then((reply) => (reply.ok ? reply.json() : null))
      .then((body: { receipts?: DesktopGestureReceipt[] } | null) => {
        if (body?.receipts) setLocks(body.receipts);
      })
      .catch(() => {});
    return () => abort.abort();
  }, [rev]);
  return [locks, setLocks] as const;
}

/** Lifts the lock of one receipt. The receipt the server read again after it stays shown, unlocked. */
function useUnlock(setLocks: (locks: DesktopGestureReceipt[]) => void) {
  const [freed, setFreed] = useState<DesktopGestureReceipt[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const unlock = async (receiptId: string) => {
    setPending(true);
    setError("");
    try {
      const reply = await fetch(DESKTOP_GESTURES_UNLOCK_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-mino-csrf": csrfToken(),
        },
        body: JSON.stringify({ receiptId }),
      });
      const body: unknown = await reply.json();
      if (!reply.ok) return setError(message(body, "Le déblocage a échoué."));
      const { receipt, receipts } = body as {
        receipt: DesktopGestureReceipt;
        receipts: DesktopGestureReceipt[];
      };
      setLocks(receipts);
      setFreed((kept) => [...kept.filter((r) => r.id !== receipt.id), receipt]);
    } catch {
      setError("Le serveur ne répond pas. Rien n’a été débloqué.");
    } finally {
      setPending(false);
    }
  };
  return { freed, pending, error, unlock };
}

function ReceiptRow({
  receipt,
  title,
  pending,
  onUnlock,
}: {
  receipt: DesktopGestureReceipt;
  title: string;
  pending: boolean;
  onUnlock: () => void;
}) {
  return (
    <div
      className={`ez-bss-receipt ez-tint${receipt.locked ? " ez-tint-warn" : ""}`}
      role="status"
      aria-label="Geste du Bot sur le bureau"
    >
      <p>
        <Monitor size={15} aria-hidden="true" />{" "}
        <b>{ACTION_WORDS[receipt.action] ?? "Geste"} du Bot sur le bureau</b>{" "}
        ({time(receipt.sentAt)}) : sans réponse fiable, il a peut-être agi.
      </p>
      <small>Demande : {title}</small>
      {receipt.locked ? (
        <>
          <small>
            Vérifiez l’écran. Les gestes suivants de cette demande sur le bureau
            restent bloqués jusqu’à votre accord.
          </small>
          <div className="ez-buttons">
            <button
              type="button"
              className="outline"
              disabled={pending}
              onClick={onUnlock}
            >
              J’ai vérifié l’écran : débloquer
            </button>
          </div>
        </>
      ) : (
        <small>Débloqué. Le reçu reste. Le geste n’a pas été refait.</small>
      )}
    </div>
  );
}

/** How near the bottom the chat still follows new content (`src/chat/index.tsx`, `onScroll`). */
const FOLLOW_PX = 100;

/**
 * The card comes after the thread is already pinned to its bottom. A late scroll event of that pin can then reach the chat
 * once the card has grown the thread, and read as the person moving up. So when the card appears, it keeps the bottom
 * itself, but only for a person who was at the bottom before it came.
 */
function useKeepBottom(shown: boolean) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = box.current;
    const thread = node?.closest<HTMLElement>(".ez-chat-scroll");
    if (!shown || !node || !thread) return;
    const height = node.offsetHeight + parseFloat(getComputedStyle(node).marginTop);
    const before = thread.scrollHeight - height - thread.scrollTop - thread.clientHeight;
    if (before < FOLLOW_PX) thread.scrollTop = thread.scrollHeight;
  }, [shown]);
  return box;
}

/**
 * In the chat of the desktop app, a gesture of this conversation on the desktop whose effect is unknown. Its work stays
 * locked on the desktop until the person checks the screen and unlocks it here. The unlock keeps the receipt and sends
 * nothing again. The phone and the Bot have no such control.
 */
export function DesktopGestureLocks({
  thread,
  works,
  rev,
}: {
  thread: { botId: string; threadId: string };
  works: readonly WorkView[];
  rev: number;
}) {
  const [locks, setLocks] = useDesktopLocks(rev);
  const { freed, pending, error, unlock } = useUnlock(setLocks);
  const here = new Map(
    works
      .filter(
        (work) =>
          work.threadBotId === thread.botId &&
          (work.threadId ?? thread.botId) === thread.threadId,
      )
      .map((work) => [work.id, work]),
  );
  // A receipt unlocks once: the unlocked one wins over a list read before the unlock.
  const shown = [
    ...locks.filter((lock) => !freed.some((receipt) => receipt.id === lock.id)),
    ...freed,
  ].filter((receipt) => here.has(receipt.workId));
  const box = useKeepBottom(shown.length > 0);
  if (!shown.length) return null;
  return (
    <div ref={box} className="ez-desktop-receipts">
      {shown.map((receipt) => (
        <ReceiptRow
          key={receipt.id}
          receipt={receipt}
          title={here.get(receipt.workId)?.title.trim() || "sans titre"}
          pending={pending}
          onUnlock={() => void unlock(receipt.id)}
        />
      ))}
      {error && (
        <p className="ez-desktop-receipts-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
