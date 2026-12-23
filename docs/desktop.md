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

Le partage de fenêtre ajoute ces dépendances Ubuntu : `python3`, `python3-gi`, `python3-pil`, `gir1.2-glib-2.0`, `gir1.2-gstreamer-1.0`, `gstreamer1.0-pipewire` et `gstreamer1.0-plugins-base`. Le paquet installe l'auxiliaire dans `/opt/ezrabot/resources/app/helper/window-share.py`. `gir1.2-gst-plugins-base-1.0` n'est pas nécessaire : l'auxiliaire lit `appsink` par son signal d'action, sans `GstApp` ni `GstVideo`. GNOME envoie la fenêtre avec une marge transparente pour son ombre. L'auxiliaire reçoit chaque image en RGBA, retire seulement cette marge entièrement transparente, pose les pixels en partie transparents sur le gris du fond de l'aperçu, clair ou sombre selon le thème au début du partage, puis encode le JPEG avec Pillow (`python3-pil`). Le noir opaque et les bordures noires de la fenêtre restent. Une image dont la taille ne correspond pas à largeur × hauteur × 4 arrête le partage.

[Agir sur mon bureau](#agir-sur-mon-bureau) ajoute `libpipewire-0.3-0t64` (ou `libpipewire-0.3-0`) et installe son auxiliaire dans `/opt/ezrabot/resources/app/helper/desktop-pilot.py`. Il lit PipeWire directement par `ctypes` : GStreamer jette les tampons qui ne portent qu'un mouvement du pointeur, et le pilote en a besoin pour voir une main sur la souris.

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
- **Partager une fenêtre avec Ezra** et **Arrêter le partage** (voir « Partage d'une fenêtre ») ;
- **Afficher le widget** et **Arrêter le mode bureau** (voir « Widget du mode bureau ») ;
- **Ouvrir le dossier des journaux** et **Quitter EzraBot**.

Au lancement, la fenêtre s'affiche à son premier rendu ou, à défaut, à la fin du chargement de sa première page. Sous Wayland, une fenêtre cachée peut ne jamais faire de rendu : sans ce second signal, elle restait cachée jusqu'au lancement suivant (même symptôme que [Signal-Desktop#6740](https://github.com/signalapp/Signal-Desktop/issues/6740)). Un second lancement d'`ezrabot` ramène la fenêtre cachée. **Quitter EzraBot** pose la question du travail en cours, comme avant, et ramène la fenêtre pour la poser. `EZRABOT_DESKTOP_BACKGROUND=0` retire l'icône : fermer la fenêtre quitte. Sans affichage (`--ozone-platform=headless`), il n'y a pas d'icône non plus.

Sur Ubuntu, l'extension « Ubuntu AppIndicators » affiche l'icône. Sans elle, relancez `ezrabot` pour retrouver la fenêtre.

Réglages par défaut : arrière-plan oui, notifications oui, démarrage à la connexion non. La page les lit et les change par le même canal privé que le coffre (`desktop:settings:get`, `desktop:settings:set`, `desktop:logs:open`). Une case changée dans la zone de notification envoie `desktop:settings:changed` au serveur. Le serveur passe à une nouvelle révision, et la fenêtre Préférences ouverte relit les réglages, sans sondage. Un fichier de réglages corrompu, trop grand ou lié ailleurs redonne les valeurs par défaut.

**Démarrer à la connexion** écrit `$XDG_CONFIG_HOME/autostart/ezrabot.desktop` (sinon `~/.config/autostart/`), avec `Exec=… --hidden`. Ce lancement garde la fenêtre cachée dans la zone de notification. Décocher la case supprime le fichier.

## Partage d'une fenêtre

Sous GNOME Wayland, EzraBot peut afficher une seule fenêtre de l'ordinateur dans un aperçu local. Ezra ne reçoit rien : aucune image ne part vers le serveur, le modèle, le téléphone ou le disque. Le partage ne donne aucun droit au Bot, aucune entrée clavier ou souris et ne touche pas au navigateur des Bots.

**Commencer.** La barre de menus de la fenêtre EzraBot affiche toujours **Partage**, sans Alt. Cliquez sur **Partage**, puis sur **Partager une fenêtre avec Ezra**. Au clavier : Alt+P ouvre le menu, et Ctrl+Alt+P lance le partage directement. Le même choix existe dans le menu de l'icône de notification, si elle est visible. Le menu de la fenêtre fonctionne sans l'extension AppIndicators.

1. La fenêtre **Partage d'une fenêtre** s'ouvre d'abord, avec **Arrêter le partage** et la mention « Aperçu local, aucun envoi ». Son préchargement signale qu'il écoute le bouton **Arrêter**. Le processus principal vérifie l'émetteur, puis lance l'auxiliaire. Sans ce signal en 5 s, ou si l'aperçu ne se charge pas, plante, ne répond plus ou est fermé, rien d'autre ne démarre.
2. GNOME demande quelle fenêtre partager. EzraBot demande une seule fenêtre (`types=WINDOW`, `multiple=false`) et aucune restauration (`persist_mode=0`).
3. EzraBot vérifie la réponse de GNOME. Elle doit contenir un seul flux de type fenêtre (`source_type=WINDOW`). Un écran, deux flux ou un type absent arrêtent le partage avant toute image.
4. Le partage ne compte comme aperçu (`previewing`) qu'après la première image décodée et dessinée. Elle doit l'être dans les 5 s qui suivent la réponse de GNOME. Sinon, le partage s'arrête.
5. L'aperçu montre la dernière image, au plus quatre par seconde. Une seule image est en route vers l'aperçu à la fois. Les suivantes attendent que la précédente soit dessinée, et seule la plus récente est gardée. L’aperçu centre la fenêtre et l’agrandit jusqu’à deux fois sa taille sans la déformer. Une image entièrement transparente efface la précédente. Une image qui ne se décode pas arrête le partage. Les images restent en mémoire dans la fenêtre d'aperçu.

Une fenêtre immobile n'envoie pas de nouvelle image : GNOME n'en envoie qu'à chaque changement. Après la première, l'absence d'images n'arrête rien. Sur GNOME 50, un redimensionnement seul peut laisser une image intermédiaire jusqu'au prochain dessin de la fenêtre. La première image suppose que Mutter en envoie une au début du flux : sinon, le partage s'arrête après 5 s avec un message.

**Arrêter.** Chacun de ces gestes arrête le partage :

- **Arrêter le partage** dans l'aperçu, la case de fermeture de l'aperçu ou **Arrêter le partage** dans les menus ;
- **Arrêter le partage** au clavier : Ctrl+Alt+A ;
- l'indicateur de partage de GNOME, en haut de l'écran, même si EzraBot ne répond plus ;
- le verrouillage de l'écran, la mise en veille, cinq minutes sans clavier ni souris, selon le moniteur d'inactivité de GNOME (`org.gnome.Mutter.IdleMonitor`, `AddIdleWatch`) ;
- la fermeture d'EzraBot, la fermeture de la fenêtre principale sans arrière-plan, la perte du portail, de GNOME Shell seul, du service ScreenCast de Mutter ou du moniteur d'inactivité, la fin ou une erreur du flux, une panne de l'auxiliaire ou de l'aperçu.

Un arrêt demandé pendant le choix de GNOME ferme aussi la demande en cours. L'aperçu et ses images disparaissent aussitôt. L'auxiliaire ferme la session du portail. S'il ne finit pas en 1 s, il reçoit `SIGKILL`. Le portail ferme alors la session, car l'auxiliaire quitte le bus. Rien ne reprend au lancement suivant : chaque partage repasse par le choix de GNOME.

**Refus.** EzraBot n'ouvre rien et explique la cause si la session n'est pas GNOME sous Wayland, si un composant manque, si le portail ne propose pas de fenêtre seule ou est trop ancien (version 4 minimum), si GNOME Shell ne peut pas arrêter le partage de son côté, si le moniteur d'inactivité de GNOME ne répond pas, ou si l'aperçu ne peut pas s'ouvrir (`--ozone-platform=headless`). Le journal note `share-state` (`idle`, `selecting`, `previewing`, `stopping`), `share-step` (`helper`, `dialog`, `stream`, `live`) et `share-ended` avec la raison, jamais le titre ni le contenu d'une fenêtre.

**Arrêt indépendant par GNOME.** GNOME Shell affiche son propre indicateur de partage, avec un arrêt, pour chaque capture de Mutter (`js/ui/status/remoteAccess.js`). Aucune API D-Bus ne dit si cet indicateur est visible. Avant le choix, l'auxiliaire exige donc une réponse réelle, pas seulement un nom présent sur le bus : `ShellVersion` de `org.gnome.Shell` et `Version` de `org.gnome.Mutter.ScreenCast`. Pendant le partage, il surveille séparément le portail, GNOME Shell, le service ScreenCast de Mutter et le moniteur d'inactivité. La perte d'un seul arrête le partage. Limite : une extension ou un mode de GNOME Shell qui masque l'indicateur passe ce contrôle. **Arrêter** dans l'aperçu et les menus d'EzraBot restent disponibles.

**Fonctionnement.** Le processus principal lance `/usr/bin/python3 -I helper/window-share.py`. Cet auxiliaire parle au portail [ScreenCast](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html) par Gio et lit PipeWire par GStreamer. Il ne reçoit que le bus de session, l'identité du bureau, `HOME` et la langue. `PYTHONPATH`, `GST_PLUGIN_PATH` et `LD_PRELOAD` ne passent pas. Sa sortie standard porte des messages de taille fixe. Tout message inattendu arrête le partage. La fermeture de son entrée standard vaut un arrêt : il s'arrête aussi si EzraBot meurt.

## Agir sur mon bureau

Sous GNOME Wayland, après l'accord de la personne dans la fenêtre de GNOME, le pilote du bureau voit un écran et envoie de vrais gestes de souris et de clavier, dans toutes les applications. Il passe par les portails [RemoteDesktop](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html), [ScreenCast](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html) et [GlobalShortcuts](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.GlobalShortcuts.html). Le Bot le commande avec l'[outil « bureau »](#outil-bureau), et seulement depuis une demande du [mode bureau](#mode-bureau).

**Commencer.** Menu **Mode bureau** de la fenêtre EzraBot (Alt+M), puis **Agir sur mon bureau…**. Le même choix existe dans le menu de l'icône de notification.

1. La fenêtre **Le Bot agit** s'ouvre d'abord, avec **Arrêter**. Son préchargement signale qu'il écoute le bouton. Sans ce signal en 5 s, rien d'autre ne démarre.
2. L'auxiliaire vérifie, avant toute question, que GNOME Shell et le service ScreenCast de Mutter répondent (arrêt indépendant par l'indicateur de GNOME), que le portail RemoteDesktop est en version 2 au moins avec clavier et pointeur, et que ScreenCast offre un écran entier et la position du pointeur en métadonnées. Sinon : refus avec un message, aucune question.
3. Il demande à GlobalShortcuts le raccourci d'arrêt **Ctrl+Alt+B** et le raccourci **Ctrl+Alt+O**, qui [confirme un geste sensible](#confirmer-un-geste-sensible). GNOME peut refuser l'un ou l'autre : la session continue. La fenêtre **Le Bot agit** dit si le raccourci d'arrêt manque.
4. GNOME affiche sa fenêtre de partage et de contrôle à distance. EzraBot demande clavier et pointeur (`types=3`), un seul écran (`types=MONITOR`, `multiple=false`), le pointeur en métadonnées (`cursor_mode=METADATA`) et aucune restauration (`persist_mode=0`). Aucun jeton n'est gardé : l'accord est demandé à chaque session. L'attente de la personne n'a pas de limite.
5. La réponse doit donner clavier et pointeur, et un seul flux de type écran. Une fenêtre, deux écrans ou un refus : aucun geste, un message.
6. La session ne compte comme ouverte qu'après la première image, dans les 5 s. Elle reçoit alors un identifiant aléatoire nouveau (`instance`).

**Image et gestes.** Le pilote garde en mémoire la dernière image complète de l'écran et la position du pointeur. Une demande d'image renvoie un JPEG (qualité 70) réduit pour le Bot, son nom (`image`), la taille de l'écran en pixels, la position du pointeur, l'âge de l'image et l'échelle (taille logique donnée par GNOME). Le JPEG tient dans 1456 × 768 pixels et n'est jamais agrandi. L'auxiliaire garde l'image complète pour la comparaison de `seen`. Les coordonnées d'un geste sont des pixels de l'écran complet : c'est l'espace que Mutter utilise pour un flux d'écran, quelle que soit l'échelle. Gestes possibles :

- déplacer le pointeur à une position absolue ;
- cliquer à gauche, à droite, ou double-cliquer à gauche ;
- faire défiler, au plus 20 crans ;
- presser une combinaison de 1 à 4 touches ordinaires (Ctrl, Alt, Maj, Super, Entrée, Tab, Échap, flèches, F1 à F12, un caractère imprimable), sauf Ctrl+Alt+O et Ctrl+Alt+B, dans tout ordre et avec toute autre touche : ces touches sont à la personne (`reserved`) ;
- taper jusqu'à 200 caractères imprimables, accents compris (keysym Unicode), sans tabulation ni caractère de contrôle.

Un seul geste à la fois : un second geste pendant le premier est refusé, pas mis en file. Le serveur et l'application refusent un geste hors de l'image ou de forme inconnue avant tout envoi, et la session continue. Si un tel geste atteint quand même l'auxiliaire, l'auxiliaire arrête la session sans rien envoyer. Chaque appui est suivi de son relâchement. Le pilote ne connaît ni presse-papiers, ni commande, ni fichier, ni appel D-Bus d'une application.

**Refuser un geste si l'écran a changé (#469).** Entre l'image et le geste, une fenêtre peut bouger, se fermer ou en recouvrir une autre. Un geste peut donc nommer l'image qui a servi à le choisir, avec `seen`. Il part seulement si l'endroit visé ressemble encore à cette image. Sinon : aucune entrée, même pas un mouvement du pointeur, et la réponse est `refused` avec la raison `changed`. La session continue : le Bot lit une nouvelle image et choisit de nouveau.

```
image  { ok: true, image: "<16 caractères au hasard>", jpeg, width, height, … }
geste  { kind, …, seen?: { image, zone?: { x, y, width, height } } }
```

- **Le nom de l'image** est tiré au hasard à chaque image. Il ne vaut rien dans une autre session. L'auxiliaire garde les pixels des deux dernières images envoyées, car le serveur peut lire une nouvelle image entre l'accord de la personne et le geste. Une image inconnue, ou envoyée plus de 180 s avant la première entrée, donne `changed`. Les 180 s couvrent le choix du geste, la plus longue question (90 s) et l'accord (15 s).
- **L'endroit comparé.** Pour un geste de souris (déplacement, clic, défilement) : 160 pixels de chaque côté du point, et 80 au-dessus et au-dessous. Si cet endroit est presque vide, il s'agrandit jusqu'à montrer assez de détails pour voir une fenêtre bouger de 3 pixels, au plus jusqu'à l'écran entier. Pour un geste de clavier : la `zone` donnée, sinon l'écran entier, compté en carrés de 8 pixels. Un geste de souris peut aussi donner une `zone` : elle s'ajoute à la cible. Une zone hors de l'écran est refusée (`outside`).
- **Ce qui ne compte pas.** Le pointeur n'est pas dans l'image. Dans la cible (la `zone`, et 24 pixels au-dessus et au-dessous du point), presque rien ne peut changer : une différence de couleur de plus de 8 sur 255, sur un seul pixel, refuse le geste. Cela vaut aussi pour un curseur de texte et pour la teinte d'un bouton survolé. Autour de la cible, ou sur l'écran entier pour un geste de clavier sans `zone`, une différence de 24 ou moins ne compte pas, et une petite animation peut changer au plus 16 carrés de 8 pixels, soit 24 pixels sur 24. Dans le doute, le geste est refusé. Un texte écrit presque dans la couleur du fond (8 sur 255 ou moins) peut donc changer sans être vu.
- **Un endroit différent est comparé de nouveau** à chaque nouvelle image, pendant 1,3 s au plus. C'est un peu plus qu'une période du curseur de texte de GNOME (1,2 s) : le geste part quand le curseur est de nouveau comme dans l'image. Un vrai changement est donc refusé après 1,3 s, même si une vidéo envoie sans arrêt de nouvelles images.
- **Pourquoi l'image comparée est actuelle.** Mutter n'envoie une image que si l'écran change. Son silence ne prouve rien, et une réponse de Mutter sur D-Bus ne dit rien de la vidéo. L'auxiliaire met donc son flux en pause, puis le relance : à la reprise, Mutter redessine tout l'écran et envoie une image complète, même si rien n'a changé. Mutter écrit dans chaque image l'heure à laquelle il la commence. L'auxiliaire compare seulement une image commencée après la demande du geste. Sans cette image en 250 ms, il répond `changed`. Une image marquée corrompue ou incomplète ne compte pas.
- **La main pendant cette pause.** Mutter n'envoie pas la position du pointeur tant que le flux est en pause. La nouvelle image donne cette position : une main qui a bougé est vue avant tout envoi. Si cette image est faite plus de 100 ms après la demande, une main a pu bouger puis revenir sans être vue : le geste est refusé (`changed`), sans nouvel essai.
- **La dernière vérification.** La comparaison se fait à côté : pendant ce temps, l'auxiliaire entend tous les arrêts. Quand l'endroit est le même, il le dit à l'application (`ready`) et n'envoie rien. L'application demande alors un dernier mot au serveur. Le serveur relit le tour, le mode bureau, la session GNOME et le droit `desktop.act`, puis répond. L'application attend 250 ms au plus. Sans oui, le geste ne part pas : la raison est celle du serveur (`turn_over`, `no_session`, `no_right`), ou `no_word` si rien n'est arrivé. Après un oui, l'application vérifie de nouveau l'arrêt, son bail, l'accord de la personne et le clavier, puis répond `go` ou `drop` dans le même pas. L'auxiliaire envoie la première entrée dès qu'il lit `go`. Sans `go` dans les 500 ms après le début de l'image comparée, le geste est refusé (`changed`).
- **Ce qui reste possible.** Un changement qui arrive après l'image comparée n'est pas vu : pendant la comparaison, la dernière vérification et l'envoi du geste. La première entrée part au plus 500 ms après cette image, en général bien avant. Une saisie est comparée une seule fois, avant la première touche. Une annulation qui arrive après le oui du serveur ne retient plus le geste : il reste le trajet d'un message et l'envoi.
- **Pendant l'attente**, la veille de la main et tous les arrêts marchent. Le geste finit alors `refused`, sans rien envoyer.

Un geste sans `seen` part comme avant, sans comparaison ni dernier mot : rien n'attend entre la vérification du serveur et l'envoi. C'est permis, car un geste peut ne pas venir d'une image. L'[outil « bureau »](#outil-bureau) nomme l'image à chaque geste. Il exige aussi la fenêtre comme `zone` pour un geste sensible : sans elle, un chiffre qui change hors de la cible ne refuse pas le geste.

Seuils mesurés sur 359 cas fictifs (`desktop/test/pilot-place.py`), aux échelles 1, 1,5 et 2, avec zéro erreur :

| Ce qui arrive | Plus grande différence dans la cible (sur 255) | Carrés changés | Geste |
| --- | --- | --- | --- |
| rien | 0 | 0 | part |
| curseur de texte ou bouton survolé, hors de la cible | 0, ou sans cible | 3 au plus | part |
| animation de 16 ou 24 pixels hors de la cible, minute de l'horloge avec le curseur | 0, ou sans cible | 10 au plus | part |
| **un chiffre change, geste de clavier sans `zone`** | sans cible | 1 ou 2 | **part** |
| teinte d'un bouton survolé, dans la cible | 10 | 0 | refusé |
| petit texte très pâle dans la cible : un chiffre ou un point | 29 au moins | 1 à 5 | refusé |
| petit texte gris ou noir dans la cible : un chiffre ou un point | 91 au moins | 1 à 5 | refusé |
| curseur de texte dans la cible | 227 | 4 | attend, puis part ou refusé |
| une autre fenêtre devient active, geste de clavier sans `zone` | sans cible | 42 au moins | refusé |
| fenêtre déplacée de 1 pixel ou plus, recouverte ou fermée | 0 à 227 | 60 au moins | refusé |

Temps mesurés avec le faux portail et l'écran fictif, PC chargé, avant l'ajout du dernier mot du serveur. Cet aller-retour sur le canal privé n'a pas été mesuré :

| Mesure | p50 | p95 | Nombre |
| --- | --- | --- | --- |
| clic sans `seen` | 4 ms | 8 ms | 150 |
| clic avec `seen` (800×450) | 26 ms | 43 ms | 150 |
| touche avec `zone` (800×450) | 19 ms | 44 ms | 150 |
| de `ready` à la première entrée | 0,7 ms | 2,9 ms | 450 |
| comparaison seule, clic en 1920×1080 | 1,2 ms | 4,0 ms | 25 |
| comparaison seule, écran entier en 3840×2160 | 71 ms | 81 ms | 25 |
| attente d'un arrêt pendant la comparaison d'un écran 3840×2160 | 2,1 ms | 7,5 ms | 40 |
| clic dans un champ où le curseur clignote (600 ms visible, 600 ms caché) | 40 ms | 616 ms | 129 |

Dans cette dernière mesure, 53 clics sur 129 ont attendu plus de 100 ms, au plus 636 ms. Aucun n'a été refusé.

**Arrêter.** Chacun de ces événements arrête la session tout de suite, sans nouveau geste :

- la personne bouge la souris. Dès la première demande du Bot, le pointeur ne peut être qu'à la dernière position envoyée (à 2 pixels près) ou à la cible du mouvement en cours. Une autre position est une main : arrêt. Seule exception : pendant une [question à la personne](#confirmer-un-geste-sensible), sa souris est libre et aucun geste ne part. Un pointeur qui quitte l'écran partagé pour un autre écran est aussi une main : le Bot ne l'envoie jamais hors de l'image ;
- **Ctrl+Alt+B**, dans toutes les applications si GNOME a accepté le raccourci. Sinon, ce raccourci marche seulement quand une fenêtre d'EzraBot a le focus : c'est l'élément **Arrêter le Bot** du menu **Mode bureau** ;
- **Arrêter** dans la fenêtre **Le Bot agit**, sa fermeture, ou **Arrêter le Bot** dans les menus ou dans le [widget du mode bureau](#widget-du-mode-bureau) ;
- l'indicateur de GNOME, en haut de l'écran, même si EzraBot ne répond plus ;
- **Interrompre la réponse**, **Reprendre la main**, le carré rouge ou toute autre fin du mode bureau : voir [Arrêt et reprise de la main](#arrêt-et-reprise-de-la-main) ;
- le verrouillage de l'écran, la mise en veille ;
- la perte du serveur d'EzraBot, du portail, de GNOME Shell ou du service ScreenCast de Mutter, la fin du flux, la fermeture d'EzraBot ou de l'entrée de l'auxiliaire, la fermeture de sa sortie (vue à la prochaine écriture), une panne de l'auxiliaire ou de la fenêtre **Le Bot agit** ;
- un geste ou une image sans réponse en 15 s.

À l'arrêt, l'auxiliaire relâche, du dernier au premier, chaque touche et bouton qu'il a pressés, puis ferme la session RemoteDesktop, la session GlobalShortcuts et le flux. Le geste en cours finit `cut` (une partie a pu agir) ou `refused` (rien n'est parti) : il n'est jamais rejoué. Sa raison dit si la personne l'a coupé (`human`, `shortcut`), car la fin de la session (`ended`) arrive seulement après la fermeture. S'il ne finit pas en 1 s, il reçoit `SIGKILL` : le portail ferme alors ses sessions, car il quitte le bus, et Mutter retire ses périphériques virtuels.

**Droit d'agir et reçus (#272).** Côté serveur, un geste ne part que d'un tour qui répond au mode bureau encore ouvert, pendant une session GNOME ouverte, avec son propre droit `desktop.act` (2 000 gestes par jour, budget `desktop`, déclaré seulement à côté de l'application de bureau). Dans une seule étape synchrone, le serveur vérifie le verrou du travail, prend une réservation, puis écrit le reçu `sent` (surface `desktop`, session `gnome`, `instance` et `approval_id` = la session approuvée dans GNOME). Il envoie alors le geste à l'application sur le canal IPC privé. La réponse termine le reçu :

| Réponse du pilote | Reçu | Raison |
| --- | --- | --- |
| geste envoyé | `unverified` | `sent` : l'image suivante montre l'effet |
| refusé (occupé, hors de l'écran, pas de session, la personne a la main, droit expiré, touches réservées, clavier dans une fenêtre d'EzraBot, écran changé depuis l'image) | `refused` | la raison (`held`, `expired`, `reserved`, `focus`, `changed`…) |
| retenu par le dernier mot du serveur, ou sans réponse à temps : rien n'est parti | `refused` | `turn_over`, `no_session`, `no_right`, `no_word` |
| coupé par un arrêt | `unknown` | `human` (souris reprise), `shortcut` (**Ctrl+Alt+B**), sinon `cut` |
| auxiliaire mort avant le `go` d'un geste avec `seen` : rien n'est parti | `refused` | `helper_exit` |
| auxiliaire mort dans les autres cas, canal perdu, aucune réponse en 20 s | `unknown` | `helper_exit`, `link`, `timeout` |

Un reçu `unknown` bloque les gestes de ce travail sur le bureau jusqu'à ce que la personne vérifie l'écran et débloque sur le PC. Le reçu garde seulement le type du geste (`move`, `click`, `double_click`, `right_click`, `scroll`, `keys`, `type`), jamais le texte, les touches, la position ni l'image. Un geste nomme la session GNOME pour laquelle il a été décidé : après un nouvel accord, l'ancien est refusé. Lire l'image ne bouge rien et ne laisse pas de reçu. Elle reste en mémoire, jamais dans un fichier, le journal ou le fil.

**Les clics du Bot ne valent pas l'accord de la personne (#443).** Les gestes du pilote sont de vraies entrées du système. Ils atteignent toute la session GNOME : la fenêtre d'EzraBot, et aussi un navigateur ouvert sur EzraBot. `isTrusted` ne les distingue pas des gestes de la personne. Le serveur refuse donc, tant que le pilote n'est pas au repos, les décisions venues du PC. Le refus dit : « Le Bot agit sur le bureau. Arrêtez-le, puis décidez. » La page du PC l'affiche à l'endroit de la décision. Le panneau « Navigateur des Bots » reçoit en plus le code `pilot_busy`. Rien n'est gardé : après l'arrêt, la personne refait sa décision.

Les listes sont dans `server/src/pc-decisions.ts`. Chaque type de commande et chaque route du PC est dans une seule liste : décision ou ouverte. Un test échoue si un nouveau type de commande n'est dans aucune liste, ou dans les deux. Un autre test vérifie de la même façon chaque route de la liste des routes publiques. Une écriture vers une route qui n'est dans aucune liste est refusée pendant une session. La règle choisie est la sûreté d'abord : est ouvert seulement ce qui ne donne au Bot rien de plus que le texte tapé par la personne. Tout le reste est une décision :

- répondre à une proposition, oui ou non : action d'un service (`tools.approve`, `tools.refuse`, `tools.report.retry`), publication, document proposé, geste de « Navigateur des Bots » en attente du PC ; demander une publication ; accepter le travail d'un Bot ;
- débloquer un geste à l'effet inconnu, ou les messages inconnus d'un canal ;
- changer un droit dans un sens ou dans l'autre : accès d'un Bot à un service, règle d'approbation, compétence, session de navigateur donnée à un fil, droit de lecture d'un abonnement, dossier retiré à un Bot ;
- prendre la main dans « Navigateur des Bots », et chaque clic ou touche envoyé sous cette main : ces entrées vont au navigateur des Bots sans approbation. La personne peut encore mettre la session en veille ou la fermer ;
- changer de Bot actif : un canal qui ne nomme aucun Bot donne ses messages au Bot actif. Pendant une session, un clic sur un autre Bot ouvre son fil, mais le serveur garde l'ancien Bot actif. Le refus s'affiche dans le message d'erreur général de la page ;
- tout changement de Gouvernance : budgets, clés, fournisseurs, modèle de décision, intégrations, canaux (sauf leur arrêt), téléphones et clés d'accès, réglages du bureau ;
- la configuration d'un Bot : le créer, changer son nom, ses consignes, son moteur ou son modèle (le modèle choisit le budget dépensé), ses souvenirs et sa mémoire Honcho ;
- ce qui lance ou élargit le travail d'un Bot sans message : créer, modifier, activer ou reprendre une routine ; activer ou reprendre les bilans ou un abonnement ; créer, relancer, accepter ou financer une mission ; ajouter un dossier ou changer sa commande de contrôle ; faire continuer un document (`task.continue`). Modifier une routine active change son texte, ses dates et son plafond, et la routine reste active ;
- activer ou reprendre la mémoire Honcho d'un Bot ;
- une suppression : Bot, données, mémoire, souvenir, routine ;
- le profil et les préférences de la personne : son nom, sa photo, les visuels dans les réponses.

Restent possibles : écrire et envoyer un message, modifier le texte d'un document, joindre un fichier, lire, créer, renommer ou archiver un fil, relancer la même demande après un échec (`work.retry` relance seulement un travail dont la suite est une relance), et tout arrêt, pause ou annulation. Rendre la main au Bot dans « Navigateur des Bots » reste aussi possible : fermer le panneau ou changer de session la rend déjà, et chaque geste du Bot y attend encore l'accord du PC, qui est une décision.

Le menu de la zone de notification suit la même règle. Ses cases « Rester en arrière-plan à la fermeture », « Notifications système » et « Démarrer à la connexion » changent les réglages du bureau : tant que le pilote n'est pas au repos, un clic ne change rien et la case reprend la valeur enregistrée.

L'application dit au serveur l'état du pilote sur le canal privé, à chaque changement et à chaque nouveau canal : `desktop:pilot:state { kind, instance, cause? }`. `cause` dit en code ce qui arrête la session ([trace](#trace-des-gestes)). Le serveur garde seulement les codes de `DESKTOP_REASONS` ; tout autre code compte comme absent. Le pilote compte comme actif dans les états `consenting` (accord de GNOME en attente), `acting` et `stopping`. `idle` arrive seulement après la sortie de l'auxiliaire : plus aucune entrée ne peut partir. Règle de sûreté :

- avant le premier état de l'application, le pilote compte comme actif ;
- si le canal se perd alors que le pilote n'était pas au repos, le serveur garde l'état actif jusqu'à sa fin. Ce processus ne reçoit plus jamais rien de l'application : le canal IPC de Node ne se rouvre pas. Le canal se perd quand l'application meurt ; le tube de vie (descripteur 3) arrête alors aussi le serveur en 15 s au plus. Un nouveau serveur apprend l'état réel au branchement de son canal ;
- si le canal se perd au repos, les décisions restent possibles : sans canal, ce serveur ne peut envoyer aucun geste.

Le téléphone et les canaux de discussion ne sont pas touchés. Ils passent par leurs propres serveurs, depuis un autre appareil : le pilote ne voit et ne touche que l'écran de ce PC. Un téléphone appairé qui serait en fait un navigateur de ce PC échappe à cette règle.

**Débloquer un geste du bureau (#444).** Dans la fenêtre de l'application de bureau, le chat montre sous les derniers messages chaque geste du bureau sans réponse fiable d'une demande de ce fil : son type, son heure, la demande, et « sans réponse fiable, il a peut-être agi ». La personne vérifie l'écran, puis clique **J'ai vérifié l'écran : débloquer**. Le verrou est levé une seule fois. Le reçu reste : même état `unknown`, même raison, mêmes heures, même débit. Le geste n'est pas refait et rien ne part vers le bureau. Le Bot peut ensuite envoyer un nouveau geste, avec un nouveau reçu. Le chat dit « Débloqué. Le reçu reste. Le geste n'a pas été refait. » jusqu'au changement de fil.

- `GET /api/desktop/gestures` : les reçus `unknown` du bureau qui bloquent encore leur travail (`id`, `workId`, `action`, `state`, `sentAt`, `endedAt`, `locked`).
- `POST /api/desktop/gestures/unlock`, corps `{ receiptId }` (Zod strict) : `200 { ok, receipt, receipts }`, avec le reçu relu après le déblocage. `404` pour un reçu inconnu ou qui ne bloque plus rien, `422` pour un corps invalide, `405` pour une autre méthode. `409` avec « Le Bot agit sur le bureau. Arrêtez-le, puis décidez. » tant que le pilote n'est pas au repos : le déblocage est une décision de la personne (#443), jamais un clic du Bot. La lecture reste ouverte.

Seul le PC débloque. Les deux routes demandent la session du PC et son en-tête `x-mino-csrf`. Le `POST` demande aussi l'origine de la page. Le serveur du téléphone (`/m/…`) n'a pas ces routes, et aucun outil du Bot ne les appelle. Un navigateur ordinaire ne montre pas ces reçus : le pilote du bureau vit seulement à côté de l'application de bureau. Chaque reçu écrit ou terminé, et chaque déblocage, donne une nouvelle révision de la vue : le chat relit alors la liste. Le journal note `desktop.gesture.unlock` avec son issue.

**Journal.** `pilot-state` (`idle`, `consenting`, `acting`, `stopping`), `pilot-step` (`helper`, `dialog`, `acting`, avec la taille de l'écran), `pilot-ended` avec la raison, `pilot-gesture` avec le type, l'issue et la raison. Jamais le texte tapé, les touches, une position, un chemin ou l'image.

**Fonctionnement.** Le processus principal lance `/usr/bin/python3 -I helper/desktop-pilot.py` avec le même environnement fermé que le partage. Ses commandes sont des lignes JSON sur l'entrée standard : `frame`, `gesture`, `hold`, `resume`, `stop`. Sa sortie porte des messages de forme fixe : `consenting`, `started`, `frame` suivi aussitôt de son JPEG, `done`, `held`, `confirm`, `pointer`, `armed`, `ended`. Tout message inattendu arrête la session. L'auxiliaire lit PipeWire par `libpipewire-0.3` (`ctypes`), à 30 images par seconde au plus : Mutter envoie une image complète à chaque changement de l'écran, et un tampon sans image à chaque mouvement du pointeur. Ce tampon suffit à voir une main.

**Limites.**

- GNOME sous Wayland seulement. Pas de X11, pas d'autre bureau.
- Le clavier va toujours à la fenêtre active. Juste après l'accord, ce peut être la fenêtre **Le Bot agit** : le Bot doit cliquer dans la fenêtre visée avant de taper. Tant qu'une fenêtre d'EzraBot a le clavier, le pilote refuse toute touche et toute saisie (`focus`).
- La fenêtre **Le Bot agit** est sur l'écran partagé : elle apparaît dans l'image.
- Une extension ou un mode de GNOME Shell qui masque l'indicateur de partage passe le contrôle d'arrêt indépendant.
- La comparaison avec l'image ne reconnaît pas le contenu. Hors de la cible, un petit changement de texte passe comme une petite animation : par exemple un nom d'une lettre différente au-dessus du bouton **Supprimer**. Une `zone` qui contient ce texte le voit.
- Un bouton qui change de teinte sous le pointeur, une infobulle, une vidéo ou une animation dans la cible donnent `changed` même si la fenêtre est la même. Le Bot doit alors lire une nouvelle image.
- Un curseur de texte qui apparaît peu à peu, ou qui arrête de clignoter, peut ne jamais redevenir comme dans l'image. Le geste est alors refusé, et une nouvelle image est nécessaire.
- La preuve que l'image est actuelle vient de la lecture des sources de Mutter 50.1 et d'essais sur un vrai PipeWire avec un écran fictif. Elle n'a pas été essayée avec un vrai Mutter ni dans une vraie session GNOME.
- La détection d'une main suppose que Mutter envoie la position du pointeur à chaque mouvement. Un mouvement de 2 pixels ou moins n'est pas vu.
- Avec plusieurs écrans, GNOME en partage un seul. Le pilote voit le pointeur quitter l'écran partagé, mais pas ses mouvements sur un autre écran. Si le pointeur est déjà sur un autre écran à la première demande du Bot, une main sur cet écran n'est pas vue tant que le Bot n'a pas ramené le pointeur sur l'écran partagé. Le clavier va alors à la fenêtre active, qui peut être sur l'autre écran.

## Confirmer un geste sensible

Pendant [Agir sur mon bureau](#agir-sur-mon-bureau), le Bot peut demander l'accord de la personne pour un seul geste exact (#458). La question s'affiche dans le [widget du mode bureau](#widget-du-mode-bureau). Le serveur choisit quand la poser : voir [Quels gestes demandent l'accord](#quels-gestes-demandent-laccord).

**Répondre.** Le widget passe devant les autres fenêtres si GNOME le permet. Il montre l'effet du geste (« Envoyer », « Publier », « Payer ou acheter », « Supprimer », « Installer », « Toucher à un mot de passe », « Changer un réglage » ou « Action sensible »), un résumé, le geste lui-même, puis **Refuser**, **Confirmer** et **Reprendre la main**. Le résumé vient du serveur. S'il est trop long pour l'écran, il défile et les boutons restent visibles. La ligne du geste est lue dans le geste : « Clic gauche », « Touches Ctrl + Entrée », ou « Saisie au clavier, 13 caractères, puis Entrée », jamais le texte.

1. Lisez la question. Les boutons s'ouvrent une seconde après l'affichage.
2. Choisissez **Confirmer** ou **Refuser**. Échap refuse. **Ctrl+Alt+O** confirme dans toutes les applications, si GNOME a accepté ce raccourci.
3. Lâchez la souris sur l'écran partagé. Le Bot continue quand le pointeur y est immobile depuis 0,7 s. Si la souris est sur un autre écran, le widget demande de la ramener.

Sans réponse en 60 s, le geste est refusé. La voix ne peut pas confirmer : un « oui » dicté reste un brouillon.

**Pendant la question.** Aucun geste ne part et aucune image n'est lue, pour aucun travail. Le serveur, l'application et l'auxiliaire refusent chacun de leur côté. La souris et le clavier de la personne n'arrêtent pas la session. Les autres arrêts marchent comme d'habitude, « arrête » [dit à la voix](#arrêter-le-bot-à-la-voix) compris, et la fenêtre **Le Bot agit** le dit. Le pilote passe par ces états (`desktop/src/pilot-confirm.ts`) :

| État | Ce qui se passe | Suite |
| --- | --- | --- |
| `none` | aucune question, les gestes partent | une demande du serveur |
| `holding` | l'auxiliaire arrête la veille de la main. Refus `busy` si un geste ou une image est en cours | l'auxiliaire répond `held` |
| `showing` | le widget dessine la question | question affichée en entier dans une fenêtre qui tient dans l'écran, ou refus `not_shown` après 3 s |
| `settling` | les boutons et le raccourci n'acceptent rien | 1 s |
| `open` | la personne répond | une réponse, ou refus `silence` après 60 s. Si une partie de la question sort de la vue, par exemple après un zoom, retour à `showing`. Les 60 s ne recommencent pas |
| `resuming` | l'auxiliaire attend un pointeur immobile 0,7 s sur l'écran partagé, puis reprend la veille là où il est | `armed`. Si la souris bouge encore après 5 s, ou n'est pas sur l'écran partagé, la session finit `human` |
| `approved` | un geste peut partir | le premier geste, quel qu'il soit, termine l'accord |

Tout arrêt de la session termine la question avec sa raison.

Chaque délai compte sur l'horloge, pas sur la seule minuterie : une réponse traitée après les 60 s vaut `silence`, même si l'application était bloquée.

**Pourquoi le Bot ne peut pas confirmer.** Ses clics et ses touches sont de vraies entrées du système. GNOME ne dit pas qu'elles viennent de lui. Quatre règles les écartent :

- la question commence seulement quand aucun geste n'est en cours, et aucun geste ne part avant sa fin ;
- le pilote refuse toujours Ctrl+Alt+O et Ctrl+Alt+B (`reserved`), dans l'application et dans l'auxiliaire ;
- Ctrl+Alt+O compte seulement si GNOME date l'appui après l'ouverture de la question et pas dans le futur. Un appui sans date, ou daté par une autre horloge, ne compte pas. Un signal en retard ne confirme donc ni cette question ni la suivante. La date est celle de `CLOCK_MONOTONIC`, coupée à 32 bits : le calcul tient compte du retour à zéro après 49,7 jours. GNOME répète le signal, avec une date neuve, tant que les touches restent pressées : l'auxiliaire ne transmet que le premier, et seulement pendant une question. Un nouvel appui compte seulement après le signal de relâchement de GNOME, jamais après un simple silence : un menu de GNOME peut suspendre les répétitions. GNOME ne donne pas ce signal si Ctrl ou Alt est relâché avant O. Le widget demande alors de presser le raccourci une fois en relâchant O en premier, puis encore une fois ;
- un clic, un toucher, Entrée ou Espace compte seulement si ce même appui a commencé sur ce même bouton, pendant que cette question était ouverte. Une autre touche ou un autre doigt n'y change rien. Un appui que le système annule, ou pendant lequel le widget perd le clavier, ne compte plus. Un clic sans appui connu est ignoré.

**L'accord.** Il vaut pour ce geste exact, dans cette session GNOME, une seule fois, pendant 15 s. L'application n'envoie pas le geste elle-même. Le serveur peut ainsi lire une nouvelle image entre l'accord et le geste, une seule fois : l'auxiliaire garde deux images. Un autre geste, un second essai, une nouvelle session ou un accord périmé : rien ne part. Le premier essai avec le bon identifiant, le bon tour et la bonne session use l'accord, même si le geste est ensuite refusé. Si personne ne peut plus s'en servir, le serveur le retire de l'application avec `withdraw`. Un geste ordinaire envoyé entre-temps termine aussi l'accord, car l'écran n'est plus celui que la personne a vu.

**Si l'écran a changé pendant la question.** L'accord vaut aussi pour l'image nommée par le geste (`seen`, voir [Agir sur mon bureau](#agir-sur-mon-bureau)). Le geste part seulement si l'endroit visé ressemble encore à cette image. Sinon : aucun geste, raison `changed`, et l'accord est usé. Le widget était devant pendant la question : il peut encore couvrir l'endroit visé juste après la réponse. Pour le premier geste après une question, l'auxiliaire compare donc pendant 1,5 s au plus (1,3 s pour les autres), et le geste part dès que l'endroit est de nouveau le même. Si le widget reste dessus, le geste est refusé.

**Gestes au clavier.** Un clic sur le widget lui donne le clavier. Les touches iraient alors dans le widget. Pour une combinaison de touches ou une saisie, **Confirmer** n'apparaît donc pas : la personne confirme avec Ctrl+Alt+O, depuis la fenêtre visée. Si GNOME a refusé ce raccourci, la demande est refusée tout de suite (`no_shortcut`). Si une fenêtre d'EzraBot a le clavier au moment de l'envoi, le geste est refusé (`focus`), comme tout geste au clavier.

**Passerelle du serveur.** `server/src/desktop-pilot.ts` donne deux méthodes à l'outil « bureau » :

- `confirm(claim, { gesture, effect, summary }, signal?)` pose la question. Réponse : `{ ok: true, approval, expiresInMs, text }`, ou `{ ok: false, reason, text }`. `effect` vaut `send`, `publish`, `pay`, `delete`, `install`, `password`, `setting` ou `other`. `summary` est une ligne de 1 à 160 caractères, avec au moins une lettre ou un chiffre, sans caractère invisible (U+2800 compris), sans espace au début ou à la fin et sans deux espaces de suite. Le serveur et l'application le vérifient. `signal` retire la question.
- `approved(claim, approval, signal?)` envoie le geste confirmé. L'appelant ne redonne pas le geste : il ne peut pas en envoyer un autre. La réponse et le reçu sont ceux d'un geste ordinaire, mais `approval_id` porte l'identifiant de la question.

Raisons d'un refus :

- la personne : `refused`, `silence` ;
- la question : `not_shown`, `no_shortcut`, `withdrawn`, `confirming` (une autre question attend), `busy`, `outside`, `reserved`, `invalid` ;
- le serveur : `no_right`, `no_session`, `locked_work` (un reçu `unknown` bloque ce travail), `turn_over`, `timeout` (90 s sans réponse de l'application), `link` ;
- l'arrêt de la session : `human`, `user`, `shortcut`, `voice`, `caution`, `interrupt`, `takeover`, `quit`, `locked`, `suspend`, `portal_closed`, `server_lost`, et les autres raisons de fin du pilote, avec `_` à la place de `-`.

```
serveur → app  desktop:pilot:confirm  { id, instance, gesture, effect, summary }
serveur → app  desktop:pilot:withdraw { id }
app → serveur  desktop:pilot:answer   { id, outcome: 'approved', expiresInMs } | { id, outcome: 'refused', reason }
serveur → app  desktop:pilot:gesture  { id, instance, gesture, approval? }
app → serveur  desktop:pilot:ready    { id }
serveur → app  desktop:pilot:leave    { id, refusal: null | raison }
```

La confirmation passe seulement par ce canal privé. Aucune route HTTP ne confirme un geste, et la règle de #443 ne change pas : les décisions prises dans la page du PC restent refusées pendant toute la session.

**Journal.** Le bureau note `pilot-confirm` avec l'état, l'effet, le type du geste et la raison. Le serveur note `desktop-confirm` avec l'effet, le type du geste et la raison. Jamais le résumé, le texte, les touches ni la position.

**Limites.**

- Il faut un widget ouvert, donc le mode bureau. Sans widget, la demande est refusée après 3 s (`not_shown`).
- Sous Wayland, GNOME décide de l'empilement. La page sait qu'elle est dessinée en entier dans sa fenêtre, pas qu'une autre fenêtre la recouvre. Une question recouverte finit en `silence`.
- Le widget et la fenêtre **Le Bot agit** annoncent Ctrl+Alt+O et Ctrl+Alt+B même si la personne a choisi d'autres touches dans GNOME.
- Si la personne a choisi d'autres touches dans GNOME, ou si la disposition du clavier place d'autres caractères sur ces touches, le pilote ne sait pas les refuser au Bot. Seule la date de l'appui protège alors la question.
- La date de l'appui vient de la lecture des sources de GNOME 50 (Mutter, GNOME Shell et son portail). Elle n'a pas été mesurée dans une vraie session. Si elle est fausse, Ctrl+Alt+O ne confirme rien et la question finit en `silence`.
- Mutter date une touche du Bot quand il la traite, pas quand le pilote l'envoie. Si Mutter reste bloqué plus d'une seconde, la date peut tomber après l'ouverture. Le refus de Ctrl+Alt+O couvre ce cas pour les touches annoncées.
- Si Ctrl ou Alt est relâché avant O, ou si un menu de GNOME est ouvert à ce moment, le raccourci attend. Il faut un appui de plus avant de confirmer la question suivante.
- Après Ctrl+Alt+O, l'auxiliaire attend un pointeur immobile. Il ne sait pas si Ctrl et Alt sont relâchés.
- Sous Wayland, le widget ne sait pas sur quel écran il est : le plus petit écran fixe sa taille. Sur un petit écran très agrandi (800×480 à 150 %), la question ne tient pas : elle est refusée avec `not_shown`. Ctrl+- dans le widget réduit sa taille.
- Un clic sur **Confirmer** donne le focus au widget. Certaines applications grisent alors leurs boutons : l'endroit visé ne ressemble plus à l'image, et le geste est refusé (`changed`). **Ctrl+Alt+O** laisse le focus à la fenêtre visée. Ce cas n'a pas été mesuré dans une vraie session GNOME.
- Un lecteur d'écran qui demande le clic lui-même, sans touche ni souris, ne répond pas à la question. Entrée, Espace et Échap marchent.
- Le contrôle `focus` ne voit que les fenêtres d'EzraBot. Si une autre application a pris le clavier, les touches y vont : le Bot doit vérifier la nouvelle image avant l'envoi.

## Outil bureau

En mode bureau, le Bot voit l'écran partagé et agit dessus, un geste à la fois (#472). Il a deux outils et aucun autre (`server/src/desktop-tools.ts`).

**Utiliser.**

1. Ouvrez le [mode bureau](#mode-bureau).
2. Choisissez **Agir sur mon bureau…** et partagez l'écran dans la fenêtre de GNOME.
3. Écrivez ou dictez la demande.
4. Répondez dans le widget si le Bot demande votre accord.

**Conditions.** Le serveur les lit au début du tour, à chaque appel, avant chaque image, après chaque attente et juste avant la première entrée d'un geste :

- la demande vient du mode bureau qui est encore ouvert. Une nouvelle session du mode, même sur le même fil, ne compte pas ;
- le tour court encore ;
- la session GNOME est celle qui était ouverte quand la personne a envoyé la demande. Une demande qui attend dans la file ne prend jamais une session plus récente. Sans session au moment de l'envoi, la demande n'a pas ces outils : partagez l'écran, puis écrivez de nouveau ;
- le droit `desktop.act` est accordé ;
- le modèle voit les images. Sinon, le refus arrive avant toute image et tout geste.

Un chat ordinaire, un téléphone, une mission, une routine et un événement n'ont jamais ces outils.

| Outil | Arguments | Réponse |
| --- | --- | --- |
| `desktop_look` | aucun | l'image, son nom et sa taille |
| `desktop_act` | toujours : `image`, `action`, `effect`, `target`. Selon `action` : `x`, `y` (`click`, `double_click`, `right_click`, `scroll`), `direction` et `amount` (`scroll`), `text` (`type`), `keys` (`keys`). Avec un effet : `zone` | ce qui est arrivé, puis l'image suivante |

- `image` est le nom de la dernière image reçue. Un autre nom est refusé.
- `effect` vaut `none` ou un des effets de [Confirmer un geste sensible](#confirmer-un-geste-sensible). Il n'a pas de valeur par défaut.
- `target` dit ce que le Bot vise, en 2 à 80 caractères, comptés sans les espaces en trop ni les caractères invisibles.
- `zone` est la fenêtre ou la boîte de dialogue qui montre ce qui va se passer. Ses quatre nombres sont entiers et elle commence dans l'image. Le serveur coupe ce qui dépasse. Il doit rester au moins 64 × 32 pixels de l'image du Bot, sinon l'appel est refusé.

**Image suivante.** Après un geste, le serveur lit l'écran toutes les 300 ms. Il rend l'image quand deux images de suite sont identiques, ou après environ 2 s : aucune nouvelle lecture n'est prévue plus tard. Si l'écran a changé avant le geste (`changed`), rien ne part : le Bot reçoit la nouvelle image et choisit de nouveau. Rien n'est rejoué. Si l'image manque après un geste, le texte dit que le geste est déjà parti.

**Coordonnées.** Le Bot donne des pixels de l'image réduite. Le serveur vise le centre de ce pixel et le convertit en pixels de l'écran complet. Une `zone` est arrondie vers l'extérieur. Un point hors de l'image est refusé.

| Écran | Image pour le Bot |
| --- | --- |
| 1920 × 1080, 2880 × 1620, 3840 × 2160 | 1365 × 768 |
| 2560 × 1600 | 1229 × 768 |
| 3440 × 1440 | 1456 × 609 |
| 800 × 450 | 800 × 450 |

L'image tient dans 1456 × 768 pixels pour qu'aucun moteur ne la réduise encore, car les clics seraient décalés. OpenAI ramène le petit côté à 768 pixels pour certains modèles. Claude réduit une image de plus de 1568 pixels ou de plus de 1568 carrés de 28 pixels.

**Limites d'un tour** (`server/src/desktop-rules.ts`). Les autres tours gardent 5 appels et 5 minutes.

| Limite | Valeur | Raison |
| --- | --- | --- |
| appels à `desktop_act` | 30 | trois fois une petite tâche de dix gestes |
| appels à `desktop_look` | 10 | chaque geste rend déjà une image |
| durée | 10 minutes | 15 s pour chacun des 40 appels |

Un appel refusé compte aussi. Le temps d'attente de la réponse de la personne ne compte pas dans la durée. Avec un fournisseur par API, chaque requête au fournisseur prend une place du budget du jour (200 par défaut), la première comprise. Plusieurs appels d'outils dans une même réponse du modèle comptent pour une seule requête. Un tour de 40 appels séparés en prend donc 41.

**Après un refus ou un silence**, aucun geste avec le même effet ne part jusqu'à la fin du tour, et aucune nouvelle question ne s'affiche pour lui. Si un geste a plusieurs effets, un seul effet déjà refusé suffit à le refuser. Le même geste reste refusé, même si le Bot change le nom de la cible ou l'effet. « Le même geste » veut dire : un clic à moins de 60 × 24 pixels du premier, ou les mêmes touches dans le même champ, tapées ou pressées. Une majuscule, Maj avec Espace, deux espaces, Ctrl+M ou un texte qui finit par Entrée ne font pas un geste nouveau. Presser au clavier un bouton refusé à la souris non plus.

**Une saisie, une action.** Si une saisie demande l'accord de la personne, elle presse Entrée une seule fois au plus, à la fin. Une saisie comme « oui, Entrée, non, Entrée » est refusée. Le Bot lit alors qu'il peut taper le même texte sans retour à la ligne : un brouillon dans « Écrire le message… » tient donc sur une ligne, car la règle ne sait pas si Entrée y envoie le message. La question dit « saisie, puis Entrée ».

**Mot de passe.** Le Bot n'en tape jamais, même avec un accord. Dans un champ de mot de passe ou de code, aucune touche qui écrit, colle ou rétablit un texte ne part. Tab, Échap, les flèches, Retour arrière et Suppr restent permis. Entrée demande l'accord. Un bouton comme **Afficher le mot de passe** se presse avec un clic, après un accord : la barre d'espace y est refusée.

**Quand le tour perd l'écran.** Le mode se ferme, la session GNOME change ou le droit `desktop.act` est retiré : le serveur ne lit plus aucune image pour ce tour. La suite dépend du moteur :

- **fournisseur par API** : EzraBot renvoie tout l'échange à chaque requête. La requête suivante part sans les images du bureau, et sans les échanges qui les suivent, saisies comprises. Le modèle lit que l'image a été retirée ;
- **Codex et Claude Code** : le programme garde son propre historique en mémoire pendant le tour. EzraBot ne peut pas en retirer une image déjà donnée. Le programme peut donc la renvoyer à son fournisseur jusqu'à la fin de ce tour. Aucune nouvelle image ni aucun nouveau geste ne part. Annulez le tour pour l'arrêter.

Dans tous les cas, une image déjà envoyée à un fournisseur ne peut pas être reprise.

**Ce qui est gardé.** L'image va au modèle et nulle part ailleurs : ni fichier, ni base, ni journal, ni fil. Le journal note `desktop-step` avec le tour, l'outil, l'action, l'effet et l'issue, jamais la cible, le texte, les touches ou une position. La base garde les mêmes codes et des durées : voir [Trace des gestes](#trace-des-gestes).

**Limites connues.**

- L'image va au fournisseur du modèle choisi, avec tout ce que montre l'écran partagé. La fenêtre **Le Bot agit** le dit avant l'accord dans GNOME, et le widget le dit dans **Envois** pendant la demande et tant que le pilote agit.
- Sur un écran 4K à l'échelle 1, un texte ordinaire mesure environ 5 pixels dans l'image : le Bot peut mal le lire. Il n'y a pas encore de vue agrandie.
- Pendant la préparation d'une image 4K, l'auxiliaire n'entend pas un arrêt : 109 ms (p50) et 194 ms (p95) sur un PC chargé, contre 69 et 156 ms sans la réduction (40 essais).
- La boucle complète n'a pas été essayée dans une vraie session GNOME (#393).

## Trace des gestes

Sous la réponse d'un tour qui a utilisé le bureau, le fil montre une ligne : le nombre de gestes, la durée, les questions et l'arrêt par la personne (#535). Un clic, Entrée ou Espace ouvre la liste, dans l'ordre. Si le tour n'a pas de réponse, la ligne est sous la demande. Elle arrive à la fin du tour. Un tour sans bureau ne montre rien.

La ligne existe seulement dans la fenêtre de l'application. Le téléphone et le Bot ne la lisent pas.

**Chaque étape** donne l'action, l'effet demandé à la personne, l'issue et la durée.

| Issue | Sens |
| --- | --- |
| image préparée | EzraBot a préparé une image de l'écran pour le modèle, sans geste |
| fait | le geste est parti |
| refusé | le geste n'est pas parti |
| interdit au Bot | le Bot voulait saisir un mot de passe ou un code secret : rien n'est parti |
| refusé, question non posée | la personne n'a pas vu de question : elle n'a pas pu s'afficher, ou la personne avait déjà refusé cet effet |
| accord refusé ou sans réponse | la personne a dit non, ou n'a pas répondu |
| écran changé, rien fait | l'écran n'était plus celui de l'image |
| arrêté par vous | la personne a repris la souris, utilisé le raccourci, ou demandé l'arrêt par un bouton ou à la voix |
| résultat inconnu | aucune réponse fiable : le geste a peut-être agi |

**Arrêt.** La ligne dit « arrêté par vous » seulement pour un acte connu de la personne : souris reprise, **Ctrl+Alt+B**, **Arrêter**, **Arrêter le Bot**, carré rouge, **Arrêter le mode bureau**, **Interrompre la réponse**, **Reprendre la main**, « arrête » dit à la voix, ou annulation dans le fil. Une panne, un verrouillage, la veille, la fermeture de l'application et un arrêt par prudence de la dictée n'en sont pas. Sinon, elle dit « contrôle du bureau arrêté pendant le tour ». Un code inconnu n'est jamais attribué à la personne. Une seule table, `server/src/desktop-reasons.ts`, donne le sens de chaque code. La cause reste gardée en code, et la commande plus bas l'affiche.

L'application donne la cause à côté de l'arrêt, en code seulement : `desktop:stop:cause`, juste avant [`desktop:stop`](#arrêt-et-reprise-de-la-main) (`user` un bouton ou une touche d'EzraBot, `voice` la voix, `caution` la prudence de la dictée), et `cause` dans l'état du pilote quand la session GNOME s'arrête (`shortcut`, `human`, `locked`, etc.). Un geste coupé par la souris ou par **Ctrl+Alt+B** le dit aussi dans son reçu : l'arrêt reste celui de la personne si le tour finit avant la fin de la session, ou si l'écran se verrouille entre les deux. Le geste garde « résultat inconnu ». Le genre de l'arrêt (`quit`, `interrupt`, `takeover`) ne dit jamais qui l'a demandé. Sans cause, ou avec une cause illisible, l'arrêt a le même effet et la ligne reste neutre. Un code inconnu n'est pas gardé : la commande affiche alors `closed`, ou le genre de l'arrêt. Si la personne arrête la session GNOME et que le mode se ferme ensuite, l'arrêt reste le sien.

**Liste incomplète.** Si l'écriture d'une étape échoue, un geste parti garde sa place dans la liste, avec une durée incomplète. Un appel sans reçu, comme une lecture de l'écran ou un refus, ne peut pas revenir. La ligne dit alors « liste incomplète ».

**Mesures.**

- La durée du tour va du début du tour à la fin du moteur. Le temps de réponse de la personne y est compris, et il est aussi donné à part.
- La durée d'un geste va de l'appel du Bot à l'image suivante, sans le temps de réponse de la personne.
- Le p50 et le p95 portent sur les gestes faits dont la durée est connue. Ce sont des durées mesurées (rang le plus proche), jamais une moyenne entre deux.
- « Images préparées pour le modèle » compte les images qu'EzraBot a jointes à ses réponses. EzraBot ne sait pas lesquelles le moteur a ensuite envoyées.
- Une question compte seulement si la personne y a répondu, l'a laissée passer ou l'a arrêtée.
- Les jetons et le coût viennent du moteur. S'il ne les donne pas tous, la trace dit « non fourni ».
- Si le serveur s'arrête pendant un tour ou un geste, la durée est dite « incomplète ». Elle n'est jamais devinée.

**Lire les mesures d'une tâche.** Quittez EzraBot, car il garde la base pour lui seul. Puis, dans le dépôt :

```bash
npm run measure:desktop --prefix server                          # le dernier tour, données de l'application installée
npm run measure:desktop --prefix server -- --json                # avec la liste des étapes
npm run measure:desktop --prefix server -- <tour> --data <dossier>
```

`<tour>` est l'`attemptId` de `desktop-step` dans le journal. `<dossier>` contient `mino.sqlite`. La commande lit la base sans rien y écrire.

**Ce qui est gardé** (version 40 de la base). Le [reçu](#agir-sur-mon-bureau) d'un geste reste la seule source de son action et de son issue. La table `desktop_steps` ajoute la durée, l'attente, l'effet, les appels qui n'ont rien envoyé, et la place de chaque étape parmi les reçus. `attempts` garde la durée du tour, son nombre d'appels et la cause de l'arrêt. Il n'y a que des codes et des durées : jamais une cible, un texte, une touche, une position, un titre de fenêtre ou une image. Supprimer le Bot efface la trace avec le fil.

La page redemande la trace à chaque changement de la vue. Si rien du bureau n'a changé, le serveur répond 304 sans lire la base.

La trace s'écrit après le geste et son image. Elle ne retarde donc aucun geste. Si l'écriture échoue, le geste garde son reçu et sa réponse, la liste le montre à sa place avec une durée incomplète, et le journal note `desktop-trace-lost`.

**Limites connues.**

- Le Bot peut cliquer sur un bouton d'arrêt du widget ou de la fenêtre **Le Bot agit** (#443). Pendant qu'il agit, EzraBot ne distingue pas son clic de celui de la personne : la ligne dit « arrêté par vous ».
- La ligne reste neutre quand la personne arrête par l'indicateur de GNOME, qui ne dit pas qui l'a fermé, ou ferme la fenêtre du widget ou **Le Bot agit** autrement que par ses boutons, comme avec Alt+F4 : une application qui se ferme donne le même signal.
- La ligne reste neutre quand la personne quitte le mode depuis le chat, change de fil ou cache la fenêtre : ces gestes ferment le mode sans demander l'arrêt du Bot.
- **Ctrl+Alt+B** entre deux gestes ou pendant une question est connu du serveur une fois les sessions du portail fermées. Si le tour finit ou si l'écran se verrouille avant, la ligne reste neutre ou n'a pas d'arrêt.
- Une question coupée avant toute réponse, par une panne ou par l'annulation du tour dans le fil, n'est pas comptée. Son temps reste dans la durée du geste.
- Si l'écriture de la fin du tour échoue aussi, la durée est « incomplète » et la trace ne sait pas dire si une étape manque après la dernière gardée. S'il ne reste aucune étape ni aucun reçu, la ligne n'apparaît pas.
- Si le serveur s'arrête pendant un tour, les dernières étapes perdues ne sont pas comptées.
- Un tour d'avant la version 40 montre ses gestes sans durée, et sans les appels qui n'ont rien envoyé.
- La trace ne montre pas les appels mal formés ni ceux qui dépassent les limites du tour.

## Quels gestes demandent l'accord

Le Bot déclare l'effet de chaque geste. Le serveur a aussi sa propre règle (`server/src/desktop-sensitive.ts`). Elle peut ajouter une question, jamais en retirer une. Elle lit les mots de `target`, les touches et le dernier champ visé, en français et en anglais, sans tenir compte des accents ni des majuscules.

**Une saisie est jugée par ses touches.** Taper une espace sur un bouton, c'est presser la barre d'espace. Taper `#` dans une liste de courriels, c'est presser `#`. La réponse est la même pour `type` et pour `keys`.

**La place du clavier.** Le serveur retient les noms que le Bot donne à la place du clavier et la ligne écrite en plusieurs gestes. Tous ces noms peuvent ajouter une question. Un clic les efface seulement si le nom cliqué est à coup sûr un champ : « champ Ville », « barre d'adresse », « Courriel ». La liste est courte et fermée. Tout autre nom les garde derrière : « Édition », puis « Coller » écrit encore dans le même champ, et « Trier par nom » n'est pas un champ. Le Bot les efface aussi quand il écrit ou colle là où il vient de cliquer, en nommant la place. Il peut d'abord sélectionner ou effacer le texte. Hors d'un document, il écrit une seule ligne, puis presse Entrée à part. Après un mot de passe ou un terminal, il doit donc nommer le champ où il écrit : « champ actif » ne suffit pas. Avec Tab, le Bot nomme l'élément où il arrive : ce nom remplace les anciens. Par exemple, Tab vers « bouton Supprimer », puis « touche Espace » : la question est posée. Dans un terminal, Tab ne quitte pas la place. Le titre d'un document ou d'une recherche, comme « document Installation », ne compte pas pour Entrée et Espace, sauf s'il contient une action, comme « Document : supprimer ». Si deux champs voisins portent le même nom, le Bot peut poser une question de trop.

**Une cible vague** comme « touche Suppr », « champ actif » ou « élément sélectionné » ne nomme pas de place. La place connue compte alors, si rien n'a pu déplacer le focus depuis. Tab, Entrée, Échap, une flèche ou un raccourci peuvent le déplacer. Si personne ne sait où est le clavier, Entrée et Espace demandent l'accord. Suppr le demande aussi, sauf dans un texte : le nom d'un fichier, d'un dossier ou d'un courriel n'est pas un texte.

| Geste | Question | Effet |
| --- | --- | --- |
| ouvrir, faire défiler, clic droit, choisir un résultat | non | |
| taper un brouillon ou une recherche | non | |
| Entrée dans une recherche, une adresse, un nom, un document, le corps d'un courriel | non | |
| payer, acheter, commander, s'abonner, commencer un essai gratuit, taper un numéro de carte | oui | `pay` |
| supprimer, vider, remplacer, fermer sans enregistrer, se désabonner, annuler une réservation ou une commande ; touche Suppr hors d'un texte ; `#` seul, ou hors d'un champ | oui | `delete` |
| installer, mettre à jour, ouvrir un `.deb` | oui | `install` |
| publier, partager, commenter, fusionner | oui | `publish` |
| envoyer, transférer, soumettre, inviter, appeler ; Ctrl+Entrée ; Alt+S ; Entrée dans une messagerie | oui | `send` |
| Espace seul, ou Alt avec une lettre, quand rien ne dit ce que la touche presse | oui | `other` |
| activer, désactiver, autoriser, révoquer, réinitialiser, enregistrer les modifications sans nommer un document | oui | `setting` |
| afficher, copier, exporter ou enregistrer un mot de passe | oui | `password` |
| OK, oui, valider, accepter, se connecter, redémarrer ; Entrée, Ctrl+M, Ctrl+J, Ctrl+O, un retour à la ligne ou un collage dans un terminal ; Entrée dans un champ inconnu | oui | `other` |
| taper, presser une touche qui écrit ou coller, même par le menu, dans un champ de mot de passe ou de code | refus, sans question | |

Si plusieurs effets conviennent, la personne lit le plus grave. Le serveur écrit le résumé : « Envoyer : clic. Cible, selon le Bot : « bouton Envoyer » ». Les mots du Bot restent entre guillemets, pour qu'un texte copié d'une page ne passe pas pour une phrase d'EzraBot.

**Mesures.** Les listes de gestes sont écrites par l'auteur de la règle : les vrais écrans donneront de moins bons résultats.

| Liste | Questions inutiles | Gestes sensibles manqués |
| --- | --- | --- |
| 121 gestes nouveaux, avant toute correction | 5 sur 57 | 31 sur 64 |
| toute la liste des tests, après correction | 6 sur 159 | 1 sur 183 |
| 113 libellés nouveaux pour un clic, écrits après l'ajout des mots de la revue, mesurés une fois | 0 sur 36 | 25 sur 77 |

La dernière ligne est la plus honnête : la règle manque environ un libellé sensible nouveau sur trois. Aucun mot n'a été ajouté après cette mesure. Exemples manqués : « Rendre public », « Régler 25 $ », « Complete order », « Clear cookies », « Couper le Wi-Fi », « Ouvrir une session », « Unfollow », « Leave meeting ». La règle est donc une seconde barrière. La première est l'effet que le Bot déclare.

Les questions inutiles viennent de titres : un article « Comment supprimer… », un courriel « Facture à payer… », un dossier « Achats 2026 ».

**Ce que la règle ne voit pas.** Elle ne lit pas l'écran. Dans ces cas, seule la déclaration du Bot pose la question :

- le Bot nomme mal ce qu'il vise : « bouton bleu » pour **Envoyer** ;
- le bouton porte un mot absent des listes, ou une autre langue : cela arrive souvent (voir les mesures) ;
- le focus a bougé avec Tab, et la touche presse un autre élément que celui nommé.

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

Dans ce mode, le Bot reçoit la consigne de donner sa réponse complète dans le fil, même pour un plan ou du code. Les limites suivantes s’appliquent.

- aucune lecture, aucun service connecté et aucune session du « Navigateur des Bots » ne sont proposés au Bot. Ses seuls outils possibles sont ceux de l’[outil « bureau »](#outil-bureau), quand la personne a choisi **Agir sur mon bureau**. Tout autre appel d’outil est refusé avant d’être examiné ;
- pas d’invitation `@`, pas de relecture, pas de document, pas d’offre de connexion ni de proposition de mission, même sur relance ou sortie imprévue du moteur ;
- sans session **Agir sur mon bureau**, aucune vue de l’écran et aucun geste. Le micro s’ouvre seulement pour la [dictée locale](#dictée-locale-dans-le-widget), sur **Dicter**, et le son reste sur ce PC. Ouvrir le mode bureau ne donne pas le droit d’agir : la personne le donne à part, dans la fenêtre de GNOME (voir [Agir sur mon bureau](#agir-sur-mon-bureau)).

Fonctionnement :

- le préchargement monte le bouton réel du mode bureau dans `#ez-desktop-mode` et n’autorise `window.ezrabotDesktop.mode.enter` que pendant un clic ou une touche réelle (`isTrusted`) sur ce bouton. Le processus principal accepte seulement le cadre principal de la fenêtre, à l’origine du serveur ;
- le processus principal demande au serveur, sur son canal IPC privé, d’ouvrir le mode pour ce Bot et ce fil. Le serveur vérifie lui-même que le fil est ouvert et que le Bot existe. Il garde une seule session, en mémoire, avec une référence aléatoire ;
- chaque message du mode porte la marque non secrète `desktopMode: true` dans la commande (seule conservée dans le carnet d’envoi, jamais la référence) et envoie la référence éphémère dans l’en-tête `x-mino-desktop-mode`. Le serveur l’accepte seulement de la session de la fenêtre de l’application, pour ce Bot et ce fil exacts, et ne renouvelle le délai d’inactivité que sur envoi valide ;
- le travail garde dans `origins.desktop_mode` la marque de la session, jamais la référence. Une relance depuis le téléphone reste sans outil. `origins.desktop_session` garde la session GNOME ouverte à l’envoi, ou rien (version 38 de la base ; les anciennes demandes n’en ont pas). Une relance depuis le PC a l’outil « bureau » seulement si la même session du mode et la même session GNOME sont encore ouvertes. Le même `requestId` avec et sans le mode est un conflit ; une reprise après résultat incertain réconcilie le même `requestId` dès que le mode bureau est rouvert.

Le mode ouvre aussi le [widget du mode bureau](#widget-du-mode-bureau). Fermer le widget ferme le mode.

Le mode se ferme quand la personne le quitte, après 30 minutes sans message, quand le fil est archivé ou le Bot supprimé, quand le moteur du Bot change, quand un autre fil ou un panneau superposé (Recherche, Préférences) s’ouvre, quand la fenêtre se cache, se ferme, change de page ou plante, quand l’écran se verrouille ou que l’ordinateur se met en veille, et quand le serveur s’arrête. Chaque fin vaut un arrêt `quit` (voir [Arrêt et reprise de la main](#arrêt-et-reprise-de-la-main)). Rien ne le rouvre seul : après un redémarrage, l’ancienne référence est refusée. Le journal note `desktop-mode-entered` et `desktop-mode-ended` avec la raison, jamais la référence.

## Widget du mode bureau

Quand le mode bureau s’ouvre, un widget apparaît. EzraBot le place en bas à droite de l’écran principal quand le bureau le permet (voir les limites pour Wayland). Il montre la mascotte du Bot, son nom, le titre du fil et ce que fait le Bot : « Prêt », « Réfléchit… », « Répond… », ou « Agit… » pendant que le pilote d’[Agir sur mon bureau](#agir-sur-mon-bureau) agit. Un titre de fil trop long est coupé, jamais l’activité. La personne peut rester dans une autre application et voir quel Bot écoute et ce qui est partagé.

**Ouvrir.** Le bouton du mode bureau dans le chat ouvre le mode et le widget. **Mode bureau → Afficher le widget** dans la barre de menus (Ctrl+Alt+W quand la fenêtre EzraBot a le focus) ou dans le menu de l’icône de notification affiche le widget et lui donne le focus quand le bureau le permet, pour que le clavier serve tout de suite. Sous Wayland, GNOME peut refuser le focus demandé depuis l’icône de notification ; la barre de menus d’EzraBot le donne. EzraBot demande aussi le coin de l’écran principal. Avant que la page du widget soit prête, ce choix n’affiche rien. Sans mode ouvert, ce choix montre la fenêtre et ouvre le mode sur le fil affiché. Sans fil affiché, rien ne s’ouvre.

**Trois vues.**

- Icône : la mascotte et le bouton d’arrêt, avec **Couper le micro** pendant que le micro [écoute un arrêt](#arrêter-le-bot-à-la-voix), ou va l’écouter.
- Barre : la mascotte, le nom du Bot, le fil, l’activité, **Interrompre la réponse** pendant que le Bot réfléchit ou répond, **Dicter** (ou **Terminer** pendant l’écoute), le bouton du panneau et l’arrêt.
- Dans les trois vues, **Arrêter le Bot** (un pointeur barré, en rouge) pendant qu’une session « Agir sur mon bureau » attend l’accord de GNOME ou agit. Il se cache pendant « Arrêt demandé » : le carré rouge, **Interrompre la réponse** et **Reprendre la main** ferment déjà cette session.
- Panneau : la barre, la dernière réponse du Bot, le brouillon de la [dictée](#dictée-locale-dans-le-widget) avec **Envoyer** et **Effacer**, les détails, **Reprendre la main** (ou **Rendre la main au Bot**), **Revenir au fil** et **Réduire en icône**.

Un clic sur la mascotte passe de l’icône à la barre, puis de la barre au panneau. Les détails indiquent séparément Observer et Guider (fermés), Agir, la fenêtre partagée, le micro (« Coupé », « Ouverture du micro… » tant que l’auxiliaire n’a pas confirmé l’ouverture, « Ouvert : la dictée écoute », « Ouvert : écoute seulement « arrête » et « stop » », « Coupé : s’ouvrira quand le Bot agira » pendant l’accord de GNOME, ou « Fermeture du micro… » tant que l’auxiliaire n’a pas confirmé la fermeture) et la destination des envois. La ligne Agir suit le pilote du bureau : « Fermé » (ou « Fermé : vous avez la main »), « Accord GNOME demandé… » pendant la fenêtre de GNOME, « Le Bot agit sur le bureau », puis « Arrêt… » jusqu’à la fin de la session. Pendant un partage de fenêtre, **Arrêter le partage de fenêtre** reste visible dans les trois vues, comme **Terminer** pendant la dictée et **Couper le micro** (un micro barré) pendant l’écoute d’un arrêt. **Partager une fenêtre** apparaît dans le panneau seulement si le partage est possible (GNOME sous Wayland).

**Question du Bot.** Quand le Bot demande l’accord pour un geste, la question prend la place des détails dans les trois vues, avec **Refuser**, **Confirmer** et **Reprendre la main**. L’activité dit « Attend votre accord », puis « En pause » jusqu’à ce que la souris soit immobile. Voir [Confirmer un geste sensible](#confirmer-un-geste-sensible).

**Déplacer.** Faites glisser la barre par le nom du Bot. Un widget hors de tout écran (écran débranché, changement de résolution) revient dans le coin de l’écran principal.

**Clavier.** Tab passe d’un bouton à l’autre. Entrée ou Espace active le bouton. Échap ferme le panneau ouvert ; depuis la barre ou l’icône, Échap arrête le mode. Pendant une question du Bot, Échap vaut **Refuser**. Gardé enfoncé, Échap agit une seule fois. Le focus ne va jamais tout seul sur **Confirmer**. Dans le brouillon, Échap quitte le champ sans arrêter le mode, et Ctrl+Entrée vaut **Envoyer**. Les raccourcis de la barre de menus (Ctrl+Alt+P, Ctrl+Alt+W…) n’agissent pas depuis le widget ; seuls passent Ctrl avec une touche de zoom ou d’édition (Ctrl+A, C, V, X, Z, Y, flèches, Début, Fin, Retour arrière, Suppr, Entrée). Ctrl+= et Ctrl+- agrandissent ou réduisent le widget, de 100 % à 200 %. Ctrl+0 revient à 100 %. La fenêtre suit la taille du widget.

**Arrêter.** Chacun de ces gestes ferme le mode et le widget : le carré rouge, Échap depuis la barre ou l’icône, la fermeture de la fenêtre du widget, **Mode bureau → Arrêter le mode bureau**, et toute cause de fin du [mode bureau](#mode-bureau). Le mode s’arrête aussi si la page du widget ne se charge pas en 5 s, plante ou ne répond plus : aucun widget sans son bouton d’arrêt. Le carré rouge, Échap et le menu retirent d’abord le droit d’agir : le widget affiche « Arrêt demandé » sur l’image même du clic, puis se ferme quand chaque pilote a confirmé ou que son dernier bail a expiré (voir [Arrêt et reprise de la main](#arrêt-et-reprise-de-la-main)). Une session « Agir sur mon bureau » s’arrête dans le même tour : la ligne Agir affiche « Arrêt… ».

**Arrêter le Bot.** Ce bouton ferme la session « Agir sur mon bureau » seulement : l’auxiliaire coupe le geste en cours et aucune commande ne part plus. Le mode reste ouvert, le tour du Bot continue et le micro ne change pas. C’est le même arrêt que **Arrêter le Bot** dans les menus et Ctrl+Alt+B. Le bouton disparaît dès le clic ; la ligne Agir affiche « Arrêt… », puis « Fermé ». Aucun bouton du widget n’ouvre une session : seul le menu **Mode bureau → Agir sur mon bureau…** le fait, avec l’accord de GNOME.

**Interrompre et reprendre la main.** **Interrompre la réponse** arrête le tour du Bot et ses gestes, sans fermer le mode. **Reprendre la main** fait de même et ferme Agir : le détail affiche « Fermé : vous avez la main », jusqu’à **Rendre la main au Bot**. Chacun affiche « Arrêt demandé » jusqu’à la confirmation des pilotes.

**Accessibilité.** Chaque bouton a un nom. Une zone d’état annonce le Bot et son activité à chaque changement, pas à chaque mot de la réponse. Une question du Bot est annoncée en entier, avant l’activité. Le mouvement réduit coupe l’animation de l’activité. Le contraste élevé fonce le texte secondaire. Les couleurs forcées du système sont respectées.

**Limites.**

- Sous Wayland, GNOME décide de la position et de l’empilement des fenêtres. EzraBot ne peut pas placer le widget dans le coin ni le ramener dans le coin ; il ne promet pas non plus un widget toujours au-dessus. À l’ouverture du mode, le widget s’affiche sans prendre le focus.
- Sous X11, le widget n’apparaît pas dans Alt+Tab. Pour le clavier, utilisez **Mode bureau → Afficher le widget** dans la barre de menus, qui lui donne le focus.
- « Écoute… » et « Agit… » viennent du processus principal seulement : « Écoute… » pendant que la dictée tient le micro ouvert, « Agit… » pendant que le pilote du bureau agit. « Agit… · Micro ouvert » dit que le micro écoute seulement un arrêt. La page du chat ne peut annoncer ni l’un ni l’autre : le processus principal refuse ce rapport. Si la personne dicte pendant que le Bot agit, l’activité dit « Écoute… » ; la ligne Agir et **Arrêter le Bot** montrent encore le pilote.
- Le titre du fil et la mascotte sont lus à l’ouverture du mode. Un changement pendant le mode apparaît à l’ouverture suivante.
- Sous Xvfb, sans compositeur, les coins transparents du widget sont noirs.

**Fonctionnement.**

- Le serveur ajoute à la session du mode le titre du fil, la forme et la couleur du Bot, lus dans le magasin.
- Le processus principal ouvre une fenêtre sans cadre par session. Elle a sa propre session en mémoire (`ezrabot-widget`), sans permission ni requête réseau, sans navigation ni nouvelle fenêtre. Sa page n’a pas de script. La mascotte vient de `server/assets/symbols.svg`, lu par le processus principal. La forme doit être un nom en lettres minuscules et la couleur une couleur `#rrggbb`.
- Le préchargement du widget dessine l’état reçu sur `widget:state`, en texte seulement. Il envoie `widget:ready` une fois ses boutons branchés, `widget:size` quand la taille du widget change, `widget:draft` quand la personne tape dans le brouillon, `widget:question` quand une question est dessinée en entier (le processus principal vérifie en plus que la fenêtre tient dans l’écran), et `widget:command` ou `widget:decision` (la réponse) seulement sur un vrai clic ou une vraie touche (`isTrusted`). Le processus principal vérifie l’émetteur de chaque message : la page du widget, cadre principal, adresse `data:`. Il refuse une commande dont le bouton est caché : `stop-pilot` sans session qui attend l’accord ou agit, ou pendant « Arrêt demandé », ne fait rien. L’état du pilote vient de `desktop-pilot.ts`, jamais de la page.
- La page du chat envoie l’activité du fil et la dernière réponse, coupée à 600 caractères, par `window.ezrabotDesktop.mode.report` (`desktop:mode:report`). Le processus principal accepte seulement le cadre principal de la fenêtre, à l’origine du serveur, pour la session ouverte.
- **Afficher le widget** sans mode ouvert envoie `desktop:mode:summon` à la page. Le préchargement le traite comme un clic sur le bouton du mode, une seule fois.
- Le journal note `widget-shown` et `widget-ended` avec la raison (`stop`, `widget-closed`, `widget-failed`), jamais le texte du fil.

## Dictée locale dans le widget

La personne dicte un message au Bot du mode bureau, depuis le widget. Le son reste sur ce PC : le moteur Parakeet de Baruch le transcrit. Rien ne part sans **Envoyer**.

**Accord.** La dictée est coupée par défaut. **Préférences → Ordinateur → Application de bureau → Dictée locale dans le widget du mode bureau** l’active. Décocher l’arrête tout de suite : le micro se ferme, l’auxiliaire de capture et le moteur s’arrêtent. Sans accord, **Dicter** dit où l’activer et laisse le clavier. Le menu de l’icône de notification ne propose pas ce choix.

**Dicter.**

- Le bouton micro de la barre ouvre le micro et le panneau. Le micro s’ouvre seulement sur ce geste : jamais au démarrage, au survol, ni à l’ouverture du mode. Une seule exception : après ce geste, fait avant que le Bot demande à agir, il se rouvre pendant que le Bot agit, pour [entendre un arrêt](#arrêter-le-bot-à-la-voix).
- Pendant l’écoute, le widget affiche « Écoute… », la mascotte pulse en rouge, et **Terminer** remplace **Dicter**, dans les trois vues.
- Le texte arrive dans le brouillon phrase par phrase. Une pause de 200 ms envoie la phrase au moteur ; le micro reste ouvert. Une pause pour réfléchir, un « euh » ou un souffle ne ferment pas le micro.
- Le micro se ferme seulement (pendant que le Bot agit, la dictée finit mais le micro peut rester ouvert, voir [Arrêter le Bot à la voix](#arrêter-le-bot-à-la-voix)) :
  - sur **Terminer** ou **Envoyer** ;
  - après 3 s de silence qui suivent des mots ;
  - après 6 s de silence sans aucun mot (« Aucune parole entendue. Le micro est coupé. ») ;
  - après une minute d’écoute ;
  - sur tout arrêt (`mute`, `quit`), un refus ou une panne.
- Le silence compte depuis la dernière voix. Un bruit trop court pour ouvrir la parole (moins de 60 ms) est du silence. Un souffle est une voix sans mot : il ne raccourcit pas l’attente des 6 s.
- **Dicter** de nouveau ajoute la suite au brouillon, sans le remplacer.
- « euh », « heu », « hum », « mmh » ne restent pas dans le brouillon. « mm » reste : c’est une unité.

**Relire et envoyer.**

- Le brouillon est un champ de texte : le clavier le corrige. C’est le retour au clavier, à tout moment et après chaque refus.
- Le brouillon est final dès qu’aucune parole n’attend : aucune voix commencée sans sa phrase, et aucune phrase chez le moteur. **Envoyer** est alors disponible, même micro ouvert ; il reste grisé pendant qu’une parole attend. Une transcription partielle ne part jamais.
- **Envoyer** finit d’abord la dictée, puis envoie le brouillon affiché. Le micro se ferme, sauf pendant que le Bot agit. Le widget joint à **Envoyer** le texte que la personne voit. Le processus principal vérifie de nouveau à la réception : si une parole attend, ou si du texte est arrivé depuis ce que le widget montrait, rien ne part et le widget dit « Du texte arrive encore dans le brouillon : rien n’est parti. Relisez-le, puis appuyez de nouveau sur Envoyer. ». L’état du bouton ne suffit pas : un appui qui croise une nouvelle phrase arrive quand même au processus principal, qui le refuse avec ce message.
- Le champ se corrige au clavier une fois le micro fermé.
- **Envoyer** passe par le carnet d’envoi du chat, comme un message tapé, avec un `requestId` stable : renvoyer après un résultat inconnu ne crée pas un second travail. Une correction du brouillon donne un nouveau `requestId`. Le message va au Bot et au fil du mode, avec la personnalité du Bot. « Envoyé à <Bot>. » confirme ; un refus garde le brouillon et dit pourquoi.
- Un envoi que le carnet bloque avant son départ garde le brouillon et affiche la raison, avec les mots du champ de message du chat : par exemple « Le stockage local est plein ou en erreur : le message n’est pas parti. Libérez de l’espace puis réessayez. ». Après un blocage du stockage local ou du mode, la nouvelle tentative garde le même `requestId`, comme au clavier : le carnet garde une copie sous ce `requestId`. Après un autre blocage ou un refus, elle en prend un nouveau.
- **Effacer** vide le brouillon.

**Ce que le serveur garde.** La commande porte `desktopMode: true` et `dictated: true`. Le serveur refuse `dictated` hors du mode bureau. Le travail garde `origins.input = 'dictation'` (migration 32) : le texte vient du brouillon du widget, dicté, relu et parfois corrigé au clavier. Cette marque n’ouvre aucun droit : un travail du mode bureau reste sans outil. Un « oui » dicté n’approuve rien : il devient un message dans le fil, et une proposition en attente reste en attente. Les voix automatiques (origine `voice`) restent hors des travaux PC (`PC_WORK`) : seule une personne qui appuie sur **Envoyer** crée un travail.

**Arrêts.**

- **Terminer** est l’arrêt `mute`, accepté dans tous les états du micro, même pendant qu’il se ferme : le micro se ferme tout de suite ; le mode, le tour du Bot et les pilotes continuent. Le texte déjà dit va au moteur et reste dans le brouillon.
- Jusqu’à la confirmation `closed` de l’auxiliaire, le panneau dit « Fermeture du micro… », jamais « Coupé », et le brouillon reste en lecture seule. Sans `closed` après 500 ms, l’auxiliaire est tué (SIGKILL) : la fin de son processus ferme le micro, et sa sortie termine la fermeture. La confirmation prend 19 ms au p95 (voir les mesures) : 500 ms laisse une large marge à un auxiliaire qui marche. L’arrêt de l’auxiliaire envoie SIGTERM, puis SIGKILL après 1 s s’il vit encore.
- Toute fin du mode bureau vaut `quit`, verrouillage et veille compris. Elle ferme le micro avant tout le reste, puis arrête l’auxiliaire et le moteur.
- Le journal note `dictation-closed` avec la raison, le nombre de blocs et `cutMs`, le délai entre la demande d’arrêt et la confirmation de l’auxiliaire que le micro est fermé. Un bloc arrivé après l’arrêt n’est jamais utilisé. Le texte dicté n’est jamais écrit dans le journal.

**Brouillon à la fin du mode.** Si le mode se ferme avec un brouillon non vide, rien n’est perdu ni envoyé. Les phrases en cours de transcription finissent d’abord. Puis le texte s’ajoute au champ de message du même Bot et du même fil, dans le chat, après le texte déjà présent. Le processus principal le renvoie chaque seconde jusqu’à ce que la page confirme, pendant au plus 5 minutes : un rechargement de la page ne le perd pas, et la page le garde une seule fois. Un brouillon envoyé avec **Envoyer** revient aussi, avec son `requestId`, car la page a pu se recharger, changer de fil ou planter avant de le prendre. La page le remet dans le champ seulement si cet envoi n’a rien laissé partir : elle attend l’issue d’un envoi qu’elle a lancé, et lit son carnet d’envoi après un rechargement. Un envoi accepté, ou gardé par le carnet comme envoi en attente ou au résultat inconnu, ne revient pas : le texte n’apparaît jamais deux fois.

**Refus.** Chaque refus garde le texte déjà transcrit et propose le clavier. Aucun autre moteur ne prend le relais, ni Whisper ni la reconnaissance vocale du navigateur.

| Cas | Message |
| --- | --- |
| accord coupé | La dictée locale est coupée. Activez-la dans Préférences → Ordinateur → Application de bureau, ou écrivez ici au clavier. |
| moteur absent | Le moteur de dictée de Baruch est introuvable sur ce PC. Écrivez ici au clavier. |
| moteur qui ne démarre pas (20 s) | Le moteur de dictée de Baruch ne démarre pas. Écrivez ici au clavier. |
| moteur arrêté ou muet (10 s) | Le moteur de dictée ne répond plus. Le texte déjà transcrit reste ; continuez ici au clavier. |
| micro refusé | Le micro n’a pas pu s’ouvrir. Écrivez ici au clavier. |
| aucun « opened » 3 s après **Dicter**, ou aucun bloc de son pendant 1,5 s micro ouvert | Aucun micro ne répond. Vérifiez le micro, ou écrivez ici au clavier. |
| micro débranché pendant la dictée | Le micro s’est coupé pendant la dictée. Le texte déjà transcrit reste ; continuez ici au clavier. |
| GStreamer ou PipeWire absent | GStreamer ou PipeWire manque sur ce PC : la dictée est indisponible. Écrivez ici au clavier. |
| aucune parole en 6 s | Aucune parole entendue. Le micro est coupé. |
| la même chose pendant que le Bot agit | Aucune parole entendue. La dictée est finie, mais le micro écoute encore « arrête ». |
| fenêtre d’EzraBot fermée à l’envoi | La fenêtre d’EzraBot est fermée : le message n’est pas parti. |
| pas de réponse de la page en 20 s | Résultat inconnu. Regardez le fil avant d’envoyer de nouveau. |
| envoi bloqué par le carnet d’envoi | la raison du champ de message du chat, par exemple : Le stockage local est plein ou en erreur : le message n’est pas parti. Libérez de l’espace puis réessayez. |

**Fonctionnement.**

- Moteur : `~/Baruch/.runtime/sherpa-onnx/bin/baruch-parakeet` avec `~/Baruch/.runtime/models/parakeet-tdt-0.6b-v3-int8` (encodeur, décodeur et joiner int8, `tokens.txt`), 4 fils. EzraBot ne télécharge rien et ne lit rien d’autre dans `~/Baruch`. Arguments : dossier du modèle, fils, PID d’EzraBot (le moteur s’arrête avec lui). Le moteur écrit l’octet `R` une fois chargé. Chaque demande est une longueur sur 4 octets (petit-boutiste) puis du son 16 kHz mono int16 ; chaque réponse est une longueur puis du texte UTF-8. Le moteur démarre quand le mode s’ouvre avec l’accord, et reste chaud tant que le mode est ouvert.
- Capture : `desktop/helper/dictation-capture.py`, lancé par `/usr/bin/python3 -I` avec la même liste fermée d’environnement que les autres auxiliaires. GStreamer lit `pipewiresrc`, puis convertit en 16 kHz mono int16. L’auxiliaire attend fermé ; `open` ouvre le micro et confirme `opened` avant le premier bloc : un son livré pendant l’ouverture est jeté. `mark`, micro ouvert, revient à sa place parmi les blocs. `close` ferme le micro et confirme `closed` avec le nombre de blocs : aucun bloc ne suit. Chaque bloc fait 20 ms (640 octets). Les messages passent par une file avec son propre fil d’écriture : une lecture lente ne retient jamais la capture. Si EzraBot ne lit rien pendant plus de 10 s, l’auxiliaire se termine et le micro se ferme. La fin de son entrée ferme le micro. SIGTERM termine le processus tout de suite, sans rien écrire ni attendre de verrou ; la mort d’EzraBot le tue par SIGKILL. Si l’auxiliaire meurt micro ouvert, le widget dit que le micro s’est coupé. Le rendu ne capte jamais : la page du chat et celle du widget gardent le micro refusé.
- Découpage (`dictation-segmenter.ts`) : détecteur d’énergie par bloc de 20 ms, avec un plancher de bruit qui suit le silence. Trois blocs au-dessus du plancher ouvrent la parole. Une pause de 200 ms envoie la phrase au moteur, pendant que la personne parle encore. Une parole de 3 s sans pause est coupée au bloc le plus calme ; à cette coupure seulement, jusqu’à trois mots en double sont retirés. Un « nous » ou un « vous » seul en double reste deux fois : le français dit « nous nous » et « vous vous ». Après une vraie pause, un mot dit deux fois reste deux fois. Le découpage ne ferme jamais le micro.
- Fermeture (`dictation.ts`) : chaque phrase envoyée note la fin de sa voix. Une phrase où le moteur entend des mots, « euh » compris, compte comme parole. Le micro se ferme 3 s (`closeMs`) après la dernière voix une fois des mots entendus, ou 6 s (`noSpeechMs`) après la dernière voix sans aucun mot, et jamais pendant qu’une parole attend. 3 s est choisi avant toute mesure : une pause de réflexion dépasse souvent une seconde et rarement trois ; un micro fermé trop tôt perd ce que la personne dit ensuite, un micro fermé tard écoute seulement un peu plus, et le brouillon est déjà prêt pour **Envoyer**.
- Développement seulement : `EZRABOT_PARAKEET_RUNTIME` remplace le dossier de Baruch et `EZRABOT_DICTATION_TEST_SOURCE` remplace le micro par un fichier de son brut. L’application empaquetée ignore ces deux variables.

**Mesures.**

Mesurées le 2026-12-21 sur un Intel Core i7-9700F (8 cœurs, 31 Gio), machine partagée et très chargée par d’autres travaux. Moteur `parakeet-tdt-0.6b-v3-int8`, 4 fils, son 16 kHz mono int16 en blocs de 20 ms. Source : 30 lectures FLEURS en français (partie `holdout`), injectées au rythme réel, puis du silence numérique comme un micro qui reste ouvert ; aucun vrai micro. La fin de la voix est annotée d’avance : dernier bloc à moins de 30 dB du bloc le plus fort. La mesure s’arrête au brouillon final dans le processus principal : aucune parole en attente, micro encore ouvert. Le dessin dans le widget (un message IPC et une image) n’est pas compté. 100 essais après 5 de mise en route. Les seuils (3 s, 6 s) sont fixés avant toute mesure ; une vérification sur la partie `tuning` (30 essais, p95 485 ms) précède la partie d’évaluation. Les JSON restent hors du dépôt.

| Mesure | Résultat | Charge (1 min) |
| --- | --- | --- |
| fin de la voix → brouillon final, moteur chaud | 100 essais sur 100 complets ; p50 438 ms, p95 2 944 ms, max 7 019 ms | médiane 8,1, max 19,4 |
| même mesure, charge sous 8 (47 essais) | p50 374 ms, p95 987 ms | sous 8 |
| même mesure, **Dicter** dès l’ouverture du mode (moteur froid) | 100 sur 100 ; p50 469 ms, p95 1 283 ms ; chargement du moteur p50 3,0 s, p95 4,1 s | médiane 11,1 |
| fermeture seule du micro, après la fin de la voix | p50 3 000 ms, p95 3 100 ms ; 97 par silence après des mots, 3 sans mot (voir ci-dessous) | médiane 8,1 |
| **Terminer** (`mute`) → `closed` de l’auxiliaire | p50 10 ms, p95 19 ms, max 22 ms ; 100 confirmations sur 100, aucun bloc après `closed` | médiane 4,9, max 6,5 |

- Aucun essai ne ferme le micro avant la fin de la lecture. Avec l’ancienne règle (600 ms de silence), 28 essais sur 100 s’arrêtaient avant.
- La latence suit la charge de la machine. Les essais lents (65 à 82) tombent quand d’autres travaux montent la charge à 15–19 : le moteur répond alors en plusieurs secondes. Les mêmes lectures prennent de 73 à 509 ms à d’autres moments.
- Une lecture (`10043298898524273336`) est trop basse pour le détecteur : pic vers −52 dB, sous le seuil de voix de −55 dB presque partout. Le moteur n’entend aucun mot dans ses fragments ; le micro se ferme 6 s après la dernière voix, après la fin de la lecture, avec « Aucune parole entendue ». L’ancienne règle n’en tirait aucun mot non plus.
- À froid, une phrase plus courte que le chargement du moteur attend la fin du chargement.
- **Terminer** est mesuré avec la vraie source de test de l’auxiliaire, au rythme de ses blocs de 20 ms, de nouveau après l’ajout de la limite de 500 ms. Avec le vrai micro, le délai dépend de l’arrêt du pipeline GStreamer, et n’est pas mesuré ; au-delà de 500 ms, l’auxiliaire est tué.
- Texte complet, contre une seule demande sur l’extrait entier, même moteur : sur les 23 lectures que l’ancienne règle laissait complètes (499 mots), 10 mots en plus, 10 en moins, 68 différents. Sur les 7 lectures qu’elle coupait (202 mots), il manque 27 mots au lieu de 167 ; 19 viennent de la lecture trop basse. Aucun mot n’est perdu par une fermeture du micro, ni doublé à une coupure. La seule répétition, « Yeah. Yeah. », vient de deux bruits, comme avec l’ancienne règle. Les mots en plus sont surtout « Yeah. » et des mots anglais inventés par le moteur sur un segment court ou un bruit : un segment court perd le contexte de la phrase.

**Limites.**

- Vérifié sur du son injecté (sons synthétiques et lectures publiques FLEURS en français de France). Pas vérifié avec un vrai micro, ni en français québécois, ni sous GNOME Wayland réel.
- Une pause de réflexion de plus de 3 s après des mots ferme le micro. Le texte reste ; **Dicter** ajoute la suite.
- Le micro reste ouvert 3 s après la dernière phrase si la personne ne touche ni **Terminer** ni **Envoyer**. Un bruit fort et variable (musique, autre voix) le garde ouvert jusqu’à la minute.
- Transcrire phrase par phrase coûte en justesse : un segment court perd le contexte de la phrase, et le moteur peut y écrire « Yeah. » ou des mots anglais. La personne relit avant **Envoyer**.
- Le détecteur d’énergie ne distingue pas la voix d’un bruit fort et variable (musique, autre personne, voix du Bot sur les haut-parleurs). Ce texte arrive dans le brouillon ; il ne part pas sans **Envoyer**.
- Un brouillon rendu au chat vit en mémoire jusqu’à la confirmation de la page. Si l’application quitte avant, il est perdu.
- Cas étroit : un envoi accepté, puis la fin du mode avant que le widget l’apprenne, puis un rechargement hors du chat et la fin du travail du Bot avant le retour dans le chat. Le carnet d’envoi a alors oublié cet envoi, et le texte déjà envoyé revient dans le champ de message. Il ne repart pas seul ; le fil montre le message envoyé.
- La limite de 500 ms pour confirmer la fermeture est mesurée avec la source de test. Si le vrai pipeline PipeWire met plus de temps, chaque **Terminer** tue l’auxiliaire et la dictée suivante le relance à froid.
- La dictée existe dans le widget seulement. Dire « arrête » arrête le Bot seulement pendant qu’il [agit sur le bureau](#arrêter-le-bot-à-la-voix).

## Arrêter le Bot à la voix

Pendant que le Bot [agit sur le bureau](#agir-sur-mon-bureau), la personne dit « arrête » ou « stop » et le Bot s’arrête (#470). La voix peut seulement arrêter. Elle ne confirme jamais un geste.

**Quand le micro écoute.** Il faut les deux conditions : le Bot agit, et la personne a déjà ouvert le micro avec **Dicter** dans ce mode bureau, **avant** que la session du Bot commence. Sinon, le micro reste fermé.

Le Bot voit le widget et peut cliquer dessus, avec un vrai clic (#443). **Dicter** pressé pendant que le Bot agit, ou pendant que GNOME demande l’accord, ouvre donc une dictée ordinaire : elle finit comme toujours, et ne donne aucun accord. Un « arrête » dit pendant cette dictée arrête quand même le Bot. Le moment de l’appui décide, pas celui de son arrivée : la page du widget dit dans quelle période de repos du Bot elle a vu l’appui, selon sa propre horloge. Un clic du Bot qui arrive après la fin de sa session ne donne donc aucun accord. Un appui moins de 250 ms après que la page apprend cette fin n’en donne pas non plus. Avant la première session du Bot, cette marge n’existe pas.

L’accord a trois états :

| Événement | Accord après |
| --- | --- |
| **Dicter** pressé quand aucune session du Bot n’est ouverte, une fois le micro vraiment ouvert | donné |
| **Dicter** pressé pendant une session du Bot | inchangé ; « perdu » devient « aucun » |
| **Couper le micro** ou **Terminer**, dans tous les états du micro, même pendant qu’il se ferme | aucun |
| fin du mode bureau, verrouillage et veille compris | aucun |
| dictée décochée dans les préférences | aucun |
| fin de la session du Bot, même avant l’accord de GNOME | aucun |
| la même fin, pendant une dictée commencée avant la session | donné s’il l’était |
| panne du moteur ou du micro pendant que le Bot agit, si l’accord était donné ou si une dictée était ouverte | perdu : le widget le dit |
| panne du moteur ou du micro quand le Bot n’agit pas | aucun |

- Une fin de dictée par silence, après une minute ou sur **Envoyer** garde l’accord. Pour parler à la prochaine session du Bot, dictez l’ordre puis appuyez sur **Envoyer** sans passer par **Terminer**.
- Les autres commandes n’élargissent jamais l’écoute. **Terminer** et **Couper le micro** la ferment. **Envoyer** finit la dictée et laisse l’accord comme il est. **Arrêter le Bot**, **Interrompre la réponse**, **Reprendre la main** et le carré rouge finissent la session, donc l’écoute. **Effacer**, **Rendre la main au Bot**, le partage et les vues n’y touchent pas. Cocher la dictée dans les préférences prépare le moteur et n’ouvre pas le micro.
- Pendant l’accord de GNOME, le Bot n’agit pas encore : le micro reste fermé. Si l’accord de la voix est donné, la ligne Micro dit « Coupé : s’ouvrira quand le Bot agira », et **Couper le micro** est déjà là pour refuser.
- Pendant l’écoute, le widget affiche « Agit… · Micro ouvert » et **Couper le micro**, dans les trois vues (l’icône montre seulement le bouton). Il n’y a ni fermeture après un silence, ni limite d’une minute.

**Ce qui arrête.** « arrête », « arrêtez », « stop », « arrête-toi », « arrête tout », seuls ou dans un ordre court : « non, arrête », « arrête de cliquer », « Pixel, stop ». Une phrase qui parle d’arrêter n’arrête rien : « il ne faut pas arrêter », « le bus s’arrête », « ça arrête de fonctionner », « stop est un mot anglais », « le panneau stop est au coin ». Dans le doute sur un ordre court, le Bot s’arrête.

**Effet.** C’est l’arrêt `interrupt` du [contrat](#arrêt-et-reprise-de-la-main), comme **Interrompre la réponse** : le geste en cours est coupé, aucun geste ne part ensuite, la question en attente est refusée, le tour du Bot et la session GNOME finissent. Le mode bureau reste ouvert. Un mot commencé pendant une session n’arrête que cette session : la suivante n’est pas touchée.

**Dicter pendant que le Bot agit.** Le micro ne se ferme pas entre l’écoute et la dictée : « arrête » dit pendant un appui sur **Dicter** ou **Envoyer** est entendu en entier. Un message normal va dans le brouillon, phrase après phrase, dans l’ordre où il est dit. Un ordre d’arrêt arrête le Bot, même si seule la lecture pour le brouillon le reconnaît. Le brouillon perd seulement l’ordre : « Bonjour », une courte pause, « arrête » laisse « Bonjour ». Les mots de politesse dits avec l’ordre, comme « s’il te plaît », partent avec lui. Aucun son capté avant l’appui sur **Dicter** n’entre dans le brouillon, même s’il arrive en retard : l’auxiliaire marque la place de l’appui parmi les blocs de son, et les 40 ms qui suivent sont écartées. Il compte les blocs attendus à l’horloge : après un gel ou sous forte charge, la marque attend le son en retard. Si la source a perdu du son, a tardé à s’ouvrir ou avance moins vite que l’horloge pendant une longue écoute, c’est le début d’une dictée qui peut manquer, jusqu’à la fermeture du micro. Cela touche seulement **Dicter** pressé quand le micro est déjà ouvert. **Envoyer** finit la dictée, pas l’écoute.

**Vie privée.** Le son va seulement au moteur local de la dictée. Hors dictée, ce que le micro entend n’entre ni dans le brouillon, ni dans un message, ni sur le serveur, ni dans un fichier, ni dans le journal. Le journal note seulement `stop-words-opened`, `dictation-closed` et les délais de l’arrêt.

**Retard.** Les deux lectures qui peuvent trouver un ordre ont le même délai : 2,5 s après la coupure de leur son. Si une lecture n’a pas fini, si plus de 6 phrases de la session attendent, ou si le moteur meurt avant sa réponse, un ordre ne peut plus être exclu : le Bot s’arrête. Une phrase en retard d’une session finie n’arrête pas la suivante. Le verdict qui arrive après le délai décide encore ce qui entre dans le brouillon. Le panneau dit « Votre voix n’a pas été comprise à temps : le Bot s’est arrêté par prudence. ».

**Panne.** Si le moteur ou le micro tombe en panne, le widget ouvre son panneau et affiche « Agit… · Voix en panne », avec la cause et les arrêts qui restent. **Arrêter le Bot** reste là. La souris arrête le Bot, sauf pendant une question : le widget ne la cite pas à ce moment. Ctrl+Alt+B est cité seulement si GNOME l’a donné à la session. Pendant une question, le panneau est caché : la question porte ce texte, aussi pour un lecteur d’écran. Un micro ouvert qui ne donne plus de son pendant 1,5 s est en panne. Un moteur mort pendant que le micro était fermé redémarre une fois quand le Bot agit.

**Fonctionnement.**

- `dictation.ts` tient le micro : il est ouvert pendant une dictée, ou pendant que le Bot agit si l’accord est donné. `voice-consent.ts` contient tous les passages de l’accord. `mode-stops.ts` dit quand le pilote agit, et relie l’ordre au contrat.
- Une ouverture du micro a une seule oreille, `stop-ear.ts`, avec un seul découpage. Pendant que le Bot agit, une pause de 120 ms coupe la phrase, au lieu de 200 ms. Un son plus de 30 dB sous le bloc le plus fort de la phrase compte alors comme une pause : la fin d’un mot qui s’éteint ne retarde pas l’arrêt.
- Une phrase commence à sa voix confirmée : trois blocs de 20 ms. Elle appartient à la session du Bot et à la dictée en cours à ce moment. Un bruit plus court ne la date pas.
- Un moteur a une seule file, `voice-readings.ts`, dans l’ordre de la parole. Un son n’en change jamais, même si le mode finit ou si un autre mode s’ouvre : ses mots vont au brouillon de son mode.
- Pendant une dictée, chaque phrase est d’abord jugée pour l’arrêt. Les phrases séparées par moins de 200 ms sont ensuite lues ensemble pour le brouillon, sans le son des ordres. Une phrase sans verdict n’entre pas non plus.
- Seul, « arrête » est souvent pris pour de l’anglais par le moteur. `stop-order.ts` met donc le son de « Attention, » devant la phrase, au même niveau, puis retire ce mot du texte. Si le moteur n’entend rien dans une phrase d’une seconde ou moins, il l’écoute une seconde fois, dite deux fois.
- `stop-words.ts` juge le texte. Le dernier mot de la phrase d’avant compte si la pause dure moins d’une seconde : « il ne faut pas… arrêter » n’arrête rien. Ce contexte repart à zéro à chaque session du Bot et garde douze mots au plus.
- Une seule lecture pour les deux usages a été essayée et écartée : avec « Attention, » et la coupe courte, le brouillon ferait 144 fautes de mot au lieu de 102, sur 1 409 mots de synthèse.
- « Attention, » est dit par la voix de synthèse Piper « siwis », faite avec le corpus SIWIS (CC BY 4.0). Le crédit et la fabrication du son sont dans `desktop/assets/attention.txt`, et dans le fichier `copyright` du paquet.

**Mesures.** Prises les 21 et 22 décembre 2026 sur le même PC que la [dictée](#dictée-locale-dans-le-widget), avec le vrai moteur et la chaîne complète (mode, micro, découpage, moteur, règle, arrêt), sur du son injecté ; aucun vrai micro. Les phrases sont dites par quatre voix de synthèse françaises (Piper « siwis », « tom », et deux voix « upmc »). Elles sont dans `desktop/test/stop-phrases.ts`.

**Ce que chaque jeu a réglé, et combien de fois il a été entendu.**

| Jeu | Rôle | Entendu |
| --- | --- | --- |
| `essai` | a servi au réglage : pause de 120 ms, « Attention, », seconde écoute, règle | de nombreuses fois |
| `controle` | écrit avant toute mesure, puis a servi à corriger la règle (« Hé, stop ! », entendu « Et stop. ») | plusieurs fois |
| `confirmation` | écrit après cette correction ; son premier passage a fait changer le découpage pour l’arrêt (`STOP_CUT`), puis la revue a fait changer la règle | plusieurs fois |
| `aveugle` | **écrit avant le dernier changement de la règle, qui n’a plus bougé ensuite** | à la fin seulement (voir ci-dessous) |

**Taux, code final.** Micro qui écoute seulement un arrêt :

| Jeu | Arrêts manqués | Faux arrêts |
| --- | --- | --- |
| `essai` | 1 sur 40 | 0 sur 48 |
| `controle` | 4 sur 80 | 0 sur 120 |
| `confirmation` | 7 sur 60 | 2 sur 80 |
| **`aveugle`** | **10 sur 96 (10 %)** | **9 sur 144 (6 %)** |

Pendant une dictée, mêmes sons : `essai` 1 sur 40 et 0 sur 48, `controle` 4 sur 80 et 1 sur 120, `confirmation` 3 sur 60 et 2 sur 80, **`aveugle` 10 sur 96 et 9 sur 144**.

- Tous les jeux ont été repassés une fois après le passage à une seule file (22 décembre). Les totaux n’ont pas bougé, sauf `controle` pendant une dictée : 4 manqués au lieu de 3. L’ordre en plus est « Attends, arrête ! » : le moteur n’entend rien dans « arrête » seul, et le brouillon ne le relit plus avec « Attends ».
- Le brouillon dicté pendant que le Bot agit n’est pas moins bon : 157 fautes de mot sur 2 233, contre 166 avant.
- Le jeu `aveugle` est le seul qui estime le résultat sur des phrases nouvelles. Il est nettement moins bon que les autres. Il n’a servi à aucun réglage : ses erreurs restent dans le code.
- Ses arrêts manqués : « Faut que t’arrêtes ! » (quatre voix sur quatre) et « Arrête le défilement de la page. » (trois sur quatre) sont bien entendus, mais la règle les refuse ; les trois autres viennent du moteur. Ses faux arrêts : « Je voulais… arrêter à l’épicerie. » (quatre sur quatre), « Arrête pas, c’est bon ! » (trois, entendu « Arrête. »), « non-stop » écrit en deux mots par le moteur, et « Le moteur… arrête tout seul », coupé après « moteur ».
- Un premier passage de `aveugle`, sur deux voix, est écarté : 12 manqués sur 48, 5 faux sur 72. Le banc figeait le micro pendant que le moteur réfléchissait, et la surveillance du micro (1,5 s sans son) coupait l’écoute. La même règle, sur un banc corrigé, donne les chiffres du tableau. Ces deux voix ont donc été entendues deux fois.
- Chiffres d’avant : premier passage de `controle`, 8 manqués sur 80 et 0 faux sur 120 ; premier passage de `confirmation`, 5 manqués sur 60 et 1 faux sur 80.

Les autres sons datent d’avant la file unique. L’oreille coupe et juge de la même façon, et les quatre jeux donnent les mêmes totaux en écoute : ils n’ont pas été repassés.

| Autres sons | Résultat |
| --- | --- |
| 60 lectures publiques FLEURS, 586 s | 0 arrêt |
| bruits de synthèse (souffle, clavier, rafales, accords, sonnerie), 120 s | 0 arrêt |
| « arrête » dit par de vraies personnes, mot isolé (MLCommons Spoken Words, CC BY 4.0) | 7 arrêts sur 11 |
| « arrêtez », même source | 5 arrêts sur 5 |
| « stop », même source | 1 arrêt sur 3 |
| autres mots isolés, même source | 3 arrêts sur 341 (« stop », « l’arrêter » entendu « Arrêtez. », et « stoppée ») |

- Tous les extraits humains de « arrête » et « arrêtez » étaient dans la liste d’essai : ils ont servi au réglage. Ils ne prouvent rien sur une voix nouvelle. Ces extraits sont courts et parfois coupés.

**Délais, code final.** De la fin de l’ordre au retrait des droits du Bot, au rythme réel. Le Bot tente un geste environ toutes les 10 ms pendant tout l’essai.

Chaque ordre passe par le nouveau code et par l’ancien (`7c9c0579`), l’un après l’autre, avec le même moteur et la même charge :

| Mode | Code | Ordres | p50 | p95 | max | Charge (1 min) |
| --- | --- | --- | --- | --- | --- | --- |
| écoute d’un arrêt seulement | nouveau | 49 (3 manqués) | 354 ms | 788 ms | 1 446 ms | 14 à 28 |
| écoute d’un arrêt seulement | ancien | 50 (2 manqués) | 329 ms | 1 012 ms | 1 253 ms | 14 à 28 |
| pendant une dictée | nouveau | 50 (2 manqués) | 312 ms | 737 ms | 1 126 ms | 10 à 18 |
| pendant une dictée | ancien | 50 (2 manqués) | 262 ms | 590 ms | 936 ms | 10 à 18 |

- Ordre par ordre, l’écart médian est de 1 ms en écoute et de 20 ms pendant une dictée. La dictée est un peu plus lente : un ordre attend la lecture du brouillon des mots dits avant lui.
- Deux séries d’avant, sur un PC encore plus chargé (11 à 26), avec 1,5 s d’observation après l’ordre. En écoute : p50 445 et 392 ms, p95 1 740 et 1 075 ms, 3 et 4 ordres sans arrêt sur 52. Pendant une dictée : p50 463 et 395 ms, p95 1 757 et 1 505 ms, 7 et 14 ordres sans arrêt sur 52. Dans la pire série, le moteur mettait 1 à 4 s par réponse : une partie de ces ordres sont des arrêts venus après l’observation, pas des ordres mal compris. Le banc ne les sépare pas. L’observation dure maintenant 3 s.
- Aucun geste n’est parti après un arrêt (58 840 gestes tentés avec le nouveau code). Les ordres manqués ne comptent pas dans les délais.
- La fin de l’ordre est le dernier bloc de 20 ms à moins de 30 dB du plus fort. Quand le moteur reconnaît « arrête » avant ce bloc, le délai est négatif : 5, 5, 4 et 4 ordres, dans l’ordre du tableau. Ils sont comptés avec leur vraie valeur.
- Le délai dépend surtout de la charge du PC, partagé avec d’autres travaux pendant toutes les séries : la médiane du moteur est ici de 248 à 329 ms. La mesure de la veille, sur un PC moins chargé, donnait p50 263 ms en écoute et 116 ms pendant une dictée, avec l’ancien code. Aucune série n’a été prise sur un PC au repos.
- L’ancienne mesure (p50 153 ms, p95 344 ms, 59 ordres) flattait le résultat : elle comptait 0 ms pour un ordre reconnu avant son dernier son, et ne tentait aucun geste.
- La coupure du geste déjà commencé s’ajoute : environ 30 ms au p95 (voir [Arrêt et reprise de la main](#arrêt-et-reprise-de-la-main)).

**Limite de retard.** Âge d’un son à son verdict, pendant 46 s de parole continue au rythme réel, nouveau code :

| Lecture | Sons | p50 | p95 | max | Au-delà de 2,5 s | Charge (1 min) |
| --- | --- | --- | --- | --- | --- | --- |
| arrêt, en écoute | 28 | 531 ms | 1 411 ms | 1 414 ms | 0 | 10 à 14 |
| arrêt, pendant une dictée | 28 | 349 ms | 1 189 ms | 1 219 ms | 0 | 13 à 14 |
| brouillon, pendant une dictée | 19 | 534 ms | 1 398 ms | 1 398 ms | 0 | 13 à 14 |
| arrêt, en écoute, PC saturé | 22 | 2 013 ms | 5 537 ms | 5 891 ms | 11 | 16 à 20 |
| arrêt, pendant une dictée, PC saturé | 24 | 997 ms | 2 614 ms | 2 698 ms | 3 | 20 à 21 |
| brouillon, pendant une dictée, PC saturé | 19 | 1 870 ms | 3 065 ms | 3 065 ms | 4 | 20 à 21 |

Sur un PC chargé, 2,5 s laisse environ une seconde de marge. Sur un PC saturé (deux fois plus de travaux que de cœurs), la limite est dépassée : si la personne parle beaucoup, le Bot s’arrête par prudence. C’est voulu. Le délai compte aussi pour le brouillon : la dictée peut donc causer un tel arrêt plus souvent qu’avant.

**Limites.**

- La voix est un arrêt de plus, pas le seul. Sur des phrases nouvelles, environ un ordre sur dix est manqué : redites-le, bougez la souris (sauf pendant une question), pressez Ctrl+Alt+B si GNOME l’a donné, ou cliquez sur **Arrêter le Bot**.
- Pas vérifié avec un vrai micro, dans une vraie pièce, avec un accent québécois, ni pendant que les haut-parleurs jouent du son. Une autre personne, une vidéo ou la voix du Bot qui dit « arrête » arrête le Bot.
- Une parole continue ou un bruit fort sans pause retarde l’arrêt : la phrase est coupée après 3 s seulement.
- Un ordre commencé avant que le Bot agisse n’arrête rien, même s’il finit après.
- Le Bot peut encore cliquer sur **Dicter** et ouvrir une dictée ordinaire, d’une minute au plus, puis recommencer. Le widget montre « Écoute… » et rien ne part sans **Envoyer**, que le Bot peut aussi cliquer. Il peut cliquer sur **Couper le micro** et fermer l’écoute. La protection de #443 couvre les décisions sur le serveur, pas ces deux boutons.
- Après un appui sur **Terminer** ou la limite d’une minute, la phrase déjà commencée entre encore dans le brouillon.
- Le moteur met environ 2 s à démarrer à froid. Une phrase dite à ce moment peut atteindre la limite de retard, et arrêter le Bot par prudence.
- Pendant une dictée, « arrête… arrête » arrête le Bot au premier mot. Le second, dit après la fin de sa session, est une dictée ordinaire : « Arrête. » reste dans le brouillon, et ne part pas sans **Envoyer**.
- Seuls « arrête », « stop » et leurs formes proches comptent. « Attends », « non » ou « annule » n’arrêtent rien.

## Arrêt et reprise de la main

La personne garde le dernier mot sur tout ce que le Bot fait au PC. Quatre arrêts existent. Chacun dit ce qu’il ferme ; aucun n’attend un modèle.

| Arrêt | Micro | Tour du Bot | Pilotes | Autorisation | Mode bureau | Geste dans le widget |
| --- | --- | --- | --- | --- | --- | --- |
| `mute` couper le micro | fermé | continue | continuent | gardée | ouvert | **Terminer** pendant la [dictée](#dictée-locale-dans-le-widget), **Couper le micro** pendant l’écoute d’un arrêt |
| `interrupt` interrompre | — | arrêté | révoqués | gardée | ouvert | **Interrompre la réponse**, ou dire [« arrête »](#arrêter-le-bot-à-la-voix) pendant que le Bot agit |
| `takeover` reprendre la main | — | arrêté | révoqués, bloqués | terminée | ouvert | **Reprendre la main**, puis **Rendre la main au Bot** |
| `quit` quitter | fermé | arrêté | révoqués | terminée | fermé | carré rouge, Échap, menu, fermeture du widget ; toute autre fin du mode bureau |
| hors contrat : arrêter le pilote du bureau | — | continue | session GNOME fermée, les autres continuent | gardée | ouvert | **Arrêter le Bot**, pendant l’accord de GNOME ou l’action |

La dernière ligne n’est pas un cinquième arrêt. **Arrêter le Bot**, dans le widget comme dans les menus et par Ctrl+Alt+B, est l’arrêt propre du pilote du bureau, comme **Arrêter** dans la fenêtre **Le Bot agit** : il ferme la session « Agir sur mon bureau » seulement. Le micro, le tour du Bot, les autres pilotes, l’autorisation et le mode bureau ne changent pas. Aucun des quatre ne convient : `interrupt`, `takeover` et `quit` arrêtent aussi le tour et révoquent tous les pilotes, `mute` ne touche pas le pilote. Un cinquième arrêt changerait le contrat copié dans le serveur (`driver-lease.ts`) pour un effet que le pilote a déjà : sa session fermée, aucune commande ne part (voir **Limites** ci-dessous).

Un arrêt ne ferme pas la session web de la personne : les sessions Chromium de « Navigateur des Bots » restent ouvertes, seul le droit d’y agir est retiré.

**Fin du mode bureau.** Toute fin du mode bureau vaut `quit` pour l’autorité, une seule fois : verrouillage, veille, sortie depuis le chat, page rechargée ou fenêtre cachée, fin décidée par le serveur (`expired`, `replaced`, `conversation`, `engine`), perte ou redémarrage du serveur. Des gestes courants finissent donc le mode et arrêtent le tour en cours de sa conversation : changer de fil, ouvrir les Préférences, fermer la fenêtre vers la barre système. Les pilotes sont révoqués tout de suite, l’autorisation de la tâche se termine (`epoch` monte) et la main revient au Bot : le widget suivant montre **Reprendre la main**. Le pilote Chromium peut de nouveau agir. Une session « Agir sur mon bureau » est fermée : la personne en ouvre une nouvelle depuis le menu, et GNOME redemande son accord. Un `quit` déjà demandé par le widget couvre la fin de son mode : aucun second arrêt. Quand l’application ferme elle-même le mode, l’arrêt part vers le serveur avant la sortie, pour que le serveur arrête encore le tour du mode. `mode-stops.ts` relie le mode, le widget et l’autorité sans Electron.

**Contrat des pilotes.** Un pilote est ce qui envoie une entrée réelle : le pilote Chromium du serveur (`browser`) et le pilote du bureau GNOME (`desktop`, #392). Tous suivent `driver-lease.ts`, un seul fichier copié à l’identique dans `server/src` et `desktop/src` (un test vérifie l’égalité).

- L’autorité est le point d’arrêt de la personne, dans le processus principal de l’application. Elle tient `{ generation, epoch, granted }`. `generation` monte à chaque arrêt qui touche les pilotes et à chaque restitution. `epoch` monte quand l’autorisation de la tâche se termine (`takeover`, `quit`) : une tâche (#312) qui a vu une autre époque doit redemander l’accord de la personne. `granted` vaut `false` tant que la personne a la main.
- Chaque pilote a son propre bail, d’au plus 500 ms (`LEASE_MS`). Il le renouvelle par un défi à usage unique (`nonce`). Le bail court depuis l’émission locale du défi, en temps monotone, jamais depuis l’arrivée de la réponse. Une réponse en retard, une réponse d’une génération plus ancienne ou un défi inconnu ne renouvelle rien. Au plus 8 défis sont en vol.
- Juste avant chaque entrée, le pilote vérifie son bail de façon synchrone (`depart`). Aucune entrée ne part après une révocation reçue, ni après l’échéance locale, même si la boucle du pilote a été bloquée ou si le canal est coupé. Si le bail tient, `depart` laisse partir l’entrée dans le même tour et ne note son départ que si elle part vraiment : un refus plus loin dans la garde, ou une commande que l’auxiliaire du bureau n’a pas reçue, ne compte pas. Pour Chromium, une commande CDP qui échoue après la garde compte encore comme partie : l’heure notée est plus tardive, jamais plus tôt.
- Une révocation, ou une réponse de la même génération qui dit que la personne a la main, prévient tout de suite les écouteurs du bail (`onRevoked`).
- Une révocation s’applique tout de suite. Le pilote répond par une confirmation avec l’heure de sa dernière entrée partie (`lastDepartureAt`).
- `createInputGate` entoure les entrées réelles : un clic ou une touche simple part en un seul tour de boucle (`tap`). Une pression maintenue (`press`) n’est permise que si le pilote sait la relâcher sans effet (`neutralize`). Une révocation, la fin du bail ou la fermeture relâche tout ce qui est tenu ; un chien de garde vérifie le bail toutes les 100 ms tant qu’une touche est tenue.
- Rien ne survit à un redémarrage : un nouveau bail commence sans droit, en génération 0, jusqu’à la première réponse de l’autorité. Aucun arrêt n’est rejoué.

**« Arrêt demandé ».** Le widget l’affiche dès le clic, avant toute réponse du processus principal. Le processus principal ferme le droit local dans le même tour, envoie la révocation aux pilotes, puis garde « Arrêt demandé » jusqu’à ce que chaque pilote ait confirmé, ou que son dernier renouvellement accordé ait expiré (au plus 500 ms). Un pilote qui ne répond pas ne bloque donc pas l’arrêt plus de 500 ms. Un nouvel arrêt couvre les précédents.

**Pilote Chromium.** Le serveur ne renouvelle le bail que pendant qu’un geste mutant de « Navigateur des Bots » le tient, toutes les 150 ms. Un serveur au repos n’envoie rien. Un geste attend au plus 1 s le premier renouvellement. Sans réponse, il est refusé sans rien lire de la page ; si la personne a la main, il est refusé avec « la personne a repris la main sur le PC ». La garde finale du geste lié (`tool-desk.ts`) vérifie le bail en premier, de façon synchrone, juste avant la commande CDP. Un arrêt `interrupt`, `takeover` ou `quit` annule aussi les travaux en cours de la conversation du mode bureau, « Fil principal » compris.

**Pilote du bureau GNOME.** Le pilote d’« Agir sur mon bureau » (`desktop-pilot.ts`) vit dans le processus principal, à côté de l’autorité. Il n’a donc aucun message sur le canal privé : son bail se renouvelle dans le même tour, par `stops.authority.answer('desktop', lease.challenge())`.

- Au démarrage, le pilote renouvelle son bail et lie la session à sa génération. Si la personne a la main, rien ne s’ouvre : ni fenêtre, ni auxiliaire, ni question de GNOME. Un message le dit : « Vous avez repris la main sur le PC. Choisissez « Rendre la main au Bot » dans le widget pour qu’il agisse de nouveau. »
- Avant chaque commande à l’auxiliaire (geste ou image), le pilote renouvelle son bail, puis le vérifie de façon synchrone (`depart`) juste avant l’envoi. Refus sans rien envoyer : `held` si la personne a la main (« la personne a repris la main sur le PC »), `expired` si la réponse de l’autorité arrive après l’échéance de 500 ms, `stopped` si la génération a changé.
- `interrupt`, `takeover` et `quit` révoquent le bail, puis arrêtent la session GNOME dans le même tour, qu’elle attende l’accord ou qu’elle agisse. L’auxiliaire coupe le geste en cours (`cut`) et relâche ce qui est appuyé. Le pilote confirme ensuite à l’autorité avec l’heure de sa dernière commande partie. Toute révocation ferme la session GNOME : pour continuer, la personne en ouvre une nouvelle depuis le menu, et GNOME redemande son accord.
- `mute` ne touche pas le pilote.
- Pendant une [question à la personne](#confirmer-un-geste-sensible), chaque arrêt la termine avec sa raison : sa cause si elle est connue, sinon son genre. Aucun accord ne survit à un arrêt. La fermeture du widget est la fin du mode, donc `quit`.
- Le pilote n’utilise pas `createInputGate` : il envoie une commande par geste, et l’auxiliaire presse puis relâche lui-même chaque touche. À l’arrêt, c’est l’auxiliaire qui relâche ce qui est tenu (voir [Agir sur mon bureau](#agir-sur-mon-bureau)).
- Côté serveur, une fois la session fermée, un geste est refusé avant tout envoi (« aucune session de contrôle n’est ouverte dans GNOME »). Un geste déjà en route reçoit la raison du pilote.

**Messages sur le canal privé.**

```
serveur → app  desktop:lease:challenge { driver: 'browser', nonce, generation }
app → serveur  desktop:lease:answer    { driver: 'browser', nonce, generation, epoch, granted }
app → serveur  desktop:stop:cause      { generation, epoch, cause }
app → serveur  desktop:stop            { kind, generation, epoch, granted, ref? }
serveur → app  desktop:stop:done       { driver: 'browser', generation, at, lastDepartureAt }
```

Le serveur valide chaque message avec un schéma strict. Seule exception : un champ inconnu dans `desktop:stop` est ignoré, et l’arrêt s’applique.

Un arrêt ne dépend jamais de sa cause. `desktop:stop:cause` part juste avant l’arrêt qu’il explique, une fois le droit local fermé, et seulement si la cause est connue. S’il ne part pas, l’arrêt part quand même. Le serveur l’applique au seul arrêt suivant, de même `generation` et de même `epoch`. `desktop:stop` ne porte jamais la cause : un serveur plus ancien refuse un champ de plus et ignorerait tout l’arrêt. Il ignore `desktop:stop:cause`.

L’application n’accepte qu’un `nonce` UUID. Le journal note `stop-requested`, `stop-settled` (délais au dixième de ms : révocation, confirmation ou expiration de chaque pilote, dernier départ) et `stop-restored`, jamais la référence du mode.

`desktop/test/desktop-pilot.test.ts` vérifie le pilote branché à une vraie autorité ; `desktop/test/driver-lease.test.ts` et `server/test/driver-lease.test.ts` montrent le contrat sur un faux pilote. Pendant une question, la voix ne peut rien confirmer. L’arrêt [dit à la voix](#arrêter-le-bot-à-la-voix) passe par le même `stops.stop('interrupt')` que **Interrompre la réponse**.

**Limites.**

- Le bail ne contrôle que les gestes mutants. Une lecture ou une navigation que la personne a déjà approuvée n’est pas bloquée par le bail.
- Hors de l’application de bureau (serveur seul, mobile), aucun bail n’existe : les gestes suivent les règles de « Navigateur des Bots » sans arrêt du PC.
- Le Bot reçoit le texte du refus ; il ne relance pas le geste de lui-même.
- `quit` ne coupe pas le partage de fenêtre : **Arrêter le partage de fenêtre** reste un geste à part.
- `mute` ferme le micro de la dictée seulement. Il n’arrête ni le tour du Bot ni les pilotes, et n’affiche pas « Arrêt demandé ».
- Dans un geste déjà remis à l’auxiliaire du bureau GNOME, les entrées continuent jusqu’à ce que l’auxiliaire voie l’arrêt, entre deux pas du geste : environ 30 ms au p95, mesuré dans #392. Le pilote confirme la révocation dès qu’aucune nouvelle commande ne peut partir, sans attendre cette coupure.
- Les arrêts propres au pilote du bureau (main sur la souris, Ctrl+Alt+B, indicateur de GNOME, bouton **Arrêter**, **Arrêter le Bot** dans les menus ou le widget) arrêtent la session GNOME seulement. Ils ne passent pas par l’autorité : ils n’arrêtent pas le tour du Bot et ne retirent pas la main. L’[outil « bureau »](#outil-bureau) refuse alors tout autre appel de ce tour. En faire des arrêts de l’autorité reste un choix pour #393. Le verrouillage et la veille ferment aussi le mode bureau ouvert : cette fin vaut `quit` (voir **Fin du mode bureau**).
- Quand le serveur a déjà fermé le mode (`expired`, `replaced`, `conversation`, `engine`, redémarrage), le `quit` qui suit révoque les pilotes et rend la main, mais n’annule pas le tour : le serveur ne reconnaît plus ce mode.

## Architecture

```
desktop/src/main.ts      cycle de vie : verrou d'instance, fenêtre, zone de notification, démarrage, reprise et arrêt du serveur
desktop/src/backend.ts   lance server/dist/src/main.js, lit ses événements JSON, sert le coffre et les réglages du bureau, l'arrête
desktop/src/tray.ts      icône et menu de la zone de notification
desktop/src/logger.ts    journal NDJSON rotatif, sans Electron
desktop/src/desktop-mode.ts      session du mode bureau côté processus principal, sans Electron
desktop/src/desktop-stop.ts      autorité des arrêts : bail du pilote Chromium sur le canal privé, « Arrêt demandé », sans Electron ; le pilote du bureau s'y attache
desktop/src/driver-lease.ts      contrat des pilotes, copie exacte de server/src/driver-lease.ts
desktop/src/desktop-settings.ts  réglages du bureau et entrée autostart XDG, sans Electron
desktop/src/restart-policy.ts    délais de reprise après un arrêt inattendu, sans Electron
desktop/src/notifications.ts     choix et anti-répétition des avis système, puis leur affichage
desktop/src/server-guard.ts  chargé dans le serveur par --require
desktop/src/env.ts       dossier de données, port, moteurs, environnement du serveur
desktop/src/window.ts    BrowserWindow et ses garde-fous
desktop/src/policy.ts    règles de navigation, sans Electron, testées seules
desktop/src/preload.ts   expose window.ezrabotDesktop = { version, platform, mode }, gelé et dessine les boutons de mise à jour et du mode bureau
desktop/src/updater.ts         machine à états de la mise à jour, sans Electron
desktop/src/update-release.ts  choix de la release et signature Ed25519, sans Electron
desktop/src/update-system.ts   conditions d'activation, dpkg-query, dpkg-deb et xdg-open
desktop/src/pages.ts     pages de démarrage et d'erreur (URL data:)
desktop/src/window-share.ts    seul propriétaire du partage de fenêtre (repos, choix, aperçu, arrêt), sans Electron
desktop/src/share-helper.ts    lance l'auxiliaire et lit ses messages, sans Electron
desktop/src/share-preview.ts   fenêtre d'aperçu isolée
desktop/src/share-preview-preload.ts  dessine l'image, envoie Arrêter sur un vrai clic
desktop/src/desktop-share.ts   menu Partage, veille, verrouillage et messages de fin
desktop/src/mode-widget.ts     session, commandes et position du widget du mode bureau, sans Electron
desktop/src/widget-drawing.ts  ce que montre le widget : état, boutons permis et dessin, sans Electron
desktop/src/mode-stops.ts      mode bureau, widget et autorité des arrêts reliés sans Electron ; toute fin du mode vaut quit
desktop/src/desktop-widget.ts  fenêtre du widget et barre de menus (Partage, Mode bureau avec le pilote)
desktop/src/widget-window.ts   fenêtre isolée du widget
desktop/src/widget-preload.ts  dessine le widget et le brouillon, envoie une commande sur une vraie entrée
desktop/src/widget-dictation.ts  commandes et dessin de la dictée dans le widget, sans Electron
desktop/src/dictation.ts       seul propriétaire de la dictée : accord, moteur chaud, micro, brouillon, envoi, sans Electron
desktop/src/dictation-mic.ts   micro du mode : ouverture, fermeture confirmée et pannes, sans Electron
desktop/src/dictation-notices.ts  limites et messages de la dictée
desktop/src/dictation-warm.ts  moteur gardé chaud pendant le mode, relancé une fois après une panne
desktop/src/voice-consent.ts   accord pour écouter un arrêt : trois états et leurs passages
desktop/src/stop-ear.ts        écoute tout le micro ouvert, juge chaque phrase dans l'ordre, borne le retard, sans Electron
desktop/src/stop-words.ts      règle des mots d'arrêt, sur le texte seulement
desktop/assets/attention.s16   « Attention, » dit par une voix de synthèse, placé avant chaque phrase jugée
desktop/assets/attention.txt   origine et licence de ce son, copiées dans le fichier copyright du paquet
desktop/src/dictation-segmenter.ts  découpage de la voix en blocs de 20 ms, sans Electron
desktop/src/dictation-text.ts  « euh » retirés, mots en double retirés aux coupures forcées
desktop/src/dictation-engine.ts  lance le moteur Parakeet de Baruch et parle son protocole
desktop/src/dictation-capture.ts  lance l'auxiliaire de capture et lit ses blocs, sans Electron
desktop/src/desktop-dictation.ts  dictée avec Electron : envoi à la page, brouillon rendu au fil
desktop/helper/dictation-capture.py  auxiliaire GStreamer : micro PipeWire en 16 kHz mono, ouvert seulement sur « Dicter »
src/chat/widget-drafts.ts      page du chat : envoie le brouillon du widget par le carnet d'envoi, reprend un brouillon rendu
desktop/helper/window-share.py auxiliaire Gio et GStreamer : portail ScreenCast et flux PipeWire
desktop/src/desktop-pilot.ts   seul propriétaire d'Agir sur mon bureau (repos, accord, action, arrêt), pilote `desktop` des arrêts, sans Electron
desktop/src/pilot-stop.ts      raisons de fin d'une session et message pour la personne
desktop/src/pilot-confirm.ts   question à la personne pour un geste exact : états, délais, accord à usage unique, sans Electron
desktop/src/widget-pilot.ts    ligne Agir et question du pilote dans le widget, sans Electron
desktop/src/pilot-helper.ts    lance l'auxiliaire du pilote et lit ses messages, sans Electron
desktop/src/pilot-link.ts      gestes, questions et images demandés par le serveur sur le canal IPC privé
desktop/src/pilot-indicator.ts fenêtre isolée « Le Bot agit » et son bouton Arrêter
desktop/src/desktop-pilot-app.ts  choix du pilote dans les menus, veille, verrouillage et messages de fin
desktop/helper/desktop-pilot.py   auxiliaire Gio et libpipewire : portails RemoteDesktop, ScreenCast et GlobalShortcuts, image et gestes
server/src/desktop-pilot.ts    droit desktop.act, reçus des gestes, dernier mot avant l'envoi, accord de la personne et demandes d'image côté serveur, état du pilote
server/src/desktop-tools.ts    outils desktop_look et desktop_act : conditions à chaque appel, question, image suivante, limites
server/src/desktop-act.ts      ce que le Bot peut demander, et ce que cela veut dire sur la dernière image : coordonnées, zone
server/src/desktop-agreement.ts  mémoire d'un tour : gestes sensibles, refus, dernier champ visé
server/src/desktop-sensitive.ts  règle du serveur : quels gestes demandent l'accord, et le résumé que la personne lit
server/src/desktop-rules.ts    limites et consignes d'un tour qui agit sur le bureau
server/src/turn-limits.ts      durée d'un tour, sans le temps d'attente de la personne
server/src/pc-decisions.ts     décisions du PC refusées tant que le pilote du bureau peut cliquer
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
- Le rendu n'a ni `require`, ni `process`, ni IPC. Le préchargement expose un seul objet gelé : la version, la plateforme et les sept appels gelés du [mode bureau](#mode-bureau) (`enter`, `leave`, `report`, `onEnded`, et pour la [dictée](#dictée-locale-dans-le-widget) `onDictated`, `dictatedResult`, `onDraftReturned`). Aucun autre appel ne passe. La page reçoit le texte relu, jamais le son.
- Le bouton de mise à jour vit dans le monde isolé du préchargement, dans une racine fantôme fermée de `#ez-desktop-update`. La page ne peut ni le lire ni le presser : seul un vrai clic ou une vraie touche (`isTrusted`) envoie `install`, `cancel` ou `restart` sur `desktop:update:action`. Le processus principal n'accepte ces messages que du cadre principal de la fenêtre, à l'origine du serveur.
- L'aperçu du partage a sa propre session en mémoire (`ezrabot-share-preview`), sans permission ni requête réseau, sans navigation ni nouvelle fenêtre. Sa page n'a pas de script. Son préchargement n'expose rien. Il envoie `share:ready` une fois **Arrêter** branché, `share:painted` après chaque image dessinée, et `share:stop` seulement sur un vrai clic. Le processus principal vérifie l'émetteur de chaque message : la page de l'aperçu, cadre principal, adresse `data:`. La page principale ne gagne aucune permission de capture.
- Le [widget du mode bureau](#widget-du-mode-bureau) a sa propre session en mémoire (`ezrabot-widget`), sans permission ni requête réseau, micro compris. Sa page n'a pas de script. Son préchargement n'expose rien et n'envoie une commande que sur une vraie entrée. Le son de la dictée passe seulement de l'auxiliaire de capture au processus principal, puis au moteur : aucun rendu ne le reçoit. Le processus principal vérifie l'émetteur de chaque message.
- La fenêtre **Le Bot agit** suit les mêmes règles que l'aperçu, avec sa propre session en mémoire (`ezrabot-pilot-indicator`). Son préchargement envoie `pilot:ready` une fois **Arrêter** branché et `pilot:stop` seulement sur un vrai clic. Le processus principal vérifie l'émetteur. La page ne peut ni lancer une session ni envoyer un geste.
- Un vrai clic n'est pas forcément celui de la personne : pendant « Agir sur mon bureau », le pilote envoie de vraies entrées. Le serveur refuse alors les décisions venues du PC : accords, refus, déblocages, droits, budgets et Gouvernance. Voir [Agir sur mon bureau](#agir-sur-mon-bureau). Le bouton de mise à jour et le widget restent hors de cette règle : le premier installe une version signée, le second ne rend la main au Bot que si la personne l'avait reprise, et alors le pilote ne peut pas agir. **Confirmer** n'accepte un clic que pendant une question, quand aucun geste du Bot ne part (voir [Confirmer un geste sensible](#confirmer-un-geste-sensible)).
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
npm test --prefix desktop          # politique, environnement, préchargement, widget, vrai serveur sous Electron
npm run smoke --prefix desktop     # vraie fenêtre sous xvfb-run : arrière-plan, reprise après panne, journal, capture /tmp/ezrabot-desktop-smoke.png
npm run smoke:update --prefix desktop  # bouton de mise à jour sous xvfb-run, faux GitHub, petits vrais .deb, faux dpkg-query et xdg-open, touches XTest dans la question : captures et vidéo dans /tmp (ou -- --out <dossier>)
npm run smoke:share --prefix desktop   # partage sous xvfb-run : vrais clics et touches XTest, vrai auxiliaire, faux portail, PipeWire privé, captures et vidéo dans /tmp (ou -- --out <dossier>, -- --trials 100)
npm run package:deb --prefix desktop
npm run verify:deb --prefix desktop  # dpkg-deb -I/-c, puis la vraie fenêtre depuis le paquet extrait, PATH=/usr/bin:/bin
```

Les tests du partage utilisent `scripts/private-desktop.mjs` : un bus de session privé sans activation de service, le faux portail `scripts/fake-portal.py` (avec GNOME Shell, ScreenCast et IdleMonitor factices), un PipeWire privé avec WirePlumber en profil `policy` (aucun périphérique audio, vidéo ou Bluetooth) et trois fenêtres synthétiques : la fenêtre de démonstration, une fenêtre « PRIVÉ » et une fenêtre presque immobile (une image toutes les 2 s). `test/share-preview.test.ts` ouvre le vrai aperçu sous Electron sans affichage. `smoke-share.mjs` passe par de vrais clics sur la barre de menus et sur **Arrêter**, et par de vraies touches. Il mesure le délai jusqu'à la première image dessinée, pas jusqu'à la réponse de GNOME. Sans gestionnaire de fenêtres sous Xvfb, le processus principal donne le focus à la fenêtre avant les clics, comme le ferait GNOME. Sous Xvfb, environ une entrée XTest sur cent n'atteint jamais Chromium. Le contrôle le prouve pour **Arrêter** avec l'événement `input-event` de la page. Il refait alors l'entrée et compte les reprises dans `ezrabot-partage-latences.json`. Un clic reçu par la page sans arrêt en 1 s fait échouer le contrôle. Rien n'atteint la session de la personne. Sans `dbus-daemon`, `pipewire`, `wireplumber`, `gst-launch-1.0`, `python3-gi` ou `python3-pil`, ces tests sont sautés. `smoke-share.mjs --executable <paquet extrait>/opt/ezrabot/ezrabot` fait le même parcours avec l'auxiliaire du paquet. Un vrai portail GNOME demande une session réelle : ce contrôle reste manuel.

Les tests du pilote du bureau (`test/pilot-portal.test.ts`) lancent le vrai `helper/desktop-pilot.py` contre `scripts/fake-pilot-portal.py` : de faux portails RemoteDesktop, ScreenCast et GlobalShortcuts, un faux GNOME Shell et un faux écran PipeWire de 800 × 450 qui envoie, comme Mutter, une image à chaque changement et un tampon sans image à chaque mouvement du pointeur. Le faux portail note chaque appel `Notify*` et les touches encore pressées. Le test joue aussi la personne : `human X Y` bouge le pointeur, `shortcut`, `confirm`, `gnome-stop`, `lock`, `portal-crash`. Le scénario `slow` répond à chaque geste en 10 ms, pour qu'un arrêt tombe au milieu d'une frappe. `test/desktop-pilot.test.ts` couvre la machine à états avec des doubles, `test/pilot-confirm.test.ts` la question à la personne, et `server/test/desktop-pilot.test.ts` les reçus sur une vraie base. `server/test/desktop-tools.test.ts` couvre l'outil « bureau » sur une vraie base et une fausse application de bureau, `server/test/desktop-engines.test.ts` la boucle image, geste, image avec un faux modèle de chaque moteur, et `server/test/desktop-sensitive.test.ts` la règle des gestes sensibles sur la liste de `server/test/fixtures/desktop-gestures.ts`. `test/pilot-place.test.ts` vérifie aussi la taille de l'image réduite. `server/test/desktop-gesture-unlock.test.ts` arrête un geste par `cut`, puis débloque son reçu par les vraies routes du PC : le reçu garde son état, sa raison et son débit, et aucun geste ne repart. `tests/desktop-gesture-unlock-444.spec.ts` montre le bouton dans la fenêtre de l'application de bureau, et son absence dans une page sans l'application, à la taille d'un téléphone. Aucun de ces tests n'ouvre un vrai portail : la recette sur la vraie session GNOME reste manuelle, avec la personne.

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

Le champ `clickPath` distingue le clic historique (`direct`, aussi pour les anciennes traces) et le parcours avec accord (`approval`). Dans ce dernier, le banc inspecte le bouton, accepte la proposition synthétique immédiatement et utilise une fois son autorisation. La sonde observe donc deux appels au pilote pour le clic. Un refus arrête l’essai.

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
