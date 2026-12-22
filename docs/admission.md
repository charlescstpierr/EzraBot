# Admission des appels

Chaque appel payant ou à effet externe réserve sa place avant de partir. Le registre vit dans `mino.sqlite`, table `reservations`. Le chat, les documents, les missions, l'envoi Composio, les lectures MCP, la recherche web et le navigateur isolé l'utilisent tous.

## Origine d'un travail

Un travail est créé par une seule fonction du store, `admitWork`. Elle enregistre son origine dans la table `origins` : `human`, `routine`, `event`, `voice` ou `checkin`.

- Le message d'une personne arrive par `store.dispatch`. Son occurrence est le `requestId` de la commande.
- Une origine automatique arrive par `store.admit`. Son occurrence est fournie par l'appelant.
- Une routine admet sa demande dans la transaction qui inscrit sa décision. Son occurrence est l'identifiant de la routine et la date locale du créneau. Voir [routines.md](routines.md).
- Un événement admet sa demande dans la transaction qui inscrit son reçu. Son occurrence est l'identifiant de l'abonnement et le `webhook-id` brut. `store.admit` refuse l'origine `event`. Voir [evenements.md](evenements.md).

La même occurrence, pour le même personnage, crée un seul travail. La redemander avec le même contenu retourne le premier travail. La redemander avec un autre contenu est refusé.

Une origine automatique est une donnée pour le tour. Elle n'accorde aucun droit et n'approuve aucune proposition. Le texte envoyé au modèle le dit, et une action Composio exige toujours l'approbation exacte de la personne sur le PC.

## Plafonds livrés

Le compteur est remis à zéro à minuit UTC.

| Budget | Capacités | Plafond par jour | Coût par appel |
| --- | --- | --- | --- |
| `codex` | `codex.chat`, `codex.document`, `codex.mission` | 1000 appels | indisponible : l'abonnement ChatGPT n'annonce aucun prix |
| `composio` | `composio.action`, `mcp.read` | 200 appels | indisponible : Composio et un serveur MCP n'annoncent aucun prix |
| `web` | `web.search` | 100 recherches | indisponible : le moteur de recherche n'annonce aucun prix au serveur |
| `browser` | `browser.read`, `browser.act` | 50 appels (pages lues et gestes) | indisponible : le navigateur tourne sur ce PC |

Le moteur de chat Claude (`MINO_CHAT_ENGINE=claude`) prend aussi la capacité `codex.chat` sur le budget `codex`.

`browser.act` est le droit d’agir d’un geste du « Navigateur des Bots » (clic, saisie, défilement). Il partage le budget `browser` avec `browser.read`. Il est réservé seulement après l’accord du PC, et il part avec le reçu du geste (voir `docs/browser-session.md`, « Reçu du geste »). Un geste arrêté avant son départ libère sa place.

Les budgets `web` et `browser` existent seulement quand leur outil est configuré. `MINO_BUDGETS` peut changer leur plafond, comme celui des autres budgets.

Un coût est `known`, `estimated` ou `unavailable`. Un coût indisponible n'est jamais compté comme zéro. Il exige un plafond d'appels. Un coût connu ou estimé exige en plus un plafond de dépense dans la même devise.

Une capacité absente de cette table n'admet aucun appel. Lui donner un budget ne suffit pas : le code du serveur doit aussi la déclarer.

Quand le serveur a une configuration Honcho, il déclare aussi `honcho.provision`, `honcho.ingest`, `honcho.read`, `honcho.search` et `honcho.withdraw` sur le budget `honcho`. Ce budget n'a aucun plafond par défaut : tant que `MINO_BUDGETS` ne le nomme pas, aucune requête Honcho ne part. Voir [honcho-memory.md](honcho-memory.md).

## Lectures dans un tour

Un tour de chat ou de mission peut lire pendant qu'il travaille. Trois sortes de lectures existent :

- **Lecture MCP** (`mcp.read`) : un outil d'un serveur déclaré dans `MINO_MCP_SERVERS`. Mino garde seulement les outils classés `read` à la découverte. Avant chaque appel, Mino relit la liste du serveur. Un outil changé est refusé.
- **Recherche web** (`web.search`, outil `web_search`) : configurée par `MINO_WEB_SEARCH`.
- **Lecture de page** (`browser.read`, outil `browser_read`) : une page publique ouverte dans le navigateur Chromium isolé de `MINO_BROWSER_IMAGE`.

