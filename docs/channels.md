# Canaux externes

`server/src/channel-adapter.ts` définit le contrat `ChannelAdapter`. `server/src/channel-telegram.ts` et `server/src/channel-slack.ts` l'implémentent. Le suivi global est #16. Telegram est le canal principal.

`server/src/channel-runtime.ts` raccorde les deux canaux au serveur (#104). `main.ts` démarre les canaux configurés au lancement et les arrête à l'arrêt propre. `server/src/channel-http.ts` sert `/api/channels`. L'onglet « Canaux externes » de la Gouvernance montre l'état et permet de démarrer ou d'arrêter chaque canal.

Le raccordement reste en mémoire : curseur Telegram, reçus et boîte d'envoi sont perdus au redémarrage du serveur. La reconstruction SQLite `origins` / `reservations` (`origins.kind = 'channel'`, `channel_cursors`, `channel_receipts`, `channel_outbox`) reste à faire.

## Configuration

Les canaux se configurent seulement par variables d'environnement. Aucun jeton n'est enregistré dans la base ni envoyé au navigateur.

| Variable | Rôle |
| --- | --- |
| `EZRABOT_TELEGRAM_TOKEN` | Jeton du bot Telegram (`<id>:<secret>`). |
| `EZRABOT_TELEGRAM_ALLOWLIST` | Liste autorisée Telegram. |
| `EZRABOT_SLACK_APP_TOKEN` | Jeton d'application Slack `xapp-` (Socket Mode). Exige `EZRABOT_SLACK_BOT_TOKEN`. |
| `EZRABOT_SLACK_BOT_TOKEN` | Jeton de bot Slack `xoxb-` (`chat.postMessage`). Exige `EZRABOT_SLACK_APP_TOKEN`. |
| `EZRABOT_SLACK_ALLOWLIST` | Liste autorisée Slack. |
| `EZRABOT_SLACK_BOT_USER_ID` | Facultatif. Identifiant du bot Slack, pour ignorer ses propres messages. |
| `EZRABOT_TELEGRAM_API_BASE`, `EZRABOT_SLACK_API_BASE` | Tests seulement. Base d'API locale. |
| `EZRABOT_CHANNELS_INSECURE_LOOPBACK_FOR_TEST=1` | Tests seulement. Autorise HTTP et `ws://` sur une adresse IP de bouclage. |

Une liste autorisée contient des entrées `chat:<id>` et `user:<id>`, séparées par des virgules ou des espaces. Une entrée sans préfixe est un utilisateur. Une entrée avec `:` qui n'est pas exactement `chat:<id>` ou `user:<id>` (`chat:`, `channel:C123`) arrête le serveur au lancement. Exemple : `EZRABOT_TELEGRAM_ALLOWLIST="user:123456789 chat:-1001234567890"`.

**Fermé par défaut.** Un canal avec un jeton et une liste vide reste arrêté, à l'état `disabled`, avec la raison « Liste autorisée vide ». Il n'ouvre aucune connexion. Un jeton mal formé donne aussi `disabled`, avec une raison qui ne cite jamais le jeton. Slack avec un seul de ses deux jetons arrête le serveur au lancement.

## Flux d'un message

1. L'adaptateur filtre le message selon la liste autorisée. Le runtime vérifie la liste une seconde fois.
2. Le message entre dans la première conversation du personnage actif, comme une demande de chat ordinaire, avec le préfixe `[Telegram · nom]` ou `[Slack]`. L'identité de commande dérive du reçu `(adapter, accountId, updateId)` : un message rejoué tombe sur la même commande.
3. La boucle n'attend pas la réponse. Quand le travail se termine, la réponse repart une fois par `ChannelOutboxGuard`, avec la clé `reply:<updateId>`. Telegram répond au message d'origine. Slack répond dans son fil.
4. Une commande rejouée ne reçoit jamais de nouvelle réponse. Une clé `unknown` reste bloquée pour toute la durée du serveur, même après un arrêt et un redémarrage du canal.

Les démarrages et arrêts d'un même canal s'exécutent l'un après l'autre, dans l'ordre des appels. Après l'arrêt du serveur, aucun canal ne redémarre.

Un message de canal ne peut lancer que ce qu'une demande de chat lance déjà. Toute approbation reste sur le PC.

## API locale

| Route | Rôle |
| --- | --- |
| `GET /api/channels` | `{ ok: true, channels }`. Exige l'en-tête de session `x-mino-csrf`. |
| `POST /api/channels/:channel/start` | Démarre `telegram` ou `slack`. Exige l'origine locale, l'en-tête de session et `content-type: application/json`. |
| `POST /api/channels/:channel/stop` | Arrête le canal. Mêmes contrôles. |

Chaque état porte `kind`, `configured`, `running`, `state` (`unconfigured`, `disabled`, `stopped`, `running`, `error`), `allowlistCount`, `maskedAllowlist`, `reason` et `lastError`. `maskedAllowlist` garde le préfixe, les deux premiers et les deux derniers caractères (`user:12••••89`). `lastError` passe par `boundedReason` : jetons bruts et encodés remplacés par `[secret]`, 300 caractères au plus. Un canal inconnu donne 404, une autre méthode 405, un appel sans session ou d'une autre origine 403.

## Gouvernance

L'onglet « Canaux externes » affiche, pour Telegram et Slack : l'état, le transport sortant, le nombre d'identifiants autorisés, la liste masquée, la raison d'un arrêt et la dernière erreur. Les boutons « Démarrer » et « Arrêter » appellent les routes ci-dessus. Le navigateur ne reçoit et ne garde aucun secret.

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
- **Écritures sur le PC seulement.** Un message de canal peut lancer ce qu'une demande de chat lance. Toute écriture sensible reste confirmée sur le PC. Un canal ne peut jamais approuver une action.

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

`server/test/channel-runtime.test.ts` lance le runtime contre de faux serveurs Telegram et Slack locaux, avec le vrai store, le vrai worker et le vrai serveur HTTP. Il vérifie le démarrage et l'arrêt, la liste vide fermée, l'aller-retour d'un message, le blocage d'une clé `unknown`, l'absence de secret dans `/api/channels` et les contrôles d'origine. `tests/governance-channels.spec.ts` vérifie l'onglet de la Gouvernance avec Playwright.
