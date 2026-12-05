# Compétences `SKILL.md` confirmées

Une compétence est une procédure écrite que la personne relit et approuve. Le modèle peut la suivre. Elle n'accorde aucun droit.

Le module est `server/src/skills.ts`. Il n'est pas encore branché sur les tours de chat : ce lot livre le registre, ses règles de sûreté et le texte à injecter.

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

## Texte injecté

`formatApprovedSkillsForContext` rend une règle, puis une ligne JSON par compétence (`skill`, `name`, `version`, `sha256`, `allowedTools`, `truncated`, `procedure`). Le JSON empêche une procédure d'ouvrir une ligne à elle. Le bloc entier, règle et note d'omission comprises, tient dans `maxBytes` octets UTF-8 (16 Kio par défaut). Si la règle seule ne tient pas, le résultat est vide. Une procédure coupée porte `"truncated":true`, et les compétences omises sont comptées quand la note tient.

La règle dit que les compétences sont des procédures, qu'elles n'accordent aucun outil ni droit, n'approuvent aucune action, ne contournent aucune confirmation et ne remplacent pas Honcho.

## Vérifier

```sh
npm run build --prefix server
node --test --test-global-setup=server/dist/test/global-setup.js server/dist/test/skills.test.js
node scripts/run-evals.mjs --category skills
```

## Limites

- Aucune interface ni route HTTP ne crée, approuve ou révoque une compétence. Ce lot fournit le module seulement.
- Aucun tour ne reçoit encore le bloc. Le branchement sur `context.ts` viendra dans un lot séparé.
- Le registre ne protège pas contre une personne qui a déjà les droits d'écriture sur `manifest.json` : elle peut approuver à la place du serveur.