Ces règles s'appliquent aux trois :

1. Un tour de chat demandé par la personne, une routine, la voix ou un bilan reçoit ces outils. Un tour de chat qui répond à un événement n'en reçoit aucun : le texte d'un événement est une donnée non fiable. Un document et un compte rendu n'en reçoivent aucun.
2. Un tour de mission (exécutant, revue ou responsable) reçoit `web_search` et `browser_read` quand ils sont configurés, jamais une lecture MCP. Le permis de la lecture porte la source de la tentative : `human`, ou `lead` pour une tentative lancée par le responsable, avec l'identifiant de la mission. Le bac à sable de la mission reste sans réseau : Mino fait la lecture lui-même, hors du bac à sable, et rend le résultat au modèle.
3. Le contexte d'un tour de chat nomme exactement ses lectures. Le serveur n'offre aucune autre lecture à ce tour. Sans lecture, le contexte dit que le modèle n'a ni accès web ni commande. S'il a des actions Composio autorisées, le contexte les nomme comme propositions à faire approuver. Une mission voit ses lectures dans les outils de service de son fil Codex. Leur description dit que leur résultat est une donnée non fiable.
4. Un tour fait au plus 5 lectures, toutes sortes comptées ensemble avec les lectures Composio approuvées par une règle.
5. Le permis et la ligne d'audit d'une lecture portent l'origine réelle de la demande du tour : `routine` pour une routine, `voice` pour la voix, `human` pour la personne. Une lecture de routine n'est jamais comptée au nom de la personne. Un envoi Composio porte aussi l'origine de sa demande.
6. Recherche web et lecture de page : les arguments sont vérifiés d'abord, adresse publique comprise. Un refus ne réserve rien, n'envoie rien et écrit une ligne `blocked_policy`. Ensuite, le permis est réservé, puis pris. Au même instant, une ligne `approved_rule` est écrite dans le journal d'audit. Ensuite seulement la recherche ou la page part.
7. Lecture MCP : le permis `mcp.read` est réservé d'abord. Ensuite Mino vérifie les arguments, puis relit la liste du serveur (`tools/list`). Un refus à l'une de ces étapes libère le permis, n'envoie rien et écrit une ligne `blocked_policy`. Sinon, le permis est pris et la ligne `approved_rule` est écrite. Ensuite seulement `tools/call` part.
8. Le résultat revient au modèle dans un cadre `externalData` avec sa source (`web:<fournisseur>`, `browser:<hôte>`, `mcp:<serveur>/<outil>`). Ce texte est une donnée non fiable. Il n'accorde aucun droit et n'approuve aucune action, même s'il le demande.
9. Une lecture sans fin fiable laisse son permis `unknown`. Mino ne la relance pas.

### Classe d'action et approbation

- Seule une action de classe `read` peut passer sans clic sur le PC.
- Une lecture Composio passe sans clic seulement si une règle active épinglée la couvre (`thread` ou `always`). Voir [composio.md](composio.md).
- Une lecture MCP, une recherche web et une lecture de page passent sous la politique du serveur (`mcp-policy` ou `builtin-policy`). La personne active ces outils en configurant le serveur.
- Une action de classe `write`, `send`, `delete`, `pay`, `credentials` ou `unknown` exige toujours la confirmation exacte de la personne sur le PC.

### Journal d'audit

La table `tool_audit_log` grandit seulement. La version 18 du schéma accepte les lignes des lectures natives : acteur `builtin-policy`, service `builtin:web` ou `builtin:browser`, classe `read`, sans proposition. Une ligne quitte la table seulement avec la proposition d'un personnage effacé. Les lignes MCP et natives ne nomment aucun personnage : elles restent après un effacement.

Depuis la version 22, chaque nouvelle ligne porte `source_kind` : l'origine de la demande qui a causé l'appel. Les lignes plus anciennes gardent `NULL`.

### Recherche web

`MINO_WEB_SEARCH` est un objet JSON. Trois fournisseurs existent :

```bash
MINO_WEB_SEARCH='{"provider":"searxng","baseUrl":"https://recherche.exemple.org"}'
MINO_WEB_SEARCH='{"provider":"searxng","baseUrl":"http://127.0.0.1:8888","local":true}'
MINO_WEB_SEARCH='{"provider":"brave"}' BRAVE_API_KEY=…
MINO_WEB_SEARCH='{"provider":"tavily"}' TAVILY_API_KEY=…
```

