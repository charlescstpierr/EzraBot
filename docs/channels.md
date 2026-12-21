# Canaux externes

`server/src/channel-adapter.ts` définit le contrat `ChannelAdapter`. `server/src/channel-telegram.ts` et `server/src/channel-slack.ts` l'implémentent. Le suivi global est #16. Telegram est le canal principal.

`server/src/channel-runtime.ts` raccorde les deux canaux au serveur (#104). `main.ts` démarre les canaux configurés au lancement et les arrête à l'arrêt propre. `server/src/channel-http.ts` sert `/api/channels`. L’onglet « Canaux » de la Gouvernance permet de consulter l’état de chaque canal, de le démarrer ou de l’arrêter, de remplacer la liste autorisée et de choisir le Bot qui répond.

## Persistance SQLite v24

`server/src/channel-ledger.ts` ajoute la migration 24 (`CHANNEL_MIGRATION`). Quatre tables `STRICT` gardent l'état des canaux d'un redémarrage à l'autre. Aucune ne garde de jeton.

| Table | Contenu |
| --- | --- |
| `channel_cursors(adapter, account_id, cursor, updated_at)` | Curseur Telegram de chaque compte. La boucle relit le curseur avant chaque sondage. Un curseur inchangé depuis 24 h (`CHANNEL_LIMITS.cursorMaxAgeMs`) n’est plus envoyé : Telegram ne garde une mise à jour que 24 h et renumérote au hasard après une semaine sans activité. |
| `channel_receipts(adapter, account_id, update_id, received_at)` | Reçus des messages traités. Un message déjà traité est ignoré, même après un redémarrage. 10 000 reçus au plus par compte (`CHANNEL_LIMITS.receiptMemory`) : le plus ancien est effacé en premier. |
| `channel_outbox(adapter, account_id, idempotency_key, state, remote_message_ids, reason, updated_at)` | Stockage de `ChannelOutboxGuard`. Au démarrage, chaque ligne `sending` passe à `unknown` : un envoi coupé par l'arrêt du serveur ne repart jamais seul. |
| `channel_settings(kind, enabled, bot_id, allowlist_json, updated_at)` | Réglages du PC. `enabled` garde le dernier démarrage ou arrêt demandé. `bot_id` NULL vise le personnage actif. `allowlist_json` NULL suit la liste de l'environnement. |

`bot_id` référence `bots(id)` avec `ON DELETE SET NULL`. La suppression d'un personnage remet aussi `bot_id` à NULL quand le personnage reste comme témoin. Le canal revient alors au personnage actif.

Un reçu est enregistré quand le traitement du message se termine. Un arrêt pendant un tour rejoue le message ; la commande rejouée ne reçoit pas de seconde réponse.

`account_id` vaut l’identifiant du bot Telegram donné par `getMe`. Un nouveau jeton du même bot garde donc son curseur, ses reçus et ses réponses. Un autre bot repart sans curseur. Slack garde le compte `default` : son `event_id` est unique sur toute la plateforme. Avant cette identification, les lignes Telegram portaient aussi `default`, qui ne désigne aucun bot.

## Jetons hors des processus enfants

`takeChannelConfig` lit `EZRABOT_TELEGRAM_TOKEN`, `EZRABOT_SLACK_APP_TOKEN` et `EZRABOT_SLACK_BOT_TOKEN`, puis les retire de `process.env`. `childEnv` (`server/src/child-env.ts`) retire aussi toute variable `EZRABOT_TELEGRAM_*` et `EZRABOT_SLACK_*`. Codex, Claude, les serveurs MCP et Podman ne reçoivent donc aucun jeton de canal.

## Configuration

Sur le PC, ouvrez **Préférences › Gouvernance › Canaux**. Vous pouvez y saisir les jetons de Telegram ou Slack. Les jetons définis par les variables d’environnement du serveur ont priorité. Pour la liste autorisée, les variables donnent la valeur initiale. La liste que vous enregistrez sur le PC remplace toute la liste précédente.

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

Une liste autorisée contient des entrées `chat:<id>` et `user:<id>`, séparées par des virgules ou des espaces. Une entrée sans préfixe est un utilisateur. Une entrée avec `:` qui n'est pas exactement `chat:<id>` ou `user:<id>` (`chat:`, `channel:C123`) arrête le serveur au lancement. Dans l’environnement, vous pouvez écrire `EZRABOT_TELEGRAM_ALLOWLIST="chat:-1001234567890 user:123456789"`.

**Fermé par défaut.** Un canal avec un jeton et une liste vide reste arrêté, à l'état `disabled`, avec la raison « Liste autorisée vide ». Il n'ouvre aucune connexion. Un jeton mal formé donne aussi `disabled`, avec une raison qui ne cite jamais le jeton. Slack avec un seul de ses deux jetons arrête le serveur au lancement.

### Qui peut solliciter le Bot et lire sa réponse ?

Dans « Nouvelle liste autorisée », indiquez les salons et les expéditeurs dont vous acceptez les demandes.

| Liste | Demandes acceptées |
| --- | --- |
| Vide | Aucune. Le canal reste arrêté. |
| Salons seuls (`chat:<id>`) | Celles de tous les expéditeurs dans ces salons. |
| Expéditeurs seuls (`user:<id>`) | Celles de ces personnes dans toute conversation où le canal reçoit leurs messages. |
| Salons et expéditeurs | Celles de ces personnes dans les salons de la liste. |

**La réponse reste visible dans la conversation d’origine.** Avec la liste `chat:-1001234567890 user:123456789`, seul l’utilisateur `123456789` peut solliciter le Bot dans ce groupe Telegram. Les autres membres peuvent lire sa réponse. Sur Slack, la liste `chat:C0123456789 user:U0123456789` applique le même filtre. Le Bot répond dans le fil du message.

Chaque demande acceptée rejoint le fil principal du Bot. Sa réponse peut reprendre des échanges antérieurs du PC ou du téléphone, des souvenirs et des résultats de lecture. Les réponses suivantes dans ce fil peuvent aussi citer le message reçu du salon.

Pour limiter ce que le salon peut voir, choisissez un Bot précis dans « Bot qui répond » et relisez sa mémoire. Vérifiez ses droits dans « Services connectés ». Le choix « Bot actif » suit votre sélection dans l’application. Le canal revient à ce réglage si vous supprimez le Bot choisi.

Dans **Gouvernance › Règles**, vérifiez quelles lectures de service sont autorisées d’avance pour le fil principal (« Ce fil ») ou par une règle « Toujours (épinglé) ». Le Bot peut en citer le résultat sans attendre un nouveau clic. Une proposition de service sans règle applicable attend votre décision sur le PC. Personne ne peut l’approuver depuis le salon.

## Flux d'un message

1. L'adaptateur filtre le message selon la liste autorisée. Le runtime vérifie la liste une seconde fois.
2. Le message entre dans la première conversation du personnage visé par `channel_settings.bot_id`, ou du personnage actif si ce champ est NULL. Il entre comme une demande de chat ordinaire, avec le préfixe `[Telegram · nom]` ou `[Slack]`. L'identité de commande dérive du reçu `(adapter, accountId, updateId)` : un message rejoué tombe sur la même commande. L’empreinte de la commande signe aussi son origine : compte, salon, fil, auteur et message (`DispatchContext.transport`). Un rejeu garde le personnage de son premier travail.
3. La boucle n'attend pas la réponse. Quand le travail se termine, la réponse repart une fois par `ChannelOutboxGuard`, avec la clé `reply:<updateId>`. Telegram répond au message d'origine. Slack répond dans son fil.
4. Une commande rejouée ne reçoit jamais de nouvelle réponse. Une clé `unknown` reste bloquée, même après un redémarrage du serveur, jusqu'à la libération par l'opérateur.
5. Un rejeu dont l’origine ou le contenu diffère est refusé : aucune réponse, aucun nouveau tour. Le refus apparaît dans `lastError` avec « Rejeu refusé ». Une ancienne base n’a signé aucune origine. Le rejeu d’une commande Telegram ou Slack qu’elle a enregistrée est donc refusé de la même façon, comme une mise à jour Telegram dont le numéro a déjà servi sous le compte `default`.

Les démarrages et arrêts d'un même canal s'exécutent l'un après l'autre, dans l'ordre des appels. Après l'arrêt du serveur, aucun canal ne redémarre.

Un message de canal ne peut lancer que ce qu'une demande de chat lance déjà. Toute approbation reste sur le PC.

## API locale

| Route | Rôle |
| --- | --- |
| `GET /api/channels` | `{ ok: true, channels }`. Exige l'en-tête de session `x-mino-csrf`. |
| `POST /api/channels/:channel/start` | Démarre `telegram` ou `slack`. Exige l'origine locale, l'en-tête de session et `content-type: application/json`. |
| `POST /api/channels/:channel/stop` | Arrête le canal. Mêmes contrôles. Le canal reste arrêté au prochain lancement. |
| `POST /api/channels/:channel/config` | Corps `{ allowlist?: string[], botId?: string \| null }`, au moins un champ. Chaque élément est une seule entrée `chat:<id>`, `user:<id>` ou un identifiant seul. `allowlist` remplace toute la liste ; un champ absent garde sa valeur. Un canal en marche redémarre avec la nouvelle liste. Mêmes contrôles. Une entrée invalide, un champ en plus ou un personnage inconnu donne 400. |
| `POST /api/channels/:channel/release-unknown` | Action de l'opérateur : chaque envoi `unknown` du canal peut être tenté une fois de plus. Rien n'est renvoyé automatiquement. Mêmes contrôles. |

Chaque état porte `kind`, `configured`, `running`, `state` (`unconfigured`, `disabled`, `stopped`, `running`, `error`), `allowlistCount`, `maskedAllowlist`, `reason`, `lastError`, `enabled`, `botId` et `unknownOutboxCount`. `maskedAllowlist` garde le préfixe, les deux premiers et les deux derniers caractères (`user:12••••89`). `lastError` passe par `boundedReason` : jetons bruts et encodés remplacés par `[secret]`, 300 caractères au plus. Un canal inconnu donne 404, une autre méthode 405, un appel sans session ou d'une autre origine 403.

## Gouvernance

L’onglet « Canaux » affiche pour Telegram et Slack l’état, le transport sortant, le nombre d’identifiants autorisés, la liste masquée, la raison d’un arrêt et la dernière erreur. Les boutons « Démarrer » et « Arrêter » appellent les routes ci-dessus. Après enregistrement, la page affiche uniquement les identifiants masqués. Le bouton « Canaux externes » de la page des accès ouvre le même onglet. Quand des envois sont `unknown`, la carte affiche leur nombre et le bouton « Autoriser une nouvelle tentative ». Le serveur ne renvoie pas les jetons à la page.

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

- Au démarrage et à chaque remplacement du jeton, `createTelegramIdentity` appelle `getMe` une fois, avant tout sondage. Le préfixe du jeton ne prouve pas l’identité du bot. L’identifiant doit être un entier positif sûr et `is_bot` doit valoir `true`. Une erreur 4xx autre que 409 et 429, comme 401, ou une identité illisible arrête le canal à l’état `error`. Une erreur réseau, 409, 429 ou 5xx est réessayée avec le même recul que le sondage. Un arrêt pendant l’identification n’envoie aucun sondage.
- Le curseur avance à `max(update_id) + 1` pour toute mise à jour lisible, y compris ignorée ou refusée. Une mise à jour toxique ne bloque donc jamais la boucle.
- `runTelegramPollingLoop` remet chaque lot à `onMessage`, puis appelle `saveCursor`, avant le sondage suivant. Un arrêt entre les deux rejoue le lot. Le consommateur doit dédupliquer par `(adapter, accountId, updateId)`.
- Après 24 h sans nouveau curseur, la boucle sonde sans `offset`. Les mises à jour encore en attente reviennent et les reçus les dédupliquent.
- Limite : après une renumérotation, une nouvelle mise à jour peut reprendre le numéro d’un des 10 000 derniers reçus. Elle est alors ignorée sans message. Si son numéro correspond seulement à une ancienne commande, l’origine diffère et la demande est refusée avec « Rejeu refusé ». Le numéro seul ne distingue pas une nouvelle demande d’un rejeu : dans les deux cas, la demande reste sans réponse.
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

`server/test/channel-runtime.test.ts` lance le runtime contre de faux serveurs Telegram et Slack locaux, avec le vrai store, le vrai worker et le vrai serveur HTTP. Il vérifie le démarrage et l'arrêt, la liste vide fermée, l'aller-retour d'un message, le blocage d'une clé `unknown`, l'absence de secret dans `/api/channels`, les contrôles d'origine, et la route `config` avec un redémarrage complet. Il vérifie aussi `getMe`, le curseur propre à chaque compte, la rotation du jeton d’un même bot, le curseur de plus de 24 h, et le refus d’un rejeu vers un autre salon, sur Telegram comme sur Slack, y compris depuis une ancienne base. `server/test/channel-ledger.test.ts` vérifie le passage `sending` → `unknown` au démarrage, la persistance du curseur, des reçus et des réglages, la migration v23 → v24 avec `server/test/fixtures/undo-v24.ts` et `PRAGMA foreign_key_check`, et la suppression d'un personnage visé. `server/test/child-env.test.ts` lance un vrai processus enfant et vérifie qu'il ne voit aucun jeton de canal. `tests/governance-channels.spec.ts` vérifie l'onglet de la Gouvernance avec Playwright.
