import { useId, useState } from "react";
import {
  TOOL_LIMITS,
  type AvailableTool,
  type GrantView,
  type PriorReplies,
  type WithdrawalView,
} from "../../server/src/tools-protocol";
import { uid } from "../api";
import type { Port } from "../port";
import { useToolCommand } from "./command";

type Reuse = PriorReplies["reuse"];
type Right = Pick<GrantView, "id" | "toolSlug" | "accountAlias">;

/** The active rights this choice of tools would withdraw, as far as the page can tell. */
export const withdrawnBy = (
  grants: readonly GrantView[],
  account: { id: string; toolkit: string },
  chosen: readonly AvailableTool[],
) =>
  grants.filter(
    (grant) =>
      grant.toolkit === account.toolkit &&
      !(
        grant.accountId === account.id &&
        chosen.some(
          (tool) =>
            tool.slug === grant.toolSlug && tool.version === grant.version,
        )
      ),
  );

const ANSWERS: { reuse: Reuse; label: string; effect: string }[] = [
  {
    reuse: "keep",
    label: "Garder ces réponses",
    effect:
      "Le modèle peut les relire avec vos prochaines demandes et répéter ce qu’elles citent.",
  },
  {
    reuse: "exclude",
    label: "Écarter ces réponses",
    effect:
      "Dans chaque fil où ce droit a servi, le modèle ne reçoit plus les échanges de la première lecture à maintenant, " +
      "même ceux qui ne citent rien. Ce choix est définitif.",
  },
];

function ReuseQuestion({
  botName,
  rights,
  status,
  confirm,
  locked,
  onChoose,
  onCancel,
}: {
  botName: string;
  rights: readonly Right[];
  status: string;
  confirm: string;
  locked: boolean;
  onChoose: (reuse: Reuse) => void;
  onCancel?: () => void;
}) {
  const [reuse, setReuse] = useState<Reuse | null>(null);
  const name = useId();
  return (
    <fieldset className="ez-tools-reuse" disabled={locked}>
      <legend>Que faire des anciennes réponses de {botName}&nbsp;?</legend>
      {rights.map((right) => (
        <div key={right.id}>
          <strong>{right.toolSlug}</strong> · {right.accountAlias}
        </div>
      ))}
      <p>{status}</p>
      <p>
        Des réponses déjà écrites peuvent citer ce qui a été lu. Elles restent
        dans votre historique. Le modèle peut-il encore les recevoir ?
      </p>
      {ANSWERS.map((answer) => (
        <label key={answer.reuse} className="ez-tools-choice">
          <input
            type="radio"
            name={name}
            checked={reuse === answer.reuse}
            onChange={() => setReuse(answer.reuse)}
          />
          <span>
            <strong>{answer.label}</strong>
            <small>{answer.effect}</small>
          </span>
        </label>
      ))}
      <small>
        Ce qui est déjà parti chez un fournisseur n’est pas rappelé. Un texte
        que vous avez recopié dans un message n’est pas retrouvé.
      </small>
      <div className="actions">
        <button
          type="button"
          className="black"
          disabled={reuse === null}
          onClick={() => {
            if (reuse) onChoose(reuse);
          }}
        >
          {confirm}
        </button>
        {onCancel && (
          <button type="button" className="outline" onClick={onCancel}>
            Annuler
          </button>
        )}
      </div>
    </fieldset>
  );
}

/** Asked before any withdrawal. Another set of rights is another question: its answer starts empty. */
export function WithdrawalQuestion({
  botName,
  grants,
  locked,
  onConfirm,
  onCancel,
}: {
  botName: string;
  grants: readonly GrantView[];
  locked: boolean;
  onConfirm: (priorReplies: PriorReplies) => void;
  onCancel: () => void;
}) {
  const grantIds = grants.map((grant) => grant.id);
  const several = grants.length > 1;
  return (
    <ReuseQuestion
      key={grantIds.join()}
      botName={botName}
      rights={grants}
      status={`${botName} ne fera plus aucune lecture ni action avec ${several ? "ces droits" : "ce droit"}, quel que soit votre choix.`}
      confirm={
        several ? `Retirer ces ${grants.length} droits` : "Retirer ce droit"
      }
      locked={locked}
      onChoose={(reuse) => onConfirm({ reuse, grantIds })}
      onCancel={onCancel}
    />
  );
}

function PendingDecision({
  port,
  botId,
  withdrawals,
}: {
  port: Port;
  botId: string;
  withdrawals: readonly WithdrawalView[];
}) {
  const action = useToolCommand(port);
  // Two rights may hold the same reply: their counts do not add up.
  const held = Math.max(...withdrawals.map(({ replies }) => replies));
  const count = `${held} ${held > 1 ? "réponses sont retenues" : "réponse est retenue"}`;
  return (
    <div className="notice">
      <ReuseQuestion
        key={withdrawals.map(({ grantId }) => grantId).join()}
        botName={
          port.view.bots.find((bot) => bot.id === botId)?.name ?? "ce Bot"
        }
        rights={withdrawals.map((right) => ({ ...right, id: right.grantId }))}
        status={`Déjà retiré. ${withdrawals.length > 1 ? "Au moins " : ""}${count} jusqu’à votre choix.`}
        confirm="Enregistrer ce choix"
        locked={action.locked}
        onChoose={(reuse) =>
          void action.send({
            type: "tools.replies.decide",
            requestId: uid(),
            botId,
            grantIds: withdrawals.map(({ grantId }) => grantId),
            reuse,
          })
        }
      />
      {action.feedback}
    </div>
  );
}

/** Rights withdrawn without an answer, by another client or by a change the page did not foresee. */
export function PendingDecisions({
  port,
  botId,
}: {
  port: Port;
  botId?: string;
}) {
  const byBot = new Map<string, WithdrawalView[]>();
  for (const withdrawal of port.view.tools.withdrawals ?? [])
    if (botId === undefined || withdrawal.botId === botId)
      byBot.set(withdrawal.botId, [
        ...(byBot.get(withdrawal.botId) ?? []),
        withdrawal,
      ]);
  return [...byBot].map(([id, withdrawals]) => (
    <PendingDecision
      key={id}
      port={port}
      botId={id}
      withdrawals={withdrawals.slice(0, TOOL_LIMITS.withdrawalsPerChoice)}
    />
  ));
}
