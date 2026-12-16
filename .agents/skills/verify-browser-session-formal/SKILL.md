---
name: verify-browser-session-formal
description: "Vérifie formellement en TLA+ (via TLC et /statechart) la machine à états asynchrone de server/src/browser-session.ts (prise de main humaine, baux, approbation PC, veille Podman et fermeture). À utiliser dès qu'un changement touche server/src/browser-session.ts ou server/src/browser-session-tools.ts, ou pour contrôler une régression de concurrence dans « Navigateur des Bots »."
---

# Vérification formelle — `browser-session`

Cette compétence vérifie par exploration exhaustive d'états (TLA+ / TLC 1.7.4) les promesses de sûreté et de concurrence de `createBrowserSessionRegistry` dans `server/src/browser-session.ts`.

Chaque changement dans la machine à états (prise de main humaine, approbation PC, mise en veille `suspend`/`resume`, file série `serial`, notifications `onChange`, fermeture `close`) crée des entrelacements `await` ou des publications intermédiaires que les tests unitaires n'atteignent pas.

## Couverture et commit de synchronisation

- **Commit de synchronisation (`sync commit`)** : `fb9c0918b18d33428365030397b70244fea0c65b`
- **Outil** : TLC `tla2tools` `1.7.4` (SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`) sur Java `temurin-25` (via `mise`, ou variables `TLA2TOOLS` et `JAVA`).
- **Modèle** : `.agents/skills/verify-browser-session-formal/spec/BrowserSession.tla`
- **Configurations** :
  - `spec/BrowserSession.cfg` : les **12 invariants** complets (`TypeOK` + 11 invariants métier) + `NoDeadlock`. Tous passent depuis la correction des constats #2 à #6.
  - `spec/BrowserSessionCore.cfg` : les **12 invariants déjà satisfaits** (les mêmes que `BrowserSession.cfg`) + `NoDeadlock`, utile comme garde-fou anti-régression rapide (`exit 0`, ~2 s). Un futur invariant encore rouge va seulement dans `BrowserSession.cfg`.
- **Vue lisible pour `/statechart`** : `spec/BrowserSession.view.mjs`

### Correspondance code ↔ modèle (`server/src/browser-session.ts`)

| Zone du code | Fonctions et lignes (`fb9c091`) | Actions TLA+ |
| --- | --- | --- |
| Transitions et verrouillage | `serial` (192-196), `transition` / `changed` (175-179, 198-202), `closedMeanwhile` (205), `busy` (208-210), `agentBlocked` (213-215), `dropClaim` (226-229) | `TransitionTo`, `DropClaimTo`, `CanStartSerial`, `Busy`, `AgentBlocked` |
| Approbation PC | `approvalBlocked` (217-223), `detachApproval` / `settleApproval` (232-242), `askApproval` (248-281), `decideApproval` (284-291) | `AskApprovalSync`, `AskApprovalWakeStart`, `AskResume*`, `AskApprovalAfterWake`, `ApprovalSettle` |
| Actions du Bot | `inTurn` (294-305), `act` (311-336), `click` / `type` / `navigate` / `snapshot` / `screenshot` (616-653) | `ActStart`, `ActSerialBegin`, `ActUnpauseOk`, `ActUnpauseFail`, `ActFinish` |
| Veille Podman | `suspend` (411-451) et son drapeau `session.suspending`, `resume` (453-458) | `Suspending`, `SuspendStart`, `SuspendSerialBegin`, `SuspendPauseOk`, `SuspendPauseFail`, `SuspendUnpause*` (dont `SuspendUnpauseAfterFailLost`) |
| Fermeture | `close` (460-472) | `CloseNow`, `CloseSession`, `CloseContainer`, `Done` |
| Prise de main humaine | `agentPaused` (481-492), `requestTakeover` (498-535) | `TakeoverStart`, `TakeoverWakeStart`, `TakeoverResume*`, `TakeoverAfterWake`, `TakeoverBarrierPass`, `TakeoverConfirm*` |
| Relâche / révocation | `releaseTakeover` (538-551) | `ReleaseTakeover`, `ReleaseReadSerialBegin`, `ReleaseReadFinish` |
| Saisie humaine | `dispatchInput` (557-570) | `HumanInputStart`, `HumanInputSerialBegin`, `HumanInputFinish` |
| Spectateurs | `addViewer` (598-607), `removeViewer` (608-614) | `AddViewer`, `ViewerResume*`, `RemoveViewer` |
| Abonnés `onChange` / SSE | `server/src/browser-session-http.ts:224` (lecture de `registry.info()` lors de `changed()`) | Impulsion `lastPublished` dans `TransitionPublishing` |
| Pont outils chat (hors modèle direct, suivi pour dérive) | `server/src/browser-session-tools.ts` : `approved` (108-113), `confirmAgentPause` (195-198) | Documenté dans « Portée, bornes et exclusions » |

## Quand lancer cette vérification

Avant d'accepter un changement, vérifiez s'il touche les fichiers couverts depuis le commit de sync :

```bash
git diff --stat fb9c0918b18d33428365030397b70244fea0c65b -- server/src/browser-session.ts server/src/browser-session-tools.ts
```

Si ce diff n'est pas vide (ou si le working tree modifie l'un de ces fichiers), mettez à jour le modèle si la logique a changé, puis relancez le contrôle.

## Exécuter le contrôle

### 1. Contrôle complet (tous les 12 invariants + `NoDeadlock`)

```bash
node .agents/skills/verify-browser-session-formal/scripts/check.mjs --mode all
```

### 2. Garde-fou rapide anti-régression (12 invariants déjà verts + `NoDeadlock`, ~2 s)

```bash
node .agents/skills/verify-browser-session-formal/scripts/check.mjs --mode core
```

### 3. Lire les résultats avec `/statechart`

Pour toute analyse visuelle ou contre-exemple lisible sans connaître TLA+, invoquez la compétence `/statechart` sur `.agents/skills/verify-browser-session-formal/spec/BrowserSession.tla` avec la config choisie (`BrowserSession.cfg` ou `BrowserSessionCore.cfg`) et le module de vue `.agents/skills/verify-browser-session-formal/spec/BrowserSession.view.mjs`, en dirigeant la sortie vers un dossier temporaire hors du dépôt (par exemple `/tmp/browser-session-statechart`). `/statechart` vérifie toutes les règles sans aucune règle ignorée (`39 396` états distincts < 100 000) et produit le plus court chemin de chaque violation en français clair ainsi qu'un graphe Mermaid.

## Propriétés vérifiées et état au commit `fb9c091`

Explore **39 396 états distincts** (profondeur 21, `generation` de 1 jusqu'à `MaxGen = 4`, 2 contrôleurs symétriques `{c1, c2}`).

| Invariant | Promesse | Risque si cassé | État à `fb9c091` |
| --- | --- | --- | --- |
| `TypeOK` | Chaque variable du modèle reste dans son domaine valide. | Corruption d'état interne du registre. | **Passe** |
| `ModeClaimConsistency` | `claim` existe ssi `mode` est `pausing_agent` ou `control` ; `lease` existe ssi `mode = control` avec `lease.generation = generation`. | L'interface et le serveur divergent sur qui a la main ; baux orphelins ou blocages. | **Passe** |
| `NoAgentOnPageUnderControl` | Le Bot n'exécute jamais une action sur la page en mode `control` et n'en lance jamais en `pausing_agent`, `control` ou `closed`. | Le Bot clique ou saisit sur la page pendant que la personne tape un mot de passe ou un code 2FA. | **Passe** |
| `HumanInputValidLease` | Une saisie humaine n'atteint la page qu'en mode `control` avec le bail et la génération courants. | Un contrôleur révoqué ou déconnecté injecte des touches dans une autre session. | **Passe** |
| `PageMutualExclusion` | Au plus une opération page (`act`, `input`, `readPage`) touche le conteneur à un instant donné. | Actions simultanées sur le même onglet DevTools et état de page incohérent. | **Passe** |
| `ClosedIsTerminal` | Une session fermée (`closed`) ne rouvre jamais. | Un rappel `unpause`/`pause` tardif ressuscite une session fermée. | **Passe** |
| `NoApprovalUnderTakeover` | Aucune approbation PC pendante n'est détenue ni publiée aux abonnés `onChange`/SSE pendant une prise de main (`pausing_agent` ou `control`). | Le flux SSE du PC reçoit un état `pausing_agent` affichant encore une carte d'approbation active. | **Passe (constat #1 corrigé, #256)** |
| `NoApprovalPublishedOnClose` | `close()` ne publie pas un état `closed` aux abonnés `onChange`/SSE alors que `session.approval` est encore présent. | Le flux SSE du PC reçoit un état `closed` portant encore une approbation pendante. | **Passe (constat #2 corrigé, #260)** |
| `NoApprovalWhenPaused` | Aucune approbation PC pendante ne coexiste avec `mode = paused`. | La session se gèle alors qu'une approbation attend sur le PC. | **Passe (constat #3 corrigé, #230)** |
| `PausedContainerFrozenAndUnclaimed` | En mode `paused`, le conteneur est réellement gelé (`frozen`) et sans `claim`. | Le serveur croit le conteneur gelé alors que `driver.pause()` a échoué. | **Passe (constat #4 corrigé, #230)** |
| `PageActionRequiresRunningContainer` | Aucune opération page ne s'exécute sur un conteneur gelé (`frozen`). | DevTools parle à un conteneur Podman figé et expire après 30 s. | **Passe (constat #5 corrigé, #230)** |
| `NoApprovalWhenClosed` | Aucune approbation PC pendante ne reste installée sur une session fermée (`closed`). | Une approbation fantôme reste accrochée pendant 120 s à une session fermée. | **Passe (constat #6 corrigé, #260)** |

## Défauts corrigés et vérifiés (`fb9c091`)

Les deux configurations vérifient les six corrections. Conserver ces invariants pour détecter les régressions.

1. **Constat #1 (`NoApprovalUnderTakeover`, corrigé par #256)** — Avant la correction, `requestTakeover()` appelait `transition(session, 'pausing_agent')`, donc `changed(session)`, **avant** `settleApproval()`. Un abonné `onChange` (dont le flux SSE dans `server/src/browser-session-http.ts:224`) lisait `{ mode: 'pausing_agent', approval: <active> }` et pouvait encore refuser cette approbation. Désormais, `detachApproval()` retire et règle l'approbation sans publier, puis `transition(session, 'pausing_agent')` publie une seule mise à jour sans approbation. Le modèle le reflète dans `TakeoverStart` et `TakeoverAfterWake` (après réveil) via `SettleThenTakeover`, et l'invariant fait partie de `BrowserSessionCore.cfg`.
2. **Constat #2 (`NoApprovalPublishedOnClose`, corrigé par #260)** — Avant la correction, dans `close()`, `dropClaim(session, 'closed')` appelait `transition(session, 'closed')` -> `changed(session)` **avant** `settleApproval(session, CLOSED)`. Les abonnés `onChange`/SSE recevaient `{ mode: 'closed', approval: <active> }` avant l'effacement. Désormais, `detachApproval(session, CLOSED)` retire et règle l'approbation sans publier, puis `dropClaim(session, 'closed')` publie une seule mise à jour `closed` sans approbation. Le modèle le reflète dans `CloseSession`, et l'invariant fait partie de `BrowserSessionCore.cfg`.
3. **Constat #3 (`NoApprovalWhenPaused`, corrigé par #230)** — Avant la correction, `suspend()` appelait `await driver.pause()`. Pendant ce `await`, `mode` valait encore `'observing'`, donc `askApproval()` posait `session.approval`, aussi juste après un réveil demandé par cette approbation. Quand `driver.pause()` revenait `true`, `suspend()` passait la session en `'paused'` avec une approbation PC active. Désormais, l'étape série de `suspend()` pose `session.suspending` juste avant `driver.pause()` et l'efface dans un `finally`, même en cas d'échec ou d'exception. `approvalBlocked(session)` rend `busy` tant que ce drapeau est posé, avant et après le réveil, et la vérification après réveil refuse aussi une session revenue en `paused`. Le modèle le reflète par `Suspending` dans `AskApprovalSync`, `AskApprovalWakeStart` et `AskApprovalAfterWake`.
4. **Constat #4 (`PausedContainerFrozenAndUnclaimed`, corrigé par #230)** — Avant la correction, pendant `await driver.pause()`, `requestTakeover()` réclamait la session. Si `driver.pause()` renvoyait `false` puis `driver.unpause()` aussi `false`, `suspend()` passait la session en `'paused'` alors que Podman n'avait jamais confirmé le gel. Sans prise de main, le même double échec laissait la session en `'observing'` sur un conteneur peut-être gelé. Le contrat du pilote ne dit `true` que si le cgroup lit `frozen` (`pause`) ou `thawed` (`unpause`) : après ces deux `false`, l'état du conteneur est inconnu. Désormais, `suspend()` ne publie `'paused'` qu'après un gel confirmé. Un gel confirmé suivi d'un dégel refusé garde la règle établie (`'paused'`, prise de main refusée). Un gel et un dégel tous deux non confirmés déclenchent `close()`. La fermeture bloque les accès à la page et empêche tout nouveau bail. La suppression du conteneur attend son tour dans la file. Une fois sorti de la file, `suspend()` vérifie le résultat de la suppression et signale un éventuel échec. Le modèle laisse `SuspendPauseFail` choisir un conteneur `running` ou `frozen` et ferme la session dans `SuspendUnpauseAfterFailLost`.
5. **Constat #5 (`PageActionRequiresRunningContainer`, corrigé par #230)** — Avant la correction, pendant `await driver.pause()`, `requestTakeover()` posait `claim`, puis `releaseTakeover('revoke' | 'disconnect')` annulait `claim` et mettait `readPage()` en file. `driver.pause()` se terminait (`frozen = true`), voyait `session.claim === null` et passait en `'paused'`. Ensuite, la lecture de `releaseTakeover` s'exécutait sur un conteneur gelé. Désormais, cette lecture ne touche pas une session `closed` ou `paused` : `snapshot` vaut `null` et le conteneur n'est pas réveillé pour rien. Le modèle le reflète dans `ReleaseReadSerialBegin`.
6. **Constat #6 (`NoApprovalWhenClosed`, corrigé par #260)** — Avant la correction, sur une session `paused`, `askApproval()` appelait `await resume()`, qui dégèle et résout `ok`. Juste avant la reprise de `askApproval()`, `close()` passait `mode = 'closed'` et réglait une approbation encore vide, par exemple depuis l'abonné `onChange` qui reçoit la mise à jour `observing` du réveil. À la reprise, `agentBlocked(session)` ne vérifiait que `pausing_agent` et `control` et installait `session.approval` sur la session fermée. Désormais, la vérification après réveil passe par `approvalBlocked(session)`, qui teste d'abord `closedMeanwhile(session)` et rend `closed`. Le modèle le reflète dans `AskApprovalAfterWake`, et l'invariant fait partie de `BrowserSessionCore.cfg`.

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

- **Vérifié** : 1 session ouverte dans `createBrowserSessionRegistry`, 2 contrôleurs symétriques (`{c1, c2}`), `generation` démarrant à `1` jusqu'à `MaxGen = 4` (jusqu'à 3 transitions de mode sur la trace principale, invariants vérifiés jusqu'à 1 pas au-delà de la borne), au plus 1 appel concurrent à la fois par rôle d'acteur (`act`, `askApproval`, `suspend`, `dispatchInput`, `releaseRead`, spectateur — chaque acteur pouvant se répéter une fois redevenu libre), file série FIFO fidèle avec barrières étiquetées par `claimGen`, pannes `pause`/`unpause`, timeouts `agentPaused` et publications synchrones `onChange`.
- **Hypothèses sur le pilote** : `pause()` à `true` veut dire conteneur gelé ; à `false`, le conteneur peut être gelé ou en marche. `unpause()` à `true` veut dire conteneur en marche ; à `false`, le conteneur garde l'état qu'il avait (règle établie du dégel normal et du retour arrière de la prise de main).
- **Non couvert** :
  - concurrence multi-sessions (`open`, `maxSessions`, `starting`, `closeAll`, `sweep`) ;
  - résolution DNS / protection SSRF (`resolveSafeBrowserTarget`, `sameTarget`, compteur `claims` de `navigate`) ;
  - appels concurrents multiples simultanés du même acteur (par exemple deux `act()` ou deux `dispatchInput()` empilés en même temps) ;
  - protocole DevTools / Podman (`podmanSessionDriver`, `cdpPipe`) et couches HTTP/CSRF (`browser-session-http.ts`, hormis la lecture `onChange` de `info()`) ;
  - propriété des sessions (`owner`, `reach`, `agent`, `attach`) : un refus d’accès rend `not_found` avant toute file, transition ou publication, donc il ne change aucun mode. Les tests `server/test/browser-session-scope.test.ts` couvrent ce contrôle ;
  - fenêtre entre la résolution de `approved()` (`server/src/browser-session-tools.ts:108-113`) et l'appel ultérieur de `run()` (`registry.click` / `registry.type`) si une prise de main complète suivie d'un relâchement survient entre les deux (`claims` n'est vérifié que dans `navigate`, pas sur les actions approuvées).
