# EzraBot

EzraBot est un assistant personnel sur votre PC. Discutez avec des personnages, organisez vos projets et retrouvez vos documents dans une interface web locale. Les réponses réelles utilisent votre session Codex.

![Démo EzraBot : accueil, brouillon, projets et personnages](docs/demo.gif)

Cette animation montre le vrai client React avec un espace temporaire synthétique. Elle présente la navigation et un brouillon, sans réponse IA ni connexion externe.

Client web React 19 et TypeScript, servi par le moteur PC fourni dans le dossier de spécifications. Les personnages utilisent les SVG originaux ; Three.js anime une texture issue des mêmes tracés, avec repli SVG sans WebGL. Les animations s’arrêtent en arrière-plan et suivent le mouvement réduit du système.

## Démarrer sur le PC

Node.js 24 ou supérieur et la commande officielle `codex` avec une session locale autorisée sont nécessaires pour les réponses réelles.

```bash
git clone https://github.com/charlescstpierr/EzraBot.git
cd EzraBot
npm ci
npm ci --prefix server
npm start
```

Ouvrir http://127.0.0.1:4317. Les bases de cette copie sont créées dans `server/data/` ; elles sont ignorées par Git. La session Codex est utilisée par le moteur existant, sans lecture ou copie de ses fichiers d’authentification. Aucune clé API n’est ajoutée au client.

Pour utiliser un autre port : `MINO_PORT=4328 npm start`. Ne pas exposer ce port directement sur Internet.

## Compilation et validation locales

```bash
npm ci --prefix desktop
npm run typecheck
npm run lint
npm run build
npm test
npx playwright install chromium
npm run test:ui
```

La compilation produit `server/dist/` et inclut le bundle React et son CSS. `npm start --prefix server` reconstruit également React ; installer les dépendances racine et serveur avant d’utiliser cette commande.

Les tests navigateur démarrent un service temporaire sur 127.0.0.1:4399 avec de nouvelles bases SQLite et un moteur volontairement indisponible. Aucun appel fournisseur n’est effectué. Les tests serveur emploient leurs moteurs contrôlés. Le workflow GitHub Actions compile et exécute les tests serveur sur chaque push et pull request. Les essais navigateur et les copies de protocoles mobiles sont aussi vérifiés dans GitHub Actions. Les captures et vidéos restent dans ses artefacts.

### Lisibilité

`npm run lint` vérifie `src/`, `server/src/` et `desktop/src/` avec ESLint (`eslint.config.mjs`). Ces fichiers restent hors de ce contrôle, volontairement : `tests/`, `server/test/`, `desktop/test/`, `server/mobile/`, `server/web/`, `server/tools/`, `desktop/scripts/`, `evals/`, `scripts/`, `.agents/` et les fichiers de configuration à la racine (`eslint.config.mjs`, `playwright.config.ts`). Installer d’abord les dépendances racine, `server/` et `desktop/` : sans elles, les règles avec types signalent de fausses erreurs. Les violations déjà présentes sont figées dans `eslint-suppressions.json`. Ce fichier peut seulement diminuer :

