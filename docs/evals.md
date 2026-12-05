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

Code de sortie : `0` si tous les cas réussissent, `1` si un cas échoue, `2` pour une option invalide ou vide, un serveur non compilé, ou un bilan impossible à écrire. Le code `1` sert seulement aux échecs de cas.

`npm test --prefix server` lance aussi la suite complète, par `server/test/evals.test.ts`. La CI la vérifie donc à chaque PR.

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
- Le choix du fournisseur (routage) et le coût d'un tour ne sont pas couverts ici. Les tests du serveur les vérifient ; des cas d'évaluation viendront avec la vague 5A.
