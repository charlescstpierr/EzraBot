# Sessions Chromium isolées

Ce document décrit le moteur serveur des sessions de navigateur persistantes (#37). Aucune route HTTP ni interface ne l’utilise encore. Le bail de contrôle humain viendra avec #38.

## Modèle

`createBrowserSessionRegistry` (`server/src/browser-session.ts`) garde les sessions par `sessionId`. Chaque session a :

| Champ | Sens |
| --- | --- |
| `containerName` | Un conteneur Podman `mino-bss-<uuid>`, étiqueté `mino.browser-session=<instance>`. |
| `mode` | `observing`, `paused` ou `closed`. Il n’existe pas encore de mode `control`. |
| `generation` | Monte de 1 à chaque changement de mode. #38 pourra s’en servir pour comparer avant d’écrire. |
| `viewers` | Les spectateurs et leur rappel de trames. |
| `inFlightActions` | Les actions de l’agent comptées dès l’appel. |
| `lastFrame` | La dernière trame PNG du screencast, avec taille, heure et numéro. |
| `lastActivityAt` | La dernière action ou le dernier mouvement de spectateur. |

Le registre parle à un `SessionDriver`. `podmanSessionDriver` est le vrai pilote. Les tests unitaires utilisent un faux pilote.

## Règles

- **Observation seule.** `dispatchInput` (clavier, souris, presse-papiers) refuse toujours l’entrée : `observe_only` pour une session ouverte, `not_found` pour une session inconnue, `closed` pour une session fermée ou en fermeture. Aucune entrée n’atteint le pilote.
- **Actions de l’agent.** `navigate`, `click`, `type`, `snapshot` et `screenshot` passent par le canal DevTools sur les descripteurs 3 et 4 (`--remote-debugging-pipe`, `--preserve-fds=2`). Aucun port DevTools n’est ouvert.
- **Adresses.** `open` vérifie l’URL avec `resolveSafeBrowserTarget` : adresses locales, privées, réservées et métadonnées refusées, hôte épinglé sur son adresse publique. Les règles de résolution de Chromium sont fixées au lancement, donc une session web reste sur son hôte : `navigate` vers un autre hôte répond `other_host`. `data:` est refusé, sauf avec `allowDataUrlsForTest: true`. Une session `data:` tourne alors sans réseau.
- **Screencast.** Un seul `Page.startScreencast` par session. Chaque trame reçoit son `Page.screencastFrameAck`, gardée ou non. Le registre garde seulement la dernière trame PNG, au plus 4 Mio. Un spectateur reçoit la dernière trame à son arrivée, puis chaque nouvelle. Un spectateur dont le rappel lève une erreur est retiré.
- **Veille.** `suspend` lance `podman pause`, puis lit `cgroup.freeze` du conteneur. Il répond `busy` si un spectateur est présent ou si une action est en cours, à l’appel puis à son tour. `resume` lance `podman unpause` et vérifie le dégel. Un nouveau spectateur ou une action réveille une session en veille. `suspendIdle` met en veille les sessions libres depuis `idleMs` (5 min par défaut).
- **Ordre.** Une file par session exécute l’une après l’autre les actions, les veilles, les réveils et la fermeture. Deux appels concurrents ne laissent jamais un conteneur à moitié gelé.
- **Ressources.** Au plus `maxSessions` sessions (4 par défaut), celles qui démarrent comprises. Une session de trop répond `limit`. Aucune session ouverte n’est évincée.
- **Fermeture.** `close` ferme Chromium, supprime le conteneur et attend que Podman confirme sa disparition. `closeAll` refuse les nouvelles sessions, ferme toutes les sessions puis supprime les conteneurs orphelins de cette instance.

## Isolation

Chaque session reprend les options du navigateur ponctuel (`browserPodmanArgs`) :

- Podman rootless, aucune capacité, `no-new-privileges`, racine en lecture seule ;
- `/tmp` en tmpfs `noexec` de 64 Mio, qui porte le profil Chromium ; aucun montage de l’hôte ;
- `--memory=1024m`, `--pids-limit=256` ;
- réseau `slirp4netns` sans accès au loopback de l’hôte, ou aucun réseau ;
- aucune variable ni aucun proxy de l’hôte.

Une étiquette distincte (`mino.browser-session`) protège les sessions : le nettoyage du navigateur ponctuel (`mino.browser`) ne les touche pas.

## Limites

- Pas de route HTTP, pas d’interface, pas de bail de contrôle : #38.
- Une session web ne change pas d’hôte. Pour un autre hôte, ouvrir une autre session.
- Fermer une session en veille attend jusqu’à 2 s la réponse de Chromium gelé, puis supprime le conteneur.
- Le screencast tourne tant que la session est éveillée, même sans spectateur.

## Vérification

Sans Podman (CI) :

```sh
npm run build --prefix server
node --test --test-concurrency=1 --test-global-setup=server/dist/test/global-setup.js server/dist/test/browser-session.test.js
```

Avec Podman rootless et l’image Chromium locale :

```sh
MINO_BROWSER_IMAGE=localhost/mino-chromium-test:latest node --test --test-concurrency=1 \
  --test-global-setup=server/dist/test/global-setup.js server/dist/test/browser-session-live.test.js
podman ps -a --filter label=mino.browser-session
```

Le test réel ouvre deux sessions et vérifie qu’elles ne partagent aucun espace de noms, profil ou page. Il clique, saisit, navigue, lit et capture, et vérifie que les pixels du screencast changent après un clic. Il gèle le conteneur (`podman pause`, `cgroup.freeze` à 1, appel DevTools bloqué) puis le réveille sur la même page. Il termine sans aucun conteneur restant.