- une nouvelle violation fait échouer la commande (code 1) ;
- une entrée ajoutée ou un nombre augmenté dans ce fichier, par rapport à `git merge-base HEAD refs/remotes/origin/main`, fait échouer la commande (code 1). `scripts/check-suppressions.mjs` fait ce contrôle. Il donne le fichier, la règle et l’ancien et le nouveau nombre ;
- une violation corrigée dont la suppression reste dans le fichier fait échouer la commande (code 2). Lancer alors `npm run lint:prune`, puis commiter le fichier réduit ;
- une entrée dont le fichier n’existe plus, se trouve hors des trois dossiers, n’a pas un chemin normalisé (par exemple `src/../a.ts`), est un lien symbolique, passe par un lien symbolique ou n’a pas une extension vérifiée par ESLint fait échouer la commande (code 2). `npm run lint:prune` retire seulement les entrées inutiles des fichiers qu’ESLint lit, et celles des fichiers qui n’existent plus. Retirer ou renommer les autres entrées à la main ;
- un lien symbolique ou un sous-module suivi par git dans `src/`, `server/src/` ou `desktop/src/`, à la place d’un de ces dossiers ou au-dessus (par exemple `server` pour `server/src/`), fait échouer la commande (code 2). ESLint ne suit pas un dossier lié, et le CI ne récupère pas le contenu d’un sous-module : les fichiers derrière eux échapperaient au contrôle. Un lien vers un fichier est refusé aussi, pour que chaque fichier garde un seul chemin ;
- un fichier suivi par git dont le chemin, dans ces trois dossiers, contient un dossier `node_modules` fait échouer la commande (code 2). ESLint ignore toujours `node_modules` ;
- une entrée sous `node_modules`, ou dont le chemin passe par un fichier (par exemple `src/a.ts/b.ts`), fait échouer la commande (code 2) ;
- un fichier `eslint-suppressions.json` absent, invalide, qui est un lien symbolique ou qui n’est pas un fichier ordinaire, un nombre qui n’est pas un entier positif, une entrée sans règle ou un caractère nul dans un chemin ou une règle fait échouer la commande (code 2) ;
- un échec de git quand il liste les fichiers suivis ou compare la base à la copie de travail fait échouer la commande (code 2) ;
- une base qui n’est pas un commit, ou dont l’arbre ou le fichier de suppressions est illisible (objet git manquant compris), fait échouer la commande (code 2). Si la base existe sans ce fichier, le contrôle accepte son introduction (code 0).

`npm run lint` et `npm run lint:prune` imposent `--config eslint.config.mjs` : un autre fichier `eslint.config.*` placé dans un sous-dossier ne change pas les règles. Pour les règles typées, ESLint lit `src/` avec `tsconfig.json`, `server/src/` avec `server/tsconfig.json` et `desktop/src/` avec `desktop/tsconfig.json`, comme `npm run typecheck` pour `src/` et `server/src/`, et `npm run typecheck --prefix desktop` pour `desktop/src/`. Un autre `tsconfig.json` placé dans un sous-dossier, ou un import depuis un autre de ces dossiers, ne change pas ce choix. `npm run test:suppressions` vérifie le contrôle dans des dépôts git temporaires, et ces cas du typage.

Après un `git mv`, renommer la clé du fichier dans `eslint-suppressions.json` : le contrôle accepte les entrées de l’ancien chemin, sans hausse. Il prend ces entrées même si le nouveau chemin existait dans la base (`git rm b.ts && git mv a.ts b.ts`). Le contrôle demande à git de chercher les renommages sans limite de nombre (`-l0`). Il compare la base à l’état final, et non commit par commit. Il ne voit que les fichiers suivis par git : après un déplacement fait dans un éditeur ou avec `mv`, lancer `git add` sur le nouveau chemin avant le contrôle local.

Faux rouges connus. Dans ces cas, les violations déplacées comptent comme nouvelles (code 1) :

- un fichier est découpé, ou un `git mv` change plus de 50 % du fichier : git peut ne pas voir de renommage ;
- un fichier est déplacé et un autre fichier prend son ancien chemin, par exemple `a.ts` passe à `a/index.ts` et `a.ts` reste avec une réexportation : git peut voir l’ancien chemin modifié et le nouveau copié. Le contrôle ignore les copies ;
- un fichier en remplace un autre (`git rm b.ts && git mv a.ts b.ts`) : git peut voir `b.ts` modifié, sans renommage, par exemple quand les deux fichiers sont petits (moins de 400 octets environ) ou que leurs contenus se ressemblent. `b.ts` garde alors ses propres nombres de la base : le contrôle passe si les nouveaux nombres ne les dépassent pas, et échoue sinon.

Dans ces cas, corriger les violations, ou fusionner d’abord le déplacement seul dans une PR, puis la modification dans une autre.

Quand git reconnaît un renommage, le nouveau fichier reprend les nombres de l’ancien. Git compare les deux versions entières : garder tout l’ancien contenu ne suffit pas si le fichier grossit beaucoup. Le total ne monte jamais : un fichier renommé ne donne ses nombres qu’à un seul fichier. ESLint refuse aussi toute suppression qui ne sert plus.

