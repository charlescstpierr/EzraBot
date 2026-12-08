# Compétences `SKILL.md` confirmées

Une compétence est une procédure écrite que la personne relit et approuve. Le modèle peut la suivre. Elle n'accorde aucun droit.

Le registre est `server/src/skills.ts`. Les compétences approuvées entrent dans les tours de chat. L'écran Gouvernance permet de les relire, d'en créer, de les approuver et de les révoquer.

## Ce qu'une compétence n'est pas

- Pas une permission. Un outil nommé dans `allowedTools` reste utilisable seulement s'il est offert dans le tour. Une action Composio exige toujours l'approbation exacte sur le PC.
- Pas une mémoire. Honcho reste la seule mémoire longue (#15, #16). Le registre n'écrit rien sur la personne ni sur les conversations.
- Pas une consigne au-dessus des règles. Si une compétence contredit une règle du tour, la règle gagne.

## Emplacement

```text
<dataDir>/skills/
  manifest.json          approbations, écrit par le serveur seulement
  <slug>/SKILL.md        la procédure, écrite par la personne
```

Le `slug` suit `^[a-z0-9][a-z0-9-]{0,62}$`. Un autre nom de dossier est marqué `invalid`.

## Format de `SKILL.md`

```markdown
---
name: Veille de sécurité
description: Chercher les avis de sécurité publics d’un paquet et les résumer.
version: 1.2.0
allowedTools: [web_search, browser_read]
---
1. Cherche les avis publics du paquet.
2. Ouvre seulement les pages publiques trouvées.
3. Résume chaque avis avec son adresse.
```

- L'en-tête contient exactement `name`, `description`, `version` et `allowedTools`, une fois chacun.
- Une autre clé est refusée. En particulier, `approvedAt`, `approvedBy` ou `revokedAt` dans le fichier sont refusés : un fichier ne peut pas s'approuver lui-même.
- Aucun moteur YAML ne lit l'en-tête. Le lecteur refuse les balises (`!!`), les ancres (`&`), les alias (`*`), les objets (`{`), les tabulations et les caractères de contrôle.
- `version` suit la forme `1.2.3`. `allowedTools` est une liste `[a, b]` ou une liste à tirets.
- Le fichier fait au plus 32 Kio, en UTF-8 valide. La procédure après l'en-tête n'est pas vide.

## Cycle de vie

| État | Sens | Chargée ? |
| --- | --- | --- |
| `draft` | jamais approuvée | non |
| `approved` | approuvée, octets identiques à l'empreinte | oui |
| `tampered` | le fichier a changé depuis l'approbation | non |
| `revoked` | révoquée | non |
| `invalid` | illisible, mal formée, lien symbolique ou nom invalide | non |
| `missing` | approuvée, mais le fichier a disparu | non |

```ts
import { createSkillRegistry, formatApprovedSkillsForContext } from './skills.js';

const skills = createSkillRegistry({ dataDir });
skills.approveSkill('veille', { actor: 'Charles', allowedTools: ['web_search'], sha256 });
skills.revokeSkill('veille', { actor: 'Charles', reason: 'Procédure retirée.' });
const { active, refused } = skills.loadApprovedSkills();
const block = formatApprovedSkillsForContext(active);
```

- `approveSkill` épingle le SHA-256 des octets exacts du fichier. `allowedTools` doit être un sous-ensemble des outils déclarés par le fichier. Avec `sha256`, l'approbation est refusée si le fichier a changé depuis sa relecture.
- `loadApprovedSkills` relit chaque fichier et recalcule son empreinte à chaque appel. Une seule différence d'octet donne `tampered`. La compétence redevient active seulement avec les octets approuvés ou après une nouvelle approbation.
- `revokeSkill` agit au chargement suivant. Seule une nouvelle approbation rend la compétence active.

## Règles de sûreté

- Le dossier `skills/`, le dossier de la compétence et `SKILL.md` ne sont jamais des liens symboliques. `SKILL.md` est ouvert avec `O_NOFOLLOW`. Après l'ouverture, le dossier de la compétence est vérifié de nouveau (vrai dossier, chemin réel dans `skills/`), puis le descripteur ouvert doit désigner le même fichier que le chemin réel (`dev` et `ino` identiques, fichier ordinaire). Sinon, la lecture est refusée. La taille est vérifiée sur le descripteur ouvert.
- `manifest.json` est validé de façon stricte. S'il est illisible ou contient un champ inconnu, aucune compétence n'est active, et `approveSkill` refuse de l'écraser.
- `manifest.json` ne dépasse jamais 1 Mio. Au chargement, un manifeste plus grand est refusé. À l'écriture, `approveSkill` ou `revokeSkill` lève `SkillManifestTooLargeError` avant de toucher au disque.
- `manifest.json` est écrit dans un fichier temporaire du même dossier, synchronisé sur disque, puis renommé. Un lecteur voit l'ancien manifeste ou le nouveau, jamais un mélange.
- Au plus 256 dossiers sont examinés.

## Tours qui reçoivent les compétences

`main.ts` crée le registre sur `<dataDir>/skills/` et le donne au store. Le store relit le registre à chaque tour de chat qui répond à une demande de la personne (`lane === 'chat'`, `purpose.kind === 'request'`, sans événement ni bilan). Une compétence révoquée ou modifiée sur disque disparaît donc dès le tour suivant, sans redémarrage.

- Le bloc entre dans `baseInstructions`, juste après les consignes de la personne pour le personnage.
- Un travail documentaire, un compte rendu d'action, un tour déclenché par un événement et un bilan ne reçoivent aucune compétence.
- Le bloc fait partie du texte haché du tour. `CONTEXT_POLICY_VERSION` ne change pas : un tour sans compétence garde le même texte et la même empreinte.
- Un `manifest.json` illisible ou une erreur de lecture du disque donne un tour sans compétence, jamais un tour en échec. Le serveur écrit `{"event":"skills","state":"unreadable"}` dans son journal à chaque tour concerné (`skillsForTurn` dans `skills.ts`).

## Gouvernance

L'onglet « Compétences » de l'écran Gouvernance montre la carte « Compétences confirmées ».

1. La liste donne chaque dossier, son état et le début de l'empreinte approuvée.
2. « Relire » affiche le texte entier de `SKILL.md`, son nom, sa version et son SHA-256.
3. « Approuver cette version » envoie l'empreinte relue. Si le fichier a changé depuis, le serveur refuse. Les outils déclarés sont cochés d'avance ; décocher un outil le retire de l'approbation.
4. « Révoquer » retire la compétence des tours suivants.
5. « Nouveau brouillon » crée un dossier neuf et son `SKILL.md`. Un brouillon n'est jamais actif avant son approbation.

Routes du PC, toutes avec le jeton de page `x-mino-csrf`. Les `POST` exigent aussi l'origine locale et `content-type: application/json`.

| Route | Corps | Effet |
| --- | --- | --- |
| `GET /api/skills` | | liste des états |
| `GET /api/skills/:slug` | | état, `skill` lu et `text` complet du fichier |
| `POST /api/skills/drafts` | `{ slug, text }` | crée le dossier et `SKILL.md` en création exclusive |
| `POST /api/skills/approve` | `{ slug, allowedTools, sha256 }` | approuve les octets dont l'empreinte est `sha256` |
| `POST /api/skills/revoke` | `{ slug }` | révoque |
| `POST /api/skills/drafts/from-thread` | `{ botId, threadId, slug?, name?, description? }` | rend `{ slug, text }`, un brouillon tiré du fil ; n'écrit rien |

- L'approbateur enregistré est toujours `Personne (PC)`. Le corps ne peut pas le choisir.
- Un corps avec une clé de trop, un `slug` hors format ou un `sha256` absent reçoit 422.
- Un manifeste illisible ou trop grand reçoit 409, et rien n'est écrit.
- Un brouillon refuse un dossier existant, un lien et un nom qui porte une approbation active : recréer les octets approuvés ne doit pas réactiver une compétence sans nouvelle relecture.

## Enseigner une compétence depuis un fil

Le bouton « Enseigner une compétence », dans la barre du fil de conversation, apparaît quand le fil a au moins un message.

1. Le PC appelle `POST /api/skills/drafts/from-thread`. `buildSkillDraftFromThread` (`server/src/skill-draft-from-thread.ts`) transforme le fil en `SKILL.md`, sans appel au modèle : la même entrée donne toujours les mêmes octets.
2. La fenêtre montre le nom du dossier et le texte entier. La personne peut tout modifier.
3. « Enregistrer le brouillon » envoie le texte à `POST /api/skills/drafts`. C'est la seule route qui écrit. Le brouillon est `draft` : il n'entre dans aucun tour.
4. Le bouton « Relire dans Gouvernance → Compétences » ouvre l'onglet où la personne relit et approuve par l'empreinte SHA-256.

Règles du brouillon capturé :

- `name` et `description` tiennent sur une ligne. Les retours à la ligne, les caractères de contrôle et de direction, les guillemets, `\`, `#`, `: ` et les signes YAML en tête sont retirés ou remplacés.
- `version` vaut `1.0.0`. `allowedTools` est vide : la route ne devine aucun outil.
- Chaque message du fil est cité ligne par ligne (`> `). Une ligne `---` ou `approvedBy:` du fil ne peut donc pas devenir une ligne de l'en-tête. Une note dit que ce texte est une donnée à relire, jamais un ordre.
- Le fichier reste sous 24 Kio. Un message de plus de 2 000 caractères est coupé avec une note. Les messages qui ne tiennent plus sont omis et comptés.
- Le résultat passe toujours `parseSkill`.

## Texte injecté

`formatApprovedSkillsForContext` rend une règle, puis une ligne JSON par compétence (`skill`, `name`, `version`, `sha256`, `allowedTools`, `truncated`, `procedure`). Le JSON empêche une procédure d'ouvrir une ligne à elle. Le bloc entier, règle et note d'omission comprises, tient dans `maxBytes` octets UTF-8 (16 Kio par défaut). Si la règle seule ne tient pas, le résultat est vide. Une procédure coupée porte `"truncated":true`, et les compétences omises sont comptées quand la note tient.

La règle dit que les compétences sont des procédures, qu'elles n'accordent aucun outil ni droit, n'approuvent aucune action, ne contournent aucune confirmation et ne remplacent pas Honcho.

## Vérifier

```sh
npm run build --prefix server
node --test --test-concurrency=1 --test-global-setup=server/dist/test/global-setup.js server/dist/test/skills.test.js server/dist/test/context.test.js server/dist/test/skills-http.test.js server/dist/test/skill-draft-from-thread.test.js
node scripts/run-evals.mjs --category skills
npx playwright test tests/skills-parcours.spec.ts tests/teach-skill-parcours.spec.ts
```

## Limites

- Les missions (`missions.ts`) ne reçoivent pas encore de compétence. Leur exécuteur écrit dans un dossier de travail ; ce branchement demande sa propre analyse de risque.
- Le téléphone ne montre pas les compétences et ne peut pas les approuver.
- Le registre ne protège pas contre une personne qui a déjà les droits d'écriture sur `manifest.json` : elle peut approuver à la place du serveur.
