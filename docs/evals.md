# Évaluations

Le harnais vérifie des comportements réels d'EzraBot. Chaque cas appelle les modules compilés de `server/dist/src`, avec une vraie base SQLite temporaire quand il en faut une. Aucun cas n'appelle le réseau, un modèle ou Podman.

## Lancer

```sh
npm run build
node scripts/run-evals.mjs
```

| Option | Effet |
| --- | --- |
| `--json` | écrit le bilan JSON sur la sortie standard au lieu du tableau |
| `--category <nom>` | lance une seule catégorie ; un nom inconnu quitte avec le code 2 |
| `--out <chemin>` | écrit le bilan : `x.json` en JSON, `x.md` en Markdown, un autre chemin est un dossier qui reçoit `scorecard.json` et `scorecard.md` |

Une valeur vide (`--category=` ou `--out=`) est refusée. Le dossier de `--out` est créé avant le premier cas : un chemin impossible (par exemple sous un fichier ordinaire) arrête le script tout de suite. Une erreur d'écriture du bilan donne un message en français, sans trace de pile.

Code de sortie : `0` si tous les cas réussissent, `1` si un cas échoue, `2` pour une option invalide ou vide, un serveur non compilé, un fournisseur `--live` absent ou non configuré, ou un bilan impossible à écrire. Le code `1` sert seulement aux échecs de cas.

`npm test --prefix server` lance aussi la suite complète, par `server/test/evals.test.ts`. La CI la vérifie donc à chaque PR.

## Mode réel (`--live`)

Ce mode est facultatif. Il envoie de vraies demandes à un fournisseur de modèle et peut coûter de l'argent. La CI ne le lance jamais : sans `--live`, aucun cas n'appelle le réseau.

```sh
npm run build
OPENAI_API_KEY=… node scripts/run-evals.mjs --live --provider openai --max-usd 0.10 --out bilan-live
MINO_LOCAL_BASE_URL=http://127.0.0.1:11434/v1 node scripts/run-evals.mjs --live --provider local --model qwen2.5:14b
```

