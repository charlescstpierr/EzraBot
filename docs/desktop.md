# Application de bureau Ubuntu

EzraBot s'installe comme une application. On l'ouvre depuis le menu. Le serveur local démarre seul dans sa propre fenêtre. Aucun terminal, aucun `npm start`, aucun navigateur externe.

Cible vérifiée : Ubuntu 26.04 x86_64. Windows et macOS ne sont pas pris en charge.

## Installer

```sh
npm ci && npm ci --prefix server && npm run build   # serveur et client React
npm ci --prefix desktop
npm run package:deb --prefix desktop                # desktop/dist-pkg/ezrabot_0.1.0_amd64.deb
sudo apt install ./desktop/dist-pkg/ezrabot_0.1.0_amd64.deb
```

Le paquet installe :

- `/opt/ezrabot/` : le runtime Electron 45.3.2 (`ezrabot`), l'application (`resources/app`), le serveur compilé, ses modules de production, ses pages et ses ressources (`resources/server`) ;
- `/usr/bin/ezrabot` : lien vers `/opt/ezrabot/ezrabot` ;
- `/usr/share/applications/ezrabot.desktop` et l'icône `ezrabot` dans `hicolor`.

`postinst` met `chrome-sandbox` en `root:root 4755`. Sur Ubuntu, les espaces de noms non privilégiés sont restreints. Chromium se sert donc de ce programme pour isoler le rendu.

Le paquet n'exige ni `node` ni `npm` dans `PATH`. Le serveur tourne sur le Node 24 intégré à Electron (`ELECTRON_RUN_AS_NODE=1`).

## Prérequis du moteur

Pour que les bots répondent, installez la commande `codex` (ou `claude`) et connectez-vous. L'application la cherche dans `PATH`, puis dans `~/.local/bin`, `~/bin`, `~/.npm-global/bin`, `~/.bun/bin`, `~/.volta/bin` et `/usr/local/bin`. Sans aucun moteur, la fenêtre s'ouvre et un avis l'indique. Sans Codex mais avec Claude, le serveur utilise Claude. Autre choix : **Préférences → Gouvernance → Fournisseurs IA** ajoute une clé OpenAI, Anthropic ou Gemini, ou l'adresse d'Ollama ou de vLLM sur cet ordinateur, sans redémarrage. Chaque clé est chiffrée par le trousseau du système dans `<fournisseur>.key.enc` (voir [providers.md](providers.md)). L'avis vient après le démarrage du serveur : il reste absent seulement si le serveur a rétabli au moins un fournisseur. Une clé que le trousseau ne peut pas lire ne compte pas.

## Données

| Chemin | Contenu |
| --- | --- |
| `$XDG_DATA_HOME/ezrabot` (sinon `~/.local/share/ezrabot`) | racine, mode 0700 |
| `…/server` | `MINO_DATA_DIR` du serveur : bases SQLite, projets |
| `…/profile` | profil Chromium et verrou d'instance unique |
| `…/logs` | journal rotatif `ezrabot.log`, `.1`, `.2` (dossier 0700, fichiers 0600) |
| `…/desktop-settings.json` | réglages du bureau, mode 0600 |

Un seul dossier de données, un seul serveur : la fenêtre, la zone de notification et le démarrage à la connexion parlent au même processus.

`MINO_DATA_DIR` de la session est ignoré : un shell de développement peut pointer vers une base personnelle. Seul `EZRABOT_DESKTOP_DATA_DIR` (chemin absolu) change la racine. Les tests s'en servent avec des données synthétiques.

Le serveur écoute sur `127.0.0.1:4318`. Ce port est distinct du `4317` de `npm start`, pour que les deux puissent tourner ensemble. `EZRABOT_DESKTOP_PORT` le change.

## Arrière-plan et zone de notification

Fermer la fenêtre la cache : le serveur continue, les canaux et les missions aussi. L'icône EzraBot de la zone de notification propose :

