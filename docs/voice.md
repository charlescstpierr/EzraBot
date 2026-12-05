# Dictée vocale et registre d’envoi

La dictée remplit le message du chat. Elle n’envoie rien seule. Chaque envoi, tapé ou dicté, garde un identifiant durable jusqu’à sa réponse.

## Dictée sur demande

- Le micro s’ouvre seulement au clic sur « Dicter ». Rien ne l’ouvre au chargement, au changement de fil ou à l’envoi.
- « Arrêter la dictée » coupe le micro et rien d’autre. Le texte dicté reste dans le message. Un envoi en cours, une réponse en cours d’écriture et un travail lancé continuent.
- Le micro se coupe aussi quand la page passe à l’arrière-plan, quand la fenêtre perd le focus après l’ouverture du micro, quand on quitte le fil et à la fin de la reconnaissance.
- Pendant l’écoute, un point rouge et le texte « Micro actif » restent visibles au-dessus du message. La transcription provisoire s’affiche à part. Seuls les mots finaux entrent dans le message.
- Les annonces passent par une zone `aria-live="polite"`. Les erreurs passent par la ligne d’erreur du chat (`role="alert"`).
- La personne relit et corrige le texte, puis clique sur Envoyer. Un envoi coupe d’abord la dictée, pour que des mots tardifs ne changent pas le texte qui part.
- « Arrêter la dictée », une erreur, un envoi ou la fin de la reconnaissance ferment la session. Une session fermée n’écoute plus rien : des mots livrés en retard par le navigateur sont ignorés. Ils n’entrent jamais dans le message suivant. Limite : un mot final livré juste après le clic sur « Arrêter » est perdu.
- Une erreur coupe la dictée tout de suite (`abort`), même si le navigateur n’envoie pas d’événement de fin.
- La voix ne décide rien. Une carte d’action sensible garde son bouton « Approuver cette action exacte », à cliquer sur le PC. Dire « j’approuve » met seulement ces mots dans le message.

## Reconnaissance et limites

- Le fournisseur est la reconnaissance vocale intégrée au navigateur (API Web Speech). Le bouton et l’état « Micro actif » le nomment : « Dictée vocale du navigateur (Web Speech) ».
- Aucun point d’accès vocal du serveur EzraBot n’est utilisé. Il n’y a donc ni budget vocal côté serveur, ni révocation côté serveur. Arrêter la dictée coupe le micro du navigateur tout de suite.
- `src/chat/voice.ts` utilise l’API Web Speech : `window.__minoSpeechRecognition`, sinon `SpeechRecognition`, sinon `webkitSpeechRecognition`. La langue est `fr-FR`.
- `__minoSpeechRecognition` permet d’injecter un adaptateur configuré. Les tests y placent un reconnaisseur synthétique.
- Sans reconnaissance, le clic sur « Dicter » affiche : « La dictée vocale n’est pas disponible dans ce navigateur. Écrivez votre message au clavier. » Le message reste utilisable.
- Les erreurs du navigateur (`not-allowed`, `audio-capture`, `network`, `no-speech`…) donnent un message français. Le texte déjà dicté reste.
- Chrome envoie l’audio à son service de reconnaissance. Electron n’a pas ce service par défaut : la dictée y est indisponible tant qu’aucun adaptateur n’est injecté. Firefox n’a pas l’API.
- Aucun audio n’est gardé par EzraBot. Aucun fournisseur n’est choisi en silence.

## Registre d’envoi durable

`src/chat/send-book.ts` vient de la PR #48. `src/main.tsx` ouvre un registre par espace, dans `localStorage`.

- Au chargement, `src/main.tsx` essaie chaque méthode de `localStorage` (écriture, lecture, suppression, énumération). Si une méthode lève une erreur (par exemple `SecurityError`), le registre reste dans la mémoire de la page. L’envoi part quand même, et la page dit de la garder ouverte. Ce registre en mémoire ne survit pas à un rechargement ni à un autre onglet.

- Chaque envoi est figé avant le POST : commande exacte, `requestId`, brouillon d’origine (`draftNonce` = capture du brouillon).
- Un rechargement ou un autre onglet retrouve l’envoi. « Réessayer » renvoie la même commande avec le même `requestId`.
- Le reçu du serveur (`messageId`, `workId`) est gardé par envoi. Deux réponses dans le désordre restent chacune liées à leur demande.
- Aucune minuterie ne déclare un envoi perdu. Un envoi sans réponse reste « inconnu » jusqu’à une reprise.
- Un envoi accepté est retiré dès que la vue du serveur montre son travail terminé (ni `pending`, ni `running`). Un envoi retiré ne compte plus dans la capacité de 20 envois actifs : des envois confirmés et terminés ne bloquent jamais un nouvel envoi.
- Son texte est effacé seulement quand tous ses exemplaires ont plus de 7 jours et que la vue du serveur montre encore son travail terminé. Un travail relancé (`work.retry`, de nouveau `pending`) ou absent de la vue garde le texte.
- Avant d’effacer le texte, le registre garde un reçu sans texte : `requestId`, `messageId`, `workId` et une empreinte de la commande. Une reprise plus tard, dans cet onglet ou un autre, reste « acceptée ». Une commande différente avec le même `requestId` est refusée comme conflit.
- L’ancienne clé `:pending` (avant le registre) est effacée seulement par l’envoi qui porte son `requestId`.
- La suppression d’un personnage efface ses envois de ce navigateur.
- Si le stockage est plein, l’envoi ne part pas et le message le dit. Le brouillon reste.

## Tests

- `tests/send-book.spec.ts` : 48 tests du registre (reprises, onglets, réponses hors ordre, purge, capacité, conservation du texte et du reçu, travail relancé, 20 envois confirmés).
- `tests/voice-dictation.spec.ts` : 10 parcours sur le vrai serveur QA, avec reconnaissance synthétique. Micro ouvert au clic seulement, dictée relue puis envoyée, arrêt du micro sans arrêt de la réponse, deux demandes dictées finies hors ordre, navigateur sans reconnaissance, micro refusé, carte sensible restée au clic, mots tardifs après Arrêter et Envoyer, erreur sans événement de fin, fournisseur nommé, clé `:pending` d’une autre demande gardée, `localStorage` en `SecurityError`.
- Les captures et vidéos des tests vont dans `test-results/`, hors du dépôt (ignoré par git). Elles ne sont jamais commitées. Les preuves d’une PR sont téléversées sur GitHub.
- Non vérifié : un vrai micro, une vraie voix française et le service de reconnaissance de Chrome.
