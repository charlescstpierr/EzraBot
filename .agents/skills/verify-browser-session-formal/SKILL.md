---
name: verify-browser-session-formal
description: "Vérifie formellement en TLA+ (via TLC et /statechart) la machine à états asynchrone de server/src/browser-session.ts (prise de main humaine, baux, approbation PC, geste lié à l'élément approuvé, veille Podman et fermeture). À utiliser dès qu'un changement touche server/src/browser-session.ts ou server/src/browser-session-tools.ts, ou pour contrôler une régression de concurrence dans « Navigateur des Bots »."
---

# Vérification formelle — `browser-session`

Cette compétence vérifie par exploration exhaustive d'états (TLA+ / TLC 1.7.4) les promesses de sûreté et de concurrence de `createBrowserSessionRegistry` dans `server/src/browser-session.ts`.

Chaque changement dans la machine à états (prise de main humaine, approbation PC, geste du Bot lié à l'élément approuvé, mise en veille `suspend`/`resume`, file série `serial`, notifications `onChange`, fermeture `close`) crée des entrelacements `await` ou des publications intermédiaires que les tests unitaires n'atteignent pas.

## Couverture et commit de synchronisation

- **Commit de synchronisation (`sync commit`)** : `2c56988c8f055ea91e088603a5936cb031ce73f0`
- **Outil** : TLC `tla2tools` `1.7.4` (SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`) sur Java `temurin-25` (via `mise`, ou variables `TLA2TOOLS` et `JAVA`).
- **Modèle** : `.agents/skills/verify-browser-session-formal/spec/BrowserSession.tla`
- **Configurations** :
  - `spec/BrowserSession.cfg` : les **18 invariants** complets (`TypeOK` + 17 invariants métier) + `NoDeadlock`. Tous passent depuis la correction des constats #1 à #7 et le reçu du geste (#272).
  - `spec/BrowserSessionCore.cfg` : les **18 invariants déjà satisfaits** (les mêmes que `BrowserSession.cfg`) + `NoDeadlock`, utile comme garde-fou anti-régression. Un futur invariant encore rouge va seulement dans `BrowserSession.cfg`.
- **Vue lisible pour `/statechart`** : `spec/BrowserSession.view.mjs`

### Correspondance code ↔ modèle (`server/src/browser-session.ts`)

| Zone du code | Fonctions et lignes (`server/src/browser-session.ts`, sauf mention) | Actions TLA+ |
| --- | --- | --- |
| Transitions et verrouillage | `changed` (314-318), `serial` (347-351), `transition` (353-357), `closedMeanwhile` (360), `busy` (363-365), `agentBlocked` (368-370), `dropClaim` (381-384) | `TransitionTo`, `DropClaimTo`, `CanStartSerial`, `Busy`, `AgentBlocked` |
| Approbation PC | `approvalBlocked` (372-378), `detachApproval` / `settleApproval` (411-421), `ask` (447-477), `decideApproval` (483-497) | `AskProposal`, `DecideApprove`, `ApprovalSettle` |
| Geste lié à l'élément approuvé | `stampOf` / `staleness` (386-396), `navigated` (398-404), `inspect` (423-445), `perform` et sa garde `go` (499-533) ; pilote `bindNode` (1707-1728) et `actOnNode` (1753-1776), événements `Page.frameNavigated` / `navigatedWithinDocument` dans `pageOver` (1829-1880) | `InspectStart`, `InspectSerialBegin`, `InspectUnpauseOk`, `InspectUnpauseFail`, `InspectFinish`, `GestureAbandon`, `PerformStart`, `PerformSerialBegin`, `PerformGo`, `PerformNodeGone`, `PerformFinish`, `PageMoves`, `DeskInvalidates` |
| Actions du Bot | `inTurn` (536-547), `act` (553-574), `navigate` (826-838, compte aussi le document dans `documents`), `snapshot` (870-874) ; depuis #348, `targets` (840) et `reveal` (846-868), qui est un `act` avec en plus la garde d’`approvalBlocked` avant la file, à son tour et une dernière fois dans le serveur entre la lecture de la page et le défilement (rappel `vet` de `revealTarget`, 1736-1751, qui lance aussi le contrôle de la page de #349 et revérifie l’arrêt du tour) : la mise en vue change seulement la position de la page, ni `generation`, ni `claims`, ni `documents`. Un refus de la page après un défilement effectif (`moved` : la vue, un conteneur ou la boîte de la cible a bougé) rend `bad_target`, comme un refus du contrôle de la page. La liaison d’un clic choisi (`hint.expect`) compare l’adresse, la place et le nom dans l’évaluation d’`inspect` ; l’empreinte du nœud lie toute la ligne propre de l’élément, comme pour tout clic, et le texte exact de la carte du PC (`cardText` : la zone, le titre et la ligne d’un clic choisi, recalculés au geste depuis `depth` de `NodeRef`). Ce contrôle vit dans la page, hors du modèle, comme l’identité du nœud | `ActStart`, `ActSerialBegin`, `ActUnpauseOk`, `ActUnpauseFail`, `ActFinish` |
| Veille Podman | `suspend` (655-696), qui compte `session.suspends` et pose `session.suspending`, `resume` / `wake` (698-706) | `Suspending`, `SuspendStart`, `SuspendSerialBegin`, `SuspendPauseOk`, `SuspendPauseFail`, `SuspendUnpause*` (dont `SuspendUnpauseAfterFailLost`) |
| Fermeture | `close` (708-720) | `CloseNow`, `CloseSession`, `CloseContainer`, `Done` |
| Prise de main humaine | `agentPaused` (729-740), `requestTakeover` (746-783) | `TakeoverStart`, `TakeoverWakeStart`, `TakeoverResume*`, `TakeoverAfterWake`, `TakeoverBarrierPass`, `TakeoverConfirm*` |
| Relâche / révocation | `releaseTakeover` (786-799) | `ReleaseTakeover`, `ReleaseReadSerialBegin`, `ReleaseReadFinish` |
| Saisie humaine | `dispatchInput` (805-818) | `HumanInputStart`, `HumanInputSerialBegin`, `HumanInputFinish` |
| Spectateurs | `addViewer` (966-975), `removeViewer` (976-982) | `AddViewer`, `ViewerResume*`, `RemoveViewer` |
| Abonnés `onChange` / SSE | `server/src/browser-session-http.ts` (lecture de `registry.info()` lors de `changed()`) ; `touch` (945-948) republie l’état courant sans le changer, après une écriture de reçu ou un déblocage | Impulsion `lastPublished` dans `TransitionPublishing` pour la publication synchrone. `touch` reste hors modèle : il ne publie qu’un état que les invariants ont déjà vérifié. Les tests serveur et interface vérifient le regroupement des signaux PC vides et la relecture de la liste par le chat. |
| Pont outils chat et bureau | `server/src/browser-session-tools.ts` : `propose` (195-), `approve` (206-), `pick` (229-) et `confirmAgentPause` (423-) ; `server/src/tool-desk.ts` : `inspection` (658-), `gesture` et sa garde finale (710-), `callSession` (757-), qui passe à `prepare` les outils du tour (`held`). Un refus de `browser_session_click_target` qui n’a atteint ni la page ni le PC (`untouched`) laisse le tour naviguer ; un refus de la mise en vue après un défilement effectif la bloque | `deskValid` (garde du bureau) et `DeskInvalidates` ; le permis d'inspection et l'audit restent hors modèle |
| Reçu du geste (#272) | `server/src/gesture-receipts.ts` : `depart` (150-, une transaction SQLite : verrou, permis `browser.act` à usage unique, reçu `sent`), `end` (170-), `recover` (182-) ; `clear` via `POST /api/browser-sessions/:id/unlock`. La garde finale de `gesture()` dans `tool-desk.ts` appelle `depart` dans le même tour JS que l'envoi de la commande (`go` de `perform`, 527-) | `Locked` dans `PerformGo`, `GoWithReceipt`, `FinishWithReceipt`, `FinishLost`, `RestartRecovers`, `PcClears` |

Les numéros de ligne des fichiers du reçu (#272), des spectateurs et de `touch` datent du commit de synchronisation ; les autres, de la seconde correction de #348. Relisez-les avec `grep -n` après tout changement de ces fichiers.

## Quand lancer cette vérification

Avant d'accepter un changement, vérifiez s'il touche les fichiers couverts depuis le commit de sync :

```bash
git diff --stat 2c56988c8f055ea91e088603a5936cb031ce73f0 -- server/src/browser-session.ts server/src/browser-session-tools.ts
```

Si ce diff n'est pas vide (ou si le working tree modifie l'un de ces fichiers), mettez à jour le modèle si la logique a changé, puis relancez le contrôle.

## Exécuter le contrôle

### 1. Contrôle complet (les 15 invariants + `NoDeadlock`)

```bash
node .agents/skills/verify-browser-session-formal/scripts/check.mjs --mode all
```

### 2. Garde-fou anti-régression (15 invariants déjà verts + `NoDeadlock`)

```bash
node .agents/skills/verify-browser-session-formal/scripts/check.mjs --mode core
```

### 3. Lire les résultats avec `/statechart`

Pour toute analyse visuelle ou contre-exemple lisible sans connaître TLA+, invoquez la compétence `/statechart` sur `.agents/skills/verify-browser-session-formal/spec/BrowserSession.tla` avec la config choisie (`BrowserSession.cfg` ou `BrowserSessionCore.cfg`) et le module de vue `.agents/skills/verify-browser-session-formal/spec/BrowserSession.view.mjs`, en dirigeant la sortie vers un dossier temporaire hors du dépôt (par exemple `/tmp/browser-session-statechart`). `/statechart` produit le plus court chemin de chaque violation en français clair ainsi qu'un graphe Mermaid. Le modèle compte désormais `5 120 626` états distincts, au-delà de 100 000 : la preuve reste `check.mjs`, et `/statechart` sert à lire un contre-exemple.

## Propriétés vérifiées

Explore **5 120 626 états distincts** (30 850 734 générés, profondeur 43, `generation` de 1 jusqu'à `MaxGen = 4`, au plus `MaxSuspends = 2` tentatives de gel et `MaxDocuments = 1` changement de page, 2 contrôleurs symétriques `{c1, c2}`). Les deux configurations finissent en quelques minutes.

| Invariant | Promesse | Risque si cassé | État |
| --- | --- | --- | --- |
| `TypeOK` | Chaque variable du modèle reste dans son domaine valide. | Corruption d'état interne du registre. | **Passe** |
| `ModeClaimConsistency` | `claim` existe ssi `mode` est `pausing_agent` ou `control` ; `lease` existe ssi `mode = control` avec `lease.generation = generation`. | L'interface et le serveur divergent sur qui a la main ; baux orphelins ou blocages. | **Passe** |
| `NoAgentOnPageUnderControl` | Le Bot n'exécute jamais une action sur la page en mode `control` et n'en lance jamais en `pausing_agent`, `control` ou `closed`. Cela vaut aussi pour l'inspection et pour l'étape série de `perform()` (assertion `GestureDispatch`). | Le Bot clique ou saisit sur la page pendant que la personne tape un mot de passe ou un code 2FA. | **Passe** |
| `HumanInputValidLease` | Une saisie humaine n'atteint la page qu'en mode `control` avec le bail et la génération courants. | Un contrôleur révoqué ou déconnecté injecte des touches dans une autre session. | **Passe** |
| `PageMutualExclusion` | Au plus une opération page (`act`, inspection, geste, `input`, `readPage`) touche le conteneur à un instant donné. | Actions simultanées sur le même onglet DevTools et état de page incohérent. | **Passe** |
| `ClosedIsTerminal` | Une session fermée (`closed`) ne rouvre jamais. | Un rappel `unpause`/`pause` tardif ressuscite une session fermée. | **Passe** |
| `NoApprovalUnderTakeover` | Aucune approbation PC pendante n'est détenue ni publiée aux abonnés `onChange`/SSE pendant une prise de main (`pausing_agent` ou `control`). | Le flux SSE du PC reçoit un état `pausing_agent` affichant encore une carte d'approbation active. | **Passe (constat #1 corrigé, #256)** |
| `NoApprovalPublishedOnClose` | `close()` ne publie pas un état `closed` aux abonnés `onChange`/SSE alors que `session.approval` est encore présent. | Le flux SSE du PC reçoit un état `closed` portant encore une approbation pendante. | **Passe (constat #2 corrigé, #260)** |
| `NoApprovalWhenPaused` | Aucune approbation PC pendante ne coexiste avec `mode = paused`. | La session se gèle alors qu'une approbation attend sur le PC. | **Passe (constat #3 corrigé, #230)** |
| `PausedContainerFrozenAndUnclaimed` | En mode `paused`, le conteneur est réellement gelé (`frozen`) et sans `claim`. | Le serveur croit le conteneur gelé alors que `driver.pause()` a échoué. | **Passe (constat #4 corrigé, #230)** |
| `PageActionRequiresRunningContainer` | Aucune opération page ne s'exécute sur un conteneur gelé (`frozen`). | DevTools parle à un conteneur Podman figé et expire après 30 s. | **Passe (constat #5 corrigé, #230)** |
| `NoApprovalWhenClosed` | Aucune approbation PC pendante ne reste installée sur une session fermée (`closed`). | Une approbation fantôme reste accrochée pendant 120 s à une session fermée. | **Passe (constat #6 corrigé, #260)** |
| `NoStaleGesture` | Un geste n'atteint la page que si le mode est `observing`, le conteneur en marche, la garde du bureau vraie et l'empreinte (`generation`, `claims`, `suspends`, `documents`) égale à celle de l'inspection. Assertion indépendante de la garde `Fresh`. | Le Bot clique sur un autre élément, une autre page ou après une prise de main, avec une approbation donnée pour autre chose. | **Passe (constat #7 corrigé, #271)** |
| `GestureOncePerToken` | Un jeton d'approbation envoie au plus un geste. | Une approbation rejouée envoie deux clics ou deux saisies. | **Passe (#271)** |
| `StaleNeverThaws` | `perform()` ne dégèle jamais le conteneur : seule l'inspection peut réveiller une session gelée. | Une approbation périmée réveille un conteneur gelé avant d'être refusée. | **Passe (#271)** |
| `SendHasReceipt` | Un geste sur la page a toujours son reçu : le départ est écrit dans SQLite avant que la commande parte, dans le même tour JS. | Un arrêt brutal après l'envoi ne laisse aucune trace, et le geste peut repartir. | **Passe (#272)** |
| `NoGestureWhileLocked` | Aucun geste du travail ne part tant qu'un de ses reçus est `sent` ou `unknown` sans déblocage du PC. Assertion indépendante du verrou `Locked`. | Un nouvel appel du même travail refait un paiement dont la réponse s'est perdue. | **Passe (#272)** |
| `UnknownStaysUnknown` | Un reçu `unknown` ne devient jamais un résultat : une réponse tardive ne le change pas. | Une réponse tardive fait croire qu'un geste incertain a réussi. | **Passe (#272)** |

## Défauts corrigés et vérifiés

Les deux configurations vérifient les sept corrections. Conserver ces invariants pour détecter les régressions.

1. **Constat #1 (`NoApprovalUnderTakeover`, corrigé par #256)** — Avant la correction, `requestTakeover()` appelait `transition(session, 'pausing_agent')`, donc `changed(session)`, **avant** `settleApproval()`. Un abonné `onChange` (dont le flux SSE dans `server/src/browser-session-http.ts:224`) lisait `{ mode: 'pausing_agent', approval: <active> }` et pouvait encore refuser cette approbation. Désormais, `detachApproval()` retire et règle l'approbation sans publier, puis `transition(session, 'pausing_agent')` publie une seule mise à jour sans approbation. Le modèle le reflète dans `TakeoverStart` et `TakeoverAfterWake` (après réveil) via `SettleThenTakeover`, et l'invariant fait partie de `BrowserSessionCore.cfg`.
2. **Constat #2 (`NoApprovalPublishedOnClose`, corrigé par #260)** — Avant la correction, dans `close()`, `dropClaim(session, 'closed')` appelait `transition(session, 'closed')` -> `changed(session)` **avant** `settleApproval(session, CLOSED)`. Les abonnés `onChange`/SSE recevaient `{ mode: 'closed', approval: <active> }` avant l'effacement. Désormais, `detachApproval(session, CLOSED)` retire et règle l'approbation sans publier, puis `dropClaim(session, 'closed')` publie une seule mise à jour `closed` sans approbation. Le modèle le reflète dans `CloseSession`, et l'invariant fait partie de `BrowserSessionCore.cfg`.
3. **Constat #3 (`NoApprovalWhenPaused`, corrigé par #230)** — Avant la correction, `suspend()` appelait `await driver.pause()`. Pendant ce `await`, `mode` valait encore `'observing'`, donc `askApproval()` posait `session.approval`, aussi juste après un réveil demandé par cette approbation. Quand `driver.pause()` revenait `true`, `suspend()` passait la session en `'paused'` avec une approbation PC active. Désormais, l'étape série de `suspend()` pose `session.suspending` juste avant `driver.pause()` et l'efface dans un `finally`, même en cas d'échec ou d'exception. `approvalBlocked(session)` rend `busy` tant que ce drapeau est posé, avant et après le réveil, et la vérification après réveil refuse aussi une session revenue en `paused`. Le modèle le reflète par `Suspending` dans `ApprovalBlocked`, que `InspectStart` et `AskProposal` testent. Depuis #271, `ask()` ne réveille plus la session : seule l'inspection le fait, et le gel compte dans `suspends`.
4. **Constat #4 (`PausedContainerFrozenAndUnclaimed`, corrigé par #230)** — Avant la correction, pendant `await driver.pause()`, `requestTakeover()` réclamait la session. Si `driver.pause()` renvoyait `false` puis `driver.unpause()` aussi `false`, `suspend()` passait la session en `'paused'` alors que Podman n'avait jamais confirmé le gel. Sans prise de main, le même double échec laissait la session en `'observing'` sur un conteneur peut-être gelé. Le contrat du pilote ne dit `true` que si le cgroup lit `frozen` (`pause`) ou `thawed` (`unpause`) : après ces deux `false`, l'état du conteneur est inconnu. Désormais, `suspend()` ne publie `'paused'` qu'après un gel confirmé. Un gel confirmé suivi d'un dégel refusé garde la règle établie (`'paused'`, prise de main refusée). Un gel et un dégel tous deux non confirmés déclenchent `close()`. La fermeture bloque les accès à la page et empêche tout nouveau bail. La suppression du conteneur attend son tour dans la file. Une fois sorti de la file, `suspend()` vérifie le résultat de la suppression et signale un éventuel échec. Le modèle laisse `SuspendPauseFail` choisir un conteneur `running` ou `frozen` et ferme la session dans `SuspendUnpauseAfterFailLost`.
5. **Constat #5 (`PageActionRequiresRunningContainer`, corrigé par #230)** — Avant la correction, pendant `await driver.pause()`, `requestTakeover()` posait `claim`, puis `releaseTakeover('revoke' | 'disconnect')` annulait `claim` et mettait `readPage()` en file. `driver.pause()` se terminait (`frozen = true`), voyait `session.claim === null` et passait en `'paused'`. Ensuite, la lecture de `releaseTakeover` s'exécutait sur un conteneur gelé. Désormais, cette lecture ne touche pas une session `closed` ou `paused` : `snapshot` vaut `null` et le conteneur n'est pas réveillé pour rien. Le modèle le reflète dans `ReleaseReadSerialBegin`.
6. **Constat #6 (`NoApprovalWhenClosed`, corrigé par #260)** — Avant la correction, sur une session `paused`, `askApproval()` appelait `await resume()`, qui dégèle et résout `ok`. Juste avant la reprise de `askApproval()`, `close()` passait `mode = 'closed'` et réglait une approbation encore vide, par exemple depuis l'abonné `onChange` qui reçoit la mise à jour `observing` du réveil. À la reprise, `agentBlocked(session)` ne vérifiait que `pausing_agent` et `control` et installait `session.approval` sur la session fermée. Désormais, la vérification passe par `approvalBlocked(session)`, qui teste d'abord `closedMeanwhile(session)` et rend `closed`. Depuis #271, l'inspection réveille la session et `ask()` refait ce contrôle sans réveil. Le modèle le reflète dans `InspectUnpauseOk` (`ClosedMeanwhile`) et `AskProposal` (`ApprovalBlocked`), et l'invariant fait partie de `BrowserSessionCore.cfg`.
7. **Constat #7 (`NoStaleGesture`, `StaleNeverThaws`, corrigé par #271)** — Avant la correction, le PC approuvait une description, puis `registry.click` / `registry.type` cherchaient de nouveau un élément au moment d'agir, avec un repli global et un défilement implicite. Entre l'approbation et le geste, une prise de main suivie d'un relâchement, un gel, un changement de page ou un nouveau tour pouvaient laisser partir un geste sur un autre élément ou une autre page, et réveiller un conteneur gelé pour une approbation périmée. Désormais, `inspect()` lie un seul nœud (identité DOM et AX, document, contexte) et prend l'empreinte `stampOf`. `decideApproval()` rend un jeton figé à usage unique. `perform()` vérifie `staleness()` avant la file et dans son tour, sans `inTurn()` ni réveil. Après la dernière attente du pilote, la garde `go` (appelée une seule fois) vérifie l'abandon, `staleness()` et la garde du bureau, puis le geste part sur le nœud exact dans le même tour JS. Le modèle le reflète dans `PerformStart`, `PerformSerialBegin` et `PerformGo`. Les mutants qui retirent la garde finale, le contrôle en tour ou qui reprennent le code de base violent `NoStaleGesture`, `NoAgentOnPageUnderControl` ou `StaleNeverThaws`.

## Distinguer un vrai bogue d'une erreur de modèle

1. Ouvrez la trace de contre-exemple (avec `/statechart` pour les étapes en français clair).
2. Pour chaque action de la trace, ouvrez la ligne exacte correspondante dans `server/src/browser-session.ts` (voir table de correspondance ci-dessus).
3. Vérifiez que chaque transition de la trace est réalisable en JavaScript mono-thread (frontière `await` réelle, ordre FIFO de `session.queue`, notifications `onChange` synchrones dans `transition()`, pas de ré-entrée impossible).
   - **Réalisable en JS** → **vrai bogue** : corrigez le code produit (ou signalez-le sans affaiblir l'invariant).
   - **Impossible en JS** (par exemple un `if` déjà présent dans le code n'a pas été reporté dans le `.tla`) → **erreur de modèle** : corrigez `spec/BrowserSession.tla` pour coller au code exact, puis relancez TLC.

## Mettre à jour après un changement voulu

1. Modifiez `spec/BrowserSession.tla` pour refléter exactement les nouveaux gardes, l'ordre des appels `settleApproval()`/`transition()`, ou les frontières `await` de `server/src/browser-session.ts`.
2. Pour chaque défaut corrigé, vérifier son invariant avec `BrowserSession.cfg`, l’ajouter à `BrowserSessionCore.cfg` et actualiser la section « Défauts corrigés et vérifiés ».
3. Relancez `check.mjs --mode all` et `/statechart`.
4. **Ne mettez à jour `SYNC_COMMIT`** (dans `scripts/check.mjs`, ce `SKILL.md` et l'en-tête de `spec/BrowserSession.tla`) qu'après avoir vérifié que le modèle décrit fidèlement le code à ce nouveau commit. Pour une resynchronisation après dérive, utilisez `/maintain-formal-verification-skill`.

## Portée, bornes et exclusions

- **Vérifié** : 1 session ouverte dans `createBrowserSessionRegistry`, 2 contrôleurs symétriques (`{c1, c2}`), `generation` démarrant à `1` jusqu'à `MaxGen = 4` (jusqu'à 3 transitions de mode sur la trace principale, invariants vérifiés jusqu'à 1 pas au-delà de la borne), `MaxSuspends = 2`, `MaxDocuments = 1`, au plus 1 appel concurrent à la fois par rôle d'acteur (`act`, geste `inspect` / `ask` / `perform`, `suspend`, `dispatchInput`, `releaseRead`, spectateur — chaque acteur pouvant se répéter une fois redevenu libre), changements de page et fin de la garde du bureau à tout moment, file série FIFO fidèle avec barrières étiquetées par `claimGen`, pannes `pause`/`unpause`, timeouts `agentPaused` et publications synchrones `onChange`.
- **Hypothèses sur le pilote** : `pause()` à `true` veut dire conteneur gelé ; à `false`, le conteneur peut être gelé ou en marche. `unpause()` à `true` veut dire conteneur en marche ; à `false`, le conteneur garde l'état qu'il avait (règle établie du dégel normal et du retour arrière de la prise de main).
- **Non couvert** :
  - concurrence multi-sessions (`open`, `maxSessions`, `starting`, `closeAll`, `sweep`) ;
  - résolution DNS / protection SSRF (`resolveSafeBrowserTarget`, `sameTarget`, compteur `claims` de `navigate`) ;
  - appels concurrents multiples simultanés du même acteur (par exemple deux `act()` ou deux `dispatchInput()` empilés en même temps) ;
  - protocole DevTools / Podman (`podmanSessionDriver`, `cdpPipe`) et couches HTTP/CSRF (`browser-session-http.ts`, hormis la lecture `onChange` de `info()`) ;
  - propriété des sessions (`owner`, `reach`, `agent`, `attach`) : un refus d’accès rend `not_found` avant toute file, transition ou publication, donc il ne change aucun mode. Les tests `server/test/browser-session-scope.test.ts` couvrent ce contrôle ;
  - fermeture puis réouverture d'une session sous le même identifiant : le jeton reste lié à l'objet `Session` (`bound.session`), ce que les tests couvrent ;
  - effets tardifs dans le pilote : une commande `Runtime.callFunctionOn` partie avant un délai dépassé est notée `uncertain`, sans modèle de son effet ;
  - identité du nœud (DOM, AX, contexte d'exécution) et cadres enfants : le pilote ne suit que le document principal, ce que les tests en direct sur Chromium couvrent ;
  - le clic synthétique (`this.click()`) a `isTrusted` à `false` ; certaines pages peuvent l'ignorer ;
  - permis `browser.read` de l'inspection, budget de lectures et audit du bureau (`tool-desk.ts`) : seule la garde finale est modélisée (`deskValid`) ;
  - reçu du geste (#272) : un seul travail et une seule session. Le verrou par travail, le refus avant l'inspection, la réservation de `browser.act` après l'accord et sa libération avant le départ sont couverts par `server/test/browser-session-tools.test.ts` et `server/test/gesture-receipts.test.ts`. `RestartRecovers` laisse la session continuer après le redémarrage, ce qui ajoute seulement des comportements. Deux mutants vérifiés à la main : sans `~Locked` dans `PerformGo`, `NoGestureWhileLocked` casse ; avec une fin qui change un reçu `unknown`, `UnknownStaysUnknown` casse.