Les commentaires `eslint-disable` et toute autre configuration dans le code sont ignorés et signalés (`noInlineConfig`). La commande échoue quand `import-x/no-cycle` trouve un nouveau cycle d’imports statiques entre plusieurs modules (`import`, `import type`, `export … from`). Cette règle dépend de la résolution des chemins par ESLint : un chemin qu’elle ne résout pas, par exemple un nom de fichier qui contient `?`, cache le cycle. Les autres formes ne sont pas garanties, par exemple un `import()` dynamique, un type écrit `import('./b').B`, un module chargé par `createRequire` ou un module qui s’importe lui-même. Les cycles de types déjà présents restent figés dans les suppressions.

Limites connues :

- une fonction ou un fichier déjà au-dessus d’un seuil peut encore grossir sans faire échouer la commande, car le nombre de violations ne change pas. Un contrôle séparé est suivi dans le ticket #210 ;
- ESLint compte les violations par fichier et par règle. Dans un même fichier, corriger une violation et en ajouter une autre de la même règle garde le même nombre : la commande passe. Le total ne monte pas.

Le CI lance ESLint sans `--cache`, car le cache ne revérifie pas les fichiers qui importent un fichier modifié. Il récupère tout l’historique pour lire la base.

## Routines

Une routine envoie un texte fixe à un personnage, à une heure de votre fuseau, sur les jours choisis, jusqu’à une date de fin et un plafond. Elle reste inactive jusqu’à son activation et demande un PC allumé. Voir [docs/routines.md](docs/routines.md).

## Événements de service

Un abonnement relie un déclencheur Composio à un personnage. Un événement signé crée au plus une demande, sans droit, outil ni approbation. La réception est éteinte sans `MINO_EVENTS_TRANSPORT`, `MINO_EVENTS_PORT` et `COMPOSIO_WEBHOOK_SECRET`. Voir [docs/evenements.md](docs/evenements.md).

## Services connectés (Composio)

Un personnage peut proposer une action sur un service relié. Vous confirmez chaque action exacte sur le PC, puis le serveur l’envoie une seule fois. Quand un service manque, le personnage peut proposer une carte de connexion dans le fil ; relier un compte ne lui donne aucun droit. La clé se donne au serveur avec `COMPOSIO_API_KEY`. Sans clé, cette fonction est désactivée et le reste ne change pas. Voir [docs/composio.md](docs/composio.md) pour la configuration, les preuves simulées et ce qui n’est pas vérifié avec le vrai service.

Les tests navigateur de cette fonction utilisent un second service temporaire sur 127.0.0.1:4398, avec un faux fournisseur et un faux moteur. Toutes ses données sont synthétiques.

## Mémoire Honcho

Un personnage peut utiliser Honcho comme seule mémoire longue. Vous créez et nommez son projet de mémoire sur le PC, après avoir lu ses limites. Vos demandes dans sa conversation et vos déclarations sont alors envoyées à Honcho, et chaque réponse montre les sources rappelées. Vous pouvez corriger, exclure, oublier, puis repartir d’un espace vide. Le serveur a besoin de `HONCHO_BASE_URL`, `HONCHO_API_KEY`, `HONCHO_WORKSPACE_PREFIX` et d’un budget `honcho` dans `MINO_BUDGETS`. Sans eux, cette fonction est absente et aucun appel ne part. Voir [docs/honcho-memory.md](docs/honcho-memory.md) pour la configuration, les garanties et ce qui n’est pas vérifié avec une instance réelle.

Les tests navigateur de cette fonction utilisent un troisième service temporaire sur 127.0.0.1:4397, avec un faux Honcho et un faux moteur. Toutes ses données sont synthétiques.

## Plafonds d’appels

Chaque appel Codex et chaque action Composio réserve sa place avant de partir. Par défaut, le serveur admet 1000 appels Codex et 200 actions Composio par jour UTC. Quand un plafond est atteint, l’appel ne part pas et le travail affiche la raison. Pour changer un plafond : `MINO_BUDGETS='{"codex":{"callsPerDay":300}}' npm start`. Voir [docs/admission.md](docs/admission.md) pour les origines des travaux, les états d’une réservation, la reprise après un arrêt et les limites connues.

