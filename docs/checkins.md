# Bilans proactifs

Mino, le bot principal, peut signaler de lui-même un fait nouveau et utile. Sinon, il se tait. Un bilan est une demande marquée « Bilan » dans le fil principal de Mino. Elle passe par la même admission et le même worker que le chat.

## Activation

- Les bilans sont éteints par défaut. Rien ne se décide et rien ne part tant qu’ils sont éteints.
- La personne les active sur le PC avec la commande `checkin.activate`. La vue montre d’abord le budget partagé et le modèle de Mino.
- Le premier contrôle vient 30 minutes après l’activation, jamais au clic. Les réponses déjà terminées avant l’activation ne sont pas des faits nouveaux.
- `checkin.pause` met en pause. `checkin.resume` reprend.
- L’activation est refusée si le serveur n’admet aucun appel de chat pour le moteur de Mino.

## Faits avant tout appel au modèle

Mino lit les registres existants en lecture seule. Il cherche un fait nouveau avant tout appel au modèle. Sans fait, la décision est `silent` et aucun appel ne part.

Les faits retenus :

- une réponse ou un document terminé, demandé par la personne dans un fil de Mino ;
- un travail de ces fils arrêté sans réponse ;
- une publication, une proposition de document ou une action de service qui attend une décision ;
- un appel du modèle ou une action de service au résultat inconnu ;
- une mission ouverte depuis une réponse, arrêtée sans résultat confirmé ou en attente de validation ;
- le résultat d’une routine ou d’un événement.

Un bilan porte au plus 3 faits. Le modèle reçoit seulement la sorte de chaque fait et une référence locale comme `[f1]`. Il ne reçoit ni titre, ni texte de demande, ni réponse, ni fichier, ni historique, ni mémoire, ni consigne du personnage.

Chaque fait a une clé stable : sa source et son épisode (tentative, version, proposition et empreinte, mission avec révision et interruptions). Un fait déjà signalé ne revient jamais. Une nouvelle interruption de la même mission est un nouveau fait. Une réponse que la personne a déjà suivie d’un message dans le même fil n’est pas un fait nouveau. Une réponse d’un autre fil le reste.

## Silence persisté et recul

Chaque contrôle dû laisse une décision durable : `silent`, `quiet`, `deferred`, `admitted` ou `refused`. Elle survit au redémarrage.

- Intervalle de départ : 30 minutes.
- Après 3 silences de suite, l’intervalle double, jusqu’à 8 heures. Seul un bilan publié remet l’intervalle à 30 minutes.
- Une décision `quiet` ne compte pas comme un silence.
- Au plus 2 départs de bilan par 24 heures glissantes. Les appels au résultat inconnu ou en échec comptent. Au-delà, la décision est `deferred` jusqu’à la fin de la fenêtre.
- Après une veille ou un arrêt, un seul contrôle se décide, jamais un par intervalle manqué. Une horloge reculée ne décide rien avant le dernier instant enregistré.

## Fenêtre calme avec plusieurs fils

Mino reste calme pendant une conversation, quel que soit le fil.

- Un message tapé ou dicté par la personne il y a moins de 15 minutes, dans n’importe quel fil de n’importe quel personnage, donne `quiet` (`person_active`).
- Le calme part du message le plus récent de la personne, par son heure. Un message daté plus tôt après un recul de l’horloge ne raccourcit pas le calme.
- Toute demande autre qu’un bilan qui attend ou tourne, dans n’importe quel fil de n’importe quel personnage, donne aussi `quiet` (`conversation_active`) : une demande tapée, relancée par `work.retry`, dictée, de routine ou d’événement. Mino recontrôle 15 minutes plus tard.
- Une demande de routine ou d’événement terminée n’est pas une activité de la personne : elle ne démarre pas la fenêtre de 15 minutes.
- Si la personne écrit après la décision, ou si une autre demande attend ou tourne avant le départ du bilan (par exemple une demande relancée), le bilan s’arrête avant sa réclamation ou avant son départ. Aucun appel ne part, et ses faits redeviennent libres pour le contrôle suivant.

## Limites de sécurité

- Un bilan n’accorde aucun droit, n’approuve rien et n’exécute aucune action. Son tour n’a aucun outil, aucune lecture et aucune connexion. Une mission, une connexion ou un livrable renvoyé par le moteur est ignoré : seule la réponse est publiée.
- Un bilan ne relance aucun travail, ne fait expirer aucune approbation et ne touche à aucune proposition ouverte.
- Aucune recherche ni aucun export Honcho pour un bilan.
- Un bilan ne se relance pas : `work.retry` le refuse.
- L’admission automatique (`store.admit`) refuse l’origine `checkin`. Un déclencheur SQLite la refuse aussi hors d’une décision admise.
- Chaque bilan compte dans le budget de chat du moteur de Mino. Aucun budget n’est augmenté.

## Bilan en attente de vérification

Un bilan refusé par le budget, ou parti sans réponse publiée, met les bilans en attente. Rien n’est renvoyé, même après un redémarrage. Pour reprendre, la personne confirme sur le PC la fenêtre affichée : `checkin.resume` avec `confirmWindow`, par exemple `w4`. Les faits d’un appel parti sont abandonnés, jamais annoncés comme livrés.

## Téléphone et suppression

- L’API mobile appairée expose l’état des bilans (`GET /m/view`) et leur seule pause (`POST /m/commands`). Les écrans de l’application mobile native ne les affichent pas encore. Activer, reprendre et confirmer se font sur le PC.
- Supprimer Mino éteint les bilans et lève l’attente. Les décisions restent, sans lien vers les demandes effacées. Un fait dont la source est supprimée apparaît comme retiré.

Ces chiffres sont des règles produit. Ce ne sont pas des capacités mesurées.
