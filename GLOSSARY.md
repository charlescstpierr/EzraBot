# EzraBot

Assistant personnel local installé sur l’ordinateur de la personne et accessible depuis ses téléphones associés.

## Langage

**Espace**:
L’environnement local unique installé sur l’ordinateur, qui conserve les conversations, les Bots et les réglages, et auquel les téléphones associés se connectent.
_Avoid_: Compte, tenant, session cloud

**Profil**:
L’identité locale unique de la personne propriétaire de l’**Espace**, composée d’un nom affiché et d’une photo optionnelle.
_Avoid_: Utilisateur connecté, compte utilisateur, avatar seul

**Déclencheur automatique**:
Une demande de chat lancée par une routine, un événement de service ou un bilan plutôt que par la personne du **Profil** (les demandes dictées à la voix appartiennent à la personne, pas aux déclencheurs automatiques).
_Avoid_: Message utilisateur, message automatique

**Visuel intégré**:
Un rendu graphique ou interactif isolé, affiché directement dans une réponse de chat pour expliquer, comparer ou illustrer, sans créer de **Livrable**.
_Avoid_: Document, image générée, artefact de chat

**Livrable**:
Un document structuré et versionné produit par un Bot, soumis à validation et conservé dans « Tous mes résultats » ou le Carnet.
_Avoid_: Visuel intégré, pièce jointe
