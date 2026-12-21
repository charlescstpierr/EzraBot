import type { ChannelStatus } from "../../server/src/channel-protocol";

const SENDER_PLACEHOLDER: Record<ChannelStatus["kind"], string> = {
  telegram: "424242",
  slack: "U012ABCDEF",
};

/**
 * Who uses the personal context through this channel: the people designated on the account the card shows. The form
 * replaces the whole list; an empty one removes them all. Without a verified account there is nothing to designate on.
 */
export function PersonalContext({
  channel,
  busy,
  onDesignate,
}: {
  channel: ChannelStatus;
  busy: boolean;
  onDesignate: (accountRef: string, senderIds: string[]) => void;
}) {
  const { accountRef } = channel;
  return (
    <section aria-label="Contexte personnel">
      <p className="ez-gov-figure">
        <strong>{channel.personalCount}</strong>{" "}
        {channel.personalCount > 1
          ? "personnes désignées pour votre contexte personnel"
          : "personne désignée pour votre contexte personnel"}
      </p>
      {channel.maskedPersonal.length > 0 && (
        <ul className="ez-gov-list" aria-label="Personnes désignées">
          {channel.maskedPersonal.map((id, index) => (
            <li key={`${id}-${index}`}>
              <code>{id}</code>
            </li>
          ))}
        </ul>
      )}
      {accountRef ? (
        <form
          key={accountRef}
          className="ez-gov-field"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const field = form.elements.namedItem(
              "personal",
            ) as HTMLInputElement;
            const senderIds = field.value.split(/[\s,]+/).filter(Boolean);
            form.reset();
            onDesignate(accountRef, senderIds);
          }}
        >
          <label className="ez-gov-hint ez-gov-field">
            Personnes désignées sur ce compte du Bot (remplace toute la liste,
            vide pour tout retirer)
            <input
              name="personal"
              autoComplete="off"
              spellCheck={false}
              placeholder={SENDER_PLACEHOLDER[channel.kind]}
            />
          </label>
          <p className="ez-gov-hint">
            {channel.kind === "telegram"
              ? "Numéro Telegram de la personne, jamais un nom ou un @."
              : "Identifiant Slack de la personne, qui commence par U ou W."}{" "}
            Un retrait vaut aussi pour les réponses en cours et les messages
            reçus de nouveau.
          </p>
          <button className="outline" disabled={busy}>
            Remplacer les personnes désignées
          </button>
        </form>
      ) : (
        <p className="ez-gov-hint">
          Démarrez le canal : une personne se désigne sur le compte vérifié du
          Bot.
        </p>
      )}
    </section>
  );
}
