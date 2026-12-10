---
name: verify-browser-session-formal
description: "Vérifie formellement en TLA+ (via TLC et /statechart) la machine à états asynchrone de server/src/browser-session.ts (prise de main humaine, baux, approbation PC, veille Podman et fermeture). À utiliser dès qu'un changement touche server/src/browser-session.ts ou server/src/browser-session-tools.ts, ou pour contrôler une régression de concurrence dans « Navigateur des Bots »."
---

# Vérification formelle — `browser-session`

Cette compétence vérifie par exploration exhaustive d'états (TLA+ / TLC 1.7.4) les promesses de sûreté et de concurrence de `createBrowserSessionRegistry` dans `server/src/browser-session.ts`.

Chaque changement dans la machine à états (prise de main humaine, approbation PC, mise en veille `suspend`/`resume`, file série `serial`, notifications `onChange`, fermeture `close`) crée des entrelacements `await` ou des publications intermédiaires que les tests unitaires n'atteignent pas.

## Couverture et commit de synchronisation

- **Commit de synchronisation (`sync commit`)** : `671fa3e4e0cf06a6378ba85710735fedacd90d13`
- **Outil** : TLC `tla2tools` `1.7.4` (SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`) sur Java `temurin-25` (via `mise`, ou variables `TLA2TOOLS` et `JAVA`).
- **Modèle** : `.agents/skills/verify-browser-session-formal/spec/BrowserSession.tla`
- **Configurations** :
  - `spec/BrowserSession.cfg` : les **12 invariants** complets (`TypeOK` + 11 invariants métier, incluant les 6 constats ouverts au commit de sync) + `NoDeadlock`.
  - `spec/BrowserSessionCore.cfg` : les **6 invariants déjà satisfaits** (`TypeOK` + 5 invariants de sûreté) + `NoDeadlock`, utile comme garde-fou anti-régression rapide (`exit 0`, ~2 s).
- **Vue lisible pour `/statechart`** : `spec/BrowserSession.view.mjs`

### Correspondance code ↔ modèle (`server/src/browser-session.ts`)

| Zone du code | Fonctions et lignes (`671fa3e`) | Actions TLA+ |
| --- | --- | --- |
| Transitions et verrouillage | `serial` (190-194), `transition` / `changed` (173-177, 196-200), `closedMeanwhile` (203), `busy` (207-209), `agentBlocked` (212-214), `dropClaim` (217-220) | `TransitionTo`, `DropClaimTo`, `CanStartSerial`, `Busy`, `AgentBlocked` |
| Approbation PC | `settleApproval` (223-229), `askApproval` (235-269), `decideApproval` (272-279) | `AskApprovalSync`, `AskApprovalWakeStart`, `AskResume*`, `AskApprovalAfterWake`, `ApprovalSettle` |
| Actions du Bot | `inTurn` (282-293), `act` (299-324), `click` / `type` / `navigate` / `snapshot` / `screenshot` (596-633) | `ActStart`, `ActSerialBegin`, `ActUnpauseOk`, `ActUnpauseFail`, `ActFinish` |
| Veille Podman | `suspend` (399-431), `resume` (433-438) | `SuspendStart`, `SuspendSerialBegin`, `SuspendPauseOk`, `SuspendPauseFail`, `SuspendUnpause*` |
| Fermeture | `close` (440-452) | `CloseSession`, `CloseContainer`, `Done` |
| Prise de main humaine | `agentPaused` (461-472), `requestTakeover` (478-515) | `TakeoverStart`, `TakeoverWakeStart`, `TakeoverResume*`, `TakeoverAfterWake`, `TakeoverBarrierPass`, `TakeoverConfirm*` |
| Relâche / révocation | `releaseTakeover` (518-531) | `ReleaseTakeover`, `ReleaseReadSerialBegin`, `ReleaseReadFinish` |
| Saisie humaine | `dispatchInput` (537-550) | `HumanInputStart`, `HumanInputSerialBegin`, `HumanInputFinish` |
| Spectateurs | `addViewer` (578-587), `removeViewer` (588-594) | `AddViewer`, `ViewerResume*`, `RemoveViewer` |
| Abonnés `onChange` / SSE | `server/src/browser-session-http.ts:224` (lecture de `registry.info()` lors de `changed()`) | Impulsion `lastPublished` dans `TransitionTo` |
| Pont outils chat (hors modèle direct, suivi pour dérive) | `server/src/browser-session-tools.ts` : `approved` (108-113), `confirmAgentPause` (195-198) | Documenté dans « Portée, bornes et exclusions » |

## Quand lancer cette vérification

Avant d'accepter un changement, vérifiez s'il touche les fichiers couverts depuis le commit de sync :

```bash
git diff --stat 671fa3e4e0cf06a6378ba85710735fedacd90d13 -- server/src/browser-session.ts server/src/browser-session-tools.ts
```

Si ce diff n'est pas vide (ou si le working tree modifie l'un de ces fichiers), mettez à jour le modèle si la logique a changé, puis relancez le contrôle.

## Exécuter le contrôle

### 1. Contrôle complet (tous les 12 invariants + `NoDeadlock`)

```bash
node .agents/skills/verify-browser-session-formal/scripts/check.mjs --mode all
```

### 2. Garde-fou rapide anti-régression (6 invariants déjà verts + `NoDeadlock`, ~2 s)

```bash
node .agents/skills/verify-browser-session-formal/scripts/check.mjs --mode core
```

### 3. Lire les résultats avec `/statechart`

Pour toute analyse visuelle ou contre-exemple lisible sans connaître TLA+, invoquez la compétence `/statechart` sur `.agents/skills/verify-browser-session-formal/spec/BrowserSession.tla` avec la config choisie (`BrowserSession.cfg` ou `BrowserSessionCore.cfg`) et le module de vue `.agents/skills/verify-browser-session-formal/spec/BrowserSession.view.mjs`, en dirigeant la sortie vers un dossier temporaire hors du dépôt (par exemple `/tmp/browser-session-statechart`). `/statechart` vérifie toutes les règles sans aucune règle ignorée (`68 130` états distincts < 100 000) et produit le plus court chemin de chaque violation en français clair ainsi qu'un graphe Mermaid.

## Propriétés vérifiées et état au commit `671fa3e`

Explore **68 130 états distincts** (profondeur 21, `generation` de 1 jusqu'à `MaxGen = 4`, 2 contrôleurs symétriques `{c1, c2}`).

| Invariant | Promesse | Risque si cassé | État à `671fa3e` |
| --- | --- | --- | --- |
| `TypeOK` | Chaque variable du modèle reste dans son domaine valide. | Corruption d'état interne du registre. | **Passe** |
| `ModeClaimConsistency` | `claim` existe ssi `mode` est `pausing_agent` ou `control` ; `lease` existe ssi `mode = control` avec `lease.generation = generation`. | L'interface et le serveur divergent sur qui a la main ; baux orphelins ou blocages. | **Passe** |
| `NoAgentOnPageUnderControl` | Le Bot n'exécute jamais une action sur la page en mode `control` et n'en lance jamais en `pausing_agent`, `control` ou `closed`. | Le Bot clique ou saisit sur la page pendant que la personne tape un mot de passe ou un code 2FA. | **Passe** |
| `HumanInputValidLease` | Une saisie humaine n'atteint la page qu'en mode `control` avec le bail et la génération courants. | Un contrôleur révoqué ou déconnecté injecte des touches dans une autre session. | **Passe** |
| `PageMutualExclusion` | Au plus une opération page (`act`, `input`, `readPage`) touche le conteneur à un instant donné. | Actions simultanées sur le même onglet DevTools et état de page incohérent. | **Passe** |
| `ClosedIsTerminal` | Une session fermée (`closed`) ne rouvre jamais. | Un rappel `unpause`/`pause` tardif ressuscite une session fermée. | **Passe** |
| `NoApprovalUnderTakeover` | Aucune approbation PC pendante n'est détenue ni publiée aux abonnés `onChange`/SSE pendant une prise de main (`pausing_agent` ou `control`). | Le flux SSE du PC reçoit un état `pausing_agent` affichant encore une carte d'approbation active. | **Échoue (constat #1)** |
| `NoApprovalPublishedOnClose` | `close()` ne publie pas un état `closed` aux abonnés `onChange`/SSE alors que `session.approval` est encore présent. | Le flux SSE du PC reçoit un état `closed` portant encore une approbation pendante. | **Échoue (constat #2)** |
| `NoApprovalWhenPaused` | Aucune approbation PC pendante ne coexiste avec `mode = paused`. | La session se gèle alors qu'une approbation attend sur le PC. | **Échoue (constat #3)** |
| `PausedContainerFrozenAndUnclaimed` | En mode `paused`, le conteneur est réellement gelé (`frozen`) et sans `claim`. | Le serveur croit le conteneur gelé alors que `driver.pause()` a échoué. | **Échoue (constat #4)** |
| `PageActionRequiresRunningContainer` | Aucune opération page ne s'exécute sur un conteneur gelé (`frozen`). | DevTools parle à un conteneur Podman figé et expire après 30 s. | **Échoue (constat #5)** |
| `NoApprovalWhenClosed` | Aucune approbation PC pendante ne reste installée sur une session fermée (`closed`). | Une approbation fantôme reste accrochée pendant 120 s à une session fermée. | **Échoue (constat #6)** |

## Constats réels trouvés dans le code actuel (`671fa3e`)

Ne jamais affaiblir ces 6 invariants pour faire passer TLC : ce sont 6 défauts réels observables dans `server/src/browser-session.ts`.

1. **Constat #1 (`NoApprovalUnderTakeover`, 2 pas)** — Dans `requestTakeover()` (`browser-session.ts:495-496`), `transition(session, 'pausing_agent')` déclenche `changed(session)` de façon synchrone **avant** `settleApproval()`. Un abonné `onChange` (dont le flux SSE dans `server/src/browser-session-http.ts:224`) lit et diffuse `{ mode: 'pausing_agent', approval: <active> }`.
2. **Constat #2 (`NoApprovalPublishedOnClose`, 2 pas)** — Dans `close()` (`browser-session.ts:443-444`), `dropClaim(session, 'closed')` appelle `transition(session, 'closed')` -> `changed(session)` **avant** `settleApproval(session, CLOSED)`. Les abonnés `onChange`/SSE reçoivent `{ mode: 'closed', approval: <active> }` avant l'effacement.
3. **Constat #3 (`NoApprovalWhenPaused`, 4 pas)** — `suspend()` (`browser-session.ts:410-428`) appelle `await driver.pause()`. Pendant ce `await`, `mode` vaut encore `'observing'`, donc `askApproval()` (`:235-255`) pose `session.approval`. Quand `driver.pause()` revient `true`, `suspend()` ne vérifie que `closedMeanwhile` et `session.claim` (`:411-412`), pas `busy(session)` / `session.approval`, et passe la session en `'paused'` avec une approbation PC active.
4. **Constat #4 (`PausedContainerFrozenAndUnclaimed`, 5 pas)** — Pendant `await driver.pause()` (`:410`), `requestTakeover()` réclame la session (`session.claim !== null`). Si `driver.pause()` renvoie `false` (le conteneur n'a pas gelé), `suspend()` entre dans `if (session.claim)` (`:412`) avant `if (!frozen)` (`:424`) et tente `driver.unpause()`. Si `unpause()` renvoie aussi `false`, les lignes `:420-421` passent inconditionnellement `mode = 'paused'` alors que le conteneur n'a jamais été gelé.
5. **Constat #5 (`PageActionRequiresRunningContainer`, 7 pas)** — Pendant `await driver.pause()` (`:410`), `requestTakeover()` pose `claim`, puis `releaseTakeover('revoke' | 'disconnect')` annule `claim` (`:526`) et met `readPage()` en file sur `serial` (`:528`). `driver.pause()` se termine (`frozen = true`), voit `session.claim === null` et passe en `'paused'` (`:428`). Ensuite, `serial` exécute le callback de `releaseTakeover` (`:528`), qui teste `closedMeanwhile` mais ne réveille pas un conteneur `paused` : `readPage` s'exécute sur un conteneur gelé.
6. **Constat #6 (`NoApprovalWhenClosed`, 8 pas)** — Sur une session `paused`, `askApproval()` appelle `await resume()` (`:245`), qui dégèle et résout `ok`. Juste avant que la continuation de `askApproval()` reprenne, `close()` passe `mode = 'closed'` et appelle `settleApproval(CLOSED)` (encore vide, `:443-444`). À la reprise (`:246-255`), `agentBlocked(session)` ne vérifie que `pausing_agent` et `control` — pas `closed` — et installe `session.approval` sur la session fermée.

## Distinguer un vrai bogue d'une erreur de modèle

1. Ouvrez la trace de contre-exemple (avec `/statechart` pour les étapes en français clair).
2. Pour chaque action de la trace, ouvrez la ligne exacte correspondante dans `server/src/browser-session.ts` (voir table de correspondance ci-dessus).
3. Vérifiez que chaque transition de la trace est réalisable en JavaScript mono-thread (frontière `await` réelle, ordre FIFO de `session.queue`, notifications `onChange` synchrones dans `transition()`, pas de ré-entrée impossible).
   - **Réalisable en JS** → **vrai bogue** : corrigez le code produit (ou signalez-le sans affaiblir l'invariant).
   - **Impossible en JS** (par exemple un `if` déjà présent dans le code n'a pas été reporté dans le `.tla`) → **erreur de modèle** : corrigez `spec/BrowserSession.tla` pour coller au code exact, puis relancez TLC.

## Mettre à jour après un changement voulu

1. Modifiez `spec/BrowserSession.tla` pour refléter exactement les nouveaux gardes, l'ordre des appels `settleApproval()`/`transition()`, ou les frontières `await` de `server/src/browser-session.ts`.
2. Si un des 6 constats ci-dessus est corrigé dans le code produit, vérifiez que son invariant passe désormais dans `BrowserSession.cfg`, puis ajoutez-le dans `BrowserSessionCore.cfg` et mettez à jour la section « Constats réels ».
3. Relancez `check.mjs --mode all` et `/statechart`.
4. **Ne mettez à jour `SYNC_COMMIT`** (dans `scripts/check.mjs`, ce `SKILL.md` et l'en-tête de `spec/BrowserSession.tla`) qu'après avoir vérifié que le modèle décrit fidèlement le code à ce nouveau commit. Pour une resynchronisation après dérive, utilisez `/maintain-formal-verification-skill`.

## Portée, bornes et exclusions

- **Vérifié** : 1 session ouverte dans `createBrowserSessionRegistry`, 2 contrôleurs symétriques (`{c1, c2}`), `generation` démarrant à `1` jusqu'à `MaxGen = 4` (jusqu'à 3 transitions de mode sur la trace principale, invariants vérifiés jusqu'à 1 pas au-delà de la borne), au plus 1 appel concurrent à la fois par rôle d'acteur (`act`, `askApproval`, `suspend`, `dispatchInput`, `releaseRead`, spectateur — chaque acteur pouvant se répéter une fois redevenu libre), file série FIFO fidèle avec barrières étiquetées par `claimGen`, pannes `pause`/`unpause`, timeouts `agentPaused` et publications synchrones `onChange`.
- **Non couvert** :
  - concurrence multi-sessions (`open`, `maxSessions`, `starting`, `closeAll`, `sweep`) ;
  - résolution DNS / protection SSRF (`resolveSafeBrowserTarget`, `sameTarget`, compteur `claims` de `navigate`) ;
  - appels concurrents multiples simultanés du même acteur (par exemple deux `act()` ou deux `dispatchInput()` empilés en même temps) ;
  - protocole DevTools / Podman (`podmanSessionDriver`, `cdpPipe`) et couches HTTP/CSRF (`browser-session-http.ts`, hormis la lecture `onChange` de `info()`) ;
  - fenêtre entre la résolution de `approved()` (`server/src/browser-session-tools.ts:108-113`) et l'appel ultérieur de `run()` (`registry.click` / `registry.type`) si une prise de main complète suivie d'un relâchement survient entre les deux (`claims` n'est vérifié que dans `navigate`, pas sur les actions approuvées).