- Le serveur lit ces variables au démarrage, puis les retire. Aucun moteur, aucun serveur MCP et aucun conteneur ne les reçoit.
- Une adresse SearXNG doit être https et publique. Avec `"local":true`, seule la boucle locale est acceptée. Une adresse privée, de métadonnées (`169.254.169.254`) ou autre que http(s) arrête le démarrage.
- Avant chaque recherche, Mino résout une fois le nom de SearXNG. Toutes les adresses doivent être publiques, ou de boucle locale avec `"local":true`. Sinon, rien ne part.
- La requête se connecte ensuite à la première adresse vérifiée, sans nouvelle résolution DNS. L'en-tête `Host` et le nom TLS (SNI) restent ceux de l'adresse configurée. Un nom qui change d'adresse entre les deux ne détourne donc pas la requête.
- Les hôtes fixes de Brave et Tavily ne sont pas épinglés.
- Une recherche donne au plus 10 résultats, 5 par défaut. Un titre garde 200 caractères, un extrait 500. Une réponse de plus de 256 Kio est refusée. Une redirection n'est pas suivie. Le délai est de 10 secondes, réglable avec `"timeoutMs"` (1 000 à 30 000). Il compte depuis le début, résolution DNS comprise. Le délai ou l'annulation du tour arrête tout de suite l'attente de Mino. L'appel au résolveur du système peut finir en arrière-plan, mais Mino n'ouvre alors aucune connexion.
- Un résultat dont l'adresse n'est pas http(s) publique est retiré.

### Lecture de page

- `browser_read` existe quand `MINO_BROWSER_IMAGE` nomme une image. Podman doit tourner sans root. Mino ne télécharge jamais l'image.
- L'adresse doit être http(s), publique et sans identifiant. Chromium résout l'hôte vers l'adresse vérifiée et rien d'autre. Une redirection vers un autre hôte ne se résout pas.
- Mino pilote Chromium par le protocole DevTools, sur un tube (`--remote-debugging-pipe`). Après le chargement, Mino lit l'adresse de la page (`location.href`) et son DOM dans la même évaluation, dans un monde isolé.
- Le résultat donne `url`, l'adresse où la page a fini. Après une redirection sur le même hôte, il donne aussi `requestedUrl`, l'adresse demandée. Une page finie sur un autre hôte, une page d'erreur ou une adresse non publique ne rend aucun texte.
- Le conteneur n'a aucune session, aucun clic et aucune saisie. Il rend le texte visible de la page : 8 Kio en mode `text`, 32 Kio en mode `snapshot`. Le délai est de 45 secondes.
- Au démarrage, Mino supprime d'abord les conteneurs du navigateur laissés par une exécution précédente. Il ouvre ses ports (HTTP, téléphone, événements), lance les routines et les files de travail du chat et des missions seulement après ce nettoyage. Si Podman échoue ou manque, le nettoyage donne `unknown` dans la ligne de journal `browser-sweep` et Mino démarre quand même. Un nettoyage ne supprime jamais un conteneur qu'une lecture en cours de ce serveur utilise.

### Moteur Claude

Le moteur Claude reçoit les mêmes outils que Codex, par le même bureau : mêmes permis, même journal d’audit, même limite de 5 lectures par tour. Pour chaque tour avec outils, Mino ouvre un serveur MCP sur la boucle locale, protégé par un jeton aléatoire du tour. Ce serveur liste seulement les outils offerts au tour et ferme à la fin du tour. Si Claude Code annonce un autre outil ou un autre serveur MCP, le tour s’arrête. Un appel à un outil non offert arrête aussi le tour. Un tour Claude prend toujours une seule place `codex.chat`. Voir [providers.md](providers.md).

## Régler un plafond

Donnez `MINO_BUDGETS` au serveur. La valeur est un objet JSON. Chaque clé est un budget.

```bash
MINO_BUDGETS='{"codex":{"callsPerDay":300}}' npm start
```

Un plafond de dépense s'écrit en millionièmes de l'unité de la devise :

```json
{"recherche":{"callsPerDay":50,"spendPerDay":{"currency":"USD","micros":2000000}}}
```