## Ce que cette version apporte

- Chat Mino, Markdown sans HTML exécutable, invitations @, fils séparés et retours aux messages récents.
- Brouillons isolés par espace et personnage, préservation pendant un envoi, reprise réseau avec le même identifiant, refus serveur explicites.
- Projets avec dossier explicitement autorisé, propositions de mission avec leur message d’origine, choix de responsable pour la coordination, suivi et actions admises par le serveur.
- Documents éditables, versions et restauration, publication exacte dans le carnet local avec confirmation.
- Action sur un service connecté préparée depuis une version enregistrée d’un document. La carte nomme la version source. Une nouvelle version du document périme l’action avant l’envoi.
- Vue « Tous mes résultats » avec versions exactes, publications et missions à examiner ou validées. Filtre par personnage et activité repliable. Les résultats proviennent des vues locales existantes.
- Personnalisation des noms/couleurs et gestion des souvenirs de chaque personnage.
- Interface adaptative, clavier IME, dialogues avec gestion du focus et navigation clavier.

Le serveur, SQLite, les règles d’autorisation et les moteurs Codex proviennent du code `ac097512081dd2a2e73d81d42a7ffa3483a3a493` fourni. Les adaptations serveur exposent la page React et le type de réponse de mission. La mémoire accepte une base de modification pour refuser les écritures concurrentes périmées. La fixture historique `schema-v0.sql`, absente du ZIP, a été récupérée dans le dépôt local source.

## Limites explicites

Ce lot livre le client web PC. Le client natif Expo de référence reste dans `server/mobile/`. La page `/devices` conserve l’association PC/téléphone existante ; le nouveau React utilise les routes privées PC `/api/*`, et ne remplace pas le client HTTPS appairé `/m/*`. Aucune application Android/iPhone physique ni paquet natif n’a été compilé dans ce lot.

Les tests contrôlés ne prouvent ni une réponse réelle de Codex ni une connexion physique de téléphone. Les erreurs de moteur sont visibles. La présente copie ne configure pas Tailscale ou les certificats HTTPS et n’effectue aucune migration d’une installation personnelle existante.

Les six parcours sont disponibles dans React : envoi et invitations par identité, tâches et conflits documentaires, missions et décisions, projets avec contrôle, personnages avec mémoire protégée, recherche globale et lecture isolée des résultats. Les réglages du moteur, les formes, la suppression confirmée et le nettoyage des brouillons sont accessibles depuis Personnages. Le client de référence reste disponible sur `/advanced`.

Les réponses IA réelles, les appareils physiques et les accès externes restent hors de la recette automatique. Les commandes incertaines des panneaux restent reprenables tant que leur panneau est ouvert. Le composeur conserve aussi son envoi après rechargement. Une validation ne publie pas un résultat sur Internet.

Les apports retenus et les exclusions sont décrits dans [Apports et reste à vérifier](docs/apports-et-reste.md). Le journal de cette reprise est dans [Décisions](docs/decisions.tsv).

## Refaire la démo

Après avoir installé les dépendances racine et serveur, installez Chromium une fois avec Playwright. Aucun accès administrateur ni secret n'est nécessaire.

```bash
npx playwright install chromium
node scripts/generate-demo.mjs
node scripts/test-readme.mjs
```

Le générateur compile le projet, ouvre le vrai client dans Chromium et capture cinq scènes dans un espace SQLite temporaire. Le moteur IA est désactivé et le navigateur bloque les requêtes externes. Le script ferme le navigateur et le service, puis efface les données temporaires. Il remplace `docs/demo.gif` par une animation en boucle de 600 × 375 pixels, inférieure à 2 Mo. Le mouvement réduit fixe les mascottes pendant les captures. Aucun serveur personnel n'est utilisé.

Node.js 24 et les bibliothèques système nécessaires à Chromium doivent être disponibles. Le script n'installe pas ces bibliothèques. L'installation des dépendances et de Chromium demande un accès réseau ; la génération fonctionne ensuite hors ligne.

## Licence

EzraBot est distribué sous licence [MIT](LICENSE). Les dépendances conservent leurs licences respectives.
