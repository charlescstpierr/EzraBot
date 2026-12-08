# Canaux externes

`server/src/channel-adapter.ts` définit le contrat `ChannelAdapter`. `server/src/channel-telegram.ts` et `server/src/channel-slack.ts` l'implémentent. Le suivi global est #16. Telegram est le canal principal.

Ces modules ne sont pas encore raccordés au serveur. Aucun appel depuis `store.ts`, `http.ts` ou `main.ts`. Le raccordement durable demande la reconstruction SQLite `origins` / `reservations` (`origins.kind = 'channel'`, `channel_cursors`, `channel_receipts`, `channel_outbox`). Il est prévu dans la PR suivante.

## Contrat

| Élément | Rôle |
| --- | --- |
| `ChannelInboundMessage` | Message reçu et normalisé : `adapter`, `accountId`, `updateId`, `messageId`, `chatId`, `threadKey`, `senderId`, `senderName`, `text`, `receivedAt`, `untrusted: true`. |
| `poll(cursor, signal)` | Lecture par curseur (Telegram). Retourne `{ items, nextCursor }`. |
| `connect(onMessage, signal)` | Flux continu (Slack). Se termine à l'annulation du signal. |
| `send(target, text, idempotencyKey, signal)` | Envoi découpé. Retourne `{ ok: true, remoteMessageIds }` ou `{ ok: false, outcome, reason }`. |
| `ChannelOutboxGuard` | Envoie chaque clé d'idempotence au plus une fois. La clé interne est le tuple `[kind, accountId, idempotencyKey]` encodé en JSON. Deux comptes ne partagent donc jamais une clé, même avec un `:` dans le nom. |
| `ChannelReceipts` | Reçus en mémoire par `(adapter, accountId, updateId)`, encodés en tuple JSON. Fenêtre bornée à 10 000 reçus (`CHANNEL_LIMITS.receiptMemory`) : le plus ancien est oublié en premier. |

`target` porte `chatId`, `threadKey` et `replyToMessageId`. Telegram ajoute `message_thread_id` à chaque morceau, et `reply_to_message_id` au premier morceau seulement. Slack utilise `thread_ts`, soit `threadKey`, soit `replyToMessageId`.

`outcome: 'failed'` signifie que la plateforme n'a rien publié : refus 4xx, refus applicatif Slack, cible invalide, connexion refusée ou annulation avant l'envoi. Un nouvel essai est sûr. `outcome: 'unknown'` signifie qu'une publication a pu avoir lieu : délai dépassé ou coupure après l'envoi, réponse 5xx, réponse illisible, `internal_error` Slack, ou échec après un premier morceau publié.

## Aucun port entrant

Le serveur écoute seulement sur `127.0.0.1`. Les deux canaux ouvrent eux-mêmes leurs connexions sortantes et fonctionnent derrière un NAT.

- Telegram : `POST /bot<jeton>/getUpdates` en long-polling avec `offset`, `timeout` et `allowed_updates: ['message']`. Aucun webhook.
- Slack Socket Mode : `POST apps.connections.open` avec le jeton `xapp-`, puis WebSocket natif de Node 24 vers l'URL `wss://` reçue. Aucune URL de requête publique.

Aucune dépendance npm n'est ajoutée. Les modules utilisent `fetch` et `WebSocket` de Node 24, et `zod` déjà présent.

## Invariants de sécurité

