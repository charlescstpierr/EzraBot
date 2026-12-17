---
status: accepted
---

# Connexion locale au serveur PC

Le serveur écoute sur `127.0.0.1`. Plusieurs comptes Linux peuvent joindre cette adresse. Avant #250, les pages du PC donnaient le jeton CSRF à tout appelant local. Ce jeton empêche les demandes d’autres sites, mais il ne prouve pas l’identité du compte Linux.

## Ouverture

Le serveur crée un secret aléatoire et un registre de sessions en mémoire à chaque démarrage.

- **Bureau.** Le serveur envoie une session à son parent Electron par le canal IPC privé. Le processus principal installe le cookie de la fenêtre avant d’annoncer que le serveur est prêt. En cas d’échec, il arrête le serveur et affiche une erreur avec la commande Réessayer. Cette solution évite le fichier privé envisagé dans #250 et fonctionne sans trousseau.
- **Terminal.** Le serveur écrit le lien de connexion sur `/dev/tty`. Il reste valable jusqu’à l’arrêt du serveur. Le navigateur conserve le fragment de l’adresse pendant la requête initiale. Le script de connexion efface ensuite ce fragment de l’historique et envoie le secret dans le corps JSON de `POST /api/session`. Le serveur contrôle l’origine et compare les secrets avant de donner un cookie. Sans terminal de contrôle ni parent IPC, personne ne reçoit de lien. Relancer le serveur dans un terminal interactif.
- **Journal.** Le champ `delivery` de l’événement `pc-login` indique `terminal`, `desktop` ou `none`. Le serveur n’écrit ni le lien ni le cookie dans son journal ou ses sorties standard.

Le cookie de session est `HttpOnly`, `SameSite=Strict`, sans date d’expiration. Le registre conserve les empreintes SHA-256 des 32 dernières sessions. Un redémarrage invalide le lien et toutes les sessions. L’application du bureau réinstalle sa session après une relance du serveur.

## Contrôles de la connexion

Le serveur vérifie d’abord l’hôte. Il sert la page de connexion et son script sans session. Sans cookie valide, les autres pages renvoient la connexion avec le statut 401 et les routes de données renvoient 401 sans contenu privé. Le retour OAuth sans session affiche seulement une consigne avec le statut 401. Il ne contacte aucun fournisseur. L’application déjà connectée vérifie l’état de la liaison dans son propre fil de connexion. Les contrôles d’origine, de jeton CSRF et de contexte de navigation restent en place.

Le nom du cookie distingue les serveurs par port. [Les navigateurs partagent toutefois les cookies entre ports du même hôte](https://www.rfc-editor.org/rfc/rfc6265#section-8.5). Un autre service local peut donc recevoir le cookie. Avant d’échanger le secret ou d’accepter une session, le serveur vérifie aussi le compte du client TCP. Le cookie seul ne suffit pas à un autre compte Linux.

Le serveur rapproche les extrémités de la connexion du client dans [les tables TCP de Linux](https://docs.kernel.org/networking/proc_net_tcp.html). Il exige une connexion établie entre deux adresses `127.0.0.1` et le même UID que le serveur. Le résultat vaut seulement pour la socket active. Une nouvelle connexion donne lieu à un nouveau contrôle, même si elle réutilise un port. Si la preuve manque, le serveur refuse la demande avec le statut 403.

## Limites et vérification

- Cette vérification exige Linux, un accès à `/proc/net/tcp` ou à son équivalent IPv6 pour une adresse IPv4 représentée en IPv6, et une connexion directe dans le même espace réseau. Un autre système ou un mandataire peut empêcher la connexion. Linux recommande désormais `tcp_diag`. Les tables restent lisibles depuis Node sans ajout de composant natif.
- Utiliser un compte personnel sans privilèges. La protection ne sépare pas les programmes du même compte et ne couvre pas un administrateur du système. Le serveur TLS du téléphone conserve sa propre authentification.
- Les tests en mémoire ouvrent leurs sessions dans leur registre local. Les tests de démarrage utilisent le canal IPC ou le lien. Le scénario Playwright de connexion part d’un navigateur vierge. Les autres scénarios réutilisent des sessions de test.
- Après compilation, dans `server`, lancer `MINO_TEST_PC_UID=1 npm run test:run -- dist/test/pc-session.test.js` pour inclure le contrôle avec un second UID. Il requiert Podman sans privilèges, une plage d’identifiants subordonnés, setpriv et Python 3. Le test utilise une session fictive et ne conserve aucune valeur de cookie.
