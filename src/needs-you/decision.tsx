import { useState, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import type { ActionClass } from "../../server/src/tools-protocol";
import { ShortDate } from "../ui/work-list";
import type { AttentionItem, Decision, Target } from "./model";
import "../ui/item.css";
import "./decision.css";

const EFFECTS: Record<ActionClass, string> = {
  read: "Lecture",
  write: "Modification",
  delete: "Suppression",
  send: "Envoi",
  pay: "Paiement",
  credentials: "Accès aux identifiants",
  unknown: "Effet inconnu",
};

function change(decision: Decision): { now: string; after: string } {
  if (decision.type === "action")
    return {
      now:
        decision.effect === "send"
          ? "Rien n’est envoyé"
          : "En attente de votre accord",
      after: `${EFFECTS[decision.effect]} · ${decision.account}`,
    };
  return {
    now:
      decision.carnetN === null
        ? "Absent du Carnet"
        : `Carnet : version ${decision.carnetN}`,
    after: `Carnet : version ${decision.versionN}`,
  };
}

const SHOWN = 3;
function listed({ values }: Target): string {
  const more = values.length - SHOWN;
  const shown = values.slice(0, SHOWN).join(", ");
  if (more <= 0) return shown;
  return `${shown} et ${more} ${more > 1 ? "autres" : "autre"}`;
}

/** One open action or publication: what changes after confirmation, and the choice to look at it now or later. */
export function DecisionCard({
  item,
  decision,
  later,
  onLater,
  onOpen,
  face,
}: {
  item: AttentionItem;
  decision: Decision;
  later: boolean;
  onLater: () => void;
  onOpen: () => void;
  /** The proposing Bot's face, when it still exists. */
  face?: ReactNode;
}) {
  const { now, after } = change(decision);
  const unknown = decision.type === "action" && decision.effect === "unknown";
  const target = decision.type === "action" ? decision.target : null;
  return (
    <article
      className="ez-decision"
      data-kind={decision.type}
      aria-label={item.title}
    >
      <div className="ez-decision-who">
        {face}
        <b>{item.actorName}</b>
        <small>
          {item.badge} · <ShortDate date={item.date} />
        </small>
      </div>
      <h3>{item.title}</h3>
      <dl
        className={
          decision.type === "action" ? "ez-tint ez-tint-warn" : "ez-tint"
        }
      >
        <div>
          <dt>Maintenant</dt>
          <dd>{now}</dd>
        </div>
        <div data-unknown={unknown || undefined}>
          <dt>Après confirmation</dt>
          <dd>
            {unknown && <TriangleAlert size={15} aria-hidden="true" />}
            {after}
          </dd>
        </div>
        {target && (
          <div
            className="ez-decision-target"
            data-unknown={!target.values.length || undefined}
          >
            <dt>{target.label}</dt>
            <dd>
              {target.values.length ? (
                listed(target)
              ) : (
                <>
                  <TriangleAlert size={15} aria-hidden="true" />À vérifier dans
                  l’action
                </>
              )}
            </dd>
          </div>
        )}
      </dl>
      <div className="ez-buttons">
        <button type="button" className="outline" onClick={onLater}>
          {later ? "Reprendre" : "Plus tard"}
        </button>
        <button type="button" className="black" onClick={onOpen}>
          {item.actionLabel}
        </button>
      </div>
    </article>
  );
}

const laterKey = (spaceId: string) => `ezrabot.needs-you.later.${spaceId}`;

function readLater(spaceId: string): string[] {
  try {
    const value: unknown = JSON.parse(
      localStorage.getItem(laterKey(spaceId)) ?? "[]",
    );
    return Array.isArray(value)
      ? value.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * The decisions put off « Plus tard » on this browser, by item id. Nothing is sent: the proposal stays open on the server.
 * A decided or withdrawn proposal leaves the list with its card, and leaves the storage at the next change.
 */
export function useLater(spaceId: string, open: readonly string[]) {
  const [stored, setStored] = useState(() => readLater(spaceId));
  const later = new Set(stored.filter((id) => open.includes(id)));
  return {
    later,
    toggle(id: string) {
      const next = later.has(id)
        ? [...later].filter((other) => other !== id)
        : [...later, id];
      setStored(next);
      try {
        localStorage.setItem(laterKey(spaceId), JSON.stringify(next));
      } catch {
        // Blocked storage: the choice lasts until the page reloads.
      }
    },
  };
}