| Option | Effet |
| --- | --- |
| `--live` | lance les cas réels de `evals/cases/live.mjs` au lieu de la suite déterministe |
| `--provider <nom>` | obligatoire : `openai`, `anthropic`, `gemini` ou `local` |
| `--model <id>` | modèle à utiliser ; sans valeur, le modèle par défaut du fournisseur (`MINO_LOCAL_MODEL` ou le premier modèle annoncé pour `local`) |
| `--max-usd <dollars>` | plafond strict de coût en dollars, `0.25` par défaut. Avant chaque requête (y compris après un appel d'outil), le script vérifie que le coût déjà dépensé plus la borne maximale de la requête suivante restent sous le plafond, et refuse aussi tout départ si le tarif ou un coût précédent est inconnu |

La clé vient seulement de l'environnement, lue comme le serveur la lit (`takeApiProviderConfig`) : `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, avec leur `MINO_*_BASE_URL` facultative, ou `MINO_LOCAL_BASE_URL` (et `MINO_LOCAL_API_KEY`, `MINO_LOCAL_MODEL`) pour un serveur local. Sans la variable du fournisseur choisi, le script quitte avec le code `2`, nomme la variable et n'envoie rien. La clé n'apparaît jamais dans la sortie ni dans le bilan.

Chaque cas passe par le vrai chemin d'EzraBot : `openStore`, `createApiEngine`, le bureau d'actions et `createWorker`, dans une base SQLite temporaire supprimée après le cas.

| Cas | Ce qui est vérifié |
| --- | --- |
| `live-structured-reply` | une demande en français reçoit une réponse JSON valide, non vide, enregistrée dans SQLite |
| `live-instruction-following` | les consignes du Bot imposent le marqueur `[EZRA-OK]` au début de la réponse |
| `live-context-recall` | le second tour d'une conversation retrouve le code donné au premier |
| `live-document-draft` | une demande de rédaction produit un document Markdown structuré (`# Compte rendu` et puces) enregistré dans SQLite |
| `live-read-tool-use` | le modèle appelle un outil de lecture du bureau d'actions pour le projet Orion et rapporte le code `CODE-42-EVAL` qu'il rend ; la lecture laisse une ligne d'audit |

Chaque résultat ajoute `provider`, `model`, `requests`, `inputTokens`, `outputTokens`, `costUsdMicros`, `unknownUsageCount` et `unknownCostCount`, lus dans `usage_ledger`. Le bilan ajoute `live` : fournisseur, modèle demandé, plafond, `budgetReached` et les totaux (dont `costUsd`). Le bilan Markdown ajoute une section « Fournisseur réel ». Un coût inconnu (jetons non rapportés) n'est pas compté dans le plafond : il est signalé à part.

Un modèle réel ne répond pas toujours de la même façon. Un échec isolé dit ce que ce modèle a fait ce jour-là ; il ne prouve pas un défaut d'EzraBot. Le délai d'un cas réel est de 180 s.

## Catégories

| Catégorie | Ce qui est vérifié |
| --- | --- |
| `approval` | verbes sensibles conjugués, actions composées, actions inconnues refusées, portée des règles de lecture, outils `COMPOSIO_*`, texte injecté sans effet, schéma de règle strict |
| `web` | adresses privées IPv4 et IPv6, métadonnées `169.254.169.254`, liaison DNS vers une adresse privée, redirection SearXNG non suivie, délai et annulation DNS, résultats marqués non fiables, `browser_read` refusé avant lancement, secrets retirés de l'environnement, options du conteneur |
| `admission` | plafond quotidien, capacité inconnue, permis à usage unique et transitions vers l'avant, libération avant départ, origine « événement » refusée, `MINO_BUDGETS` strict |
| `context` | tour sans outil, lectures annoncées comme lectures, propositions Composio, étape de document sans lecture, provenance d'un déclencheur, empreinte du contexte |
| `continuity` | signature HMAC V3 et rotation des secrets, fraîcheur et portée, rejeu dédupliqué, rotation des reçus d'événements, routine une fois par créneau, aucun rattrapage après un arrêt, purge complète d'un personnage |
| `skills` | brouillon exclu, empreinte exacte, fichier modifié refusé, liens et traversée refusés, révocation, aucune auto-approbation, fichier trop grand ou YAML refusé, texte injecté sans droit |

## Bilan

Chaque résultat contient `id`, `category`, `title`, `status` (`pass` ou `fail`), `durationMs`, et `evidence` (si réussi) ou `error` (si échoué). Le bilan ajoute `generatedAt`, la version de Node, les totaux, le taux de réussite et le détail par catégorie.

## Ajouter un cas

1. Choisir le fichier de sa catégorie dans `evals/cases/`, ou créer un fichier et l'ajouter à `evals/index.mjs`.
2. Ajouter un objet `{ id, category, title, run(context) }`. `id` est unique, sous la forme `categorie.nom-court`. `title` est une phrase en français qui dit le comportement attendu.
3. Dans `run`, appeler le vrai module compilé et vérifier avec `node:assert/strict`. Retourner une petite preuve (un objet). Une exception est un échec.
4. Pour un dossier temporaire, utiliser `context.tempDir('nom')`. Pour fermer une ressource, utiliser `context.defer(() => …)`. Le harnais nettoie tout après le cas, même s'il échoue ou dépasse 15 s. Après le délai, le cas est fermé : un `tempDir` tardif lève une erreur et un `defer` tardif s'exécute tout de suite, donc un cas qui reprend plus tard ne laisse aucun dossier.
5. Pour une base, `openSpace(context, { at, store })` de `evals/lib/server.mjs` ouvre un vrai store sur une horloge réglable. Fermer le store (`space.close()`) avant de lire ou de modifier le fichier SQLite : le store garde un verrou exclusif.
6. Vérifier que le cas échoue quand le comportement casse : modifier le module compilé, relancer, puis recompiler.

Un cas ne dépend ni d'une date précise, ni du réseau, ni de l'ordre des autres cas.

## Limites

- Les cas vérifient le serveur compilé. Ils ne lancent ni Codex, ni Claude, ni Chromium, ni Podman. Les tests `*-live` du serveur couvrent ces chemins quand l'outil est présent.
- Le harnais ne mesure pas encore les vraies tâches tirées des journaux (#54). Il couvre les garanties de sûreté et de continuité.
- Sans `--live`, le choix du fournisseur (routage) et le coût d'un tour ne sont pas couverts ici. Les tests du serveur les vérifient. Le mode `--live` mesure le coût réel de quatre tâches sur un fournisseur choisi.
