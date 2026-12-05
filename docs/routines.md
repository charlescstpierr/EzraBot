# Routines

Une routine envoie un texte fixe à un personnage, à une heure de votre fuseau, à intervalle fixe ou selon une expression cron. Chaque envoi crée une demande dans le fil, comme un message que vous auriez tapé, mais marquée « Routine ». Elle passe par la même admission et le même worker que le chat.

## Ce que la personne règle

- Le personnage. Il ne change plus après la création. Pour un autre personnage, créez une autre routine.
- Le texte. Texte seul : ni pièce jointe, ni invitation @, ni mode document, ni source choisie.
- L’heure locale `HH:MM` et les jours de la semaine.
- La répétition, facultative. Sans elle, une demande par jour choisi, à l’heure locale. Voir « Intervalle et cron ».
- Le fuseau. Une zone nommée, par exemple `America/Toronto`, ou `UTC`. Un décalage fixe comme `+05:00` ou `Etc/GMT+5` est refusé.
- Le dernier jour, au plus 366 jours après aujourd’hui dans ce fuseau.
- Le plafond : de 1 à 366 demandes sur toute la vie de la routine.

Une routine créée est inactive. Avant de l’activer, la page montre les cinq prochains créneaux avec leur décalage UTC. Rien ne part avant « Activer ».

## Intervalle et cron

La commande `routine.create` ou `routine.update` accepte un champ `repeat` facultatif. Une routine sans `repeat` garde son comportement d’une demande par jour.

- Intervalle : `{ "kind": "interval", "everyMinutes": 90 }`. Une demande toutes les N minutes réelles, de 60 à 10 080 minutes (une semaine). Le premier créneau tombe à l’heure `HH:MM` le jour de la création ou de la modification, puis toutes les N minutes. Les jours choisis filtrent les créneaux. Au changement d’heure, l’intervalle compte des minutes réelles : l’heure murale glisse. Si l’heure de départ n’existe pas ce jour-là, le premier créneau tombe une heure plus tard : un intervalle qui part à 02:30 le 8 mars 2026 à Toronto commence à 03:30, puis compte ses N minutes depuis cet instant.
- Cron : `{ "kind": "cron", "expression": "0 9 * * 1-5" }`. Cinq champs : minute, heure, jour du mois, mois, jour de la semaine (0 ou 7 pour dimanche). Chaque champ accepte `*`, des nombres, des plages `a-b`, des listes `a,b` et des pas `/n`. Les noms comme `JAN` ou `MON` sont refusés. Les deux champs de jour suivent cron (Vixie) : si aucun des deux ne commence par `*`, un jour qui convient à l’un ou à l’autre est retenu. Si l’un d’eux commence par `*`, pas `/n` compris, le jour doit convenir aux deux. Ainsi `0 9 */2 * 1` part seulement les lundis de date impaire, et `0 9 * * */2` le dimanche, le mardi, le jeudi et le samedi. L’heure `HH:MM` n’est pas utilisée. Les jours choisis filtrent aussi les créneaux. L’expression se lit dans le fuseau de la routine.
- Plancher de 60 minutes. Le serveur refuse un intervalle sous 60 minutes. Il refuse aussi une expression cron dont deux créneaux sont à moins de 60 minutes réelles, minuit compris. Le serveur compte les minutes en UTC sur tous les changements d’heure du fuseau dans l’année qui suit : `*/15 * * * *` et `0,30 9 * * *` sont refusés, `0 * * * *` est accepté. À `Australia/Lord_Howe`, `45 1,2 * * *` est refusé : le 4 octobre 2026, 01:45 (+10:30) et 02:45 (+11:00) ne sont qu’à 30 minutes réelles. Le même cron limité au lundi (`45 1,2 * * 1`) est accepté : il ne tourne pas ce dimanche-là. Seuls les jours où le cron tourne comptent. Un passage à l’heure d’été rapproche deux créneaux du saut du fuseau : +1 h à `America/Toronto`, +30 min à `Australia/Lord_Howe`. Rien n’est enregistré après un refus.
- Chaque créneau d’un intervalle ou d’un cron porte une clé `AAAA-MM-JJTHH:MM±HH:MM` : la date et l’heure locales, puis le décalage. À l’automne, les deux passages de 01:00 d’un intervalle ont deux clés distinctes. Un cron ne prend que le premier passage.

Les règles de départ, de retard et de rattrapage ci-dessous valent pour les trois sortes de routine.

## Quand une demande part

Mino vérifie toutes les 30 secondes, tant que le PC est allumé et que Mino tourne.

