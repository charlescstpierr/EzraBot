---
status: accepted
---

# Une session par lancement pour le serveur PC

Le serveur PC écoute sur `127.0.0.1`. Tous les comptes de l’ordinateur peuvent joindre cette adresse. Avant ce choix, les pages `/`, `/advanced` et `/devices` donnaient le jeton CSRF à tout appelant local. Un autre compte pouvait donc lire et modifier les données (#250).

Le serveur garde maintenant une autorité de session par lancement (`server/src/pc-session.ts`). Sans cookie de session valide, il répond 401 sans données, avant tout autre traitement. Cela vaut pour les pages, pour chaque route `/api/*`, pour le flux en direct, pour les téléchargements, pour la photo et pour les visuels. Les contrôles Host (421), Origin (403), CSRF et `Sec-Fetch-*` restent en place derrière cette porte.

Une session s’ouvre de deux façons. Aucune réponse HTTP sans session ne donne le secret.

- **Application de bureau.** Electron lance le serveur avec un canal IPC privé. Dès qu’il écoute, le serveur envoie sur ce canal un cookie de session (`pc-session:open`). Le processus principal le place dans le magasin de cookies de la fenêtre (`HttpOnly`, `SameSite=Strict`), puis charge la page. La fenêtre s’ouvre donc déjà connectée.
- **Serveur lancé dans un terminal** (`npm start`). Sans canal IPC, le serveur écrit un lien de connexion `http://127.0.0.1:<port>/login#<secret>` sur le terminal qui le contrôle (`/dev/tty`), jamais sur la sortie standard ni sur la sortie d’erreur. Le secret est dans le fragment : le navigateur ne l’envoie jamais au serveur. `login.js` efface le fragment de l’historique avant toute requête, puis échange le secret contre un cookie (`POST /api/session`, même origine, JSON). Sans terminal, le serveur ne donne aucun lien et le journal note `delivery: "none"`.

Le journal note seulement `{"event":"pc-login","delivery":"desktop"|"terminal"|"none"}`. Il ne contient ni le secret ni le cookie.

## Règles de la session

- Le secret de connexion et les sessions vivent en mémoire. Un redémarrage les ferme tous : l’ancien lien et l’ancien cookie reçoivent 403 et 401. Le cookie n’a pas de `Max-Age`.
- Le serveur garde au plus 32 sessions. Au-delà, la plus ancienne se ferme.
- Il ne garde que l’empreinte SHA-256 de chaque session. La comparaison du secret de connexion prend un temps constant.
- Le nom du cookie contient le port (`mino_session_<port>`). Deux serveurs sur le même ordinateur gardent chacun leur session dans un même navigateur.
- Une seule route reste publique en plus de la connexion : `GET /api/tools/callback`. Le fournisseur y renvoie le navigateur depuis un autre site, et un cookie `SameSite=Strict` n’est pas envoyé dans ce cas. Cette route renvoie toujours la même page, sans donnée. Elle peut seulement relancer la vérification d’une liaison déjà demandée par une session, et il faut connaître l’identifiant aléatoire de cette liaison.
- Les routes du téléphone (`/m/*`, serveur TLS des appareils) ne changent pas. Elles ont leurs propres jetons d’appareil.

## Options considérées

- **Fichier privé `0600` dans un dossier privé**, lu par Electron au démarrage. Écarté pour le bureau. Le canal IPC est plus fort : aucun fichier n’existe sur le disque, rien ne reste après une panne, et aucun autre processus du même compte ne peut lire le canal. Il ne dépend pas du trousseau du système. Il ne touche pas non plus le dossier privé du ticket #249.
- **Jeton dans l’URL, dans les arguments ou dans l’environnement du rendu.** Écarté : ces valeurs se lisent dans `/proc`, dans l’historique et dans les journaux.
- **Lien imprimé sur la sortie standard**, comme Jupyter. Écarté : un gestionnaire de services ou une redirection garde cette sortie dans un fichier.
- **Expiration après inactivité.** Écartée pour l’instant : la session suit la vie du serveur. Un redémarrage suffit pour tout fermer.
- **Liaison sur un socket Unix ou un port privé.** Écartée : le navigateur et la fenêtre Electron parlent HTTP sur une adresse TCP.

## Conséquences et limites

- Une ouverture dans un navigateur demande le lien du terminal. Le lien reste valable jusqu’à l’arrêt du serveur. Il faut le garder pour soi.
- Les cookies ne sont pas isolés par port. Un autre programme local, lancé par **le même compte**, qui écoute sur un autre port de `127.0.0.1` peut recevoir le cookie si le navigateur l’appelle. Ce cas sort de la menace traitée ici : un programme du même compte lit déjà ses fichiers. Un autre compte ne peut pas lire le cookie.
- Si un autre programme occupe déjà le port, le serveur ne démarre pas, et aucun lien n’est donné. Le lien utilise toujours `127.0.0.1`, jamais `localhost` : un programme qui écouterait sur `::1` ne le reçoit pas.
- Un autre compte qui a ouvert une session ne peut la garder qu’en volant le cookie. Le cookie est `HttpOnly`, et la fenêtre de bureau ne charge que l’origine exacte du serveur.
- Les tests et les outils de vérification ouvrent leur session comme le bureau (canal IPC du serveur lancé) ou comme un navigateur (vrai `POST /api/session`). Il n’existe aucun contournement de la porte au démarrage ni dans les tests.