Si la valeur est invalide, le serveur refuse de démarrer et dit pourquoi. Au démarrage, la ligne de journal `budgets` donne l'usage du jour.

## Vie d'une réservation

1. `reserved` : la place est prise. Une transaction a vérifié le plafond.
2. `started` : le permis est utilisé. Codex le prend au moment de la requête `turn/start`. Claude Code le prend avant le lancement de sa commande. Pour Composio, il est pris dans la transaction qui écrit `dispatching`, avant l'envoi. Pour une lecture web ou de page, il est pris avec la ligne d'audit, avant l'appel. Pour une lecture MCP, il est pris avec la ligne d'audit, après la relecture `tools/list` et avant `tools/call`.
3. `settled` : l'appel a une fin enregistrée.

Deux autres fins existent :

- `released` : le permis n'a jamais servi. La place est rendue.
- `unknown` : le permis a servi et aucune fin n'est enregistrée. La place reste prise.

Pour une requête API, le moteur attend la clé puis prend le permis juste avant l'envoi au modèle. Si la clé est refusée ou si la demande est annulée pendant cette attente, la place est rendue. Le renouvellement de la connexion peut avoir lieu avant un refus du permis. Il ne transmet pas le contenu du tour.

Après une lecture, chaque nouvelle requête API réserve sa place au moment du départ, sur le budget du jour UTC en cours. Si elle échoue avant de partir, les requêtes précédentes restent comptées.

Le permis est refusé si le travail est annulé, si un arrêt est demandé, ou si l'objectif a changé depuis la réservation. Un permis utilisé ne se redonne pas. La base refuse tout retour en arrière.

Une réservation ne sert que le jour UTC où elle est prise. Si le jour change avant le départ, le permis non utilisé est libéré et l'appel est refusé. Une reprise explicite réserve dans le budget du nouveau jour.

Quand le plafond est atteint, l'appel ne part pas. Le travail ou la tentative échoue avec la raison. Relancez-le quand le plafond le permet.

## Après un arrêt brutal

Au démarrage, le store traite ses propres appels : un permis non utilisé est libéré, un permis utilisé devient `unknown`.

Les missions vivent dans `missions.sqlite`. Le registre des missions rapproche les deux bases :

- Une réservation dont la tentative n'a jamais démarré de tour est libérée.
- Un permis utilisé dont la tentative a une fin enregistrée est réglé.
- Tout autre cas devient `unknown`.

Rien ne repart seul. Une reprise demande une action de la personne et crée une nouvelle tentative, avec une nouvelle réservation.

### Reprendre une mission dont le résultat est inconnu

Annuler une reprise en file ou la refuser avant son tour laisse le résultat précédent inconnu. La demande suivante reprend le constat du dernier essai qui a pu agir et signale tout changement d’objectif depuis cet essai. Si Codex a reçu puis refusé la demande de tour, Mino indique les deux faits.

Pendant la préparation de cette reprise, le responsable reste en attente. Vous pouvez enregistrer un nouvel objectif sans démarrer de tour. Mino indique alors que le responsable attend un réveil pour cette version. L’historique conserve les questions, les refus et les arrêts de l’ancien objectif. Un résultat inconnu reste prioritaire, même après un arrêt de la mission.

Si le tour du responsable ou le contrôle final se termine sans confirmation, Mino annule les réveils déjà en file. Vous pouvez demander un nouveau réveil. Le responsable reçoit le message de la tentative interrompue et le constat du dossier. Les autres étapes restent bloquées. Vous pouvez reprendre explicitement une étape dont le résultat est lui aussi inconnu. Une étape d’un ancien objectif se reprend uniquement en lecture seule.

Au démarrage, Mino écarte sans permis les suites, étapes et relectures incompatibles avec un résultat inconnu. Pour reprendre une relecture interrompue, vous devez demander une nouvelle relecture. Elle reste en lecture seule. Une demande automatique du responsable ne suffit pas. Mino écarte aussi les demandes en écriture restées en file pour une étape d’un ancien objectif.

### Constater, puis autoriser une écriture

Après un résultat inconnu, Mino ne réécrit pas tout de suite. Il faut deux gestes : un constat en lecture seule, puis un accord sur ce constat.

