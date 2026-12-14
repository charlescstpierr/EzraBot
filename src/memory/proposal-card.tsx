import { useId, useState } from "react";
import { RefreshCw } from "lucide-react";
import { LIMITS } from "../../server/src/constants";
import type { Port } from "../port";
import {
  choose,
  confirm,
  decline,
  edit,
  replaceable,
  type Proposal,
} from "./proposals";

const NEW = "";

/** Under a request of the person that states a lasting preference: keep it for this character, edit it, or not. */
export function PreferenceProposal({
  port,
  proposal,
}: {
  port: Port;
  proposal: Proposal;
}) {
  const heading = useId(),
    field = useId();
  const [editing, setEditing] = useState(false);
  const p = proposal;
  const name = port.view.bots.find((b) => b.id === p.botId)?.name ?? "ce Bot";
  const honcho = p.target.kind === "honcho";
  if (p.phase === "declined")
    return (
      <p className="ez-preference-done" role="status">
        Préférence non retenue. Rien n’a été écrit dans la mémoire de {name}.
        {honcho &&
          " Votre message reste une demande de cette conversation : Honcho le traite comme d’habitude, et vous pouvez l’exclure de la mémoire."}
      </p>
    );
  if (p.phase === "saved")
    return (
      <div className="ez-preference-done" role="status">
        Retenu pour {name}
        {honcho ? " comme déclaration Honcho." : " dans ses souvenirs."} Vous
        pouvez la rectifier ou la supprimer depuis sa page.{" "}
        <button
          type="button"
          className="ez-memory-quiet"
          onClick={() => port.go({ page: "characters", botId: p.botId })}
        >
          Ouvrir la mémoire de {name}
        </button>
      </div>
    );
  if (p.phase === "void")
    return (
      <p className="ez-preference-done" role="alert">
        {p.note}
      </p>
    );
  const open = p.phase === "open";
  const options = replaceable(port.view, p);
  const text = p.text.trim();
  const invalid = !text || text.length > LIMITS.memoryChars;
  return (
    <section className="ez-preference" aria-labelledby={heading}>
      <h4 id={heading}>Retenir cette préférence pour {name} ?</h4>
      {editing && open ? (
        <label htmlFor={field}>
          Texte de la préférence
          <textarea
            id={field}
            maxLength={LIMITS.memoryChars}
            value={p.text}
            onChange={(e) => edit(p.messageId, e.target.value)}
          />
        </label>
      ) : (
        <blockquote>{p.text}</blockquote>
      )}
      {options.length > 0 && (
        <label>
          {honcho ? "Déclaration concernée" : "Souvenir concerné"}
          <select
            disabled={!open}
            value={p.replace?.id ?? NEW}
            onChange={(e) =>
              choose(
                p.messageId,
                options.find((o) => o.id === e.target.value) ?? null,
              )
            }
          >
            <option value={NEW}>Ajouter comme nouvelle préférence</option>
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                Remplacer : {o.previous}
              </option>
            ))}
          </select>
        </label>
      )}
      {p.replace && (
        <dl className="ez-preference-change">
          <dt>Avant</dt>
          <dd>{p.replace.previous}</dd>
          <dt>Après</dt>
          <dd>{p.text}</dd>
        </dl>
      )}
      <p className="ez-preference-where">
        {honcho
          ? `Elle deviendra une déclaration de la mémoire Honcho « ${p.target.kind === "honcho" ? p.target.label : ""} », pour ${name} seulement. Votre message suit déjà le traitement habituel : comme toute demande de cette conversation, il est envoyé à Honcho, que vous reteniez cette préférence ou non.`
          : `Elle rejoindra les souvenirs locaux de ${name}, pour ce Bot seulement.`}{" "}
        Rien n’est écrit sans votre confirmation.
      </p>
      {p.note && (
        <p className="notice" role="alert">
          {p.note}
        </p>
      )}
      <div className="actions">
        {p.phase === "unknown" ? (
          <button
            type="button"
            className="black"
            onClick={() => void confirm(port, p.messageId)}
          >
            Réessayer la même action
            <RefreshCw size={15} />
          </button>
        ) : (
          <>
            <button
              type="button"
              className="black"
              disabled={!open || invalid}
              onClick={() => {
                setEditing(false);
                void confirm(port, p.messageId);
              }}
            >
              Retenir pour ce personnage
            </button>
            <button
              type="button"
              className="outline"
              disabled={!open}
              aria-pressed={editing}
              onClick={() => setEditing(!editing)}
            >
              Modifier
            </button>
            <button
              type="button"
              className="outline"
              disabled={!open}
              onClick={() => decline(p.messageId)}
            >
              Juste cette fois
            </button>
          </>
        )}
      </div>
    </section>
  );
}