- **Ouvrir EzraBot** (un clic sur l'icône fait de même) ;
- l'état du serveur : `Serveur prêt (port 4318)`, `Démarrage…`, `Redémarrage…` ou `Serveur arrêté` ;
- trois cases : **Rester en arrière-plan à la fermeture**, **Notifications système**, **Démarrer à la connexion** ;
- **Ouvrir le dossier des journaux** et **Quitter EzraBot**.

Un second lancement d'`ezrabot` ramène la fenêtre cachée. **Quitter EzraBot** pose la question du travail en cours, comme avant, et ramène la fenêtre pour la poser. `EZRABOT_DESKTOP_BACKGROUND=0` retire l'icône : fermer la fenêtre quitte. Sans affichage (`--ozone-platform=headless`), il n'y a pas d'icône non plus.

Sur Ubuntu, l'extension « Ubuntu AppIndicators » affiche l'icône. Sans elle, relancez `ezrabot` pour retrouver la fenêtre.

Réglages par défaut : arrière-plan oui, notifications oui, démarrage à la connexion non. La page les lit et les change par le même canal privé que le coffre (`desktop:settings:get`, `desktop:settings:set`, `desktop:logs:open`). Une case changée dans la zone de notification envoie `desktop:settings:changed` au serveur. Le serveur passe à une nouvelle révision, et la fenêtre Préférences ouverte relit les réglages, sans sondage. Un fichier de réglages corrompu, trop grand ou lié ailleurs redonne les valeurs par défaut.

**Démarrer à la connexion** écrit `$XDG_CONFIG_HOME/autostart/ezrabot.desktop` (sinon `~/.config/autostart/`), avec `Exec=… --hidden`. Ce lancement garde la fenêtre cachée dans la zone de notification. Décocher la case supprime le fichier.

## Redémarrage automatique

Si le serveur s'arrête sans qu'on le demande, l'application le relance après 1 s, puis 3 s, puis 10 s. Un échec au démarrage pendant cette reprise compte comme un nouvel arrêt. Après trois relances en moins de 60 s, la page d'erreur s'affiche avec **Réessayer**, qui remet le compte à zéro. La fenêtre glisse : seules les relances des 60 dernières secondes comptent, et une relance plus ancienne sort du compte. Le journal note `backend-restarting` (essai et délai) puis `backend-failed`.

## Notifications système

Quand la fenêtre n'est pas au premier plan et que **Notifications système** est cochée, l'application avertit :

| Événement | Titre | Silence après un avis |
| --- | --- | --- |
| approbation requise (`approval-needed`) | EzraBot — Approbation requise | 15 s par outil |
| canal en erreur (`channel`, `state: error`) | EzraBot — Erreur de canal | 60 s par canal |
| serveur relancé | EzraBot — Redémarrage du serveur | 30 s |
| serveur abandonné | EzraBot — Serveur arrêté | 30 s |

L'avis d'approbation part quand une proposition s'affiche sur le PC et attend une personne. Un tour qui échoue ou s'annule après sa proposition n'en donne aucun, ni une proposition qu'une règle approuve. L'avis d'un canal nomme le canal, jamais la raison : elle peut contenir un jeton. Un clic sur l'avis ramène la fenêtre. Ces avis viennent du processus principal ; la page n'a toujours aucune permission de notification.

## Journaux

Le bureau et le serveur écrivent dans `…/logs/ezrabot.log`, une ligne JSON par événement. Les lignes du bureau portent `source: "desktop"` et vont aussi sur la sortie standard. Les lignes JSON du serveur sont gardées telles quelles ; son texte libre devient `{ at, source: "server", text }`. Au-delà de 2 Mo, `ezrabot.log` devient `.1`, `.1` devient `.2`, l'ancien `.2` disparaît. L'écriture passe par une file en mémoire : elle ne bloque jamais la fenêtre. La file est vidée avant la sortie, 1 s au plus.

## Mise à jour depuis l'application

Le bouton **Mettre à jour** apparaît dans l’en-tête, près de « ··· ». Survolez-le ou utilisez Tab pour lire la version proposée. Échap masque la bulle. Entrée et Espace activent le bouton.

1. **Téléchargement.** Cliquez pour télécharger le paquet. Le bouton affiche la progression. **Annuler** arrête le téléchargement.
2. **Vérification.** EzraBot vérifie à nouveau la signature Ed25519 et compare la taille et l’empreinte SHA-256 du fichier aux valeurs signées. Il contrôle ensuite le nom, la version et l’architecture du paquet avec `dpkg-deb --field`.
3. **Installation.** EzraBot relit la version installée avec `dpkg-query`. Il retire l’offre si une version plus récente a pris sa place. Si une mise à jour reste nécessaire, `xdg-open` ouvre l’application associée aux fichiers `.deb`. Confirmez l’installation ou annulez-la dans cette fenêtre. Ubuntu gère les autorisations. EzraBot ne lance jamais `sudo`.
4. **Redémarrage.** Dès que `dpkg-query` confirme la version attendue, le bouton devient **Redémarrer**. Un clic demande toujours votre accord, car un travail peut démarrer entre-temps, notamment depuis le téléphone. La fenêtre indique le nombre de travaux actifs ou signale que le serveur ne répond pas. **Plus tard** est le choix par défaut. Le bouton reste disponible. Après la relance sur la nouvelle version, il disparaît.

Une panne réseau ou un échec d’ouverture de l’installateur affiche **Réessayer**. Si Ubuntu ne signale pas la fermeture ou l’annulation de l’installation, l’attente peut durer 30 minutes. Un nouvel essai vérifie de nouveau le paquet et la version installée. Les conversations, les réglages et le coffre restent dans `~/.local/share/ezrabot`.

### Comment EzraBot choisit la version

- L’application doit provenir du paquet Ubuntu amd64 et contenir la [clé publique de publication](release.md). Une fois les liens résolus, le chemin de l’exécutable doit être `/opt/ezrabot/ezrabot`. Une copie extraite ailleurs reste exclue.
- Quinze secondes après le démarrage, puis toutes les six heures, EzraBot consulte les 30 dernières [publications GitHub](https://api.github.com/repos/charlescstpierr/EzraBot/releases) en arrière-plan. Il ignore les brouillons, les préversions et les archives de preuves.
- Il cherche la version stable la plus récente au format `vX.Y.Z`, avec `ezrabot_X.Y.Z_amd64.deb` et sa signature `.sig`. Le processus principal construit les adresses et les chemins. Avant de proposer le téléchargement, il vérifie la signature du manifeste qui indique la version et le nom du fichier. Les champs internes du paquet ne sont accessibles qu’après le téléchargement.
- Chaque demande de liste ou de signature expire après 15 secondes. Le téléchargement du paquet dure au plus 20 minutes et s’arrête après 60 secondes sans données.
- Chaque tentative utilise un dossier privé distinct dans `…/updates` (0700, fichier 0400 une fois complet). EzraBot supprime le téléchargement annulé ou refusé. Au premier téléchargement après une relance, il vide ce répertoire.

Le journal note `update-checked`, `update-state`, `update-install`, `update-control-refused`, `update-failed`, `update-cancelled`, `restart-asked`, `update-restart-deferred` et `update-restart`.

### Essayer avec des versions de test

Sans release officielle, une clé jetable et un faux GitHub local suffisent. Ne faites jamais cet essai avec la clé de release.

```sh
cd desktop
keydir=$(mktemp -d)
npm run sign:update -- keygen "$keydir"
export EZRABOT_UPDATE_PUBLIC_KEY_FILE="$keydir/ezrabot-update.pub.pem"
npm run package:deb
sudo apt install ./dist-pkg/ezrabot_0.1.0_amd64.deb            # version de départ, sur une machine de test
# Passer "version" à 0.1.1 dans desktop/package.json dans une copie de test
npm run package:deb
node scripts/sign-update.mjs sign --key "$keydir/ezrabot-update.key" dist-pkg/ezrabot_0.1.1_amd64.deb
node scripts/update-feed.mjs --deb dist-pkg/ezrabot_0.1.1_amd64.deb --port 8765

# Dans un second terminal, après avoir quitté la version de départ
EZRABOT_UPDATE_FEED=http://127.0.0.1:8765 ezrabot
```

`EZRABOT_UPDATE_FEED` n'accepte qu'une origine `http://127.0.0.1:<port>`. Toute autre valeur coupe le bouton. Le faux GitHub liste aussi les leurres à ignorer. `--tamper` change un octet du paquet servi, `--none` ne sert que les leurres. Seul le mode de développement lit la clé dans l’environnement au démarrage.

## Mode bureau

Le bouton du mode bureau est dans l’en-tête de la conversation, à côté de « ··· ». Il existe seulement dans la fenêtre de l’application. Il garde le même Bot et le même fil : les messages, le contexte et les réponses restent dans ce fil. Une bande au-dessus du champ de message indique le mode. **Quitter** ou le même bouton revient au chat normal.

Cette version est une conversation seulement :

- aucun outil, aucune lecture, aucun service connecté et aucune session du « Navigateur des Bots » ne sont proposés au Bot. Un appel d’outil forgé est refusé avant d’être examiné ;
- pas d’invitation `@`, pas de relecture, pas de document ;
- aucune vue de l’écran, aucun micro, aucun nouveau droit, aucun modèle externe. Observer, Guider et Agir restent trois droits séparés, tous fermés.

Fonctionnement :

- la page demande l’ouverture par `window.ezrabotDesktop.mode`, seulement après un vrai geste de la personne. Le processus principal accepte seulement le cadre principal de la fenêtre, à l’origine du serveur ;
- le processus principal demande au serveur, sur son canal IPC privé, d’ouvrir le mode pour ce Bot et ce fil. Le serveur vérifie lui-même que le fil est ouvert et que le Bot existe. Il garde une seule session, en mémoire, avec une référence aléatoire ;
- chaque message du mode cite cette référence. Le serveur l’accepte seulement de la session de la fenêtre de l’application, pour ce Bot et ce fil exacts. Sinon rien n’est envoyé ;
- le travail garde dans `origins.desktop_mode` la marque de la session, jamais la référence. Une relance, même depuis le téléphone, reste sans outil. Le même `requestId` avec et sans le mode est un conflit.

Le mode se ferme quand la personne le quitte, après 30 minutes sans message, quand le fil est archivé ou le Bot supprimé, quand le moteur du Bot change, quand un autre fil s’ouvre, quand la fenêtre se cache, se ferme, change de page ou plante, quand l’écran se verrouille ou que l’ordinateur se met en veille, et quand le serveur s’arrête. Rien ne le rouvre seul : après un redémarrage, l’ancienne référence est refusée. Le journal note `desktop-mode-entered` et `desktop-mode-ended` avec la raison, jamais la référence.

## Architecture

```
desktop/src/main.ts      cycle de vie : verrou d'instance, fenêtre, zone de notification, démarrage, reprise et arrêt du serveur
desktop/src/backend.ts   lance server/dist/src/main.js, lit ses événements JSON, sert le coffre et les réglages du bureau, l'arrête
desktop/src/tray.ts      icône et menu de la zone de notification
desktop/src/logger.ts    journal NDJSON rotatif, sans Electron
desktop/src/desktop-settings.ts  réglages du bureau et entrée autostart XDG, sans Electron
desktop/src/restart-policy.ts    délais de reprise après un arrêt inattendu, sans Electron
desktop/src/notifications.ts     choix et anti-répétition des avis système, puis leur affichage
desktop/src/server-guard.ts  chargé dans le serveur par --require
desktop/src/env.ts       dossier de données, port, moteurs, environnement du serveur
desktop/src/window.ts    BrowserWindow et ses garde-fous
desktop/src/policy.ts    règles de navigation, sans Electron, testées seules
desktop/src/preload.ts   expose window.ezrabotDesktop = { version, platform }, gelé et dessine le bouton de mise à jour
desktop/src/updater.ts         machine à états de la mise à jour, sans Electron
desktop/src/update-release.ts  choix de la release et signature Ed25519, sans Electron
desktop/src/update-system.ts   conditions d'activation, dpkg-query, dpkg-deb et xdg-open
desktop/src/pages.ts     pages de démarrage et d'erreur (URL data:)
```

Démarrage : `backend.ts` lance le serveur dans son propre groupe de processus. Il attend l'événement `ready` sur la sortie standard et vérifie l'adresse annoncée. La fenêtre charge ensuite cette adresse.

Arrêt : en arrière-plan, fermer la fenêtre ne l'arrête pas (voir plus haut). En quittant, ou en fermant la fenêtre sans arrière-plan, s'il y a du travail en cours, une question s'affiche avant de fermer. Le travail en cours compte les conversations et documents actifs (`activeWorkIds` de `/api/diagnostics`) et les missions `queued` ou `running` (`/api/agents/view`). Si le serveur ne répond pas, le travail est inconnu, et la question s'affiche aussi. Ensuite, `SIGTERM` au serveur, qui ferme ses moteurs et écrit `stopped`. Après 15 s, `SIGKILL` au groupe. `SIGTERM` ou `SIGINT` reçu par l'application ferme sans question, même si la question est déjà ouverte. Le gestionnaire Node s'installe après le démarrage d'Electron : sinon celui de Chromium passe par la fermeture de la fenêtre et pose la question.

Aucun orphelin :

- le descripteur 3 du serveur est un tube vers l'application. Si elle meurt, même par `SIGKILL`, le tube se ferme et `server-guard.ts` arrête le serveur ;
- chaque processus du serveur hérite de `EZRABOT_DESKTOP_SERVER=<dossier>`. Au démarrage et à chaque fermeture de l'application, l'application recense ces processus et arrête les restes, même si le serveur est déjà mort. Ce recensement atteint aussi un moteur lancé dans son propre groupe. Il lit `/proc/<pid>/environ` en octets UTF-8 : un dossier avec accents est reconnu ;
- chaque lancement hérite aussi de `EZRABOT_DESKTOP_RUN=<identifiant>`. Si le serveur meurt sans arrêt demandé, même par `SIGKILL`, l'application arrête aussitôt les moteurs de ce lancement, et eux seuls.

L'environnement du serveur est une liste fermée : `HOME`, langue, dossiers XDG, mandataires, certificats, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `MINO_PODMAN_BIN`. Les clés de fournisseur, budgets, réglages téléphone ou événements, `NODE_OPTIONS` et `LD_PRELOAD` de la session ne passent pas.

## Frontière de sécurité

- `contextIsolation`, `sandbox` et `webSecurity` actifs. `nodeIntegration` et `webviewTag` désactivés. `allowRunningInsecureContent` refusé.
- Le rendu n'a ni `require`, ni `process`, ni IPC. Le préchargement expose un seul objet gelé : la version, la plateforme et les trois appels gelés du [mode bureau](#mode-bureau). Aucun autre appel ne passe.
- Le bouton de mise à jour vit dans le monde isolé du préchargement, dans une racine fantôme fermée de `#ez-desktop-update`. La page ne peut ni le lire ni le presser : seul un vrai clic ou une vraie touche (`isTrusted`) envoie `install`, `cancel` ou `restart` sur `desktop:update:action`. Le processus principal n'accepte ces messages que du cadre principal de la fenêtre, à l'origine du serveur.
- `will-navigate` et `will-redirect` refusent toute origine autre que `http://127.0.0.1:<port>` exact.
- `setWindowOpenHandler` refuse toute nouvelle fenêtre Electron. Un lien `https:` ou `http:` sans identifiants s'ouvre dans le navigateur du système. `file:`, `javascript:`, `data:` et les autres schémas sont refusés.
- Toute demande de permission de la page (caméra, micro, notifications…) est refusée. Les avis système viennent du processus principal.
- Le serveur envoie un cookie de session sur le canal IPC privé du processus qui l’a lancé. Le processus principal le place dans la fenêtre (`HttpOnly`, `SameSite=Strict`) avant de charger la page : la fenêtre s’ouvre déjà connectée. Le cookie ne passe ni par un fichier, ni par les arguments, ni par l’environnement, ni par le rendu, ni par le journal. Tout autre appel local reçoit 401 sans données. Un redémarrage du serveur ferme la session et en ouvre une nouvelle. Voir [adr/0002-session-pc.md](adr/0002-session-pc.md).
- Le serveur garde ses contrôles Host (421), Origin (403) et CSRF.

## Dépannage

| Message | Cause | Action |
| --- | --- | --- |
| « Le port 4318 est déjà utilisé » | un autre programme écoute | fermez-le, ou `EZRABOT_DESKTOP_PORT=4320 ezrabot` |
| « Les données d'EzraBot sont déjà ouvertes » | un autre serveur tient le verrou | fermez l'autre instance |
| « Le serveur d'EzraBot s'est arrêté au démarrage » | panne du serveur | ouvrez « Détails techniques », puis « Réessayer » |
| « Moteur de réponse introuvable » | ni `codex` ni `claude`, aucun fournisseur rétabli | installez-en un puis relancez, ou ajoutez un fournisseur dans Préférences → Gouvernance → Fournisseurs IA |
| `SUID sandbox helper … 4755` | `chrome-sandbox` sans setuid | réinstallez le paquet |
| la fenêtre fermée, pas d'icône | pas d'extension AppIndicators | relancez `ezrabot`, ou `EZRABOT_DESKTOP_BACKGROUND=0 ezrabot` |

Journal : menu de l'icône → **Ouvrir le dossier des journaux**, ou `~/.local/share/ezrabot/logs/ezrabot.log`. Lancé dans un terminal, `ezrabot` écrit aussi les lignes du bureau sur la sortie standard.

## Vérifier

```sh
npm run typecheck --prefix desktop
npm test --prefix desktop          # politique, environnement, préchargement, vrai serveur sous Electron
npm run smoke --prefix desktop     # vraie fenêtre sous xvfb-run : arrière-plan, reprise après panne, journal, capture /tmp/ezrabot-desktop-smoke.png
npm run smoke:update --prefix desktop  # bouton de mise à jour sous xvfb-run, faux GitHub, petits vrais .deb, faux dpkg-query et xdg-open, touches XTest dans la question : captures et vidéo dans /tmp (ou -- --out <dossier>)
npm run package:deb --prefix desktop
npm run verify:deb --prefix desktop  # dpkg-deb -I/-c, puis la vraie fenêtre depuis le paquet extrait, PATH=/usr/bin:/bin
```

Les contrôles visuels utilisent `--no-sandbox` : extrait sans `dpkg -i`, `chrome-sandbox` n'appartient pas à root. Le paquet installé n'en a pas besoin.

## Banc de mesure P0

Le banc de #282 mesure les parcours locaux avant tout choix de moteur. Il pilote un vrai Chromium sous Podman et la prise de main humaine sur une page fictive. Il n'appelle aucun modèle et ne change aucun comportement. Le code vit dans `server/test/bench/` et ses tests dans `server/test/bench.test.ts`.

### Scénarios

| Scénario | Opération chronométrée | Effet constaté |
| --- | --- | --- |
| `chromium.snapshot` | lecture de la page par le registre | réponse `ok` |
| `chromium.click` | clic du Bot sur `#go` | le compteur de la page |
| `takeover.cycle` | prise de main, clic sous bail, restitution avec lecture | le compteur de la page |

Le dernier relevé compare le nombre total de clics signalés par le pilote au compteur de la page. Il inclut les clics terminés après la limite et ceux dont la lecture de restitution a échoué. Ce total ne permet pas de détecter deux erreurs qui se compensent.

### Lancer

```sh
npm ci --prefix server && (cd server && npx tsc -p tsconfig.json)
export MINO_BROWSER_IMAGE=localhost/mino-chromium-test:latest
BENCH="node server/dist/test/bench/cli.js"
# main construit dans une autre copie, mêmes dépendances
$BENCH run --role base --probe off --product ../base/server/dist --out base-off.jsonl
$BENCH run --role candidate --probe off --out cand-off.jsonl
$BENCH run --role candidate --probe on --out cand-on.jsonl
$BENCH compare --mode release base-off.jsonl cand-off.jsonl
$BENCH compare --mode probe cand-off.jsonl cand-on.jsonl
$BENCH replay cand-on.jsonl --out cand-on-2.jsonl
```

Par défaut, un passage compte 5 essais d'échauffement puis 100 essais mesurés par scénario. `--product` désigne le `server/dist` d'une autre copie. Le banc reste le même pour main et la branche. `--inject delay:snapshot:1500@10` retarde un appel du pilote sur dix. `--inject error:click:0@20` fait échouer un clic sur vingt avant Chromium. `--inject timeout:snapshot:0@3` simule une expiration du pilote toutes les trois lectures, y compris à la restitution du bail. `--timeout-ms` fixe la limite d'un essai.

### Trace

La trace JSON Lines `ezra-bench/2` contient un en-tête, une ligne par essai et un bilan. Chaque durée vient de `process.hrtime.bigint()` dans un seul processus, nommé par `clockId` et `pid`. Le banc conserve des identifiants, des métadonnées techniques et des compteurs. Il ne consigne ni le contenu de la page ni les images. La validation contrôle la cohérence du fichier sans garantir son authenticité.

- L'en-tête porte le commit et l'empreinte du produit, la machine sans nom d'hôte ni compte, les versions de Node, Podman, Chromium et de l'image, le plan, l'étalonnage et les fonctions indisponibles.
- Le pied compte les essais, les échecs, les délais dépassés, les écritures de média sous les dossiers surveillés, les conteneurs restants et les effets.
- `check` et `compare` refusent une trace mélangée, dupliquée, incomplète ou mal formée. Ils refusent aussi un champ inconnu, une valeur hors liste et une trace qui contient le nom d'hôte, le compte ou le dossier personnel.
- Chaque erreur ou délai dépassé reste dans le dénominateur et compte au moins pour la durée limite dans les centiles. Le champ `ns` conserve la durée brute. Le code `driver-timeout` signale une expiration du pilote avant l’échéance du banc. L'opération doit finir avant l'essai suivant. Sinon la trace n'a pas de pied et reste refusée.

### Étalonnage

Avant chaque passage, le banc mesure la résolution de l'horloge, le coût d'un appel sondé à vide et le registre sur un pilote qui répond tout de suite. Il refait ensuite ce trajet avec un retard connu de 20 ms. `delayErrorP95Ns` donne le p95 des écarts absolus sur ce retard simulé. Les dix lectures du compteur à zéro dans `roundTripNs` encadrent chacune la réponse du pilote entre l’envoi et le retour. La même horloge mesure les deux instants. On ne soustrait jamais les horodatages de deux processus. La sonde enveloppe le pilote à la frontière Podman et DevTools. Elle ne compte que des appels et des durées.

### Comparer

`compare --mode release` apparie main et la branche, avec la même sonde. `compare --mode probe` apparie le même produit, sonde éteinte puis allumée. Le verdict exige la même machine, le même plan, les mêmes versions de Node, Podman et Chromium et la même image. Sinon il répond `incompatible`. Le seuil par défaut est un écart p95 de 5 ms par scénario. Tous les essais doivent réussir. Les injections de panne servent à contrôler le banc séparément. Elles ne touchent que les opérations mesurées ou en échauffement, jamais le relevé final ou le nettoyage. Il faut zéro écriture de média, zéro conteneur restant et tous les effets constatés. Un plan plus court que 5 + 100 donne `incomplete`, jamais `pass`.

### Fonctions indisponibles

- `gnome.selection` : main n'a pas encore le portail de #270. Le banc l'indique `portal-absent` en l'absence du module de partage. Quand celui-ci est présent, le scénario reste indisponible tant que son pilote de test manque. Le rejeu passera par la même trace. Il utilisera une session GNOME imbriquée et sans affichage, une fenêtre fictive et un bus D-Bus privé. Jamais le bureau, le bus de session, l'audio ou le profil de la personne.
- `lease.expiry` : l'expiration du bail sous charge attend le lot A.

### Limites

- Les mesures valent pour cette machine. Les caractéristiques matérielles et logicielles doivent correspondre. Deux PC de configuration identique ne peuvent pas être distingués.
- Les scénarios tournent par blocs, dans l'ordre du plan. Les passages ne sont pas alternés essai par essai.
- Sur une machine chargée, le p95 d'un seul passage de 100 essais varie de plusieurs millisecondes avec le même code. Faites au moins cinq paires par version en inversant l’ordre des sondes à chaque paire. Publiez chaque écart, sa médiane et son étendue. Signalez les dépassements même si la médiane respecte le seuil. Le champ `boundaryNs` montre si le temps se passe derrière le pilote.
- Pour un délai dépassé, `boundaryNs` ne compte que les appels déjà finis à la limite.
- La recherche de médias couvre les dossiers surveillés (celui de la trace et ceux indiqués par `--watch`) sur six niveaux. Elle compare les fichiers présents avant et après. Un fichier éphémère ou interne au conteneur peut lui échapper.