- **Allowlist fermée par défaut.** `isAllowedChannelSender` refuse tout quand `chatIds` et `userIds` sont vides. Chaque liste non vide est une condition obligatoire. Telegram lit `allowedChatIds` et `allowedUserIds`. Slack lit `allowedChannelIds` et `allowedUserIds`.
- **Messages non fiables.** Chaque message porte `untrusted: true`. Le texte est borné à `CHANNEL_LIMITS.maxInboundChars` avec la marque `[… message tronqué]`. Les messages de bots, les sous-types Slack, les messages du bot lui-même et les mises à jour sans texte sont ignorés.
- **Aucun secret dans les erreurs.** `redactSecret` retire les jetons bruts et leur forme encodée en URL, avec les codes `%xx` en majuscules ou en minuscules (`%3A` et `%3a`). `redactError` copie chaque erreur qui sort de `poll`, `connect` ou `send` : message, pile et chaîne `Error.cause` sont expurgés, au-delà de 4 niveaux la cause est retirée. L'URL de socket Slack, qui porte un ticket, n'apparaît jamais dans un message. Aucun module ne journalise.
- **Aucun renvoi automatique après `unknown`.** `ChannelOutboxGuard` bloque une clé en cours ou incertaine. Si l'adaptateur rejette sa promesse, la clé passe à `unknown`, jamais bloquée en `sending`. Une annulation après l'envoi, quelle que soit la raison passée à `abort()` (même `null`), donne `unknown`. Seul `releaseUnknown`, une action explicite de l'opérateur, autorise un nouvel essai. Une clé envoyée retourne son premier résultat.
- **HTTPS seulement.** `apiBaseUrl` refuse HTTP, identifiants, requête et fragment. L'option `allowInsecureLoopbackForTest` autorise HTTP et `ws://` seulement sur une adresse IP littérale de bouclage : toute adresse IPv4 `127.0.0.0/8` (par exemple `127.0.0.1`) ou `[::1]`. Le nom `localhost` est refusé. Les redirections ne sont jamais suivies. Les réponses sont limitées à 1 Mio.
- **Écritures sur le PC seulement.** Au raccordement, un message de canal pourra lancer des lectures publiques. Toute écriture sensible restera confirmée sur le PC. Un canal ne pourra jamais approuver une action.

## Telegram

- Le curseur avance à `max(update_id) + 1` pour toute mise à jour lisible, y compris ignorée ou refusée. Une mise à jour toxique ne bloque donc jamais la boucle.
- `runTelegramPollingLoop` remet chaque lot à `onMessage`, puis appelle `saveCursor`, avant le sondage suivant. Un arrêt entre les deux rejoue le lot. Le consommateur doit dédupliquer par `(adapter, accountId, updateId)`.
- Une erreur 409, 429 ou 5xx, ou une erreur réseau, déclenche un recul exponentiel (1 s à 60 s). `retry_after` de Telegram, ou l'en-tête `Retry-After`, est respecté à la seconde près, même au-delà de 60 s. Un plafond de sécurité de 1 h (`CHANNEL_LIMITS.maxRetryAfterMs`) borne seulement une valeur aberrante. Une autre erreur 4xx, comme 401 ou 404, ou un curseur invalide arrête la boucle.
- Les messages sortants sont découpés à 4096 caractères, d'abord après un saut de ligne, puis après une espace.

## Slack

- Chaque enveloppe reçue est d'abord placée dans la file, puis acquittée tout de suite avec `{ envelope_id }`, avant le traitement. Slack exige un acquittement en moins de 3 secondes. Un message acquitté puis perdu par le consommateur n'est pas redistribué.
- Une seule file série traite les messages pour tout l'appel `connect`. Elle survit aux reconnexions : un événement acquitté pendant qu'un autre est encore traité est livré après le `disconnect`.
- `updateId` vaut `event_id`, sinon `envelope_id`. Une redistribution du même événement n'est livrée qu'une fois par appel `connect`, dans la fenêtre des 10 000 derniers reçus. Au-delà, un très vieil événement redistribué peut revenir : le consommateur déduplique de façon durable.
- Une demande `disconnect` ouvre aussitôt une nouvelle connexion. Une fermeture imprévue reconnecte après recul. Une erreur d'authentification arrête `connect`. Une erreur de `onMessage` ferme la socket, arrête la file et rejette `connect`.
- À l'annulation, la socket envoie une trame de fermeture. Si le pair ne répond pas en 1 s (`CHANNEL_LIMITS.socketCloseTimeoutMs`), la connexion TCP est coupée. La file a ensuite au plus 1 s pour se vider ; un gestionnaire bloqué n'empêche pas `connect` de se terminer. Les messages encore en attente sont abandonnés.
- Les messages sortants sont découpés à 3900 caractères et publiés par `chat.postMessage` avec le jeton `xoxb-`.

## Tests

`server/test/channel-telegram.test.ts` et `server/test/channel-slack.test.ts` utilisent de vrais serveurs HTTP locaux. Le test Slack contient un petit serveur WebSocket RFC 6455 fondé sur `node:http` et `node:crypto`. Aucun jeton réel n'est requis.
