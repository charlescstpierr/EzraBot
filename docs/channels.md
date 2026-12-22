# Canaux externes

`server/src/channel-adapter.ts` définit le contrat `ChannelAdapter`. `server/src/channel-telegram.ts` et `server/src/channel-slack.ts` l'implémentent. Le suivi global est #16. Telegram est le canal principal.

`server/src/channel-runtime.ts` raccorde les deux canaux au serveur (#104). `main.ts` démarre les canaux configurés au lancement et les arrête à l'arrêt propre. `server/src/channel-http.ts` sert `/api/channels`. L’onglet « Canaux » de la Gouvernance permet de consulter l’état de chaque canal, de le démarrer ou de l’arrêter, de remplacer la liste autorisée, de désigner les personnes qui utilisent votre contexte personnel et de choisir le Bot qui répond.

## Persistance SQLite v24

`server/src/channel-ledger.ts` ajoute la migration 24 (`CHANNEL_MIGRATION`). Quatre tables `STRICT` gardent l'état des canaux d'un redémarrage à l'autre. Aucune ne garde de jeton.

| Table | Contenu |
| --- | --- |
| `channel_cursors(adapter, account_id, cursor, updated_at)` | Curseur Telegram de chaque compte. La boucle relit le curseur avant chaque sondage. Un curseur inchangé depuis 24 h (`CHANNEL_LIMITS.cursorMaxAgeMs`) n’est plus envoyé : Telegram ne garde une mise à jour que 24 h et renumérote au hasard après une semaine sans activité. |
| `channel_receipts(adapter, account_id, update_id, received_at)` | Reçus des messages traités. Un message déjà traité est ignoré, même après un redémarrage. Un numéro dont le reçu a 24 h ou plus est refusé de façon visible (voir « Telegram »). 10 000 reçus au plus par compte (`CHANNEL_LIMITS.receiptMemory`) : le plus ancien est effacé en premier. |
| `channel_outbox(adapter, account_id, idempotency_key, state, remote_message_ids, reason, updated_at)` | Stockage de `ChannelOutboxGuard`. Au démarrage, chaque ligne `sending` passe à `unknown` : un envoi coupé par l'arrêt du serveur ne repart jamais seul. |
| `channel_settings(kind, enabled, bot_id, allowlist_json, updated_at)` | Réglages du PC. `enabled` garde le dernier démarrage ou arrêt demandé. `bot_id` NULL vise le personnage actif. `allowlist_json` NULL suit la liste de l'environnement. |

La migration 34 ajoute `channel_designations(adapter, account_id, sender_id, designation_id, created_at)` : les personnes désignées depuis le PC, chacune sur le compte vérifié qui reçoit ses messages. `designation_id` est un identifiant opaque, jamais affiché. Une personne gardée dans la liste garde le sien. Une personne ajoutée, même retirée auparavant, en reçoit un nouveau. Elle ajoute aussi `origins.channel_designation` et `threads.channel_private`. La migration crée la table vide. Aucune liste autorisée, aucun nom, aucun premier expéditeur ni aucun ancien réglage ne désigne quelqu’un.

La migration 37 crée deux tables vides. Une demande admise avant cette migration ne donne lieu à aucun envoi automatique.

- Le serveur enregistre la destination dans `channel_deliveries` et la demande dans la même transaction. La destination contient les identifiants du compte, du message, de la conversation, du fil et de l’expéditeur. Elle ne contient ni texte, ni nom, ni jeton. Le serveur l’efface après un envoi, un résultat incertain, un refus ou la suppression du Bot.
- Si la liste autorisée exclut le destinataire d’une réponse en attente, `channel_withheld_replies` garde uniquement l’identifiant local de la demande. Ce retrait reste valable en cas de redélivrance. La suppression de la demande efface aussi cette trace.

`bot_id` référence `bots(id)` avec `ON DELETE SET NULL`. La suppression d'un personnage remet aussi `bot_id` à NULL quand le personnage reste comme témoin. Le canal revient alors au personnage actif.

Un reçu est enregistré quand le traitement du message se termine sans erreur. Un arrêt pendant un tour ne laisse aucun reçu : la réponse reprend au prochain démarrage (voir « Reprise après un arrêt ») et une redélivrance ne reçoit pas de seconde réponse. Un message refusé ne laisse aucun reçu : la redélivrance légitime du même message reste possible, même après un redémarrage.

`account_id` vaut l’identifiant du bot Telegram donné par `getMe`. Pour Slack, `auth.test` donne `<team_id>:<user_id>` pour un espace de travail, ou `<enterprise_id>:<user_id>` pour une installation de toute l’organisation. Un nouveau jeton du même bot ou de la même installation garde donc son curseur, ses reçus et ses réponses. Un autre compte repart sans curseur ni reçu. Avant cette identification, les lignes des deux canaux portaient `default`, qui ne désigne aucun compte.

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
| `EZRABOT_SLACK_BOT_USER_ID` | Facultatif. Identifiant supplémentaire à ignorer. Mino ignore déjà les messages de l’utilisateur identifié par `auth.test`. |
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

### Qui utilise votre contexte personnel ?

Être dans la liste autorisée permet d’écrire au Bot. Cela ne donne pas accès à votre contexte personnel. Dans la carte du canal, « Personnes désignées sur ce compte du Bot » indique les seules personnes dont la conversation privée rejoint le fil principal du Bot.

- Une désignation associe le canal, le compte du Bot vérifié par `getMe` ou `auth.test`, et l’identifiant stable de la personne : son numéro Telegram, ou son identifiant Slack qui commence par `U` ou `W`. Un nom, un `@`, un préfixe `chat:` ou `user:` est refusé.
- La désignation vaut seulement pour ce compte. La carte affiche 0 personne désignée au premier accès à un autre compte Telegram ou à une autre installation Slack. Changer de jeton pour le même compte préserve ses désignations. Si le premier compte revient, ses désignations reviennent avec lui.
- Une désignation ne vaut jamais dans un groupe ou un salon.
- Sans désignation, chaque conversation privée a son propre fil, séparé par compte, par Bot et par personne. Ce fil, nommé « Conversation privée », se comporte comme un salon (voir le tableau ci-dessous) : aucun profil, aucune consigne, aucune mémoire, aucun document, aucun service connecté. Le Bot y garde les échanges précédents de cette personne.
- Le formulaire remplace toute la liste. Une liste vide retire toutes les désignations du compte. Les historiques locaux restent.
- Un retrait vaut tout de suite. Une demande encore en file perd l’accès au contexte personnel. Si le premier envoi n’a pas commencé ou si la plateforme confirme son refus, l’onglet affiche « Réponse retenue ». Une redélivrance d’un message déjà reçu est refusée avec « Rejeu refusé », dans les deux sens du changement.
- Désigner de nouveau une personne retirée ne rend rien aux demandes reçues avant le retrait, même après un redémarrage : elles restent sans contexte personnel et leurs réponses restent retenues. Seules ses nouvelles demandes retrouvent votre contexte. Ajouter ou retirer une autre personne ne change rien pour celles qui restent désignées.
- Le serveur vérifie la désignation avant de transmettre le contexte au moteur, avant chaque nouvelle lecture et au retour du service. Si vous retirez la désignation, le moteur ne reçoit plus le résultat de cette lecture. Le retrait ne peut pas annuler un appel déjà transmis.
- Une longue réponse part en plusieurs morceaux. Le serveur vérifie la désignation avant chaque morceau. Si vous retirez la désignation entre deux morceaux, le serveur arrête l’envoi. L’onglet affiche « Réponse interrompue » et la carte compte un envoi incertain. Cette alerte apparaît aussi si la plateforme ne confirme pas la livraison du premier ou de l’unique morceau au moment du retrait. Ce qui est déjà parti ne peut pas être repris.
- La carte affiche les personnes désignées sous forme masquée (`user:12••••89`). Le formulaire n’apparaît qu’avec un compte vérifié. Si le compte a changé depuis l’affichage, le serveur refuse et ne change rien. Dès que la carte affiche un autre compte, le champ se vide : une saisie préparée pour un compte ne part jamais vers le suivant.

Après la mise à jour, personne n’est désigné. Désignez-vous pour retrouver vos conversations privées dans le fil principal. Une demande privée reçue avant la migration 34 et encore en file part sans contexte personnel.

### Ce que voit chaque conversation

| Conversation | Fil | Ce que le Bot reçoit |
| --- | --- | --- |
| Groupe ou salon Telegram, salon Slack | Un fil propre à ce salon, pour ce compte et ce Bot. | Le nom neutre « Bot du salon », le style de réponse du Bot, la demande et les échanges précédents de ce salon : demandes et réponses. |
| Conversation privée reconnue d’une personne désignée sur ce compte | Le fil principal du Bot. | Ce que reçoit une demande du PC : échanges du fil principal, profil, consignes, mémoire et services connectés. |
| Toute autre conversation privée reconnue | Un fil propre à cette personne, pour ce compte et ce Bot. | Comme un salon : la demande et les échanges précédents de cette conversation. |

**Un salon est isolé.** Son tour ne reçoit jamais votre profil, le nom et le titre que vous avez donnés au Bot, ses consignes, sa mémoire ni ses rappels, vos documents, les fichiers joints du PC, les tâches en cours, les lectures de service passées, les compétences ou les outils. Aucune lecture ni action de service ne part d’un salon. Ce que le salon écrit n’entre pas dans la mémoire du Bot. Un autre salon, le même numéro de salon sur un autre compte et un autre Bot ont chacun leur fil.

**Une conversation privée doit être reconnue.** Telegram : `chat.type` vaut `private` et `chat.id` est un entier positif égal à l’identifiant de l’expéditeur. Slack : `channel_type` vaut `im` et le salon commence par `D`. Une nature absente, inconnue ou incohérente compte comme un salon.

Le fil d’un salon porte le titre « Salon Telegram » ou « Salon Slack » suivi du salon masqué (`-1••••90`). Le fil d’une conversation privée à part porte le titre « Privé Telegram » ou « Privé Slack » suivi de la personne masquée. Le serveur marque ces fils comme des fils de canal (`room`), et `threads.channel_private` marque en plus la conversation privée (`privateChat`). Le PC, le téléphone et l’export l’appellent « Conversation privée », jamais « Salon ». Elle reste en lecture seule et hors des menus comme un salon. Un ancien client, qui ne lit que `room`, la montre comme un salon. Le titre ne compte pas : un fil renommé garde sa nature, et un autre fil renommé « Salon… » ou « Privé… » n’en change pas.

L’application montre ce fil en lecture seule. Le fil reçoit seulement les messages de son salon : le serveur refuse un message du PC ou du téléphone.

L’export du Bot conserve les messages du salon et signe les demandes « Salon ». Mino exclut ces échanges de vos bilans personnels. Vous ne pouvez pas utiliser ce fil pour enseigner une compétence, attacher le navigateur ou définir une règle de lecture.

- **Sur le PC**, le fil s’ouvre depuis « ··· » ou « Fils secondaires ». Un court message remplace le champ d’envoi, avec un lien vers le fil principal. Vous pouvez lire le salon, le renommer, relancer un travail échoué et l’archiver. « Enseigner une compétence », le mode bureau et le navigateur des Bots n’y apparaissent pas. « Parler à » ouvre le fil principal du Bot. Les brouillons des autres fils restent intacts.
- **Sur le téléphone**, « Tous les fils » montre chaque salon dans « Salons · lecture seule », avec son titre et son Bot, Mino compris. Il ouvre ses messages et les réponses du Bot. Le message du salon y est signé « Salon », jamais « Vous ». Ses messages ne s’affichent ni dans le chat principal, ni dans la conversation de son Bot, ni dans un autre salon. Aucun champ ne permet d’y écrire.

Un PC ou un téléphone d’une version antérieure ne connaît pas cette marque. Il affiche le salon comme avant, dans la conversation de son Bot. Mettez à jour les deux pour séparer les salons. Un salon archivé se rouvre à son message suivant, dans la limite des fils ouverts du Bot. À cette limite, le message du salon reste sans réponse et n’entre dans aucun autre fil. L’onglet « Canaux » affiche « Message refusé » et le nombre de fils ouverts. Archivez un fil sur le PC pour que le salon reçoive de nouveau des réponses.

Les demandes de salon reçues avant cette version restent dans le fil principal, avec leurs réponses. Elles ne sont pas effacées. Elles n’ont pas de fil de salon : l’application ne peut pas les distinguer de vos messages et les montre dans le fil principal, comme avant. La migration 33 les marque `legacy`. Si l’une d’elles attend encore ou repart vers le modèle, elle ne reçoit ni l’historique de ce fil ni aucune donnée personnelle. Leur réponse déjà écrite ne repart jamais vers le canal : une redélivrance est refusée avec « Rejeu refusé », même après une libération. Si vous approuvez sur le PC une ancienne action de canal, le reçu reste consultable sur le PC. Le modèle ne reçoit aucune demande de compte rendu pour cette action.

Le choix « Bot actif » suit votre sélection dans l’application. Le canal revient à ce réglage si vous supprimez le Bot choisi. Un nouveau Bot qui répond dans un salon commence un nouveau fil, sans l’historique de l’ancien Bot.

Dans la conversation privée d’une personne désignée, une proposition de service sans règle applicable attend votre décision sur le PC. Personne ne peut l’approuver depuis le canal.

## Flux d'un message

1. L'adaptateur filtre le message selon la liste autorisée. Le runtime vérifie la liste une seconde fois.
2. Le message vise le personnage de `channel_settings.bot_id`, ou le personnage actif si ce champ est NULL. La conversation privée reconnue d’une personne désignée sur ce compte entre dans sa première conversation. Le serveur vérifie la désignation à l’admission, à chaque lancement du tour et avant l’envoi de chaque morceau de la réponse. `origins.channel_designation` garde la désignation sous laquelle la demande est entrée. Le tour et la réponse gardent le contexte personnel tant que cette désignation dure, pas au-delà. Un salon entre dans son propre fil : `threads.channel_room` garde l’empreinte SHA-256 du canal, du compte et du salon. Une autre conversation privée entre aussi dans son propre fil, d’empreinte canal, compte, salon et personne, et `origins.channel_conversation` garde `direct`, `room` ou `legacy` pour une demande reçue avant la migration 33. Une nouvelle demande de canal nomme toujours sa nature. Il entre comme une demande de chat ordinaire, avec le préfixe `[Telegram · nom]` ou `[Slack]`. L'identité de commande dérive du reçu `(adapter, accountId, updateId)` : un message rejoué tombe sur la même commande. L’empreinte de la commande signe aussi son origine : compte, salon, fil, auteur, message et ce que la demande a rejoint, `direct` (contexte personnel), `private` (conversation privée à part) ou `room` (`DispatchContext.transport`). Un rejeu garde le personnage de son premier travail.
3. La boucle n'attend pas la réponse. Quand le travail se termine, la réponse repart une fois par `ChannelOutboxGuard`, avec la clé `reply:<updateId>`. Telegram répond au message d'origine. Slack répond dans son fil.
4. Une commande rejouée ne reçoit jamais de nouvelle réponse. Une clé `unknown` reste bloquée, même après un redémarrage du serveur, jusqu'à la libération par l'opérateur.
5. Un rejeu dont l’origine ou le contenu diffère est refusé : aucune réponse, aucun nouveau tour. Le refus apparaît dans `lastError` avec « Rejeu refusé ». Une redélivrance qui change la nature de la conversation, privée ou salon, ou qui suit l’ajout ou le retrait d’une désignation, est refusée de la même façon. Une demande reçue avant la migration 33 n’a pas signé cette nature : son rejeu est refusé. Une ancienne base n’a signé aucune origine. Le rejeu d’une commande Telegram ou Slack qu’elle a enregistrée est donc refusé de la même façon, comme un numéro qui a déjà servi sous le compte `default`, même après une libération.
6. Le runtime déduplique sur `channel_receipts` et sur les messages en cours de traitement. Il passe `receiptOwner: 'runtime'` à la boucle Telegram et à l’adaptateur Slack, qui ne gardent alors aucun reçu en mémoire : un message que la libération a rendu repasse donc sur une boucle ou une socket encore ouverte. Deux livraisons simultanées du même message ne donnent qu’un traitement.

### Reprise après un arrêt

Slack peut avoir reçu son accusé et Telegram son nouveau curseur alors que le Bot prépare encore la réponse. Au démarrage du canal, le serveur identifie le compte et recherche les réponses dues sur ce compte.

1. Le serveur retrouve la commande déjà admise. Il vérifie le compte, le salon, le fil, l’expéditeur, le message et la désignation. Il ne relance aucun tour. Si l’origine ou les droits ont changé, il efface la destination et affiche « Réponse retenue » sur le PC.
2. Si le travail est en cours, le serveur attend sa fin. Il vérifie encore la présence de la demande et la désignation avant chaque morceau de la réponse. Une suppression ou un retrait ne peut pas rappeler un morceau déjà parti.
3. Si un envoi a commencé sans confirmation, il reste `unknown`. Le libérer permet de traiter une nouvelle présentation du même message. Cette action seule ne déclenche aucun envoi.

Un canal arrêté depuis le PC ou après une erreur de réception définitive cesse de livrer les réponses. Un canal arrêté depuis le PC attend un démarrage explicite. Une réponse due par un autre compte attend le retour de ce compte. Le PC le signale.

À chaque démarrage du serveur, la liste autorisée s’applique même si le canal est arrêté ou sans jeton. La liste enregistrée sur le PC prime. À défaut, le serveur applique la liste de l’environnement. Si elle est vide ou absente, il retient toutes les réponses en attente de ce canal. Réinscrire une personne ou un salon ne rétablit aucune réponse retirée.

Limites connues

- Après dix minutes d’attente, le serveur garde la destination et signale la réponse en attente. Il pourra la livrer au prochain démarrage du canal ou si la plateforme lui présente de nouveau la demande.
- Si la plateforme refuse l’envoi, le PC le signale. Le serveur ne réessaie pas automatiquement.
- Le serveur garde `lastError` en mémoire. Un redémarrage efface ce message.
- Une coupure entre l’accusé Slack et l’enregistrement de la demande peut encore faire perdre le message.

Les démarrages et arrêts d'un même canal s'exécutent l'un après l'autre, dans l'ordre des appels. Après l'arrêt du serveur, aucun canal ne redémarre.

Un message de canal ne peut lancer que ce qu'une demande de chat lance déjà. Un message de salon ne lance aucune lecture ni action de service. Toute approbation reste sur le PC.

## API locale

| Route | Rôle |
| --- | --- |
| `GET /api/channels` | `{ ok: true, channels }`. Exige l'en-tête de session `x-mino-csrf`. |
| `POST /api/channels/:channel/start` | Démarre `telegram` ou `slack`. Exige l'origine locale, l'en-tête de session et `content-type: application/json`. |
| `POST /api/channels/:channel/stop` | Arrête le canal. Mêmes contrôles. Le canal reste arrêté au prochain lancement. |
| `POST /api/channels/:channel/config` | Corps `{ allowlist?: string[], botId?: string \| null }`, au moins un champ. Chaque élément est une seule entrée `chat:<id>`, `user:<id>` ou un identifiant seul. `allowlist` remplace toute la liste ; un champ absent garde sa valeur. Un canal en marche redémarre avec la nouvelle liste. Mêmes contrôles. Une entrée invalide, un champ en plus ou un personnage inconnu donne 400. |
| `POST /api/channels/:channel/personal` | Corps `{ accountRef, senderIds }`. `senderIds` remplace toute la liste des personnes désignées sur le compte que montre la carte ; une liste vide les retire toutes. Un identifiant non stable (nom, `@`, préfixe) donne 400, une référence absente 400, une référence périmée ou un canal sans compte identifié 409 : rien ne change. Mêmes contrôles. |
| `POST /api/channels/:channel/release-unknown` | Corps `{ accountRef }`, la référence du compte que montre la carte. Action de l'opérateur : chaque envoi `unknown` de ce compte peut être tenté une fois de plus. Rien n'est renvoyé automatiquement. Le serveur lit le corps, puis compare la référence à celle du compte actuel et libère dans la même étape. Une référence absente donne 400, une référence périmée ou un canal sans compte identifié donne 409 : rien n’est libéré. Mêmes contrôles. |

Chaque état porte `kind`, `configured`, `running`, `state` (`unconfigured`, `disabled`, `stopped`, `running`, `error`), `allowlistCount`, `maskedAllowlist`, `reason`, `lastError`, `enabled`, `botId`, `unknownOutboxCount`, `accountRef`, `personalCount` et `maskedPersonal`. `personalCount` et `maskedPersonal` décrivent les personnes désignées sur le compte identifié : 0 et une liste vide avant l’identification. `unknownOutboxCount` compte seulement les envois incertains du compte identifié : 0 avant l’identification. `accountRef` est une référence aléatoire, tirée à chaque nouvelle identification et gardée en mémoire seulement. Elle ne contient ni jeton ni identifiant du compte. Elle vaut `null` sans compte identifié. Un arrêt depuis le PC garde le compte appris et sa référence. Dès l’appel d’un remplacement ou d’une suppression des jetons, et jusqu’à la fin de ce changement, la carte n’a plus de compte : rien n’est compté ni libéré. Le compte et sa référence sont ensuite oubliés. Une erreur tardive d’un compte arrêté n’écrit rien dans `lastError` ni dans le journal. Une ligne `default` d’une ancienne base n’est jamais comptée ni libérée. `maskedAllowlist` garde le préfixe, les deux premiers et les deux derniers caractères (`user:12••••89`). `lastError` passe par `boundedReason` : jetons bruts et encodés remplacés par `[secret]`, 300 caractères au plus. Un canal inconnu donne 404, une autre méthode 405, un appel sans session ou d'une autre origine 403.

## Gouvernance

L’onglet « Canaux » affiche pour Telegram et Slack l’état, le transport sortant, le nombre d’identifiants autorisés, la liste masquée, la raison d’un arrêt et la dernière erreur. Les boutons « Démarrer » et « Arrêter » appellent les routes ci-dessus. Après enregistrement, la page affiche uniquement les identifiants masqués. Le bouton « Canaux externes » de la page des accès ouvre le même onglet. La section « Contexte personnel » affiche le nombre de personnes désignées, leur identifiant masqué et le formulaire « Remplacer les personnes désignées », qui envoie la référence du compte affiché. Quand des envois sont `unknown`, la carte affiche leur nombre et le bouton « Autoriser une nouvelle tentative ». Le bouton envoie la référence du compte affiché. Si le compte a changé, la page affiche l’alerte « Le compte du canal a changé » et relit les cartes. Tant qu’un canal en marche n’a pas identifié son compte, la page attend une seconde entre deux lectures. Elle reprend après une panne passagère, même si la première lecture a échoué. Les lectures cessent dès que le compte est connu, que le PC refuse l’accès ou que la personne quitte l’onglet. Le serveur ne renvoie pas les jetons à la page.

## Contrat

| Élément | Rôle |
| --- | --- |
| `ChannelInboundMessage` | Message reçu et normalisé : `adapter`, `accountId`, `updateId`, `messageId`, `chatId`, `threadKey`, `senderId`, `senderName`, `text`, `receivedAt`, `conversation` (`direct` ou `room`), `untrusted: true`. |
| `poll(cursor, signal)` | Lecture par curseur (Telegram). Retourne `{ items, nextCursor }`. |
| `connect(onMessage, signal)` | Flux continu (Slack). Se termine à l'annulation du signal. |
| `send(target, text, idempotencyKey, signal, canSendNextPart?)` | Envoi découpé. Avant chaque morceau, le serveur consulte `canSendNextPart`. Au premier refus, il arrête l’envoi. Retourne `{ ok: true, remoteMessageIds }` ou `{ ok: false, outcome, reason }`. |
| `ChannelOutboxGuard` | Envoie chaque clé d'idempotence au plus une fois. La clé interne est le tuple `[kind, accountId, idempotencyKey]` encodé en JSON. Deux comptes ne partagent donc jamais une clé, même avec un `:` dans le nom. |
| `ChannelReceipts` | Reçus en mémoire par `(adapter, accountId, updateId)`, encodés en tuple JSON. Fenêtre bornée à 10 000 reçus (`CHANNEL_LIMITS.receiptMemory`) : le plus ancien est oublié en premier. `runTelegramPollingLoop` et l’adaptateur Slack l’utilisent par défaut. Un consommateur qui déduplique de façon durable passe `receiptOwner: 'runtime'` : aucun reçu n’est alors gardé en mémoire. |

`target` porte `chatId`, `threadKey` et `replyToMessageId`. Telegram ajoute `message_thread_id` à chaque morceau, et `reply_to_message_id` au premier morceau seulement. Slack utilise `thread_ts`, soit `threadKey`, soit `replyToMessageId`.

`outcome: 'failed'` signifie que la plateforme n'a rien publié : refus 4xx, refus applicatif Slack, cible invalide, connexion refusée, annulation avant l'envoi ou envoi arrêté par `canSendNextPart` avant le premier morceau. Un nouvel essai est sûr. `outcome: 'unknown'` signifie qu'une publication a pu avoir lieu : délai dépassé ou coupure après l'envoi, réponse 5xx, réponse illisible, `internal_error` Slack, ou échec ou arrêt après un premier morceau publié.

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
- **Contexte personnel désigné.** Seule une personne désignée depuis le PC, sur le compte vérifié qui reçoit le message et en conversation privée, reçoit le profil, la mémoire, les documents et les services. Toute autre conversation reste dans son fil, sans rien de personnel.
- **Écritures sur le PC seulement.** Un message de canal peut lancer ce qu'une demande de chat lance. Toute écriture sensible reste confirmée sur le PC. Un canal ne peut jamais approuver une action.

## Telegram

- Au démarrage et à chaque remplacement du jeton, `createTelegramIdentity` appelle `getMe` une fois, avant tout sondage. Le préfixe du jeton ne prouve pas l’identité du bot. L’identifiant doit être un entier positif sûr et `is_bot` doit valoir `true`. Une erreur 4xx autre que 409 et 429, comme 401, ou une identité illisible arrête le canal à l’état `error`. Une erreur réseau, 409, 429 ou 5xx est réessayée avec le même recul que le sondage. Un arrêt pendant l’identification n’envoie aucun sondage.
- Le curseur avance à `max(update_id) + 1` pour toute mise à jour lisible, y compris ignorée ou refusée. Une mise à jour toxique ne bloque donc jamais la boucle.
- `runTelegramPollingLoop` remet chaque lot à `onMessage`, puis appelle `saveCursor`, avant le sondage suivant. Un arrêt entre les deux rejoue le lot. Le consommateur doit dédupliquer par `(adapter, accountId, updateId)`.
- Après 24 h sans nouveau curseur, la boucle sonde sans `offset`. Les mises à jour encore en attente reviennent et les reçus les dédupliquent.
- Telegram ne redistribue jamais une mise à jour après 24 h. Un numéro dont le reçu a 24 h ou plus désigne donc un autre message, après une renumérotation. Il est refusé : `lastError` affiche « Message refusé : ce numéro a déjà été reçu il y a plus de 24 h », sans aucune donnée du message, sans réponse ni nouveau tour. L’âge se compte avec l’horloge du store, en service comme après un redémarrage. Un doublon de moins de 24 h reste ignoré sans message.
- Limite : si le numéro ne correspond plus à aucun reçu mais seulement à une ancienne commande, l’origine diffère et la demande est refusée avec « Rejeu refusé ». Le numéro seul ne distingue pas une nouvelle demande d’un rejeu : dans les deux cas, la demande reste sans réponse.
- Une erreur 409, 429 ou 5xx, ou une erreur réseau, déclenche un recul exponentiel (1 s à 60 s). `retry_after` de Telegram, ou l'en-tête `Retry-After`, est respecté à la seconde près, même au-delà de 60 s. Un plafond de sécurité de 1 h (`CHANNEL_LIMITS.maxRetryAfterMs`) borne seulement une valeur aberrante. Une autre erreur 4xx, comme 401 ou 404, ou un curseur invalide arrête la boucle.
- Les messages sortants sont découpés à 4096 caractères, d'abord après un saut de ligne, puis après une espace.

## Slack

- Au démarrage et à chaque remplacement des jetons, `createSlackIdentity` appelle `auth.test` avec le jeton `xoxb-`, avant d’ouvrir la socket. `user_id`, l’utilisateur du bot, est exigé : il reste le même quand le jeton du même bot change. `bot_id` seul ne suffit pas. Avec `is_enterprise_install` vrai, l’installation couvre toute l’organisation et `enterprise_id` est exigé. Sinon, c’est un espace de travail et `team_id` est exigé. Une erreur d’authentification, une réponse mal formée ou une de ces valeurs absente arrête le canal à l’état `error`, avec la valeur manquante dans `lastError`. Une erreur réseau, 429, 5xx, `ratelimited` ou une erreur Slack ambiguë est réessayée avec recul. Un arrêt pendant l’identification n’ouvre aucune socket.
- Un événement qui porte `authorizations` n’est admis que si une de ses autorisations nomme l’installation. Un espace de travail correspond par `team_id`, et un `enterprise_id` donné doit être le sien. Une organisation correspond par `enterprise_id`. Un `is_enterprise_install` contraire ou un autre `user_id` écarte l’autorisation. Une liste vide, ou qui ne contient que des champs vides ou étrangers, est refusée. Slack Connect reste admis : avec deux installations, celle du canal suffit. Un événement sans `authorizations` reste soumis aux autres contrôles.
- Si Slack précise [l’organisation qui reçoit l’événement](https://docs.slack.dev/apis/events-api/) dans `context_enterprise_id`, elle doit correspondre à l’installation. Pour une installation limitée à un espace, [l’espace de réception](https://docs.slack.dev/enterprise/developing-for-enterprise-orgs/) indiqué par `context_team_id` doit aussi correspondre. Une installation pour toute l’organisation accepte les différents espaces membres. Si Slack envoie explicitement `context_enterprise_id: null`, une autorisation doit alors nommer cette organisation. Un ancien événement qui omet ce champ reste soumis aux autres contrôles. Dans un salon partagé, l’espace d’origine de l’événement peut être différent.
- Chaque enveloppe reçue est d'abord placée dans la file, puis acquittée tout de suite avec `{ envelope_id }`, avant le traitement. Slack exige un acquittement en moins de 3 secondes. Un message acquitté puis perdu par le consommateur n'est pas redistribué.
- Une seule file série traite les messages pour tout l'appel `connect`. Elle survit aux reconnexions : un événement acquitté pendant qu'un autre est encore traité est livré après le `disconnect`.
- `updateId` vaut `event_id`, sinon `envelope_id`. Sans `receiptOwner: 'runtime'`, une redistribution du même événement n'est livrée qu'une fois par appel `connect`, dans la fenêtre des 10 000 derniers reçus. Au-delà, un très vieil événement redistribué peut revenir : le consommateur déduplique de façon durable. Le compte fait partie du reçu : un `envelope_id` repris par une autre installation n’écarte pas son message.
- Une demande `disconnect` ouvre aussitôt une nouvelle connexion. Une fermeture imprévue reconnecte après recul. Une erreur d'authentification arrête `connect`. Une erreur de `onMessage` ferme la socket, arrête la file et rejette `connect`.
- À l'annulation, la socket envoie une trame de fermeture. Si le pair ne répond pas en 1 s (`CHANNEL_LIMITS.socketCloseTimeoutMs`), la connexion TCP est coupée. La file a ensuite au plus 1 s pour se vider ; un gestionnaire bloqué n'empêche pas `connect` de se terminer. Les messages encore en attente sont abandonnés.
- Les messages sortants sont découpés à 3900 caractères et publiés par `chat.postMessage` avec le jeton `xoxb-`.

## Tests

`server/test/channel-telegram.test.ts` et `server/test/channel-slack.test.ts` utilisent de vrais serveurs HTTP locaux. Le test Slack contient un petit serveur WebSocket RFC 6455 fondé sur `node:http` et `node:crypto`. Aucun jeton réel n'est requis.

`server/test/channel-resume.test.ts` arrête et relance Telegram et Slack sur la même base. Il vérifie la reprise unique, l’arrêt volontaire, les droits retirés, une destination modifiée, un autre compte, les envois incertains ou en plusieurs morceaux, l’annulation et l’effacement des destinations.

`server/test/channel-runtime.test.ts` lance le runtime contre de faux serveurs Telegram et Slack locaux, avec le vrai store, le vrai worker et le vrai serveur HTTP. Il vérifie le démarrage et l'arrêt, la liste vide fermée, l'aller-retour d'un message, le blocage d'une clé `unknown`, l'absence de secret dans `/api/channels`, les contrôles d'origine, et la route `config` avec un redémarrage complet. Il vérifie aussi `getMe` et `auth.test`, le curseur propre à chaque compte, la rotation du jeton d’un même bot ou d’une même installation, le curseur et le reçu de plus de 24 h, le comptage et la libération par compte, la référence de carte périmée, le changement de jetons en cours et les erreurs tardives de l’ancien compte, les autorisations Slack par espace ou par organisation, et le refus d’un rejeu vers un autre salon, sur Telegram comme sur Slack, y compris depuis une ancienne base. `server/test/channel-rooms.test.ts` relie le runtime, le vrai moteur API et Codex à des doublures locales. Il vérifie, sur Telegram et sur Slack, que chaque salon reçoit ses propres échanges et aucune donnée personnelle ni aucun marqueur d’un autre salon, après redémarrage, relance et changement de moteur, que le PC ne peut pas écrire dans le fil d’un salon et qu’une demande d’une ancienne base reste isolée. Après la migration 33, il vérifie que la réponse écrite par l’ancienne version ne repart pas, même libérée et redélivrée. Il vérifie aussi le refus d’une redélivrance qui change la nature de la conversation, et le refus visible à la limite des fils, même pour un salon archivé. Il vérifie que la vue du PC et celle du téléphone marquent le fil d’un salon, même renommé, sans sa clé. `tests/salon-lecture-seule.spec.ts` ouvre un salon sur le PC avec Playwright : lecture seule, renommage, rechargement, brouillon du fil principal et « Parler à ». `server/mobile/tests/threads.test.ts` vérifie la séparation des salons sur le téléphone. Après un refus, la redélivrance d’origine repart une fois, après réouverture de la base comme sur une boucle ou une socket encore ouverte. `server/test/channel-designations.test.ts` relie le vrai moteur API à une doublure locale, sur Telegram et sur Slack, avec deux comptes et deux personnes synthétiques. Il vérifie qu’une conversation privée non désignée garde son fil sans rien de personnel, qu’une désignation ne vaut que pour sa personne sur son compte et jamais dans un groupe, qu’elle survit au redémarrage, que son retrait puis son retour gardent chaque fil, qu’une redélivrance est refusée dans les deux sens, qu’un retrait retient une réponse en file ou en cours, qu’une nouvelle désignation ne rend rien aux demandes admises avant le retrait, même après redémarrage, qu’un retrait entre deux morceaux d’une longue réponse arrête l’envoi, qu’une demande de la version 33 en file reste sans contexte personnel, la route `personal` (noms, préfixes, carte périmée, changement de compte) et un aller-retour complet par le runtime. `tests/governance-channels.spec.ts` vérifie aussi la section « Contexte personnel » de la carte, dont le champ vidé quand une autre carte relit un nouveau compte. `server/test/channel-ledger.test.ts` vérifie le passage `sending` → `unknown` au démarrage, la persistance du curseur, des reçus et des réglages, la migration v23 → v24 avec `server/test/fixtures/undo-v24.ts` et `PRAGMA foreign_key_check`, et la suppression d'un personnage visé. `server/test/child-env.test.ts` lance un vrai processus enfant et vérifie qu'il ne voit aucun jeton de canal. `tests/governance-channels.spec.ts` vérifie l'onglet de la Gouvernance avec Playwright, dont la relecture de la carte pendant l’identification et le refus d’une carte périmée. La doublure Telegram de `tests/fixtures/channels-server.mjs` écoute sur `127.0.0.1:4374` et y sert les commandes de test `/qa/*`.
