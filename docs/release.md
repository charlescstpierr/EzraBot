# Publier la version 0.1.0

Avant de publier, cochez chaque étape.

- [ ] Vérifier que la CI est verte sur le commit retenu.
- [ ] Vérifier que le CHANGELOG et les versions déclarées indiquent `0.1.0`.
- [ ] Construire et vérifier le paquet Ubuntu `.deb` sur le commit retenu, avec la clé publique de mise à jour via `EZRABOT_UPDATE_PUBLIC_KEY_FILE=<clé publique> npm run package:deb --prefix desktop && npm run verify:deb --prefix desktop`.
- [ ] Vérifier le GIF de démonstration et son accès depuis GitHub.
- [ ] Vérifier la vidéo de démonstration et son accès depuis GitHub.
- [ ] Faire installer ce commit par une autre personne selon le README. Noter le système utilisé, le résultat et les difficultés.
- [ ] Obtenir l'accord écrit de Charles avant de créer le tag et la release GitHub.
- [ ] Après cet accord, créer le tag `v0.1.0` sur le commit retenu.
- [ ] Signer le paquet avec `node desktop/scripts/sign-update.mjs sign --key <clé privée> desktop/dist-pkg/ezrabot_0.1.0_amd64.deb`, puis le vérifier avec `node desktop/scripts/sign-update.mjs verify --public <clé publique> desktop/dist-pkg/ezrabot_0.1.0_amd64.deb`.
- [ ] Publier la release GitHub avec le CHANGELOG et les liens vers le GIF et la vidéo. Joindre `ezrabot_0.1.0_amd64.deb` et `ezrabot_0.1.0_amd64.deb.sig`. Ne cocher ni brouillon ni préversion.

## Clé de mise à jour

Le bouton **Mettre à jour** (voir [desktop.md](desktop.md)) n'installe qu'un paquet signé par la clé Ed25519 de release.

- Créer la clé une seule fois, hors du dépôt avec `node desktop/scripts/sign-update.mjs keygen <dossier privé>`. Le dossier reçoit `ezrabot-update.key` (privée, 0600) et `ezrabot-update.pub.pem` (publique).
- Ne jamais commiter la clé privée, ni la joindre à une release ou à une preuve. Seule la clé publique entre dans le paquet, par `EZRABOT_UPDATE_PUBLIC_KEY_FILE`.
- Chaque paquet publié doit porter la même clé publique pour que les versions installées acceptent la suivante.
- Le tag est exactement `vX.Y.Z`. La signature lie la version, le nom du fichier, sa taille et son SHA-256. Une signature d'une autre version est refusée.
- Le champ `Version` du paquet doit être exactement `X.Y.Z`, sans époque ni suffixe, avec `Package: ezrabot` et `Architecture: amd64`. L’outil de signature et l’application vérifient ces trois champs avec `dpkg-deb`. Vérifier avec `dpkg-deb --field desktop/dist-pkg/ezrabot_X.Y.Z_amd64.deb Package Version Architecture`.
- Une clé perdue ou exposée oblige une installation manuelle d'un paquet portant la nouvelle clé publique.