- Un créneau est admis jusqu’à 5 minutes de retard. Au-delà, la date est sautée.
- Un créneau manqué pendant que Mino était arrêté est sauté. Au redémarrage, une seule date sautée est inscrite. Aucune rafale de rattrapage.
- L’activation, la reprise et la modification ne regardent que les créneaux futurs, même un créneau passé depuis une minute.
- Un créneau ne reçoit qu’une décision. Une modification ne le redemande jamais.
- Deux demandes admises d’une même routine sont séparées d’au moins 60 minutes réelles, même après un changement d’heure ou de fuseau.
  - Routine sans `repeat` : le serveur compte depuis l’heure réelle de la dernière admission, comme avant l’ajout de `repeat`. Une routine de 23:00 admise à 23:04, puis modifiée pour 00:00, saute le créneau de 00:00 (`cooldown`) : 56 minutes seulement.
  - Intervalle ou cron : le serveur compare les heures prévues des créneaux, pas les heures de passage. Un créneau horaire admis avec quelques minutes de retard ne fait pas sauter le suivant.
- Aucune rafale de rattrapage, même pour une routine horaire. Après une veille de 24 heures, le premier passage inscrit un seul créneau sauté, puis attend le prochain créneau futur. Les créneaux manqués entre les deux ne reçoivent aucune décision.
- Le compteur de demandes ne revient jamais à zéro. Au plafond, la routine se termine.

Ces chiffres sont des règles produit. Ce ne sont pas des capacités mesurées.

## Changement d’heure

Les jours se comptent sur le calendrier, jamais en ajoutant 24 heures.

- Heure absente au printemps (par exemple 02:30 le 8 mars 2026 à Toronto) : la date est sautée. La demande ne glisse pas à 03:30.
- Heure répétée à l’automne (01:30 le 1er novembre 2026 à Toronto) : une seule demande, au premier passage.

Chaque décision garde l’instant UTC et le décalage utilisés. Une mise à jour de la base des fuseaux ne réécrit pas le passé et ne relance aucune date déjà décidée.

## Ce qui saute une date ou arrête la routine

Mino lit les registres existants, sans en copier l’état.

La date est sautée quand une demande précédente de la routine :

- attend, tourne ou attend une validation ;
- a une publication proposée sans décision ;
- a une action de service proposée, approuvée sans envoi, ou dont le reçu est en cours ;
- a ouvert une mission encore active.

La routine attend votre vérification quand un effet précédent est incertain : un appel du modèle parti sans fin enregistrée, une action de service sans réponse fiable, ou une mission arrêtée sans résultat confirmé. Pour reprendre, confirmez cet effet précis sur le PC. La reprise ne relance rien, ne change pas l’ancien travail, sa réservation ni son approbation. Elle autorise seulement les dates futures. Un nouvel effet incertain demande une nouvelle confirmation, même si la même mission ou une de ses étapes est interrompue une seconde fois.

Un échec certain et terminé, par exemple un budget du jour épuisé, ne bloque pas. Le jour suivant crée une nouvelle demande. L’ancienne n’est jamais remise en file.

## Droits, budget et mémoire

- Une routine n’accorde aucun droit et n’approuve rien. Une action proposée attend votre approbation exacte.
- Chaque demande compte dans le budget Codex commun du jour. Codex n’annonce aucun prix : le coût est indisponible, jamais compté comme zéro. Aucun budget n’est augmenté.
- Pas de recherche ni d’export Honcho pour cette demande. Le fil peut encore fournir les échanges précédents que vous avez autorisés. Après un oubli, ils n’y sont plus.

## Pause, suppression et personnage supprimé

- Une routine en attente de vérification garde cette attente après une demande de pause.
- La pause arrête les prochaines demandes. Elle n’arrête pas un appel déjà parti : utilisez les commandes du travail.
- Supprimer une routine efface ses textes, ses décisions et les empreintes de ses commandes. Les demandes déjà envoyées restent dans le fil.
- Supprimer un personnage efface ses routines avec son fil. La confirmation affiche leur nombre.

## Téléphone

Le téléphone appairé voit les routines et peut mettre en pause ou reprendre une routine en pause. Créer, modifier, activer, supprimer et confirmer un effet incertain se font sur le PC. Le serveur refuse ces commandes du téléphone.

## Limites connues

- Aucun créneau ne part si le PC est éteint ou en veille.
- Pas d’intervalle ni de cron sous 60 minutes. Pas d’exécution dans le cloud.
- La page du PC crée encore les routines quotidiennes seulement. L’intervalle et le cron passent par la commande `routine.create` ou `routine.update`. Pour ces routines, la page affiche l’heure `HH:MM` de la routine à côté de chaque date, pas l’heure du créneau. L’instant exact de chaque créneau est dans la vue du serveur (`upcoming[].at` et `upcoming[].key`).
- Une mission n’est reliée à une routine que si elle a été ouverte depuis une réponse de cette routine.
