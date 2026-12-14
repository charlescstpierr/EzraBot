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

Quand une version stable plus récente existe, un petit bouton **Mettre à jour** apparaît dans l'en-tête, à gauche de « ··· ». Il n'y a ni fenêtre imposée ni bandeau. La bulle du bouton nomme la version cible, au survol comme au clavier (Tab, puis Entrée ou Espace ; Échap masque la bulle).

1. Un clic télécharge le paquet et sa signature. La progression s'affiche dans le bouton ; **Annuler** l'arrête.
2. **Vérification…** : l'application contrôle la signature Ed25519 et l'empreinte SHA-256 du fichier. Ensuite, `dpkg-deb --field` lit le fichier de contrôle du paquet : `Package` doit être `ezrabot`, `Version` exactement la version signée et `Architecture` `amd64`. Un paquet non signé, signé par une autre clé, d'une autre version, altéré ou illisible est refusé avant toute installation.
3. **Installation…** : `dpkg-query` est relu juste avant. Si cette version est déjà installée, le bouton passe à **Redémarrer**. Si une version plus récente est installée, ou si la version installée est illisible, rien n'est ouvert. Sinon le paquet s'ouvre dans l'installateur d'Ubuntu (App Center, par `xdg-open`). Ubuntu demande le mot de passe. L'application n'exécute jamais `sudo`. À partir de là, **Annuler** disparaît : seule la fenêtre d'Ubuntu peut renoncer. Un autre clic n'ouvre pas un second installateur.
4. **Redémarrer** : dès que `dpkg-query` montre la nouvelle version, le bouton propose le redémarrage. Un clic ouvre toujours une question, même sans travail en cours : un travail peut commencer d'ici là, par exemple depuis le téléphone. La question compte les conversations, documents et missions actifs, ou dit que le serveur ne répond pas. **Plus tard** est le choix par défaut (Entrée, Échap) et garde le bouton ; un nouveau clic repose la question. Après la relance, la version installée est la version courante et le bouton disparaît.

Une panne réseau, un refus d'Ubuntu, un installateur fermé ou un délai dépassé affiche **Réessayer**. La version en place reste utilisable. **Réessayer** télécharge de nouveau et relit `dpkg-query` : si l'installation s'est terminée entre-temps, il propose directement **Redémarrer**. Un double clic ne lance qu'une installation. Le paquet ne touche pas aux données de `~/.local/share/ezrabot` : conversations, réglages et coffre restent en place.

Règles de choix :

- la liste vient de `https://api.github.com/repos/charlescstpierr/EzraBot/releases`, vérifiée 15 s après le démarrage, puis toutes les 6 h, sans bloquer la fenêtre ni le chat ;
- seule compte une release publiée, ni brouillon ni préversion, au tag exact `vX.Y.Z`, plus récente que la version en cours, avec `ezrabot_X.Y.Z_amd64.deb` et `ezrabot_X.Y.Z_amd64.deb.sig`. Les archives de preuves (`preuves-…`, `evidence-…`, `proofs-…`) sont ignorées, même publiées après la vraie release ;
- l'application construit elle-même les adresses de téléchargement. La page ne fournit ni adresse ni chemin ;
- une release plus ancienne que la version déjà installée sur le disque n'est pas proposée ;
- requêtes bornées : 15 s pour la liste et la signature, 20 min pour le paquet, 60 s sans données au plus ; 30 min pour l'installation.

Le bouton n'existe que dans le paquet installé par `dpkg`, sur Ubuntu amd64, avec la clé publique de release intégrée au paquet (voir [release.md](release.md)). L'exécutable lancé doit être `/opt/ezrabot/ezrabot`, une fois les liens résolus : une copie extraite du paquet ailleurs n'a pas de bouton. Le paquet appelle `/usr/bin/dpkg-query`, `/usr/bin/dpkg-deb` et `/usr/bin/xdg-open` par leur chemin complet. Sans ces conditions, le journal note `update-disabled` avec sa raison et rien ne s'affiche. Chaque téléchargement va dans un nouveau sous-dossier de `…/updates` (0700, fichier 0400 une fois complet) : un fichier déjà remis à l'installateur n'est jamais remplacé. Un téléchargement refusé ou annulé est effacé ; `…/updates` est vidé au premier téléchargement de chaque lancement.

Le journal note `update-checked`, `update-state`, `update-install`, `update-control-refused`, `update-failed`, `update-cancelled`, `restart-asked`, `update-restart-deferred` et `update-restart`.

### Essayer avec des versions de test

Sans release officielle, une clé jetable et un faux GitHub local suffisent. Ne faites jamais cet essai avec la clé de release.

```sh
cd desktop
npm run sign:update -- keygen /tmp/ezrabot-test-key            # clé jetable hors du dépôt
EZRABOT_UPDATE_PUBLIC_KEY_FILE=/tmp/ezrabot-test-key/ezrabot-update.pub.pem npm run package:deb
sudo apt install ./dist-pkg/ezrabot_0.1.0_amd64.deb            # version de départ, sur une machine de test
# Passer "version" à 0.1.1 dans desktop/package.json, reconstruire avec la même clé, puis :
node scripts/sign-update.mjs sign --key /tmp/ezrabot-test-key/ezrabot-update.key dist-pkg/ezrabot_0.1.1_amd64.deb
node scripts/update-feed.mjs --deb dist-pkg/ezrabot_0.1.1_amd64.deb --port 8765 [--tamper] [--none] [--kbps 400]
EZRABOT_UPDATE_FEED=http://127.0.0.1:8765 ezrabot
```

`EZRABOT_UPDATE_FEED` n'accepte qu'une origine `http://127.0.0.1:<port>` ; toute autre valeur coupe le bouton. Le faux GitHub liste aussi les leurres à ignorer. `--tamper` change un octet du paquet servi, `--none` ne sert que les leurres. Le paquet garde sa clé : une clé donnée par l'environnement ne compte qu'en développement.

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
desktop/src/preload.ts   expose window.ezrabotDesktop = { version, platform }, gelé ; dessine le bouton de mise à jour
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
- Le rendu n'a ni `require`, ni `process`, ni IPC. Le préchargement expose un seul objet gelé, sans fonction.
- Le bouton de mise à jour vit dans le monde isolé du préchargement, dans une racine fantôme fermée de `#ez-desktop-update`. La page ne peut ni le lire ni le presser : seul un vrai clic ou une vraie touche (`isTrusted`) envoie `install`, `cancel` ou `restart` sur `desktop:update:action`. Le processus principal n'accepte ces messages que du cadre principal de la fenêtre, à l'origine du serveur.
- `will-navigate` et `will-redirect` refusent toute origine autre que `http://127.0.0.1:<port>` exact.
- `setWindowOpenHandler` refuse toute nouvelle fenêtre Electron. Un lien `https:` ou `http:` sans identifiants s'ouvre dans le navigateur du système. `file:`, `javascript:`, `data:` et les autres schémas sont refusés.
- Toute demande de permission de la page (caméra, micro, notifications…) est refusée. Les avis système viennent du processus principal.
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