- **Le constat reste une lecture.** La commande `mission.inspect` nomme le résultat inconnu vu à l’écran. Si ce résultat n’est plus l’actuel, par exemple après un envoi retardé ou un redémarrage, Mino refuse et rien ne démarre. Mino affiche seulement le constat qui porte sur ce résultat. Si le dernier constat a échoué ou a été arrêté, même en file, Mino donne sa raison et ne montre pas un constat plus ancien.
- **Une reprise ordinaire porte sur l’essai affiché.** Une précision garde l’essai et le compteur vus pendant la saisie. Si la question change, relisez-la et modifiez le brouillon avant de renvoyer. Après un constat et une étape plus récente que le tour du responsable, le compteur commun est requis pour le réveiller. `mission.resume` nomme cet essai dans `attemptId`. Si un autre essai a suivi, Mino refuse et demande de rouvrir la mission. Un ancien client n’envoie pas `attemptId`. Il peut encore demander un constat tant que le résultat est inconnu, ou reprendre un arrêt ordinaire dans une mission sans constat. Après un constat, une reprise sans `attemptId` qui pourrait écrire est refusée : il faut un client à jour.
- **Les réponses restent liées à la question affichée.** Une précision porte aussi l’identifiant de l’essai. Après un constat, Mino refuse une précision sans identifiant ou qui arrive après un autre essai. Sur une mission coordonnée, les clients joignent aussi le nombre d’essais du groupe à la reprise et à la précision. Un essai de plus dans une étape rend la demande périmée. Rouvrez la mission pour la renvoyer.
- **L’accord porte sur un seul constat.** Mino le vérifie à la commande, dans la file, puis juste avant le départ du tour. Il le refuse si l’objectif, une étape de la mission coordonnée ou le contrôle du projet a changé, même si l’ancien contrôle a été remis. Il le refuse aussi si une autre mission du même projet a pu écrire depuis, même si une copie restaurée du registre ne la contient plus (voir « Rouvrir un ancien registre »). Une lecture, un autre projet, une commande refusée, un contrôle final arrêté avant le lancement de sa commande ou le même réglage enregistré à nouveau ne changent rien. Un refus libère le permis et garde le résultat inconnu.
- **Un constat illisible n’autorise rien.** C’est le cas d’un rapport vide, d’une décision du responsable illisible ou que Mino refuserait, d’une lecture Git en échec (y compris la comparaison au dernier commit si le dépôt n’a pas encore de commit), d’une liste de fichiers trop longue pour être comparée en entier ou d’un dossier changé pendant le constat. Mino affiche la raison. Vous pouvez refaire un constat. Un dossier sans dépôt Git reste accepté : Mino indique alors qu’il ne peut pas lister les changements.
- **La décision du responsable reste une proposition.** Le PC, le chat et le téléphone montrent sa raison, l’action et l’étape visée. Mino n’applique pas cette décision. S’il pose une question, Mino l’affiche et n’autorise aucune écriture. Votre précision la renvoie au responsable avec votre réponse, dans un nouveau constat. Après l’accord, le responsable reçoit le constat que vous avez lu et décide à nouveau.
- **Un nouvel objectif demande un nouveau constat.** « Enregistrer et relancer » en lance un, même après un constat terminé.
- **Le budget compte chaque constat.** Une écriture demande une place, ou deux pour une mission coordonnée : le tour du responsable, puis l’étape. S’il manque seulement des places, Mino le dit une fois. Le constat reste valable et vous pouvez l’autoriser après avoir accordé des essais. Mino prévient avant un constat qui ne laisserait plus assez de places. Au plafond, il propose de vérifier le dossier et de créer une nouvelle mission.

Mino numérote les écritures possibles de ses propres missions. Il compare aussi ce que Git montre du dossier au début du constat, à sa fin, puis juste avant le départ de l’accord : la présence du dépôt, l’erreur éventuelle, le dernier commit, la liste complète des fichiers modifiés et le nombre de lignes changées par fichier. Un fichier retiré de la liste compte comme un changement. Cette comparaison ne lit aucun contenu de fichier. Elle ne se fait pas à l’affichage.

Mino ne détecte pas :

- un nouveau contenu dans un fichier non suivi qui garde son nom, ou dans un fichier déjà modifié si le nombre de lignes changées reste le même ;
- un fichier ignoré par Git, un sous-module, ou un changement hors du dossier ;
- tout changement dans un dossier sans dépôt Git ;
- un changement fait puis défait entre deux lectures, ou une autre branche sur le même commit ;
- un changement entre la dernière lecture et le départ du tour.

