# Dictée vocale et registre d’envoi

La dictée remplit le message du chat. Elle n’envoie rien seule. Chaque envoi, tapé ou dicté, garde un identifiant durable jusqu’à sa réponse.

## Dictée sur demande

- Le micro s’ouvre seulement au clic sur « Dicter ». Rien ne l’ouvre au chargement, au changement de fil ou à l’envoi.
- « Arrêter la dictée » coupe le micro et rien d’autre. Le texte dicté reste dans le message. Un envoi en cours, une réponse en cours d’écriture et un travail lancé continuent.
- Le micro se coupe aussi quand la page passe à l’arrière-plan, quand la fenêtre perd le focus après l’ouverture du micro, quand on quitte le fil et à la fin de la reconnaissance.
- Pendant l’écoute, un point rouge et le texte « Micro actif » restent visibles au-dessus du message. La transcription provisoire s’affiche à part. Seuls les mots finaux entrent dans le message.
- Les annonces passent par une zone `aria-live="polite"`. Les erreurs passent par la ligne d’erreur du chat (`role="alert"`).
- La personne relit et corrige le texte, puis clique sur Envoyer. Un envoi coupe d’abord la dictée, pour que des mots tardifs ne changent pas le texte qui part.
- La voix ne décide rien. Une carte d’action sensible garde son bouton « Approuver cette action exacte », à cliquer sur le PC. Dire « j’approuve » met seulement ces mots dans le message.

## Reconnaissance et limites

- `src/chat/voice.ts` utilise l’API Web Speech : `window.__minoSpeechRecognition`, sinon `SpeechRecognition`, sinon `webkitSpeechRecognition`. La langue est `fr-FR`.
- `__minoSpeechRecognition` permet d’injecter un adaptateur configuré. Les tests y placent un reconnaisseur synthétique.
- Sans reconnaissance, le clic sur « Dicter » affiche : « La dictée vocale n’est pas disponible dans ce navigateur. Écrivez votre message au clavier. » Le message reste utilisable.
- Les erreurs du navigateur (`not-allowed`, `audio-capture`, `network`, `no-speech`…) donnent un message français. Le texte déjà dicté reste.
- Chrome envoie l’audio à son service de reconnaissance. Electron n’a pas ce service par défaut : la dictée y est indisponible tant qu’aucun adaptateur n’est injecté. Firefox n’a pas l’API.
- Aucun audio n’est gardé par EzraBot. Aucun fournisseur n’est choisi en silence.

## Registre d’envoi durable

`src/chat/send-book.ts` vient de la PR #48. `src/main.tsx` ouvre un registre par espace, dans `localStorage` (ou en mémoire si le navigateur le refuse).

- Chaque envoi est figé avant le POST : commande exacte, `requestId`, brouillon d’origine (`draftNonce` = capture du brouillon).
- Un rechargement ou un autre onglet retrouve l’envoi. « Réessayer » renvoie la même commande avec le même `requestId`.
- Le reçu du serveur (`messageId`, `workId`) est gardé par envoi. Deux réponses dans le désordre restent chacune liées à leur demande.
- Aucune minuterie ne déclare un envoi perdu. Un envoi sans réponse reste « inconnu » jusqu’à une reprise.
- Un reçu est retiré quand son travail ne tourne plus (`pending` ou `running`) et que le délai de 7 jours est passé, ou que la capacité de 20 envois actifs est atteinte. Son texte est effacé à la collecte suivante, une fois tous ses exemplaires plus vieux que 7 jours.
- La suppression d’un personnage efface ses envois de ce navigateur.
- Si le stockage est plein, l’envoi ne part pas et le message le dit. Le brouillon reste.

## Tests

- `tests/send-book.spec.ts` : 45 tests du registre (reprises, onglets, réponses hors ordre, purge, capacité, conservation du texte).
- `tests/voice-dictation.spec.ts` : 5 parcours sur le vrai serveur QA, avec reconnaissance synthétique. Micro ouvert au clic seulement, dictée relue puis envoyée, arrêt du micro sans arrêt de la réponse, deux demandes dictées finies hors ordre, navigateur sans reconnaissance, micro refusé, carte sensible restée au clic.
- Non vérifié : un vrai micro, une vraie voix française et le service de reconnaissance de Chrome.
