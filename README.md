# EzraBot

EzraBot est un assistant personnel sur votre PC. Discutez avec des personnages, organisez vos projets et retrouvez vos documents dans une interface web locale. Les réponses réelles utilisent votre session Codex.

![Démo EzraBot : accueil, brouillon, projets et personnages](docs/demo.gif)

Cette animation montre le vrai client React avec un espace temporaire synthétique. Elle présente la navigation et un brouillon, sans réponse IA ni connexion externe.

Client web React 19 et TypeScript, servi par le moteur PC fourni dans le dossier de spécifications. Les personnages utilisent les SVG originaux ; Three.js anime une texture issue des mêmes tracés, avec repli SVG sans WebGL. Les animations s’arrêtent en arrière-plan et suivent le mouvement réduit du système.

## Démarrer sur le PC

Node.js 24 ou supérieur et la commande officielle `codex` avec une session locale autorisée sont nécessaires pour les réponses réelles.

```bash
git clone https://github.com/charlescstpierr/EzraBot.git
cd EzraBot
npm ci
npm ci --prefix server
npm start
```

Au démarrage, le serveur écrit un lien de connexion dans le terminal, par exemple `http://127.0.0.1:4317/login#…`. Ouvrir ce lien : il connecte ce navigateur jusqu’à l’arrêt du serveur. Sans ce lien, le serveur ne donne aucune donnée, même à un autre compte du même ordinateur. Le lien change à chaque démarrage ; il n’apparaît ni dans la sortie standard ni dans le journal. Voir [docs/adr/0002-session-pc.md](docs/adr/0002-session-pc.md). Les bases de cette copie sont créées dans `server/data/` ; elles sont ignorées par Git. La session Codex est utilisée par le moteur existant, sans lecture ou copie de ses fichiers d’authentification. Aucune clé API n’est ajoutée au client.

Pour utiliser un autre port : `MINO_PORT=4328 npm start`. Ne pas exposer ce port directement sur Internet.

Sous Linux, le serveur réserve son dossier de données au compte qui le lance. Au démarrage, il applique le mode `0700` à ce dossier et `0600` aux bases SQLite et à leurs journaux. Pour changer d’emplacement, indiquer un dossier dédié dans `MINO_DATA_DIR`. Lancer le serveur sans privilèges dans un emplacement privé. Le serveur refuse notamment un chemin vide, la racine, le dossier personnel et les liens vers une autre base. Pour démarrer depuis le dossier de données, fournir son chemin absolu comme le fait l’application de bureau.

## Compilation et validation locales

```bash
npm ci --prefix desktop
npm run typecheck
npm run lint
npm run build
npm test
npx playwright install chromium
npm run test:ui
```

Le test `server/test/public-contracts.test.ts` fige les contrats publics partagés par le serveur, le PC et le téléphone. Il compare le code à `server/test/public-contracts.snapshot.json`. L’instantané contient :

- les schémas Zod en JSON Schema, les types et les constantes des contrats copiés vers le mobile et des fichiers de `server/src` importés par le PC (`approval-policy.ts` et les `*-protocol.ts` du PC). La liste du mobile vient du tableau `files` de `server/mobile/scripts/sync-contract.mjs`, lu avec l’analyseur TypeScript. Le test échoue si ce tableau est vide ou nomme un fichier absent ;
- les exports de `src/protocol-lite.ts` ;
- la réponse réelle de chaque route HTTP du PC, du téléphone et de la réception d’événements :
  - **Serveurs et dossier temporaire.** Le test démarre ces serveurs sur 127.0.0.1, sans réseau, dans un dossier temporaire. Le chemin de ce dossier est résolu, liens symboliques compris. Les missions ont leur propre dossier Mino dans ce dossier. Le test passe donc aussi quand `TMPDIR` passe par un lien ou se trouve sous `server/`.
  - **Fixture.** Le test crée d’abord, par les API du magasin et des modules, un enregistrement de chaque sorte lue par une route : version HTML, publication, réponse avec un visuel et un bloc HTML, deux fichiers joints, photo de profil, brouillon de compétence, projet, mission, second projet archivé et session de navigateur. Les routes utilisent les identifiants de ces enregistrements.
  - **Lignes particulières.** `:id80` sonde la longueur maximale d’un motif de route (80 caractères). `:absent-session` sonde une session de navigateur absente. `/api/browser-sessions/:session/stream?controllerId=!` sonde un identifiant de contrôleur invalide. `/api/tools/audit?limit=`, `?limit=0` et `?limit=501` sondent une limite refusée (`invalid_command`) ; `?limit=500` sonde la limite maximale acceptée. `/m/profile/photo?v=obsolete` sonde une empreinte de photo périmée (`not_found`). `/api/browser-sessionsx` sonde un chemin qui commence comme une route sans en être une (`404`). Le brouillon de compétence et la session ont la longueur maximale de leur motif. Les canaux Telegram et Slack sont sondés tous les deux.
  - **PC sans navigateur ni téléphone.** Les routes `/api/browser-sessions…` et `/api/devices…` sont aussi sondées sur un second PC sans « Navigateur des Bots » (sans `MINO_BROWSER_IMAGE`) et sans connexion téléphone. Là, `http.ts` répond avec ses propres gardes. Leurs clés finissent par « (sans navigateur) » ou « (sans téléphone) ». Ainsi, l’ordre entre le `503` sans téléphone et la garde CSRF est figé, POST compris.
  - **PC sans Safari.** `GET /api/devices (sans Safari)` est lue sur un troisième PC avec connexion téléphone mais sans connexion Safari, comme `main.ts` le démarre sans `MINO_BROWSER_CLIENT_DIR`. La page des appareils lit cette liste avec son schéma, puis désactive son bouton Safari : `browserWindowExpiresAt` doit rester présent, à `null`.
  - **Méthodes.** Le test envoie GET, POST, PUT, PATCH et DELETE à chaque route de la table de `server/test/public-routes.ts`, depuis chaque type d’appelant.
  - **Appelants du PC.** Page ; page servie par `localhost` (hôte et origine) ; page avec un autre `Host` ; jeton de la page envoyé depuis un autre site ; jeton de la page envoyé sans `Origin` ; page qui envoie du texte au lieu de JSON ; cadre de la page ; cadre d’un autre site (`sec-fetch-dest: iframe` et `sec-fetch-site: cross-site`) ; autre site ; sans jeton ; adresse tapée dans le navigateur (`sec-fetch-site: none`) ; anonyme.
  - **Appelants du téléphone.** Appareil associé ; appareil avec un autre `Host` ; appareil sans espace ; appareil depuis une autre origine ; appareil depuis l’origine publique du serveur du téléphone ; appareil depuis l’origine web autorisée ; appareil en attente de confirmation ; Safari depuis son adresse, par `network.ts` (avec `X-Mino-Space`) et par `browser.ts` (`safari-accès`, sans lui), sans `Origin` sur un GET comme un navigateur ; Safari qui envoie aussi `Origin` sur un GET, avec l’adresse publique, comme WebKit peut le faire, par ses deux clients (`safari-origine` et `safari-accès-origine`) ; Safari sans `Origin` ; Safari depuis une autre origine ; Safari depuis un autre site (`sec-fetch-site: cross-site`) ; Safari qui envoie aussi le jeton de l’application (cookie et `Authorization` à la fois) ; anonyme.
  - **Ce qui est gardé.** Le statut, le `code` de refus, le message d’un 404 et d’un 403 sans `code`, le bureau remplaçant qui a répondu et l’origine autorisée par l’en-tête CORS `access-control-allow-origin`. Ainsi, « Origine refusée » et « Session expirée » restent distincts. Le texte du `503` d’un PC sans navigateur n’est pas gardé par l’instantané : le panneau le reconnaît par une expression (`src/browser-session/index.tsx:70`), que `browser-session-mount.test.ts` vérifie. De même, le lanceur du PC reconnaît des données déjà ouvertes et un port déjà pris par le texte d'erreur du serveur (`desktop/src/backend.ts:373-374`) : `startup-locked.test.ts` lance le serveur dans ces deux cas et lit ce texte sur sa sortie d'erreur.
  - **Ordre.** Chaque appelant a sa ligne, sous son nom, et les noms sont triés : changer l’ordre de la liste des appelants ne change pas l’instantané, et un changement pour un seul appelant change une seule ligne. Un appelant nommé envoie les commandes et les vues : « page » sur le PC, « appareil » sur le téléphone ;