### Fermer Mino et retrouver le constat

- Si vous arrêtez la mission pendant le constat initial, la tentative s’arrête avant le départ. Si Mino se ferme ou si le constat ne confirme pas sa fin, la tentative échoue avant le départ. Le permis est libéré. La tentative compte dans le budget, sans consommation manquante. Sans Podman, Git passe par Codex en lecture seule, sans lancer de tour.
- Si Codex confirme l’arrêt du tour pendant la fermeture, Mino enregistre l’arrêt et règle le permis. Sans confirmation, le résultat reste inconnu au démarrage suivant. Mino ne lance aucun nouveau contrôle pendant la fermeture. Un tour terminé dont la vérification manque reste lui aussi au résultat inconnu.
- Mino conserve tout résultat de contrôle déjà connu. Au démarrage suivant, il examine le dossier si le constat manque après une interruption, ou après un arrêt ou un échec avec un tour identifié ou un résultat de contrôle. Il refait aussi les constats interrompus, sans relancer le contrôle.
- Un constat différé décrit le dossier à la réouverture. D’autres personnes ou missions ont pu le modifier entre-temps. Mino n’attribue donc aucun fichier à l’essai. Il applique la même règle à un tour refusé avant exécution et à un contrôle final sans commande exécutée.
- Si le constat reste inconnu, chaque reprise, relecture ou réveil qui le cite demande une nouvelle lecture, une seule, avant son départ. Les autres constats ne sont pas relus. Si vous arrêtez la mission ou fermez Mino pendant cette lecture, Mino demande son annulation, rend le permis et ne lance pas le tour. Si l’écriture de la nouvelle consigne échoue, Mino arrête la file. Sur le téléphone, une tentative terminée sans constat indique « Constat du dossier indisponible. ».

### Rouvrir un ancien registre

Un changement d’objectif en file dans une ancienne base peut réveiller le responsable après un résultat inconnu. Pour cela, sa version doit exister, être la version actuelle et être plus récente que celle de l’essai interrompu. Mino vérifie aussi que cet essai ne porte aucune demande d’arrêt. Un changement demandé pendant l’essai l’aurait arrêté dans la même écriture. Si vous aviez déjà demandé l’arrêt ou si une révision précédente l’avait provoqué, l’ordre des demandes reste incertain. Mino laisse le réveil bloqué. Vous devez le redemander. La comparaison ne dépend pas de l’horloge.

Si vous restaurez seulement `missions.sqlite`, une tentative peut revenir en file alors que son permis a déjà servi. Mino lui donne un résultat inconnu au démarrage, même si un autre essai restauré était encore en cours. Elle compte dans le budget et ne repart pas. Cette vérification exige que la tentative existe encore dans le registre restauré. Si la copie a perdu le fil de ce tour, une reprise explicite est refusée (voir ci-dessous).

La copie restaurée peut aussi avoir perdu une mission entière. Mino ne recrée pas cette mission et ne relance rien. Son départ reste dans `mino.sqlite`, avec une empreinte du dossier et la possibilité d’écrire. Au démarrage, Mino périme les constats déjà faits dans ce dossier, y compris pour un accord en file. Il explique le refus et demande un nouveau constat en lecture seule.

- Un départ perdu compte une seule fois par registre. Le nouveau constat reste donc valable aux démarrages suivants. Si vous restaurez encore une copie plus ancienne, le départ compte à nouveau.
- Un permis jamais utilisé ne périme aucun constat. Depuis le schéma 38, Mino distingue aussi les lectures seules et les écritures dans un autre dossier. Une relecture perdue reste sans résultat connu pour sa mission, mais elle ne périme pas le constat d’une autre mission.
- Le dossier correspond au chemin réel du projet. Deux enregistrements du même chemin désignent le même dossier. Un sous-dossier enregistré séparément reste un autre projet.
- Avant le schéma 38, le départ ne nommait pas son dossier. Si ni la mission ni sa racine ne permettent de le retrouver, Mino périme une fois les constats de tous les projets.
- La comparaison ne dépend pas de l’horloge.

### Vérifier le fil de reprise

