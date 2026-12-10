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

`MINO_DATA_DIR` de la session est ignoré : un shell de développement peut pointer vers une base personnelle. Seul `EZRABOT_DESKTOP_DATA_DIR` (chemin absolu) change la racine. Les tests s'en servent avec des données synthétiques.

Le serveur écoute sur `127.0.0.1:4318`. Ce port est distinct du `4317` de `npm start`, pour que les deux puissent tourner ensemble. `EZRABOT_DESKTOP_PORT` le change.

## Architecture

```
desktop/src/main.ts      cycle de vie : verrou d'instance, fenêtre, démarrage et arrêt du serveur
desktop/src/backend.ts   lance server/dist/src/main.js, lit ses événements JSON, l'arrête
desktop/src/server-guard.ts  chargé dans le serveur par --require
desktop/src/env.ts       dossier de données, port, moteurs, environnement du serveur
desktop/src/window.ts    BrowserWindow et ses garde-fous
desktop/src/policy.ts    règles de navigation, sans Electron, testées seules
desktop/src/preload.ts   expose window.ezrabotDesktop = { version, platform }, gelé
desktop/src/pages.ts     pages de démarrage et d'erreur (URL data:)
```

Démarrage : `backend.ts` lance le serveur dans son propre groupe de processus. Il attend l'événement `ready` sur la sortie standard et vérifie l'adresse annoncée. La fenêtre charge ensuite cette adresse.

Arrêt : à la fermeture, s'il y a du travail en cours, une question s'affiche avant de fermer. Le travail en cours compte les conversations et documents actifs (`activeWorkIds` de `/api/diagnostics`) et les missions `queued` ou `running` (`/api/agents/view`). Ensuite, `SIGTERM` au serveur, qui ferme ses moteurs et écrit `stopped`. Après 15 s, `SIGKILL` au groupe. `SIGTERM` ou `SIGINT` reçu par l'application ferme sans question, même si la question est déjà ouverte. Le gestionnaire Node s'installe après le démarrage d'Electron : sinon celui de Chromium passe par la fermeture de la fenêtre et pose la question.

Aucun orphelin :

- le descripteur 3 du serveur est un tube vers l'application. Si elle meurt, même par `SIGKILL`, le tube se ferme et `server-guard.ts` arrête le serveur ;
- chaque processus du serveur hérite de `EZRABOT_DESKTOP_SERVER=<dossier>`. Au démarrage et à chaque fermeture de l'application, l'application recense ces processus et arrête les restes, même si le serveur est déjà mort. Ce recensement atteint aussi un moteur lancé dans son propre groupe. Il lit `/proc/<pid>/environ` en octets UTF-8 : un dossier avec accents est reconnu ;
- chaque lancement hérite aussi de `EZRABOT_DESKTOP_RUN=<identifiant>`. Si le serveur meurt sans arrêt demandé, même par `SIGKILL`, l'application arrête aussitôt les moteurs de ce lancement, et eux seuls.

L'environnement du serveur est une liste fermée : `HOME`, langue, dossiers XDG, mandataires, certificats, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`. Les clés de fournisseur, budgets, réglages téléphone ou événements, `NODE_OPTIONS` et `LD_PRELOAD` de la session ne passent pas.

## Frontière de sécurité

- `contextIsolation`, `sandbox` et `webSecurity` actifs. `nodeIntegration` et `webviewTag` désactivés. `allowRunningInsecureContent` refusé.
- Le rendu n'a ni `require`, ni `process`, ni IPC. Le préchargement expose un seul objet gelé, sans fonction.
- `will-navigate` et `will-redirect` refusent toute origine autre que `http://127.0.0.1:<port>` exact.
- `setWindowOpenHandler` refuse toute nouvelle fenêtre Electron. Un lien `https:` ou `http:` sans identifiants s'ouvre dans le navigateur du système. `file:`, `javascript:`, `data:` et les autres schémas sont refusés.
- Toute demande de permission (caméra, micro, notifications…) est refusée.
- Le serveur garde ses contrôles Host (421), Origin (403) et CSRF.

## Dépannage

| Message | Cause | Action |
| --- | --- | --- |
| « Le port 4318 est déjà utilisé » | un autre programme écoute | fermez-le, ou `EZRABOT_DESKTOP_PORT=4320 ezrabot` |
| « Les données d'EzraBot sont déjà ouvertes » | un autre serveur tient le verrou | fermez l'autre instance |
| « Le serveur d'EzraBot s'est arrêté au démarrage » | panne du serveur | ouvrez « Détails techniques », puis « Réessayer » |
| « Moteur de réponse introuvable » | ni `codex` ni `claude`, aucun fournisseur rétabli | installez-en un puis relancez, ou ajoutez un fournisseur dans Préférences → Gouvernance → Fournisseurs IA |
| `SUID sandbox helper … 4755` | `chrome-sandbox` sans setuid | réinstallez le paquet |

Journal : lancez `ezrabot` dans un terminal. L'application et le serveur écrivent des lignes JSON.

## Vérifier

```sh
npm run typecheck --prefix desktop
npm test --prefix desktop          # politique, environnement, préchargement, vrai serveur sous Electron
npm run smoke --prefix desktop     # vraie fenêtre sous xvfb-run, capture /tmp/ezrabot-desktop-smoke.png
npm run package:deb --prefix desktop
npm run verify:deb --prefix desktop  # dpkg-deb -I/-c, puis la vraie fenêtre depuis le paquet extrait, PATH=/usr/bin:/bin
```

Les contrôles visuels utilisent `--no-sandbox` : extrait sans `dpkg -i`, `chrome-sandbox` n'appartient pas à root. Le paquet installé n'en a pas besoin.
