import { useState } from "react";
import { ArrowRight } from "lucide-react";
import type { Port } from "../port";
import { DecisionCard, useLater } from "./decision";
import { buildNeedsYou, type AttentionItem } from "./model";
import "./style.css";

export function NeedsYouPage({
  port,
  unavailable,
}: {
  port: Port;
  unavailable: boolean;
}) {
  const [botId, setBotId] = useState("");
  const activeBotId = port.view.bots.some((bot) => bot.id === botId)
    ? botId
    : "";
  const summary = buildNeedsYou(port.view, port.agents);
  const mine = (item: AttentionItem) =>
    !activeBotId || item.botId === activeBotId;
  const deferred = useLater(
    port.view.spaceId,
    summary.attention.flatMap((item) => (item.decision ? [item.id] : [])),
  );
  const attention = summary.attention.filter(
      (item) => mine(item) && !deferred.later.has(item.id),
    ),
    later = summary.attention.filter(
      (item) => mine(item) && deferred.later.has(item.id),
    ),
    working = summary.working.filter(mine);
  const cards = (items: AttentionItem[], label: string) => (
    <ul className="needs-you-list" aria-label={label}>
      {items.map((item) => (
        <li key={item.id}>
          {item.decision ? (
            <DecisionCard
              item={item}
              decision={item.decision}
              later={deferred.later.has(item.id)}
              onLater={() => deferred.toggle(item.id)}
              onOpen={() => port.go(item.destination)}
            />
          ) : (
            <button
              className={`needs-you-card needs-you-${item.kind}`}
              onClick={() => port.go(item.destination)}
            >
              <span className="needs-you-badge">{item.badge}</span>
              <strong>{item.title}</strong>
              <span className="needs-you-detail">{item.detail}</span>
              <small>
                {item.actorName} ·{" "}
                <time dateTime={item.date}>
                  {new Date(item.date).toLocaleString("fr-CA")}
                </time>
              </small>
              <span className="needs-you-action">
                {item.actionLabel}
                <ArrowRight size={15} />
              </span>
            </button>
          )}
        </li>
      ))}
    </ul>
  );
  return (
    <section className="needs-you-page">
      <h1>À votre tour</h1>
      <p>Ce qui attend votre décision, du plus urgent au moins urgent.</p>
      {unavailable && (
        <p className="needs-you-notice" role="status">
          Connexion interrompue. Cette liste peut ne plus être à jour.
        </p>
      )}
      {!port.agents && (
        <p className="needs-you-notice" role="status">
          Les missions ne sont pas encore disponibles.
        </p>
      )}
      <label className="needs-you-filter">
        Bot
        <select
          value={activeBotId}
          onChange={(event) => setBotId(event.target.value)}
        >
          <option value="">Tous les Bots</option>
          {port.view.bots.map((bot) => (
            <option key={bot.id} value={bot.id}>
              {bot.name}
            </option>
          ))}
        </select>
      </label>
      {!attention.length && !later.length && !working.length ? (
        <div className="needs-you-empty">
          <h2>Tout est à jour.</h2>
          <p>Rien n’attend votre décision pour le moment.</p>
        </div>
      ) : (
        <>
          {attention.length > 0 && (
            <>
              <h2>
                À traiter <span>{attention.length}</span>
              </h2>
              {cards(attention, "À traiter")}
            </>
          )}
          {later.length > 0 && (
            <>
              <h2>
                Plus tard <span>{later.length}</span>
              </h2>
              {cards(later, "Plus tard")}
            </>
          )}
          {working.length > 0 && (
            <>
              <h2>
                En cours <span>{working.length}</span>
              </h2>
              {cards(working, "En cours")}
            </>
          )}
        </>
      )}
    </section>
  );
}