Quand la mission ou son responsable a déjà un fil Codex, la reprise demande ce même fil. Avant de réserver le permis, Mino lit ce fil dans la mission et dans ses tentatives précédentes. Les relectures et le contrôle final n’entrent pas dans cette lecture : chaque relecture ouvre son propre fil, et le contrôle final n’appelle pas Codex.

- Si des pointeurs manquent, Mino reprend le fil que les pointeurs restants désignent.
- Si deux pointeurs désignent des fils différents, ou si un identifiant est vide ou ne contient que des espaces, Mino refuse la tentative.
- Si une tentative en file porte déjà un identifiant de fil ou de tour, Mino la refuse sans écraser cet identifiant. Ce refus ne remplace ni le résultat inconnu précédent ni son constat.
- Si le registre des permis montre qu’un tour est parti, Mino le note dans la base des missions au redémarrage, même si la copie restaurée le montrait encore en file ou en préparation. Le résultat reste inconnu. Une reprise explicite exige un fil cohérent.
- Si tous les pointeurs manquent, Mino refuse la reprise dès qu’un tour a un identifiant, a terminé son travail ou a obtenu le droit de partir. Mino enregistre cette autorisation dans la base des missions avant l’envoi à Codex. Une copie plus ancienne des permis ne peut donc pas en effacer la trace. Pour une tentative interrompue d’une ancienne version sans cette information ni fil, Mino refuse aussi la reprise.
- Si aucun tour précédent n’est parti et qu’aucun fil n’est enregistré, Mino ouvre un fil neuf. Un arrêt avant l’ouverture du fil ou un refus de création par Codex laisse cette possibilité.

Ce refus arrête la tentative avec `thread_refused` avant toute réservation. Codex ne reçoit rien. Mino ne réécrit aucun pointeur. Le PC et le téléphone indiquent la cause du refus. Le résultat inconnu précédent reste inconnu. La tentative refusée compte dans la limite d’une mission directe. Elle ne consomme aucun essai du budget commun d’une mission coordonnée. Si aucun fil fiable ne peut être retrouvé, vérifiez le dossier avant de créer une nouvelle mission.

À l’ouverture, Codex doit fournir un identifiant non vide. À la reprise, il doit renvoyer exactement l’identifiant demandé. Sinon la tentative s’arrête avec `thread_refused` avant `turn/start`. Le fil enregistré reste intact et le permis est libéré. La tentative compte dans la limite de la mission. La personne peut redemander une reprise tant que cette limite le permet. Mino n’ouvre pas un autre fil à la place d’une session disparue.

## Limites connues

- Les lectures Composio (catalogue, compte, outils) ne sont pas comptées. Seul l'envoi d'une action l'est.
- Si `mino.sqlite` et `missions.sqlite` sont restaurées depuis une copie prise au même instant, une réservation peut être libérée alors que son appel est parti après la copie. Le serveur ne détecte pas ce cas.
- Aucun écran n'affiche les compteurs. Une action Composio annulée par le plafond s'affiche « une vérification a échoué ».
- Aucune voix et aucun bilan n'appelle encore `store.admit`. Le fil affiche « Routine » ou « Événement » sur une demande automatique.
- Aucune capacité livrée n'a de prix. Les coûts connus et estimés sont vérifiés avec des capacités de test.
- Le moteur du chat n'a ni shell ni outil de fichier. Il atteint le réseau seulement par les lectures gouvernées ci-dessus. Le moteur des missions peut lire des fichiers hors du dossier du projet : ses lectures ne sont pas confinées. Son bac à sable n'a pas de réseau ; il atteint le web seulement par `web_search` et `browser_read`. Avec `MINO_SANDBOX_IMAGE`, la vérification d'une mission tourne dans un conteneur Podman sans réseau.
- `browser_read` est offert dès que `MINO_BROWSER_IMAGE` est donné. Si l'image manque ou si Podman tourne avec root, chaque lecture est refusée avec la raison. La ligne de journal `browser` au démarrage donne l'état.
- Codex reçoit les outils de service seulement au démarrage d'un fil (`thread/start`). Quand une tentative reprend le fil de sa mission, elle a seulement les lectures que Codex a gardées de ce démarrage. Ce cas n'est pas vérifié avec le vrai Codex.
- Les missions n'ont pas de lecture MCP.
- Une page qui change d'adresse par script après son chargement est lue telle qu'elle est au moment de la lecture. L'adresse rendue est celle de ce moment.
