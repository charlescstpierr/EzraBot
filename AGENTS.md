# Règles des agents — EzraBot

Ces règles s’appliquent à tout le dépôt.

## Avant de commencer

- Lire le ticket, les instructions du dépôt et le code concerné.
- Reprendre un ticket existant. Si la demande n’a pas de ticket, en créer un avec son objectif et sa portée.
- Traiter une seule demande par PR. Écarter les changements sans lien avec cette demande.

## Tickets et méthode de travail

Cette méthode reprend les principes publics de [T3 Code](https://github.com/pingdotgg/t3code/blob/main/AGENTS.md#plans-and-work-artifacts) et sa règle [une demande par PR](https://github.com/pingdotgg/t3code/blob/main/CONTRIBUTING.md#one-problem), adaptés à EzraBot.

- Chercher les tickets et les PR existants avant de créer du travail. Reprendre ce qui couvre déjà la demande.
- Avant de commencer, vérifier que le ticket n’est pas déjà pris. Le réclamer en l’assignant au compte GitHub utilisé et en indiquant le lien du thread responsable ainsi que « en cours ». Si un autre thread le traite déjà, ne pas travailler en doublon. En cas d’abandon, signaler l’arrêt et libérer la prise en charge.
- Garder les grandes évolutions dans un ticket de suivi. Pour le plan global d’EzraBot, utiliser le ticket #16 ; la mémoire et l’historique restent suivis dans le ticket #15.
- Distinguer les lots du plan des tickets d’exécution. Les douze lots ne fixent ni le nombre de PR ni le nombre final de tickets.
- Créer un ticket d’exécution lorsqu’une demande autorisée est assez précise pour être réalisée et relue séparément. Découper un lot qui contient plusieurs résultats indépendants.
- Appliquer aux titres des tickets les conventions de la section « Commits et titres de PR » : préfixe anglais en minuscules, portée utile et description concrète en français. Exemple : `feat(web): recherche des sources pour préparer un document`.
- Donner à chaque ticket un objectif concret, le comportement attendu, la portée et les exclusions, les dépendances, les critères de fin et les vérifications prévues. Pour un bogue, ajouter la reproduction et le comportement observé.
- Relier chaque ticket d’exécution au ticket de suivi. Nommer ses blocages avec les numéros des tickets concernés. Ne pas annoncer un ticket prêt tant qu’une dépendance nécessaire reste non résolue.
- Faire une PR par demande d’exécution. Inclure les contrats, le serveur, les clients, les tests et la documentation nécessaires à cette même demande. Séparer les corrections ou nettoyages indépendants.
- Garder le suivi actif dans les tickets GitHub. Ne pas commiter les plans de travail, les notes de recherche, les listes de suivi parallèles ou les fichiers temporaires d’agents.

## Exécution et revue

- Avancer sur une demande principale, avec au plus une seconde demande indépendante en parallèle. Quand plusieurs agents écrivent, utiliser des worktrees ou des copies de travail distincts, chacun avec sa branche.
- Ne pas faire modifier le même contrat partagé par deux auteurs en même temps. Intégrer le contrat requis avant le travail qui en dépend.
- Choisir la plus petite modification qui livre tout le comportement demandé. Vérifier les points d’entrée, les clients PC et mobile, les moteurs et les droits concernés. Signaler les parties non prises en charge ou non vérifiées.
- Vérifier le résultat réel avec les contrôles adaptés au dépôt. Une compilation réussie ou la phrase « les tests passent » ne remplace pas la preuve du comportement attendu.
- Avant de déclarer un changement de code prêt pour le propriétaire, obtenir une revue indépendante de son auteur. Vérifier les remarques dans le code, corriger les défauts confirmés et expliquer les remarques écartées. Pour une modification de documentation seule, relire le contenu et le diff.
- Une note de conseil évalue ce qui a été relu. Elle ne prouve ni le fonctionnement du produit ni sa supériorité sur un concurrent.
- Mettre le ticket de suivi à jour après chaque livraison. Ne marquer un résultat livré qu’après les vérifications requises ; fermer le ticket d’exécution lorsque sa PR est fusionnée par le propriétaire.

## Portée et risque

- Décrire ce qui change et les effets possibles.
- Indiquer le risque : **faible**, **moyen** ou **élevé**. Donner une raison courte.
- Signaler les limites et les vérifications non faites. Ne pas annoncer un résultat non observé.

## Commits et titres de PR

- Utiliser un préfixe anglais en minuscules : `fix`, `feat`, `docs`, `test`, `refactor`, `build`, `ci` ou `chore`.
- Ajouter une portée si elle aide à comprendre le changement.
- Écrire le reste en français simple : phrases courtes, verbes directs, mots concrets, selon l’esprit ASD-STE100.
- Exemple : `fix(web): les nouveaux fils ne font plus monter le processeur`.

## Description de la PR

Présenter ces éléments dans cet ordre :

1. **Problème** : le besoin ou le défaut observé.
2. **Correction** : le comportement après le changement et la portée des fichiers modifiés.
3. **Vérification** : les commandes exécutées, leurs résultats et les preuves utiles.
4. **Taille** : recopier l’étiquette GitHub, de XS à XXL. Ne pas inventer la taille. Si aucune étiquette n’est attribuée, écrire « non attribuée » et le signaler. Dès que GitHub ajoute l’étiquette, mettre la description à jour.
5. **Risque** : faible, moyen ou élevé, avec sa raison.
6. **Modèle et outil** : indiquer le modèle et l’outil réellement utilisés.

Terminer par le lien au ticket, par exemple `Closes #12`.

## Vérification et preuves

- Exécuter les vérifications adaptées au changement. La compilation locale reste possible ; utiliser GitHub Actions selon la configuration du dépôt et les instructions du propriétaire.
- Pour un changement d’interface, fournir des images avant et après.
- Si le comportement visible bouge, fournir aussi une vidéo.
- Pour un bogue de logique, fournir un test qui échoue avant la correction et passe après.
- Téléverser les images et les vidéos sur GitHub, puis mettre leurs liens dans la PR. Ne jamais les commiter. Le code du test de régression reste dans le dépôt.
- Pour une modification de documentation seule, vérifier le contenu et le diff. Les images, la vidéo et le test de régression ne sont pas requis.
- Ne jamais inclure de secret, de base personnelle ou de donnée privée dans les preuves.

## Publication et suivi

- Vérifier les fichiers avant de pousser. Exclure les secrets, les bases locales, les données d’exécution et les dépendances installées.
- Lier chaque PR à son ticket avec `Closes #<numéro>`.
- Respecter l’attribution automatique des étiquettes de taille lorsqu’elle est configurée. Ne pas ajouter une automatisation hors de la demande en cours.
- Rapporter les échecs de compilation, de test ou de contrôle. Ne pas les masquer.

## Fusion

- Seul le propriétaire peut fusionner, après son approbation écrite pour cette PR.
- Les agents ne fusionnent jamais, même après cette approbation.
- Ne pas activer la fusion automatique. Ne pas pousser directement sur la branche principale.