- pour chaque répartiteur de commandes, quelques commandes valides refusées pour une raison connue (objet absent, `pc_only`, `command_refused`, `observe_only`, `stale_lease`, bail vide (`bad_input`), `exists`, `choice_unavailable`, format refusé : une commande valide envoyée en `text/plain` sur `/api/browser-sessions/:session/input`, `/m/commands` et `/m/agents/commands`, code de confirmation à 5 chiffres sur `/api/devices/approve`). Sur `/m/commands`, chaque type de commande réservé à l’ordinateur a sa commande : routines, abonnements, bilans, profil, préférences, purge, choix du Bot, action depuis une version et déclaration de mémoire. Sur `/m/agents/commands`, chaque type de `PC_ONLY` (`project.add`, `project.update`, `project.archive`) a sa commande, et un `project.add` invalide (sans `path`) montre que le schéma refuse la commande (`422 invalid_command`) avant `403 pc_only`. Les pauses permises au téléphone sont sondées : `routine.resume`, `subscription.pause` et `checkin.pause`. Les bilans de la fixture sont inactifs : `checkin.pause` répond `409 invalid_transition` et ne change rien. Chaque réponse garde aussi le type de ses champs de premier niveau, et la valeur de `ok` : le PC et le téléphone lisent `view` après un refus aussi. Ils la lisent comme une vue entière : un `view` comparé aux clés de la vue lue par le client (`/api/view`, `/api/agents/view`, `/m/view` ou `/m/agents/view`) nomme les clés qui lui manquent (« sans »), celles qu’il ajoute (« avec ») et chaque champ d’un autre type (« queue en null au lieu de array ») ;
- les vues et les lectures qu’un client lit (`views`, `server/test/public-routes-replies.ts`) : la forme de leur JSON (chaque chemin et ses types), le nombre d’éléments de chaque tableau de premier niveau et le nom de chaque projet. Le projet archivé figure dans `/api/agents/view`, pas dans `/m/agents/view`.
  - **Schéma du client.** Une réponse réussie que son client lit avec un schéma Zod est lue par ce même schéma, avec la partie que le client lit (toute la réponse, la réponse sans `ok`, ou `result`). La table est dans `server/test/fixtures/client-reads.ts`. La sonde l’utilise, et aussi les aides HTTP des tests ciblés : `fixtures/tools-app.ts`, `fixtures/memory-app.ts`, `provider-config.test.ts`, `integrations-config.test.ts`, `devices.test.ts` et `browser-device.test.ts`. Chaque réponse réussie de ces routes y est lue comme le client la lit : un champ en trop dans un objet strict, un champ retiré ou d’un autre type fait échouer le test. `/api/devices` et `POST /api/devices/browser-window` sont lus avec une copie des schémas de `server/web/device-admin.ts`, une page qui ne peut pas être importée.
  - **Sans schéma importable.** Les autres réponses lues par un client gardent leur forme : `/api/view`, `/api/agents/*`, `/m/agents/*`, `/api/skills*`, `/api/browser-sessions*`, `/api/attachments`, `/api/profile/photo`, `/api/tools/rules*` et `/api/tools/audit`. La fixture a une ligne du journal d’audit : la forme d’une entrée est figée, et `approval-policy.test.ts` vérifie chaque champ de `AuditEntry` et une date `createdAt` lisible. Un champ lu sans schéma est figé là où il a une valeur : dans la forme de l’instantané, ou par un test ciblé qui compare la réponse HTTP à sa source typée, champ par champ :
    - `/api/view` et `/m/view` : `server/test/http-view.test.ts` sur une vue remplie, comparée champ par champ à la vue du magasin, puis à sa projection pour le téléphone (le détail des sous-arbres remplis est dans les limites ci-dessous) ; `events` avec `unavailable.lastAt` dans `events.test.ts` (10 000 reçus gardés) ; `tools` dans `fixtures/tools-app.ts` (`toolsAsDesk` : compte, lien, droit, propositions, source, demande de connexion) ; `memory` dans `fixtures/memory-app.ts` (`memoryAsStore` : espace de mémoire et rappel) ;
    - `/api/agents/view`, `/m/agents/view` et le détail d’une mission (PC et téléphone) : `server/test/missions.test.ts`, mission en relecture avec une tentative finie, et mission coordonnée avec `lead`, `waiting` et `tree` (comparé à une valeur fixe) ;
    - `/api/skills` et `/api/skills/:skill` après approbation : la sonde (« compétence approuvée ») et `skills-http.test.ts`, après approbation puis après révocation (chaque champ de `SkillApproval`) ;
    - `/api/browser-sessions` avec une étape en attente, et la session des réponses de `resume`, de `release` (avec l’étape en attente), de `suspend` (course suivie dans #230) et d’`approval` : `browser-session-http.test.ts` (chaque champ de `BrowserSessionApproval` et de `BrowserSessionView`) ;
    - `POST /api/tools/rules/what-if` : `approval-policy.test.ts` (chaque champ de `WhatIf`) ; règles (`RULE_FIELDS`) et audit (`AUDIT_FIELDS`) au même endroit.
  - **PC.** `/api/view`, `/api/agents/view`, `/api/devices`, `POST /api/devices/pairings`, `/api/agents/missions/:mission`, `/api/memory/provenance`, `/api/diagnostics`, `/api/channels`, `/api/skills`, `/api/skills/:skill`, `/api/browser-sessions`, `/api/tools/rules`, `/api/tools/audit`, `/api/desktop/settings`, `/api/providers/config` et `/api/integrations/config` (`ok` et le nom de la doublure). La page `/devices` est lue une fois : sa balise `meta[name=mino-csrf]` doit porter le jeton de la page. La page est lue par `parse5`, l’analyseur HTML de jsdom, comme le navigateur la lit (commentaires, scripts, guillemets, codes de caractères comme `&#45;`). Comme `querySelector`, la recherche ignore le contenu d’un `<template>`.
  - **Téléphone.** `/m/view`, `/m/agents/view`, `/m/agents/missions/:mission`, `/m/pair/status` et `/m/browser/session` de Safari.
  - **Appareils du PC.** Le serveur du PC a sa propre base d’appareils. Avant `/api/devices`, la sonde y associe un téléphone en attente, pour que la forme d’un appareil de la liste soit figée. Le nombre d’appareils ne dépend donc pas de l’ordre des serveurs sondés. La sonde lit aussi `/api/devices` au départ, sans appareil ni fenêtre Safari (`browserWindowExpiresAt: null`), et sur le PC sans navigateur, qui n’a pas de connexion téléphone : `503` avec un `message` que la page affiche (la clé est figée, pas le texte) ;
- sous la clé `replies`, sur une fixture à part, la réponse réussie de chaque écriture qu’un client lit, avec la même forme : `/api/agents/catalog` et `/m/agents/catalog` (doublure du moteur des missions avec un modèle), `mission.create` sur `/api/agents/commands` et `/m/agents/commands`, `preferences.update` sur `/api/commands`, `message.send` sur `/m/commands`, `/api/attachments`, `/api/profile/photo`, `/api/devices/browser-window`, l’approbation puis le retrait d’un téléphone (`/api/devices/approve` et `/api/devices/revoke`), les compétences (brouillon, capture d’un fil, approbation, relecture de la liste et de la compétence approuvée, retrait ; la lecture qui donne l’empreinte à approuver est déjà figée par les vues et n’est pas gardée deux fois), les canaux (`config`, `stop`, `release-unknown`), une session de navigateur de l’ouverture à la fermeture (prise de main, saisie, retour, veille, réveil), `/m/pair/claim`, puis `/m/browser/session` sans cookie, `/m/browser/claim` et `/m/browser/logout`. `server/web/device-admin.ts` et `server/mobile/src/browser.ts` vérifient le statut d’`approve`, de `revoke` et de `logout` et lisent leur JSON avec `res.json()`, sans en lire un champ : leur statut et leur `content-type` sont figés, pas leurs champs. Un `view` de premier niveau garde seulement ses clés et le type de chacune : la vue elle-même est figée par les vues. Un `kind` ou un `ok` de premier niveau, dans les vues comme dans `replies`, garde sa valeur : un client la compare avant de lire la réponse. La doublure du moteur des missions a le type `CatalogModel` du vrai moteur, `speeds` compris : un champ que la route laisserait passer se verrait. `lease.acquiredAt` de la prise de main n’est lu par aucun client : il reste hors de la forme ;
- sous la clé `raw`, des envois bruts au serveur du téléphone (`server/test/public-routes-raw.ts`) :
  - **`/m/commands`.** Une commande valide de 262 144 octets (la limite `LIMITS.requestBodyBytes`), un corps de 262 145 octets (`body_too_large`) et le corps `{` (`invalid_json`).
  - **`/m/agents/commands`.** Une commande valide de 65 536 octets (la limite `BODY_LIMIT` de `agent-http.ts`) et un corps de 65 537 octets (`invalid_command`).
  - **Deux `Host`.** `GET /m/view` avec deux lignes `Host`, écrit directement sur la connexion (`host_refused`).
  - **Identifiants en double.** `GET /m/view` avec deux lignes `Authorization` (appareil associé), puis avec deux cookies Safari dans une ligne `Cookie` (Safari). Chaque envoi porte le même identifiant valide (`ambiguous_credentials`).
  - **Délai.** Chaque envoi sans réponse après 5 secondes échoue avec un message clair ;
- la réponse CORS du téléphone pour une origine web autorisée, avec son en-tête `vary: Origin`.

Un second test, dans `server/test/route-coverage.ts`, lit `server/src` avec l’analyseur TypeScript :

- **Chemins trouvés.** Il trouve les chemins qui commencent par `/api`, `/m` ou `/events` :
  - chaînes ;
  - gabarits : chaque substitution compte comme une partie variable ;
  - chaînes jointes par `+` qui commencent par un littéral ;
  - expressions régulières : chaque alternative de leurs groupes, avec ou sans capture. Une ancre `^` ou `$` ne compte pas ;
  - chaînes ou gabarits qui commencent par `^`, lus comme le corps d’une expression régulière (`new RegExp(…)`).
- **Garde.** Au premier niveau d’une expression régulière, un début qui ne peut plus donner `/api/`, `/m/` ou `/events/` est écarté dès sa lecture. Une expression sans lien avec les routes ne fait donc pas échouer le test, même avec onze groupes optionnels. Une expression de route qui donne plus de 1 024 chemins fait échouer le test.
- **Couverture.** Chaque chemin doit être un préfixe, segment par segment, d’une route de la table. Un segment fixe doit correspondre au même segment fixe : `/api/skills/tout-supprimer` n’est pas couvert par `/api/skills/:skill`. Sinon, il faut l’expliquer dans `NOT_ROUTES`.

Limites connues :

- le second test ne voit pas un chemin construit à partir d’une constante ou d’une variable (`${BROWSER_SESSIONS_PATH}/x`), ni une sous-route comparée par un module délégué après la coupe de son préfixe (`agent-http.ts`, `browser-session-http.ts`, `tool-desk.ts`, actions des compétences dans `http.ts`). Une sous-route ajoutée là n’est pas signalée. Une sous-route retirée ou renommée change la réponse sondée ;
- un nouveau chemin égal à un préfixe déjà sondé (par exemple `/api/tools`) passe le second test ;
- les bureaux des fournisseurs IA, des intégrations et de xAI sont remplacés par des doublures qui se nomment dans leur réponse, et l’application de bureau est absente de la sonde : le test fige la méthode de bureau atteinte, pas les refus propres à ces bureaux ;
- le moteur du fil est indisponible : `/api/catalog` et `/m/catalog` ne donnent pas un catalogue réel, et aucune réponse n’est produite pendant la sonde. Aucun client ne lit ces deux routes. Les catalogues des missions viennent d’une doublure, seulement dans `replies` ;
- les réponses réussies des bureaux remplacés (fournisseurs IA, intégrations, xAI) viennent du bureau sans changement : l’instantané fige seulement le `ok` que `http.ts` ajoute aux lectures. `provider-config.test.ts` et `integrations-config.test.ts` lisent chaque réponse réussie des vrais bureaux avec le schéma de la page. Les succès de `/api/providers/oauth/xai/start` et `cancel` demandent xAI : aucun test ne les obtient ;
- `POST /api/desktop/settings` réussi demande l’application de bureau : `server/test/integrations-config.test.ts` l’appelle avec un pont de bureau simulé et lit sa réponse avec `DesktopSettingsReplySchema`, `ok: true` compris. Le même test vérifie la réponse `{ ok: true }` de `POST /api/desktop/logs/open`, lue par `openDesktopLogs` (`src/governance/integrations-api.ts`) ;
- le refus `409 duplicate` de `/api/agents/commands` (identifiant de demande réutilisé pour une autre commande) n’est pas sondé : `server/test/missions.test.ts` vérifie son `ok`, son `code`, son `message` et que son `view` a les clés de `/api/agents/view`, avec les mêmes types ;
- les réponses réussies de `/api/tools/*` qui appellent Composio (`catalog`, `available`, `link`, `links/:id/check`, `connections/:id/link`, `provider-key`, `provider-key/remove`) et de `/api/tools/commands` demandent un fournisseur : les aides de `server/test/fixtures/tools-app.ts` lisent chaque réponse réussie avec `ToolsReplySchema` (sans `ok`) et `ToolResultSchema`, `provider-key` compris ; `server/test/tools-flow.test.ts` vérifie aussi que `view` a les clés de `/api/view`, avec les mêmes types ;
- `/api/tools/rules` en écriture, `rules/revoke` et `rules/what-if` demandent un compte relié : `server/test/approval-policy.test.ts` vérifie leur `ok: true`, leur `kind`, chaque champ de `rule` et de `whatIf`, son `mode` et une raison `reason` non vide ;
- les commandes de mémoire acceptées demandent Honcho : `server/test/fixtures/memory-app.ts` vérifie `ok`, `result` avec `MemoryResultSchema` et que `view` a les clés de `/api/view`, avec les mêmes types, pour chacune ;
- `POST /api/browser-sessions/:session/approval` réussi demande une approbation ouverte par un Bot : `server/test/browser-session-http.test.ts` en ouvre une, la relit dans `/api/browser-sessions` et vérifie `ok: true` et chaque champ de la session de la réponse ;
- les sous-arbres que les clients lisent sans schéma sont remplis puis comparés champ par champ par HTTP. Dans `server/test/http-view.test.ts`, le test de la vue remplie remplit `/api/view` sans moteur réel, sans compte Composio et sans fichier réel : des moteurs scriptés par le test répondent, et un PDF synthétique sert de fichier. Il remplit les tâches (appels, consignes, transferts entre étapes, texte reçu, propositions), les mentions, pièces jointes, fichiers et transferts des messages, l’erreur, l’usage, l’étape et l’avancement d’une tentative, les versions restaurées, les propositions de publication et le carnet, la photo du profil, le projet Honcho d’un bot (`bots[].memoryScope`, enregistré sans appel à Honcho), `purged` et `retiredBotIds` (suppression d’un bot), les abonnements avec leurs reçus et `events.ignored`, `checkin.last`, `checkin.recent`, `checkin.held`, `checkin.quietUntil`, le `missionId` d’un fait de bilan (une `MissionOrigin` synthétique passée à `openStore`), la dernière décision d’une routine et sa fin, et `heldOn` d’une routine retenue par un appel parti sans fin enregistrée (`call:`). Le même test compare `/m/view` rempli à sa projection pour le téléphone (`MobileSnapshotSchema`). `server/test/events.test.ts` compare `events` de `/api/view` à la vue du magasin quand 10 000 reçus gardés refusent un envoi (`unavailable.lastAt`). `server/test/missions.test.ts` remplit `tree`, `waiting` et `lead` d’une mission coordonnée et les lit dans `/api/agents/view`, `/m/agents/view` et le détail de la mission. `server/test/browser-session-http.test.ts` lit `approval` en attente dans les réponses de `POST /api/browser-sessions/:session/resume` et de `POST /api/browser-sessions/:session/release` sans bail. Il lit aussi `approval` dans la réponse de `POST /api/browser-sessions/:session/suspend` : `busy` (`server/src/browser-session.ts:207`) est vérifié aux lignes `:403` et `:408`, seulement avant `await driver.pause()` (`:410`) ; pendant cette attente, le Bot peut ouvrir une demande, et la réponse de `suspend` renvoie la session mise en veille avec cette demande. Cette course est un défaut produit suivi dans #230 ; le test vérifie que la réponse dit l’état réel de la session. D’autres tests lisent aussi des sous-arbres remplis par HTTP : `background.test.ts` et `memory-flow.test.ts` des tâches, `events.test.ts` trois abonnements. Reste vide, pour ces raisons :
  - `approval` dans les autres réponses d’écriture du navigateur, route par route : une création ouvre une session sans demande (`approval: null`, `server/src/browser-session.ts:386`) ; `DELETE` et `input` répondent `{ ok: true }` sans session (`server/src/browser-session-http.ts:130` et `:160`) ; une prise de main règle la demande en attente (`server/src/browser-session.ts:496`), puis le Bot ne peut plus en ouvrir tant qu’une personne demande ou tient la main (`agentBlocked`, `server/src/browser-session.ts:212` et `:239`) ; la réponse d’approbation règle la demande avant de répondre (`server/src/browser-session.ts:277`) ;
- les flux d’événements (`/api/stream`, `/api/browser-sessions/:session/stream`) ne sont pas du JSON : leurs événements suivent les contrats de `live-protocol.ts` et `browser-session-protocol.ts`, figés comme types ;
- les réponses que les clients ne lisent pas ne sont pas sondées en succès : `DELETE /api/attachments/:upload` et `/api/events/commands` ;
- seule `memory.declare` sonde le refus des commandes de mémoire sur `/m/commands`. La liste refusée vient de `MEMORY_COMMAND_TYPES`, tirée du schéma des commandes de mémoire : elle ne peut pas perdre un type seule ;
- `DEVICE_LIST_SCHEMA`, `BROWSER_WINDOW_SCHEMA`, `PC_ADDRESS`, `PAIR_GRANT_READ` et `BROWSER_STATUS_READ` de `server/test/fixtures/client-reads.ts` sont des copies : `server/web/device-admin.ts` est un script de page, et les tests du serveur ne peuvent pas importer `server/mobile/src`. `COPIED_SOURCES` garde l’empreinte SHA-256 du texte de chaque source. Si une source change, `public-contracts.test.ts` échoue : recopiez la définition, puis mettez à jour son empreinte ;
- une route qu’un client se met à lire avec un nouveau schéma n’est pas signalée : il faut l’ajouter à la table de `server/test/fixtures/client-reads.ts` ;
- les groupes optionnels imbriqués dans un groupe ne sont pas écartés par la garde : une telle expression, même sans lien avec les routes, peut encore dépasser 1 024 chemins ;
- la sonde envoie `{}` aux routes d’association et s’arrête avant leurs contrôles métier. Ces refus sont figés, statut et `code`, par des tests ciblés, pas par l’instantané :
  - `server/test/devices.test.ts` : `pairing_expired` (mauvais secret, et approbation quand le code expire entre les deux contrôles de `approve`), `pairing_claimed`, `device_conflict`, `pairing_stale`, `pairing_pending`, `device_limit` sur `/api/devices/pairings` et sur `/m/pair/claim`, `rate_limit` au 31e envoi sur `/m/pair/claim`, `device_unauthorized` après révocation, `choice_unavailable` de `/m/commands`, `500 internal` ;
  - `server/test/browser-device.test.ts` : `invalid_pairing` d’un nom vide ou de 51 caractères, avec le message que Safari affiche (`devices.claim` refait ce contrôle avec un autre message), `browser_window_closed`, `pairing_stale`, `browser_unavailable`, `device_limit` et `rate_limit` (31e envoi depuis une même adresse) sur `/m/browser/claim` ;
- un même code produit à plusieurs endroits est figé à chaque endroit, sauf ceux-ci, qu’aucune entrée ne peut atteindre sans changer le code produit :
  - le statut par défaut de `forbidden` dans la table de `browser-session-http.ts` n’est jamais lu : ce refus reprend le statut de la garde locale ;
- le premier contrôle de `reading()` dans `tool-desk.ts` est atteint après la fermeture du bureau : `tools-flow.test.ts` appelle le bureau fermé et fige `503 provider_unavailable` sans appel au fournisseur. En exploitation, `main.ts` ferme le serveur HTTP avant le bureau ;
- les codes choisis au fond des modules métier (magasin, missions, mémoire, registre du navigateur, registre des outils) sont figés comme ensemble par les types de contrat de l’instantané, et leur statut HTTP par les tables de correspondance. Le choix du code à chaque endroit de ces modules relève de leurs propres tests ;
- si un processus de test est tué, son dossier `mino-public-routes-*` peut rester dans `TMPDIR`. Sous `npm test`, ce dossier est dans le dossier `mino-test-run-*` que la fin de la série supprime. Après `node --test` lancé seul ou `contracts:update`, il faut le supprimer à la main ;
- `GET /api/view` répond 200 à tous les appelants du PC sauf « hôte-étranger » (421), « autre-site », « jeton-sans-origine » et « anonyme » compris. Le test fige cette réponse telle qu’elle est observée. C’est un constat pour le propriétaire, pas un changement ;
- `GET /api/devices` répond 200 à tous les appelants du PC sauf « hôte-étranger » (421), « anonyme » et « autre-site » compris, et sa réponse contient le `confirmCode` de chaque appareil. Le test fige cette réponse telle qu’elle est observée. C’est un constat pour le propriétaire, pas un changement ;
- les modules `visual-kit.ts` et `html-artifact.ts`, aussi importés par le PC, ne sont pas figés. Les pages et les fichiers statiques (`/`, `/advanced`, `/devices`, `/chunks/…`) ne sont pas sondés, sauf la balise CSRF de `/devices`.

Après un changement de contrat voulu, régénérer l’instantané avec `npm run contracts:update --prefix server`, puis relire son diff dans la PR et justifier chaque ligne. L’ordre des contrôles fait partie du contrat : si une route vérifie l’authentification avant la méthode, une autre réponse sort pour le même appel, et ce changement demande aussi une régénération et une justification. L’ordre des valeurs d’une énumération compte aussi.

La compilation produit `server/dist/` et inclut le bundle React et son CSS. `npm start --prefix server` reconstruit également React ; installer les dépendances racine et serveur avant d’utiliser cette commande.

Les tests navigateur démarrent un service temporaire sur 127.0.0.1:4399 avec de nouvelles bases SQLite et un moteur volontairement indisponible. Aucun appel fournisseur n’est effectué. Les tests serveur emploient leurs moteurs contrôlés. Le workflow GitHub Actions compile et exécute les tests serveur sur chaque push et pull request. Les essais navigateur et les copies de protocoles mobiles sont aussi vérifiés dans GitHub Actions. Les captures et vidéos restent dans ses artefacts.

### Lisibilité

`npm run lint` vérifie `src/`, `server/src/` et `desktop/src/` avec ESLint (`eslint.config.mjs`). Ces fichiers restent hors de ce contrôle, volontairement : `tests/`, `server/test/`, `desktop/test/`, `server/mobile/`, `server/web/`, `server/tools/`, `desktop/scripts/`, `evals/`, `scripts/`, `.agents/` et les fichiers de configuration à la racine (`eslint.config.mjs`, `playwright.config.ts`). Installer d’abord les dépendances racine, `server/` et `desktop/` : sans elles, les règles avec types signalent de fausses erreurs. Les violations déjà présentes sont figées dans `eslint-suppressions.json`. Ce fichier peut seulement diminuer :

- une nouvelle violation fait échouer la commande (code 1) ;
- une entrée ajoutée ou un nombre augmenté dans ce fichier, par rapport à `git merge-base HEAD refs/remotes/origin/main`, fait échouer la commande (code 1). `scripts/check-suppressions.mjs` fait ce contrôle. Il donne le fichier, la règle et l’ancien et le nouveau nombre ;
- une violation corrigée dont la suppression reste dans le fichier fait échouer la commande (code 2). Lancer alors `npm run lint:prune`, puis commiter le fichier réduit ;
- une entrée dont le fichier n’existe plus, se trouve hors des trois dossiers, n’a pas un chemin normalisé (par exemple `src/../a.ts`), est un lien symbolique, passe par un lien symbolique ou n’a pas une extension vérifiée par ESLint fait échouer la commande (code 2). `npm run lint:prune` retire seulement les entrées inutiles des fichiers qu’ESLint lit, et celles des fichiers qui n’existent plus. Retirer ou renommer les autres entrées à la main ;
- un lien symbolique ou un sous-module suivi par git dans `src/`, `server/src/` ou `desktop/src/`, à la place d’un de ces dossiers ou au-dessus (par exemple `server` pour `server/src/`), fait échouer la commande (code 2). ESLint ne suit pas un dossier lié, et le CI ne récupère pas le contenu d’un sous-module : les fichiers derrière eux échapperaient au contrôle. Un lien vers un fichier est refusé aussi, pour que chaque fichier garde un seul chemin ;
- un fichier suivi par git dont le chemin, dans ces trois dossiers, contient un dossier `node_modules` fait échouer la commande (code 2). ESLint ignore toujours `node_modules` ;
- une entrée sous `node_modules`, ou dont le chemin passe par un fichier (par exemple `src/a.ts/b.ts`), fait échouer la commande (code 2) ;
- un fichier `eslint-suppressions.json` absent, invalide, qui est un lien symbolique ou qui n’est pas un fichier ordinaire, un nombre qui n’est pas un entier positif, une entrée sans règle ou un caractère nul dans un chemin ou une règle fait échouer la commande (code 2) ;
- un échec de git quand il liste les fichiers suivis ou compare la base à la copie de travail fait échouer la commande (code 2) ;
- une base qui n’est pas un commit, ou dont l’arbre ou le fichier de suppressions est illisible (objet git manquant compris), fait échouer la commande (code 2). Si la base existe sans ce fichier, le contrôle accepte son introduction (code 0).

`npm run lint` et `npm run lint:prune` imposent `--config eslint.config.mjs` : un autre fichier `eslint.config.*` placé dans un sous-dossier ne change pas les règles. Pour les règles typées, ESLint lit `src/` avec `tsconfig.json`, `server/src/` avec `server/tsconfig.json` et `desktop/src/` avec `desktop/tsconfig.json`, comme `npm run typecheck` pour `src/` et `server/src/`, et `npm run typecheck --prefix desktop` pour `desktop/src/`. Un autre `tsconfig.json` placé dans un sous-dossier, ou un import depuis un autre de ces dossiers, ne change pas ce choix. `npm run test:suppressions` vérifie le contrôle dans des dépôts git temporaires, et ces cas du typage.

Après un `git mv`, renommer la clé du fichier dans `eslint-suppressions.json` : le contrôle accepte les entrées de l’ancien chemin, sans hausse. Il prend ces entrées même si le nouveau chemin existait dans la base (`git rm b.ts && git mv a.ts b.ts`). Le contrôle demande à git de chercher les renommages sans limite de nombre (`-l0`). Il compare la base à l’état final, et non commit par commit. Il ne voit que les fichiers suivis par git : après un déplacement fait dans un éditeur ou avec `mv`, lancer `git add` sur le nouveau chemin avant le contrôle local.

Faux rouges connus. Dans ces cas, les violations déplacées comptent comme nouvelles (code 1) :

- un fichier est découpé, ou un `git mv` change plus de 50 % du fichier : git peut ne pas voir de renommage ;
- un fichier est déplacé et un autre fichier prend son ancien chemin, par exemple `a.ts` passe à `a/index.ts` et `a.ts` reste avec une réexportation : git peut voir l’ancien chemin modifié et le nouveau copié. Le contrôle ignore les copies ;
- un fichier en remplace un autre (`git rm b.ts && git mv a.ts b.ts`) : git peut voir `b.ts` modifié, sans renommage, par exemple quand les deux fichiers sont petits (moins de 400 octets environ) ou que leurs contenus se ressemblent. `b.ts` garde alors ses propres nombres de la base : le contrôle passe si les nouveaux nombres ne les dépassent pas, et échoue sinon.

Dans ces cas, corriger les violations, ou fusionner d’abord le déplacement seul dans une PR, puis la modification dans une autre.

Quand git reconnaît un renommage, le nouveau fichier reprend les nombres de l’ancien. Git compare les deux versions entières : garder tout l’ancien contenu ne suffit pas si le fichier grossit beaucoup. Le total ne monte jamais : un fichier renommé ne donne ses nombres qu’à un seul fichier. ESLint refuse aussi toute suppression qui ne sert plus.

Les commentaires `eslint-disable` et toute autre configuration dans le code sont ignorés et signalés (`noInlineConfig`). La commande échoue quand `import-x/no-cycle` trouve un nouveau cycle d’imports statiques entre plusieurs modules (`import`, `import type`, `export … from`). Cette règle dépend de la résolution des chemins par ESLint : un chemin qu’elle ne résout pas, par exemple un nom de fichier qui contient `?`, cache le cycle. Les autres formes ne sont pas garanties, par exemple un `import()` dynamique, un type écrit `import('./b').B`, un module chargé par `createRequire` ou un module qui s’importe lui-même. Les cycles de types déjà présents restent figés dans les suppressions.

Limites connues :

- une fonction ou un fichier déjà au-dessus d’un seuil peut encore grossir sans faire échouer la commande, car le nombre de violations ne change pas. Un contrôle séparé est suivi dans le ticket #210 ;
- ESLint compte les violations par fichier et par règle. Dans un même fichier, corriger une violation et en ajouter une autre de la même règle garde le même nombre : la commande passe. Le total ne monte pas.

Le CI lance ESLint sans `--cache`, car le cache ne revérifie pas les fichiers qui importent un fichier modifié. Il récupère tout l’historique pour lire la base.

## Routines

Une routine envoie un texte fixe à un personnage, à une heure de votre fuseau, sur les jours choisis, jusqu’à une date de fin et un plafond. Elle reste inactive jusqu’à son activation et demande un PC allumé. Voir [docs/routines.md](docs/routines.md).

## Événements de service

Un abonnement relie un déclencheur Composio à un personnage. Un événement signé crée au plus une demande, sans droit, outil ni approbation. La réception est éteinte sans `MINO_EVENTS_TRANSPORT`, `MINO_EVENTS_PORT` et `COMPOSIO_WEBHOOK_SECRET`. Voir [docs/evenements.md](docs/evenements.md).

## Services connectés (Composio)

Un personnage peut proposer une action sur un service relié. Vous confirmez chaque action exacte sur le PC, puis le serveur l’envoie une seule fois. Quand un service manque, le personnage peut proposer une carte de connexion dans le fil ; relier un compte ne lui donne aucun droit. La clé se donne au serveur avec `COMPOSIO_API_KEY`. Sans clé, cette fonction est désactivée et le reste ne change pas. Voir [docs/composio.md](docs/composio.md) pour la configuration, les preuves simulées et ce qui n’est pas vérifié avec le vrai service.

Les tests navigateur de cette fonction utilisent un second service temporaire sur 127.0.0.1:4398, avec un faux fournisseur et un faux moteur. Toutes ses données sont synthétiques.

## Mémoire Honcho

Un personnage peut utiliser Honcho comme seule mémoire longue. Vous créez et nommez son projet de mémoire sur le PC, après avoir lu ses limites. Vos demandes dans sa conversation et vos déclarations sont alors envoyées à Honcho, et chaque réponse montre les sources rappelées. Vous pouvez corriger, exclure, oublier, puis repartir d’un espace vide. Le serveur a besoin de `HONCHO_BASE_URL`, `HONCHO_API_KEY`, `HONCHO_WORKSPACE_PREFIX` et d’un budget `honcho` dans `MINO_BUDGETS`. Sans eux, cette fonction est absente et aucun appel ne part. Voir [docs/honcho-memory.md](docs/honcho-memory.md) pour la configuration, les garanties et ce qui n’est pas vérifié avec une instance réelle.

Les tests navigateur de cette fonction utilisent un troisième service temporaire sur 127.0.0.1:4397, avec un faux Honcho et un faux moteur. Toutes ses données sont synthétiques.

## Plafonds d’appels

Chaque appel Codex et chaque action Composio réserve sa place avant de partir. Par défaut, le serveur admet 1000 appels Codex et 200 actions Composio par jour UTC. Quand un plafond est atteint, l’appel ne part pas et le travail affiche la raison. Pour changer un plafond : `MINO_BUDGETS='{"codex":{"callsPerDay":300}}' npm start`. Voir [docs/admission.md](docs/admission.md) pour les origines des travaux, les états d’une réservation, la reprise après un arrêt et les limites connues.

## Ce que cette version apporte

- Chat Mino, Markdown sans HTML exécutable, invitations @, fils séparés et retours aux messages récents.
- Brouillons isolés par espace et personnage, préservation pendant un envoi, reprise réseau avec le même identifiant, refus serveur explicites.
- Projets avec dossier explicitement autorisé, propositions de mission avec leur message d’origine, choix de responsable pour la coordination, suivi et actions admises par le serveur.
- Documents éditables, versions et restauration, publication exacte dans le carnet local avec confirmation.
- Action sur un service connecté préparée depuis une version enregistrée d’un document. La carte nomme la version source. Une nouvelle version du document périme l’action avant l’envoi.
- Vue « Tous mes résultats » avec versions exactes, publications et missions à examiner ou validées. Filtre par personnage et activité repliable. Les résultats proviennent des vues locales existantes.
- Personnalisation des noms/couleurs et gestion des souvenirs de chaque personnage.
- Interface adaptative, clavier IME, dialogues avec gestion du focus et navigation clavier.

Le serveur, SQLite, les règles d’autorisation et les moteurs Codex proviennent du code `ac097512081dd2a2e73d81d42a7ffa3483a3a493` fourni. Les adaptations serveur exposent la page React et le type de réponse de mission. La mémoire accepte une base de modification pour refuser les écritures concurrentes périmées. La fixture historique `schema-v0.sql`, absente du ZIP, a été récupérée dans le dépôt local source.

## Limites explicites

Ce lot livre le client web PC. Le client natif Expo de référence reste dans `server/mobile/`. La page `/devices` conserve l’association PC/téléphone existante ; le nouveau React utilise les routes privées PC `/api/*`, et ne remplace pas le client HTTPS appairé `/m/*`. Aucune application Android/iPhone physique ni paquet natif n’a été compilé dans ce lot.

Les tests contrôlés ne prouvent ni une réponse réelle de Codex ni une connexion physique de téléphone. Les erreurs de moteur sont visibles. La présente copie ne configure pas Tailscale ou les certificats HTTPS et n’effectue aucune migration d’une installation personnelle existante.

Les six parcours sont disponibles dans React : envoi et invitations par identité, tâches et conflits documentaires, missions et décisions, projets avec contrôle, personnages avec mémoire protégée, recherche globale et lecture isolée des résultats. Les réglages du moteur, les formes, la suppression confirmée et le nettoyage des brouillons sont accessibles depuis Personnages. Le client de référence reste disponible sur `/advanced`.

Les réponses IA réelles, les appareils physiques et les accès externes restent hors de la recette automatique. Les commandes incertaines des panneaux restent reprenables tant que leur panneau est ouvert. Le composeur conserve aussi son envoi après rechargement. Une validation ne publie pas un résultat sur Internet.

Les apports retenus et les exclusions sont décrits dans [Apports et reste à vérifier](docs/apports-et-reste.md). Le journal de cette reprise est dans [Décisions](docs/decisions.tsv).

## Refaire la démo

Après avoir installé les dépendances racine et serveur, installez Chromium une fois avec Playwright. Aucun accès administrateur ni secret n'est nécessaire.

```bash
npx playwright install chromium
node scripts/generate-demo.mjs
node scripts/test-readme.mjs
```

Le générateur compile le projet, ouvre le vrai client dans Chromium et capture cinq scènes dans un espace SQLite temporaire. Le moteur IA est désactivé et le navigateur bloque les requêtes externes. Le script ferme le navigateur et le service, puis efface les données temporaires. Il remplace `docs/demo.gif` par une animation en boucle de 600 × 375 pixels, inférieure à 2 Mo. Le mouvement réduit fixe les mascottes pendant les captures. Aucun serveur personnel n'est utilisé.

Node.js 24 et les bibliothèques système nécessaires à Chromium doivent être disponibles. Le script n'installe pas ces bibliothèques. L'installation des dépendances et de Chromium demande un accès réseau ; la génération fonctionne ensuite hors ligne.

## Licence

EzraBot est distribué sous licence [MIT](LICENSE). Les dépendances conservent leurs licences respectives.
