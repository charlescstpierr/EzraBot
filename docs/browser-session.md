# Sessions Chromium isolées

Ce document décrit le moteur serveur des sessions de navigateur persistantes (#37), ses routes HTTP/SSE d’observation et le panneau React qui les lit. Les routes et le panneau ne sont pas encore branchés dans `http.ts` ni dans `src/main.tsx` : ce branchement suit dans la PR d’intégration. Le bail de contrôle humain viendra avec #38.

## Modèle

`createBrowserSessionRegistry` (`server/src/browser-session.ts`) garde les sessions par `sessionId`. Chaque session a :

| Champ | Sens |
| --- | --- |
| `containerName` | Un conteneur Podman `mino-bss-<uuid>`, étiqueté `mino.browser-session=<instance>`. |
| `mode` | `observing`, `paused` ou `closed`. Il n’existe pas encore de mode `control`. |
| `url` | La dernière adresse ouverte ou visitée par l’agent. |
| `generation` | Monte de 1 à chaque changement de mode. #38 pourra s’en servir pour comparer avant d’écrire. |
| `viewers` | Les spectateurs et leur rappel de trames. |
| `inFlightActions` | Les actions de l’agent comptées dès l’appel. |
| `lastFrame` | La dernière trame PNG du screencast, avec taille, heure et numéro. |
| `lastActivityAt` | La dernière action ou le dernier mouvement de spectateur. |

`list()` renvoie toutes les sessions. `onChange(listener)` appelle `listener(sessionId)` après chaque changement de mode, d’adresse ou de spectateurs, et renvoie la fonction de désabonnement.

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

## Routes HTTP/SSE

`createBrowserSessionHttpHandler({ registry, checkLocalGet, checkLocalPost, logger? })` (`server/src/browser-session-http.ts`) renvoie `(req, res, url) => Promise<boolean>`. Il répond `false` hors de `/api/browser-sessions*`, et l’appelant garde son propre 404. Les types partagés avec la page sont dans `server/src/browser-session-protocol.ts`, sans dépendance Node.

### Garde locale

- Chaque GET passe d’abord par `checkLocalGet`. Dans `http.ts`, c’est le contrôle de l’en-tête `x-mino-csrf`.
- Chaque POST et chaque DELETE passent d’abord par `checkLocalPost`. Dans `http.ts`, c’est `requireLocalCaller` : origine locale et `x-mino-csrf`.
- Une garde refuse en levant une erreur. Le module répond le `status` de l’erreur (403 sinon) avec `{ ok: false, code: 'forbidden', error }`. La garde passe avant tout autre contrôle.
- Un identifiant de session suit `[A-Za-z0-9_-]{1,64}`, la même règle que `open`. Un autre identifiant répond `400 bad_input` sans toucher au registre. Un `../` brut est normalisé par `new URL` et sort du préfixe : l’appelant répond 404.
- Aucune réponse ne contient le nom du conteneur, le canal DevTools ou un chemin de l’hôte. Un refus `failed` (`502`) porte toujours le texte fixe « Échec de l’opération sur la session de navigateur isolée. ». Le message interne du registre va seulement au `logger`, dans `detail`.

### Routes

| Route | Réponse |
| --- | --- |
| `GET /api/browser-sessions` | `200 { ok, sessions }`. Chaque vue : `id`, `mode`, `generation`, `url`, `viewerCount`, `lastActivityAt`, `hasFrame`, `frameSeq`. |
| `GET /api/browser-sessions/:id/frame` | `200 image/png` avec `Cache-Control: no-store` et `X-Frame-Seq` ; `204` sans trame ; `404` pour une session inconnue. |
| `GET /api/browser-sessions/:id/stream` | Flux SSE, voir plus bas. `404` inconnue, `409` fermée (aussi pendant le réveil), `429 viewers` au-delà de 4 spectateurs, `502 failed` si le réveil échoue. |
| `POST /api/browser-sessions/:id/input` | Corps `{ kind: 'mouse' \| 'keyboard' \| 'clipboard', … }` validé par Zod, puis `dispatchInput`. Toujours un refus : `403 observe_only`, `404 not_found` ou `409 closed`. `400` pour un corps invalide, `415` sans `application/json`. |
| `POST /api/browser-sessions/:id/suspend` | `200 { ok, session }` en veille ; `409 busy` avec un spectateur ou une action ; `409 closed` ; `404 not_found` ; `502 failed` si Podman ne gèle pas. |
| `POST /api/browser-sessions/:id/resume` | `200 { ok, session }` éveillée ; `409 closed` ; `404 not_found` ; `502 failed` si Podman ne dégèle pas. |
| `DELETE /api/browser-sessions/:id` | `200` une fois Podman a confirmé la suppression (un second appel pendant la fermeture répond aussi `200`) ; `404` ensuite ; `502 failed` sans confirmation. |

Un refus a toujours la forme `{ ok: false, code, error }`.

### Flux SSE

`GET /api/browser-sessions/:id/stream` répond `text/event-stream` avec `Cache-Control: no-cache, no-transform`.

1. Le module ajoute un spectateur (`addViewer`) et attend la fin du réveil avant d’écrire l’en-tête `200`. Une session en veille se réveille. Tant que le flux est ouvert, `suspend` répond `busy`.
   - Si `addViewer` refuse, la réponse est un refus JSON (`404`, `409` ou `502`), jamais un `200 text/event-stream`.
   - Si la session se ferme pendant le réveil, le module se désabonne tout de suite et répond `409 closed`, sans attendre la fin du réveil.
   - Si la page ferme la connexion pendant le réveil, le module retire le spectateur et se désabonne tout de suite. Il n’écrit rien.
2. Il envoie un événement `session` (la vue de la session), puis un événement `frame` avec la dernière trame : `{ frameSeq, width, height, capturedAt, png }`, `png` en base64.
3. Il envoie chaque nouvelle trame et chaque changement de mode, d’adresse ou de spectateurs. Une trame arrivée pendant que le socket est plein est sautée : seule la plus récente compte.
4. Quand la page ferme la connexion, quand l’écriture échoue ou quand la session se ferme, le module retire le spectateur (`removeViewer`) et se désabonne. La veille redevient possible tout de suite.

Au plus 4 flux par session (`MAX_STREAM_VIEWERS`). Le cinquième reçoit `429 viewers`.

### Branchement prévu dans `http.ts`

```ts
const browserSessions = createBrowserSessionHttpHandler({
  registry,
  checkLocalGet: req => {
    if (!sameSecret(typeof req.headers['x-mino-csrf'] === 'string' ? req.headers['x-mino-csrf'] : undefined, csrfToken)) throw new HttpRefusal(403, 'Session expirée. Rechargez la page.');
  },
  checkLocalPost: requireLocalCaller,
});
// dans handle(), avant la route 405 générale :
if (await browserSessions(req, res, url)) return;
```

## Panneau React

`BrowserSessionPanel` (`src/browser-session/index.tsx`) prend `{ csrfToken, baseUrl?, sessions?, onError? }`.

- Sans `sessions`, il lit `GET /api/browser-sessions` toutes les 5 s.
- Chaque session montre son état (`Observation`, `En veille`, `Fermée`), sa génération, ses spectateurs et son adresse.
- Choisir une session ouvre le flux avec `fetch` et l’en-tête `x-mino-csrf`. `EventSource` ne peut pas envoyer cet en-tête. La trame s’affiche dans un `<img>`.
- Un bandeau dit : « Mode observation uniquement : clavier, souris et presse-papiers verrouillés côté serveur ». Aucun gestionnaire clavier, souris ou collage n’est attaché à l’image.
- « Réveiller » appelle `resume` puis rouvre le flux. « Mettre en veille » ferme d’abord le flux, puis appelle `suspend` (jusqu’à 3 essais si le serveur n’a pas encore vu la fermeture et répond `busy`). « Fermer » ferme le flux puis appelle `DELETE`.
- Le flux s’arrête (`AbortController`) quand la session change ou quand le panneau disparaît. Aucun spectateur ne reste ouvert.

## Isolation

Chaque session reprend les options du navigateur ponctuel (`browserPodmanArgs`) :

- Podman rootless, aucune capacité, `no-new-privileges`, racine en lecture seule ;
- `/tmp` en tmpfs `noexec` de 64 Mio, qui porte le profil Chromium ; aucun montage de l’hôte ;
- `--memory=1024m`, `--pids-limit=256` ;
- réseau `slirp4netns` sans accès au loopback de l’hôte, ou aucun réseau ;
- aucune variable ni aucun proxy de l’hôte.

Une étiquette distincte (`mino.browser-session`) protège les sessions : le nettoyage du navigateur ponctuel (`mino.browser`) ne les touche pas.

## Limites

- Les routes et le panneau ne sont pas encore branchés dans `http.ts` ni dans `src/main.tsx`. La PR d’intégration ajoute ce branchement.
- Pas de bail de contrôle : #38.
- Une session web ne change pas d’hôte. Pour un autre hôte, ouvrir une autre session.
- Fermer une session en veille attend jusqu’à 2 s la réponse de Chromium gelé, puis supprime le conteneur.
- Le screencast tourne tant que la session est éveillée, même sans spectateur.

## Vérification

Sans Podman (CI) :

```sh
npm run build --prefix server
node --test --test-concurrency=1 --test-global-setup=server/dist/test/global-setup.js \
  server/dist/test/browser-session.test.js server/dist/test/browser-session-http.test.js
```

`browser-session-http.test.ts` lance un vrai serveur `node:http` avec un faux pilote. Il vérifie les refus 403 sans CSRF ou d’une autre origine, les refus `observe_only` sans aucun appel au pilote, le réveil par le flux, `busy` pendant le flux puis la veille dès sa fermeture, la limite de 4 flux, la fermeture et les identifiants invalides.

Avec Podman rootless et l’image Chromium locale :

```sh
MINO_BROWSER_IMAGE=localhost/mino-chromium-test:latest node --test --test-concurrency=1 \
  --test-global-setup=server/dist/test/global-setup.js server/dist/test/browser-session-http.test.js server/dist/test/browser-session-live.test.js
podman ps -a --filter label=mino.browser-session
```

Avec l’image, `browser-session-http.test.ts` ouvre aussi une vraie session et la lit par HTTP : trames PNG sur le flux SSE, `403 observe_only` pour l’entrée, `409 busy` pendant le flux, conteneur gelé (`podman inspect` : `paused`) après sa fermeture, dégel par un nouveau flux, et aucun conteneur après `DELETE`.

Le test réel ouvre deux sessions et vérifie qu’elles ne partagent aucun espace de noms, profil ou page. Il clique, saisit, navigue, lit et capture, et vérifie que les pixels du screencast changent après un clic. Il gèle le conteneur (`podman pause`, `cgroup.freeze` à 1, appel DevTools bloqué) puis le réveille sur la même page. Il termine sans aucun conteneur restant.
