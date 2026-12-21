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

Un résultat inconnu reste en place tant qu’une tentative partie vers Codex ne l’a pas remplacé :

- Une reprise arrêtée dans la file ou refusée avant son tour ne lève pas l’incertitude. La mission reste au résultat inconnu et la reprise suivante reçoit le constat de la tentative interrompue. Elle annonce aussi un changement d’objectif depuis la dernière tentative qui a pu agir. Une demande de tour que Codex refuse est décrite comme envoyée, puis refusée.
- Une reprise en file ou en préparation ne masque pas ce résultat. Avant son départ, le responsable ne se réveille pas et l’objectif ne change pas avec un départ. L’objectif peut être enregistré sans départ. Il remplace alors le motif d’une décision refusée ou d’une question du responsable sur l’objectif précédent : la mission attend un réveil pour la nouvelle version. Un résultat inconnu reste le premier motif affiché.
- Une suite, une étape ou une relecture restée en file au-dessus du résultat inconnu de sa propre mission s’arrête au démarrage, sans permis. Seule la reprise explicite de même nature part : une relecture inconnue se reprend en relecture, en lecture seule. Une relecture mise en file par le responsable n’est pas cette reprise. Une reprise en écriture d’une étape d’un ancien objectif s’arrête aussi au démarrage, sans permis : cette reprise part seulement en lecture seule.
- Quand le contrôle final de Mino ou un tour du responsable finit sans résultat confirmé, un réveil du responsable déjà en file ne part pas. Après une mise à niveau, Mino bloque aussi une étape ou un réveil automatique resté en file au-dessus de ce résultat inconnu. Un réveil demandé explicitement après ce constat reste possible. Son dossier reprend le message de la tentative inconnue et l’état du dossier constaté après elle.
- Une base écrite par une version antérieure peut garder en file un changement d’objectif au-dessus de ce résultat. Il part s’il a été demandé après ce résultat. Un changement demandé pendant la tentative l’a arrêtée dans la même écriture. Une demande d’arrêt enregistrée sur la tentative empêche donc ce réveil de partir. Mino ne compare pas les heures. L’ordre reste aussi inconnu dans deux cas : la personne avait elle-même demandé l’arrêt pendant cette tentative, ou un changement d’objectif précédent l’avait arrêtée. Le réveil ne part pas, et la personne doit le redemander. Le réveil ne part pas non plus si sa version n’est pas l’objectif actuel de la mission, si cet objectif manque, ou s’il n’est pas plus récent que celui de la tentative inconnue.
- Tant que ce résultat reste en place, aucune étape ne continue, n’est relue ni reprise. Seule exception : une étape au résultat inconnu peut être reprise explicitement. Arrêter la mission ne masque pas ce résultat : elle reste au résultat inconnu.
- Si Mino se ferme pendant un tour et que Codex confirme l’arrêt avant la fermeture, la tentative est arrêtée et son permis est réglé. Sans confirmation, elle devient inconnue au démarrage suivant. Il en va de même pour le contrôle de Mino. Si le constat qui précède le tour ne confirme pas sa fin, la tentative échoue sans partir. Si Mino se ferme pendant ce constat, la tentative échoue sans partir et son permis est libéré. Si la personne arrête la mission pendant ce constat, la tentative est arrêtée avant son départ et son permis est libéré. Dans ces deux cas, aucun tour ne part. Sans Podman, les commandes Git du constat passent par Codex en lecture seule ; ce n’est pas un tour. La tentative compte dans le budget, mais pas parmi les essais dont la consommation manque. Après la fermeture, Mino ne lance aucun contrôle. Un tour fini pendant la fermeture devient inconnu au démarrage suivant.
- Mino constate le dossier au démarrage suivant pour une tentative qui a pu agir : résultat inconnu, ou arrêt et échec après un tour lié ou un contrôle. Il refait aussi un constat que la fermeture ou un arrêt a interrompu, sans relancer le contrôle. Mino conserve le résultat du contrôle si celui-ci était déjà terminé. Le constat différé montre le dossier tel qu’il est. Il n’attribue aucun changement à la tentative, car le dossier a pu changer pendant la fermeture ou par une autre mission. La même règle s’applique si le tour n’a pas démarré ou si Codex refuse la demande de tour, et si le contrôle final s’arrête avant sa commande ou si l’exécutant la refuse. Si ce constat reste inconnu, Mino le refait une seule fois avant le départ de la reprise, de la relecture ou du réveil qui le lit, quel que soit le moment où cette demande est entrée en file. Il ne refait que le constat que cette demande cite. Le téléphone affiche alors « Constat du dossier indisponible. » sur une tentative terminée sans constat.
- Si seule `missions.sqlite` est restaurée d’avant un départ, la tentative revient en file alors que son permis a servi. Elle devient au résultat inconnu dès le démarrage, même si elle est arrêtée avant de partir. C’est aussi vrai quand un autre essai restauré était encore en cours. Elle compte dans le budget et ne part pas une seconde fois.

Quand la mission ou son responsable a déjà un fil Codex, la reprise demande ce même fil. Si son identifiant enregistré est vide ou ne contient que des espaces, Mino refuse la reprise avant de contacter Codex. À l’ouverture, Codex doit fournir un identifiant non vide. À la reprise, il doit renvoyer exactement l’identifiant demandé.

Si cette vérification échoue, la tentative s’arrête avec `thread_refused` avant `turn/start`. Le fil enregistré reste intact et le permis est libéré. La tentative compte dans la limite de la mission. La personne peut redemander une reprise tant que cette limite le permet. Mino n’ouvre pas un autre fil à la place d’une session disparue.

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
