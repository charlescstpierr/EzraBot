import { useState } from "react";
import {
  BookCheck,
  ClipboardCheck,
  FileText,
  Hourglass,
  MessageCircleQuestion,
  RotateCcw,
  ShieldAlert,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { Mascot } from "../Mascot";
import type { Port } from "../port";
import { ShortDate, WorkRow, type Tone } from "../ui/work-list";
import { DecisionCard, useLater } from "./decision";
import { buildNeedsYou, type AttentionItem, type AttentionKind } from "./model";
import "./style.css";

const LOOK: Record<AttentionKind, { icon: LucideIcon; tone: Tone }> = {
  "tool-approval": { icon: ShieldAlert, tone: "warning" },
  "mission-waiting": { icon: MessageCircleQuestion, tone: "warning" },
  "publication-approval": { icon: BookCheck, tone: "active" },
  "mission-review": { icon: ClipboardCheck, tone: "active" },
  "work-review": { icon: FileText, tone: "active" },
  "work-failed": { icon: TriangleAlert, tone: "danger" },
  "mission-failed": { icon: RotateCcw, tone: "danger" },
  working: { icon: Hourglass, tone: "neutral" },
};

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
  const face = (botId: string | null) => {
    const bot = port.view.bots.find((candidate) => candidate.id === botId);
    return bot && <Mascot shape={bot.shape} color={bot.color} size={36} />;
  };
  const rows = (items: AttentionItem[], label: string) => (
    <ul className="ez-work-list" aria-label={label}>
      {items.map((item) => (
        <li key={item.id}>
          {item.decision ? (
            <DecisionCard
              item={item}
              decision={item.decision}
              later={deferred.later.has(item.id)}
              onLater={() => deferred.toggle(item.id)}
              onOpen={() => port.go(item.destination)}
              face={face(item.botId)}
            />
          ) : (
            <WorkRow
              {...LOOK[item.kind]}
              title={item.title}
              detail={item.detail}
              meta={
                <>
                  {item.badge} · {item.actorName} ·{" "}
                  <ShortDate date={item.date} />
                </>
              }
              action={item.actionLabel}
              onOpen={() => port.go(item.destination)}
            />
          )}
        </li>
      ))}
    </ul>
  );
  return (
    <section className="content-page needs-you-page">
      <div className="ez-page-head">
        <h1>À votre tour</h1>
        <label className="ez-filter">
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
      </div>
      {unavailable && (
        <p className="ez-notice" role="status">
          Connexion interrompue. Cette liste peut ne plus être à jour.
        </p>
      )}
      {!port.agents && (
        <p className="ez-notice" role="status">
          Les missions ne sont pas encore disponibles.
        </p>
      )}
      <h2 className="ez-section-title">
        À traiter <span>{attention.length}</span>
      </h2>
      {attention.length ? (
        rows(attention, "À traiter")
      ) : (
        <p className="ez-empty">
          {activeBotId ? "Rien à traiter pour ce Bot." : "Rien à traiter."}
        </p>
      )}
      {later.length > 0 && (
        <>
          <h2 className="ez-section-title">
            Plus tard <span>{later.length}</span>
          </h2>
          {rows(later, "Plus tard")}
        </>
      )}
      {working.length > 0 && (
        <>
          <h2 className="ez-section-title">
            En cours <span>{working.length}</span>
          </h2>
          {rows(working, "En cours")}
        </>
      )}
    </section>
  );
}
