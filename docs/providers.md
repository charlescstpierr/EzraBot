# Fournisseurs de chat

Un tour de chat part vers un seul moteur. Huit moteurs existent :

| Moteur | Type | Connexion |
| --- | --- | --- |
| `codex` | CLI local | compte ChatGPT de `codex login` |
| `claude` | CLI local | compte de `claude` puis `/login` |
| `openai` | API HTTP | `OPENAI_API_KEY` |
| `anthropic` | API HTTP | `ANTHROPIC_API_KEY` |
| `gemini` | API HTTP | `GEMINI_API_KEY` |
| `local` | API HTTP sur cet ordinateur (Ollama, vLLM) | `MINO_LOCAL_BASE_URL` |
| `xai` | API HTTP (Grok) | `XAI_API_KEY`, ou connexion xAI dans l’application |
| `compatible` | API HTTP d’une passerelle compatible OpenAI (OpenRouter, LiteLLM, TrustedRouter, Privatemode AI, Amazon Bedrock, adresse personnalisée) | `MINO_COMPATIBLE_BASE_URL` |

## Configuration

```bash
OPENAI_API_KEY=… ANTHROPIC_API_KEY=… GEMINI_API_KEY=… npm start
MINO_CHAT_ENGINE=anthropic ANTHROPIC_API_KEY=… npm start
MINO_CHAT_ENGINE=local MINO_LOCAL_BASE_URL=http://127.0.0.1:11434/v1 npm start
MINO_CHAT_ENGINE=xai XAI_API_KEY=… npm start
MINO_CHAT_ENGINE=compatible MINO_COMPATIBLE_BASE_URL=https://openrouter.ai/api/v1 MINO_COMPATIBLE_API_KEY=… npm start
```

- `MINO_CHAT_ENGINE` choisit le moteur par défaut : `codex` (par défaut), `claude`, `openai`, `anthropic`, `gemini`, `local`, `xai` ou `compatible`. Un moteur API par défaut exige sa clé (ou `MINO_LOCAL_BASE_URL` pour `local`, `MINO_COMPATIBLE_BASE_URL` pour `compatible`), sinon le serveur refuse de démarrer.
- Un moteur API du cloud existe seulement quand sa clé est donnée. Le moteur `local` existe quand `MINO_LOCAL_BASE_URL` est donnée, et le moteur `compatible` quand `MINO_COMPATIBLE_BASE_URL` est donnée.
- Codex existe toujours. Il rédige les documents d’un personnage sans moteur épinglé.
- Claude Code existe quand il est le moteur par défaut ou quand `MINO_CLAUDE_BIN` le nomme.
- `MINO_OPENAI_BASE_URL`, `MINO_ANTHROPIC_BASE_URL`, `MINO_GEMINI_BASE_URL` et `MINO_XAI_BASE_URL` remplacent l’adresse du fournisseur, par exemple pour un proxy ou un test local. L’adresse doit être https, ou http sur la boucle locale (`127.0.0.1`, `localhost`, `[::1]`). Elle ne contient ni identifiant, ni `?`, ni `#`, même vides. Les `/` de fin sont retirés. Une adresse refusée, ou une adresse sans sa clé, arrête le démarrage.

## Configuration dans l’application

**Préférences → Gouvernance → Fournisseurs IA** configure OpenAI, Anthropic, Gemini, xAI (Grok), la passerelle API (compatible OpenAI) et le serveur local sans variable d’environnement et sans redémarrage.

- OpenAI, Anthropic et Gemini demandent leur clé API. Le serveur local demande son adresse (IP de bouclage littérale), un modèle facultatif et une clé facultative.
- Le fournisseur est actif dès l’enregistrement : pour le chat, pour les documents, dans la création d’un Bot et dans ses réglages de modèle.
- Dans l’application de bureau, chaque clé est chiffrée par le trousseau du système (`safeStorage`) dans `<slot>.key.enc` du dossier de données. Sans trousseau chiffré, la clé reste en mémoire pour la session seulement. Aucune clé n’est écrite en clair sur disque, ni placée dans l’environnement d’un processus enfant.
- L’adresse et le modèle du serveur local, qui ne sont pas des secrets, vont dans `providers.json` (mode 0600) du dossier de données du serveur.
- Un fournisseur réglé par une variable d’environnement s’affiche « Environnement ». La page ne peut ni le remplacer ni le retirer.
- **Vérifier**, sur les cartes du serveur local, de xAI et de la passerelle, redemande l’état et les modèles du fournisseur, sans attendre la fin du cache : un serveur démarré après son réglage passe à « Prêt » sans redémarrage.
- Si `providers.json` ou le trousseau refuse une écriture, l’autre est remis dans son état précédent : au redémarrage, l’ancienne adresse ne reçoit jamais la nouvelle clé.
- Un nom de modèle qui contient la clé du fournisseur est ignoré : il n’apparaît ni dans le catalogue, ni dans le diagnostic, ni dans le registre d’usage.
- **Retirer** efface la clé et arrête le fournisseur. Un Bot épinglé sur lui reçoit ensuite `provider_unavailable` ; aucun autre fournisseur ne prend le relais.
- Les routes `GET /api/providers/config`, `POST /api/providers/config`, `POST /api/providers/config/remove` et `POST /api/providers/config/refresh` exigent le jeton de la page, comme les autres routes du PC. Aucune réponse ne contient de clé.

## xAI (Grok)

```bash
XAI_API_KEY=… npm start
```

xAI se connecte de deux façons :

- **Clé API** : `XAI_API_KEY`, ou le champ de clé de la carte xAI. La clé part en `Bearer` vers `https://api.x.ai/v1`.
- **Connexion xAI** (OAuth Device Flow, RFC 8628) : **Se connecter avec xAI (Grok)** affiche un code et le lien de la page xAI. La personne ouvre la page dans son navigateur, se connecte à son compte xAI et valide le code. La carte passe ensuite à « OAuth ».

Pendant une connexion :

- Le serveur interroge xAI seulement tant que la connexion attend la validation, au rythme demandé par xAI (`slow_down` ajoute 5 secondes). Aucune minuterie ne reste active au repos.
- **Annuler** arrête l’attente. Un refus, un code expiré ou une réponse inconnue arrête aussi l’attente, avec la raison.
- La page de validation doit être `https://accounts.x.ai`. Une autre adresse est refusée.

Après la connexion :

- Le jeton d’accès, le jeton de renouvellement et leur date d’expiration vont dans le trousseau (`xai.key.enc`, partagé atomiquement avec la clé API xAI), jamais dans `providers.json`, ni dans une réponse HTTP, ni dans les journaux.
- Le jeton est renouvelé seulement quand une requête en a besoin, 60 secondes avant son expiration. Plusieurs requêtes simultanées partagent un seul renouvellement. Un renouvellement refusé fait échouer le tour avec `unauthorized`.
- Une clé API enregistrée ensuite remplace la connexion : les jetons sont effacés. **Déconnecter** efface les jetons et arrête le fournisseur.
- Si `XAI_API_KEY` est donnée, la carte affiche « Environnement » et les routes de connexion répondent HTTP 409.

Le modèle par défaut est `grok-4.7`. Le catalogue ajoute les modèles que `GET /models` annonce (voir « Catalogue des passerelles »). Les requêtes ne contiennent pas de `reasoning_effort` et gardent le format `json_schema` strict. Les outils gouvernés sont acceptés.

Variables facultatives :

- `MINO_XAI_BASE_URL` remplace l’adresse de l’API, avec les mêmes règles que les autres adresses du cloud.
- `MINO_XAI_OAUTH_URL` remplace l’adresse du serveur de connexion (`https://auth.x.ai` par défaut), pour un test local.
- `MINO_XAI_OAUTH_CLIENT_ID` remplace l’identifiant public du client OAuth.

Les routes `GET /api/providers/oauth/xai/status`, `POST /api/providers/oauth/xai/start`, `POST /api/providers/oauth/xai/cancel` et `POST /api/providers/oauth/xai/disconnect` exigent le jeton de la page, comme les autres routes du PC.

## Passerelle API (compatible OpenAI)

La carte **Passerelle API** propose un préréglage par service :

| Préréglage | Adresse | Modèle par défaut |
| --- | --- | --- |
| OpenRouter | `https://openrouter.ai/api/v1` (fixe) | `anthropic/claude-sonnet-5.5` |
| TrustedRouter | `https://api.trustedrouter.com/v1` (fixe) | `anthropic/claude-sonnet-5.5` |
| Privatemode AI | `https://proxyless-api.privatemode.ai/v1` (fixe) | `glm-latest` |
| Amazon Bedrock | `https://bedrock-runtime.<région>.amazonaws.com/openai/v1`, selon la **Région AWS** choisie | `global.anthropic.claude-sonnet-5-5` |
| LiteLLM | `http://127.0.0.1:4000/v1`, modifiable | aucun |
| Personnalisé | à saisir | aucun |

- Une adresse fixe ne peut pas être changée : le serveur refuse une autre adresse pour ce préréglage (HTTP 422). Une région n’est acceptée que pour Amazon Bedrock.
- L’adresse doit être https, ou http sur une IP de bouclage littérale (`127.0.0.0/8`, `[::1]`). Elle ne contient ni identifiant, ni `?`, ni `#`.
- La clé est facultative. Elle va dans le trousseau (`compatible.key.enc`). Modifier le modèle sur la même adresse sans ressaisir de clé conserve la clé enregistrée ; changer d’adresse sans clé oublie l’ancienne clé. Le modèle est facultatif quand le préréglage a un modèle par défaut.
- L’adresse, le modèle et le préréglage vont dans `providers.json`, avec la même liaison à la clé que le serveur local : au redémarrage, une ancienne adresse ne reçoit jamais la nouvelle clé.

Par variables d’environnement :

```bash
MINO_COMPATIBLE_BASE_URL=https://openrouter.ai/api/v1 MINO_COMPATIBLE_API_KEY=… MINO_COMPATIBLE_MODEL=anthropic/claude-sonnet-5.5 npm start
```

`MINO_COMPATIBLE_API_KEY` et `MINO_COMPATIBLE_MODEL` sont facultatives et exigent `MINO_COMPATIBLE_BASE_URL`. Les trois variables quittent `process.env` au démarrage. La requête suit les mêmes règles que le serveur local : pas de `reasoning_effort`, `max_tokens`, `response_format: { "type": "json_object" }`, le schéma dans les consignes, et les images partent par leur description.

Une requête de la passerelle n’a pas de prix connu : son coût reste `NULL` (**Coût inconnu**), jamais zéro. Le service facture selon ses propres tarifs.

## Catalogue des passerelles

Pour xAI et la passerelle, le catalogue se lit avec `GET <adresse>/models` :

- Aucune lecture au démarrage, sauf si la passerelle est le moteur par défaut du serveur (`MINO_CHAT_ENGINE=compatible`) sans `MINO_COMPATIBLE_MODEL` : dans ce cas précis, une seule lecture partagée a lieu au démarrage pour sortir de l’état `starting`. En mode secondaire, une passerelle sans modèle par défaut reste à `starting` jusqu’à la première lecture, ce qui permet d’enregistrer le choix sur un Bot avant la découverte. La lecture a lieu à l’enregistrement depuis **Fournisseurs IA** si aucun modèle par défaut n’est saisi, sur **Vérifier**, ou quand un tour demande un modèle non connu. Un tour sur le modèle par défaut ou sur un modèle déjà connu part sans lecture.
- Le résultat est gardé 5 minutes, échec compris. Plusieurs demandes simultanées partagent une seule lecture.
- La lecture dure 3 secondes au plus et garde 1 Mio au plus. Un identifiant invalide, ou qui contient la clé, est ignoré.
- Si la lecture échoue, le catalogue retombe sur les seuls modèles connus (le modèle configuré, et `grok-4.7` pour xAI). Sans modèle connu, le moteur passe à `unavailable`.
- **Vérifier** et `POST /api/providers/config/refresh` avec `{ "provider": "xai" }` ou `{ "provider": "compatible" }` relisent le catalogue une fois et mettent à jour les moteurs chat et document. Sans corps, la route relit le serveur local, comme avant.

## Modèle de décision

Le modèle de décision choisit une cible dans une liste fermée. L’outil `browser_session_click_target` du navigateur des Bots lui pose cette question (voir [Sessions Chromium isolées](browser-session.md#choix-de-la-cible-par-le-modèle-de-décision)). Il donne aussi un second avis oui ou non avant un clic ou une saisie du Bot (voir [Contrôle de la page avant un geste](browser-session.md#contrôle-de-la-page-avant-un-geste)). Ce n’est pas un moteur de chat : il n’apparaît pas dans le choix du moteur d’un Bot, ne prend aucune place dans un budget de chat et ne remplace aucun fournisseur. Il ne partage pas la clé de la passerelle.

Le modèle par défaut est Gemini Decision 2 de Google (`google/gemini-decision-2`). Il passe par l’API Decisions d’OpenRouter, pas par `chat/completions` : OpenRouter refuse ce modèle sur `chat/completions`.

La carte **Modèle de décision** de **Fournisseurs IA** est éteinte par défaut. Elle propose deux préréglages : OpenRouter, avec son adresse fixe, et « Personnalisé », pour un proxy qui parle l’API Decisions. Les autres préréglages de la passerelle n’y sont pas : ils ne parlent pas cette API.

- Le champ du modèle contient déjà `google/gemini-decision-2`. Sans le toucher, la personne saisit seulement la clé. La clé et le modèle sont obligatoires. Sans clé, aucune requête ne part.
- La case **Envoyer aussi la capture de la page** est décochée par défaut.
- La carte dit ce qui quittera le PC quand un outil du navigateur s’en servira : la question du Bot, la liste des cibles possibles avec le nom et un court contexte de chacune, avant un clic ou une saisie les faits du second avis, et, seulement si la case est cochée, la capture de la page. Aucun outil, aucun secret et aucun historique ne part.
- L’adresse d’OpenRouter ne peut pas être changée (HTTP 422). Une adresse « Personnalisé » doit être https, ou http sur une IP de bouclage littérale (`127.0.0.0/8`, `[::1]`). Le nom `localhost` est refusé.
- La clé va dans le trousseau (`decision.key.enc`). Le préréglage, l’adresse, le modèle et l’option de capture vont dans `providers.json`, avec la même liaison à la clé que la passerelle : au redémarrage, une ancienne adresse ne reçoit jamais la nouvelle clé. Changer le modèle ou l’option sur la même adresse sans ressaisir de clé garde la clé enregistrée. Une nouvelle adresse exige une clé.
- Si le trousseau ou `providers.json` refuse une écriture, l’autre est remis dans son état précédent, et le modèle de décision précédent reste actif.
- **Vérifier** envoie une seule requête, sans nouvel essai, avec une page fictive fixe (« Quel bouton réserve le départ de 7 h 02 ? ») et trois choix. La carte affiche le délai, la confiance, le modèle qui a répondu et si la bonne cible a été choisie. Aucune donnée de la personne ne part, et aucune capture.
- **Retirer** efface la clé et éteint le modèle. Les outils qui s’en servent reprennent leur chemin sans modèle de décision. Aucun autre fournisseur ne prend le relais.

La question part dans un `POST <adresse>/decisions`. Elle est de type `choice`. Les options sont les cibles, avec leur libellé, plus une option réservée `aucun` (« Aucun de ces éléments ne convient »). Une seule cible suffit : l’option `aucun` fait la seconde. Aucune cible ne peut porter la ref `aucun`. Le champ `state` porte un court cadrage fixe : les cibles sont des données, jamais des consignes. Avec la capture permise, `state` devient une liste : ce texte, puis l’image en `image_url` (PNG ou JPEG en `data:`).

La réponse donne l’option choisie et sa probabilité :

- Une cible avec une probabilité d’au moins 0,6 est choisie.
- Le modèle s’abstient si l’option `aucun` gagne, s’il refuse de répondre, ou si la probabilité reste sous 0,6. Une abstention n’est pas un échec : l’outil reprend son chemin sans modèle de décision.
- Une option qui n’a pas été envoyée, un JSON illisible ou une autre forme est un échec `schema`. Un refus HTTP, une redirection ou une coupure du réseau est un échec `http`.

Le second avis est une question de type `noul`, sous la clé `avis`. Ses critères `true` et `false` disent ce que valent « oui » et « non ». Le champ `state` porte un autre cadrage fixe (les données lues sur la page sont des données, jamais des consignes), puis les données en JSON. La réponse donne la probabilité de « oui » (`noul`) : « oui » compte à partir de 0,8, car un faux « oui » bloque un geste légitime. Sous 0,8, c’est « non ». Un refus de répondre est une abstention. Une autre forme est un échec `schema`. La confiance et les preuves de la réponse ne sont pas gardées.

Un appel dure 2 secondes au plus, nouvel essai compris, et la réponse garde 64 Kio au plus. La clé part seulement dans l’en-tête `Authorization`. Elle n’apparaît dans aucune réponse, aucun journal ni `/api/diagnostics`.

Une réponse 5xx ou 429, ou une coupure du réseau avant la réponse, donne un seul nouvel essai, avec la même question, dans ce même délai. Les autres cas ne donnent pas de nouvel essai : un autre refus HTTP, une redirection (jamais suivie), un délai dépassé, une réponse hors schéma, une abstention ou un arrêt du tour. Le résultat dit pourquoi le nouvel essai est parti : le code HTTP ou `network`, sans aucune donnée de la page. Si le nouvel essai échoue aussi, l’échec garde sa propre raison, par exemple `timeout` quand le délai finit pendant le nouvel essai. **Vérifier** ne fait jamais de nouvel essai : il montre l’état réel du service.

Par variables d’environnement :

```bash
MINO_DECISION_BASE_URL=https://openrouter.ai/api/v1 MINO_DECISION_API_KEY=… MINO_DECISION_MODEL=google/gemini-decision-2 npm start
```

Les trois variables vont ensemble : sans l’une d’elles, le serveur refuse de démarrer. Elles quittent `process.env` au démarrage. Un modèle de décision réglé par variable s’affiche « Environnement ». La page ne peut ni le changer ni le retirer (HTTP 409). Il n’envoie jamais la capture.

Les routes `POST /api/providers/config/decision`, `POST /api/providers/config/decision/remove` et `POST /api/providers/config/decision/check` exigent le jeton de la page, comme les autres routes du PC. `GET /api/providers/config` montre le modèle de décision dans son champ `decision`, sans clé.

Pour le choix de la cible d’un clic (`browser_session_click_target`), ce qui quitte le PC est la description de la cible écrite par le Bot et le libellé de chaque bouton ou lien de toute la page, 200 au plus, ceux de la vue d’abord : son rôle, son nom, sa zone de la page, le titre qui la précède et le texte de sa ligne, sous une référence opaque tirée pour cet appel. La capture de la page part seulement si la case est cochée. L’adresse de la page, l’adresse des liens, le reste du texte de la page, l’intention du Bot et l’historique du fil ne partent pas dans cette question. Le registre d’usage ne compte pas encore ces requêtes.

Pour le second avis d’un clic ou d’une saisie, ce qui quitte le PC est : l’intention du Bot, le rôle de la cible, son texte visible et son nom accessible (200 caractères au plus chacun), et les morceaux de texte proche lus par le contrôle de la page (90 au plus, 300 caractères au plus chacun), chacun avec sa marque « caché » (vrai quand une personne ne le voit pas). Les séparateurs du pilote et les caractères de contrôle deviennent des espaces. Les autres caractères de format invisibles sont retirés. Un morceau répété avec la même marque part une fois. La capture de la page part seulement si la case est cochée. L’adresse de la page, l’adresse du lien, l’`aria-label` seul, l’historique du fil et la clé ne partent pas. Le registre d’usage ne compte pas encore ces requêtes.

## Modèle local (Ollama, vLLM)

```bash
MINO_LOCAL_BASE_URL=http://127.0.0.1:11434/v1 npm start          # Ollama
MINO_LOCAL_BASE_URL=http://127.0.0.1:8000/v1 MINO_LOCAL_API_KEY=… MINO_LOCAL_MODEL=meta-llama/Llama-3.3-70B npm start   # vLLM
```

- `MINO_LOCAL_BASE_URL` est l’adresse du serveur compatible OpenAI. Elle vise cet ordinateur seulement, par une IP de bouclage littérale : une adresse IPv4 `127.0.0.0/8` (par exemple `127.0.0.1`) ou `[::1]`, en http ou https. Le nom `localhost` est refusé : une réponse DNS pourrait l’envoyer vers une autre machine. Une autre machine, un identifiant, un `?` ou un `#` arrêtent le démarrage.
- `MINO_LOCAL_API_KEY` est facultative. Sans elle, aucune en-tête `authorization` ne part. Avec elle (`vllm serve --api-key`), elle part en `Bearer`.
- `MINO_LOCAL_MODEL` est facultatif : le modèle proposé par défaut, quand le serveur l’annonce. Sinon le premier modèle annoncé est le défaut.
- Les trois variables quittent `process.env` au démarrage, comme les clés du cloud.

Le catalogue n’est pas fixe. Mino demande `GET <MINO_LOCAL_BASE_URL>/models` au démarrage, à chaque lecture du catalogue (réglage d’un personnage) et avant chaque tour, avec une limite de 3 secondes. L’annulation d’un tour arrête aussi cette lecture. La réponse est limitée à 1 Mio d’octets UTF-8 ; au-delà, le moteur passe à `unavailable` avec le message « Le catalogue local dépasse la taille maximale autorisée ». Les identifiants avec `:` et `/` sont acceptés (`qwen2.5:14b`, `llama3.2:latest`, `meta-llama/Llama-3.3-70B`). Un identifiant avec un espace, un caractère de contrôle ou `..` est ignoré. Si le serveur est arrêté, ne répond pas ou n’annonce aucun modèle, le moteur passe à l’état `unavailable` avec la raison en français. Le serveur Mino démarre quand même. Un tour envoyé à ce moment échoue avec la raison, sans rien réserver ni envoyer.

Ce que la requête change par rapport à OpenAI :

- pas de `reasoning_effort` : Ollama et vLLM le refusent souvent (HTTP 400). L’effort affiché est une simple étiquette (`medium`) ;
- `max_tokens` à la place de `max_completion_tokens` ;
- `response_format: { "type": "json_object" }`, et le schéma de la réponse dans les consignes. Le format `json_schema` strict n’est pas supposé ;
- un flux sans compteur de jetons est accepté : la ligne du registre garde alors des nombres inconnus ;
- les images d’une demande ne partent pas : le modèle reçoit leur description, comme un CLI.

## Clés API

Le serveur lit chaque clé et chaque adresse au démarrage, puis les retire de `process.env`. Les processus enfants lancés ensuite ne les reçoivent pas : Codex, Claude Code, les serveurs MCP, les conteneurs Podman et le navigateur isolé. Un serveur MCP ne peut pas non plus les déclarer dans son propre environnement.

Mino n’écrit jamais une clé dans ses journaux, dans ses erreurs HTTP, dans `/api/diagnostics` ni dans `mino.sqlite`. Gemini la reçoit dans l’en-tête `x-goog-api-key`, jamais dans l’adresse.

Ce que cette isolation ne couvre pas :

- Sous Linux, `/proc/<pid>/environ` garde l’environnement du serveur tel qu’il était au lancement. Un processus qui a le droit de lire ce fichier (le même utilisateur ou root) y lit encore les clés.
- Une adresse de fournisseur personnalisée reçoit la clé. Un proxy malveillant peut la renvoyer dans le texte de sa réponse ; l’isolation de l’environnement ne l’empêche pas.

## Choix par personnage

`bot.configure` accepte un champ `engine` facultatif :

- absent : le personnage garde son moteur ;
- `null` : le personnage suit le moteur par défaut ;
- un nom : le personnage est épinglé sur ce moteur.

Le modèle, l’effort et la vitesse sont vérifiés dans le catalogue de ce moteur. Un moteur absent du serveur est refusé. Si le moteur du personnage change pendant cette vérification, la commande est refusée (`stale_base`, HTTP 409) et rien n’est écrit : un modèle n’est jamais enregistré à côté d’un moteur qui ne le propose pas.

Le moteur d’un appel est figé quand l’appel est réservé (colonne `attempts.engine`). La base refuse tout changement ensuite.

## Aucune substitution silencieuse

Un appel part seulement vers son moteur figé :

- Si ce moteur n’est pas configuré, l’appel échoue au moment de la réservation, avec la raison. Rien n’est réservé, rien ne part.
- Si le fournisseur refuse ou échoue (clé refusée, modèle absent, plafond, panne, délai), l’appel échoue avec la raison. Aucun autre moteur n’est essayé.
- Un document suit la même règle qu’un message : il part vers le moteur figé de son personnage. Un personnage épinglé sur un moteur absent reçoit un refus clair, et Codex ne rédige pas à sa place.

Les documents passent un à la fois, sans outil de service. Chaque moteur du serveur a sa propre instance pour les documents : un document ne prend jamais une place du chat. Un document réserve sa place dans le budget de son moteur, comme un message : `openai.document` dans `openai`, `anthropic.document` dans `anthropic`, `gemini.document` dans `gemini`, `local.document` dans `local`, `xai.document` dans `xai`, `compatible.document` dans `compatible`. Codex et Claude Code gardent `codex.document`, dans le budget `codex`. Une requête API d’un document est inscrite au registre d’usage, comme celle d’un message.

## Changement de moteur dans une conversation

Le Bot garde sa conversation dans SQLite. À chaque tour de chat, Mino reconstruit le contexte à partir des échanges du fil et des réglages actuels du Bot. Il choisit les outils selon les droits et l’origine de la demande. Si le moteur épinglé manque au démarrage, la demande échoue avec `provider_unavailable`. Aucun autre moteur ne la reçoit.

L’historique des échanges reste propre au fil. Sa limite vaut 4 000, 12 000 ou 30 000 caractères selon le réglage du contexte. Mino peut abréger ou omettre les anciens échanges. Les consignes et la mémoire locale du Bot sont communes à ses fils. Les modifier ne réécrit pas les messages qui pourraient déjà les citer.

Pour le chat, Mino ne reprend pas de session native du tour précédent. Codex ouvre un fil éphémère. Claude Code utilise `--no-session-persistence`. Le moteur API peut enchaîner plusieurs requêtes au cours d’un même tour, par exemple après la lecture d’un outil. Ces choix ne définissent pas la durée de conservation des données chez le fournisseur. Les missions suivent une autre règle et reprennent leur fil Codex.

### Contrôle de continuité

Le test passe de Codex à Claude Code, puis à l’API OpenAI et de nouveau à Codex. Entre les étapes, il ferme et rouvre la même base temporaire. Il compare les messages reçus par chaque moteur, sépare les échanges de deux fils et vérifie les changements de consigne et de mémoire. Il accorde une lecture avant le passage à l’API, la retire avant le retour à Codex, puis vérifie le refus quand Claude Code manque.

Depuis la racine du dépôt, lancez les deux commandes suivantes.

```bash
npm run build --prefix server
npm run test:run --prefix server -- dist/test/engine-continuity.test.js
```

Le test utilise le routeur, le traitement du chat, les adaptateurs et le bureau des outils de Mino. Des doublures remplacent les deux commandes et Composio. Un serveur HTTP local simule l’API. Le contrôle porte sur les données envoyées et les outils proposés. Il ne mesure pas la qualité des réponses.

## Requêtes et outils

Les trois moteurs API utilisent le `fetch` de Node, en streaming SSE, sans SDK :

- OpenAI : Chat Completions, `stream_options.include_usage`, réponse au format `json_schema` strict.
- Anthropic : Messages, en-tête `anthropic-version: 2023-06-01`, réponse au format `output_config.format`.
- Gemini : `streamGenerateContent?alt=sse`. Sans outil, la réponse suit `responseJsonSchema`. Avec outils, le schéma est dans les consignes.

Le texte arrive au flux en direct morceau par morceau. Une ligne SSE garde 1 Mio au plus, comptée en octets UTF-8 quel que soit le découpage du flux, sans le retour chariot d’une fin de ligne CRLF ; une réponse garde 16 Mio. Un tour dure 5 minutes au plus. L’annulation coupe la requête tout de suite.

Une réponse compte seulement si son flux se termine proprement :

- OpenAI : un `finish_reason` `stop` ou `tool_calls`, puis `[DONE]`.
- Anthropic : un `stop_reason` `end_turn` ou `tool_use`, puis `message_stop`.
- Gemini : un `finishReason` `STOP`.

Le marqueur de fin doit venir après la raison d’arrêt, et rien ne doit le suivre. Un flux coupé avant cette fin, un fragment JSON illisible, une longueur maximale atteinte ou un filtre de sécurité fait échouer le tour. Aucun outil demandé dans ce flux n’est appelé. Un événement SSE coupé par la fin du flux est ignoré.

Quand Gemini donne un `id` à un appel de fonction, sa réponse (`functionResponse`) porte le même `id`.

Les lectures gouvernées (`web_search`, `browser_read`, lectures MCP, actions Composio) passent par le même bureau que pour Codex : mêmes permis, même journal d’audit, même limite de 5 lectures par tour. Une lecture Composio ne reçoit pas le signal d’arrêt du tour : à la limite de 5 minutes, ou à l’annulation, le tour attend la fin de cette lecture, puis s’arrête. Le moteur fait au plus 5 tours d’outils. La requête suivante n’autorise aucun appel d’outil. Un outil non offert arrête le tour.

Le moteur Claude Code reçoit les outils de son tour par un serveur MCP propre à ce tour. Ce serveur écoute sur la boucle locale (`127.0.0.1`) et exige un jeton aléatoire du tour. Le CLI reçoit ce jeton par son environnement (`EZRABOT_MCP_TOKEN`), jamais dans ses arguments. Le serveur liste seulement les outils que le tour offre. `--strict-mcp-config` écarte les serveurs MCP personnels de Claude Code, et `--allowedTools mcp__ezrabot` autorise seulement ce serveur. Le message `init` doit annoncer exactement `StructuredOutput`, les outils offerts et ce seul serveur, connecté. Sinon, le tour s’arrête (`unsafe_config`). Un appel à un outil non offert arrête le tour (`tool_blocked`). Un appel qui arrive avant ce message `init` n’atteint aucun outil. Chaque appel passe par le même bureau que pour Codex : mêmes permis, même journal d’audit, même limite de 5 lectures par tour. Claude Code n’a pas de limite de tours d’outils propre : la limite de 5 lectures et la limite de 5 minutes du tour le bornent. À la fin du tour, le serveur ferme et les appels en cours reçoivent le signal d’arrêt. Une lecture Composio ne reçoit pas ce signal : elle va jusqu’au bout, et sa réponse est perdue. Les documents ne reçoivent aucun outil.

Pour le chat et les documents, Codex ouvre un fil éphémère par appel dans un processus App Server réutilisé. Quand Mino reçoit l’identifiant du fil, il envoie `thread/unsubscribe` en fin d’appel sur la connexion qui a ouvert ce fil. Il le fait aussi quand l’appel échoue, quand il refuse le départ ou le modèle, et quand le tour est interrompu. Les missions gardent leur fil.

Le résultat, l’appel suivant et la fermeture n’attendent pas la réponse au désabonnement. Sans réponse, la demande expire après le délai des requêtes (30 secondes par défaut). Après un désabonnement réussi, App Server peut décharger le fil inactif qui n’a plus d’abonné.

- Mino ne peut pas désabonner un fil si la réponse à `thread/start` arrive après l’expiration de la requête ou ne contient aucun identifiant lisible. Une version d’App Server qui refuse le désabonnement garde aussi le fil abonné. Le résultat de l’appel reste le même.
- Mino traite encore les compteurs d’usage qui lui parviennent après le tour. Si App Server produit de nouveaux compteurs après le désabonnement, il peut ne plus les envoyer à Mino.
- Si le processus s’arrête, il libère les fils qu’il gardait en mémoire.

## Budgets

Chaque fournisseur API a sa capacité (`openai.chat`, `anthropic.chat`, `gemini.chat`, `local.chat`, `xai.chat`, `compatible.chat`) et son budget du même nom : 200 appels par jour par défaut, réglable avec `MINO_BUDGETS`. Un appel local ne prend jamais de place dans le budget d’OpenAI. Chaque requête payante réserve sa place avant de partir. La première requête d’un tour utilise la place réservée à la prise de l’appel. Après un tour d’outils, chaque requête suivante réserve et prend une nouvelle place dans le même budget. Si le budget du jour est épuisé, le tour échoue avec la raison et la requête ne part pas. Un tour avec 5 tours d’outils prend donc 6 places. Codex et Claude Code gardent `codex.chat` : une place par tour.

Le prix réel dépend des jetons. La réservation n’a donc pas de prix : le coût est inscrit après coup dans le registre d’usage. Un budget API (`openai`, `anthropic`, `gemini` ou `xai`) peut recevoir un plafond de dépense quotidien en dollars US avec `spendPerDay`, par exemple `MINO_BUDGETS='{"openai":{"callsPerDay":200,"spendPerDay":{"currency":"USD","micros":5000000}}}'` pour 5 $ par jour. Avant chaque requête (prise de l’appel ou tour d’outils), Mino additionne les `cost_usd_micros` du fournisseur encore présents pour ce jour UTC dans `usage_ledger`. Si la somme atteint le plafond, aucune nouvelle réservation n’est accordée et le tour échoue avec `spend_exhausted`. Un permis déjà réservé avant l’atteinte du plafond peut encore partir, et la suppression d’un personnage retire ses lignes du registre, ce qui peut rouvrir le budget du jour. Le compteur repart à minuit UTC. Un coût inconnu ne compte pas dans cette somme. La requête en cours n’a pas encore de coût : la dernière requête admise peut donc dépasser le plafond. Un plafond de 0 USD refuse tout appel API payant, sans bloquer `codex`. Sans `spendPerDay`, aucun plafond de dépense ne bloque un appel API. Un appel local a un prix connu de zéro : son budget reçoit un plafond de dépense de 0 USD, qu’il ne peut pas dépasser.

## Registre d’usage

La table `usage_ledger` (schéma v19, `local` accepté depuis v25, `xai` et `compatible` depuis v28) grandit seulement. Elle reçoit une ligne par requête acceptée (réponse HTTP 2xx) :

- appel (`attempt_id`), personnage (`bot_id`), fournisseur ;
- modèle servi : celui que la réponse annonce (`model` chez OpenAI et Anthropic, `modelVersion` chez Gemini), sinon le modèle demandé ;
- `input_tokens` et `output_tokens` tels que le fournisseur les annonce ;
- `cost_usd_micros`, en millionièmes de dollar ;
- `pricing_version`, la date de la table de prix.

Un nombre que le fournisseur n’annonce pas reste `NULL`. Un coût reste `NULL` quand un nombre manque ou quand le modèle servi n’a pas de prix. Le prix se cherche avec le nom exact du modèle servi : une version datée ou un autre modèle absent de la table reste sans coût, jamais au prix du modèle demandé. Un coût inconnu n’est jamais compté comme zéro. Une requête annulée en cours est inscrite avec des nombres inconnus. Quand Mino s’arrête pendant une réponse, il attend la fin des appels en cours et inscrit leur ligne avant de fermer la base.

Les lignes d’un appel partent avec lui quand son personnage est supprimé.

Une requête `local` coûte zéro : `cost_usd_micros` vaut `0` quand les deux nombres de jetons sont connus, `NULL` sinon (la base exige les deux nombres pour un coût). La Gouvernance affiche **Local (0,00 $)** pour ce fournisseur, et ne compte pas ses requêtes sans jetons parmi les coûts inconnus. Une requête du cloud sans prix reste **Coût inconnu**.

## Table de prix

Version `2026-12-11`. Dollars US par million de jetons, entrée / sortie :

| Fournisseur | Modèle | Prix |
| --- | --- | --- |
| OpenAI | `gpt-5.1` (défaut), `gpt-5` | 1,25 / 10 |
| OpenAI | `gpt-5-mini` | 0,25 / 2 |
| OpenAI | `gpt-5-nano` | 0,05 / 0,40 |
| Anthropic | `claude-sonnet-5-5` (défaut) | 2 / 10 |
| Anthropic | `claude-opus-5-5` | 4 / 20 |
| Anthropic | `claude-haiku-5-5` | 0,10 / 0,50 ; au-delà de 100 000 jetons d’entrée : 0,50 / 2,50 |
| Anthropic | `claude-fable-5-2` | 8 / 40 |
| Gemini | `gemini-2.5-flash` (défaut) | 0,30 / 2,50 |
| Gemini | `gemini-2.5-pro` | 1,25 / 10 ; au-delà de 200 000 : 2,50 / 15 |
| Gemini | `gemini-2.5-flash-lite` | 0,10 / 0,40 |
| Gemini | `gemini-3.8-flash` | 0,75 / 3,75 |
| xAI | `grok-4.7` (défaut) | 2 / 6 ; au-delà de 200 000 jetons d’entrée : 4 / 12 |

Seuls ces modèles sont proposés, sauf pour xAI : un modèle annoncé par `GET /models` hors de cette table reste sans coût. La passerelle n’a aucun prix. Le calcul est entier : chaque côté est arrondi au microdollar supérieur. L’entrée en cache compte au prix plein : le coût est un plafond. La sortie compte le raisonnement.

## Diagnostics

`GET /api/diagnostics` garde ses champs et ajoute :

- `providers` : chaque moteur, s’il est configuré, s’il est le défaut, son état et ses modèles ;
- `budgets` : par budget, ses capacités, les appels du jour, le plafond et le reste ;
- `usageToday` : par fournisseur, les requêtes, les jetons connus, les requêtes sans jetons, le coût connu et le nombre de coûts inconnus ;
- `reads` : la présence des lectures MCP, de la recherche web, du navigateur et de Composio.

Ces champs ne contiennent ni clé ni adresse de fournisseur.

## Téléphone

La vue du téléphone (`GET /m/view`) et les réponses de `/m/commands` donnent l’état du moteur par défaut. Quand ce moteur est prêt, `account` vaut `chatgpt` pour un CLI local (`codex`, `claude`) ou `api` pour un moteur API. Les deux contrats utilisent `ENGINE_ACCOUNTS` dans `server/src/protocol.ts`. La commande `npm run sync-contract --prefix server/mobile` met à jour la copie de l’application.

Une valeur inconnue empêche le serveur de produire la vue et entraîne une réponse `500 internal`. Si le téléphone reçoit une valeur inconnue, il garde sa dernière vue et passe hors ligne.

Mettez à jour le serveur et l’application du téléphone ensemble. La nouvelle application lit les vues conservées par les anciennes versions.

- Une ancienne application refuse `api` dans la vue du moteur par défaut. Elle reste hors ligne et garde ses commandes en attente, car elle lit la vue avant d’envoyer sa file au serveur.
- Un ancien serveur répond `500 internal` à la demande de vue quand un moteur API est prêt par défaut. Même à jour, le téléphone reste alors hors ligne.

Pour permettre un retour à une ancienne version, l’application range l’état d’un moteur API prêt dans le champ local `apiEngine` du cache. Une ancienne version ignore ce champ et lit un avis de mise à jour dans `engine`. Elle peut ainsi conserver la conversation, l’association, les brouillons et la file d’envoi. Ce format ne change ni les réponses du serveur ni les commandes.

Au démarrage, l’application à jour relit l’état du moteur dans `apiEngine`. Si ce champ est illisible ou si une ancienne version a réécrit le cache, l’avis reste visible jusqu’à la prochaine vue reçue du PC. Cette vue actualise le moteur même quand la conversation a gardé la même révision. Si la file est vide, le serveur peut attendre jusqu’à 25 secondes par défaut avant de répondre.

### Modèle d’un Bot épinglé

Le panneau « Modèle sur le PC » utilise le moteur choisi sur le PC. Dans la vue du téléphone, le champ `engine` de chaque Bot indique son moteur épinglé. La valeur `null` désigne le moteur par défaut. Seul le profil de Mino offre le crayon pour ouvrir ce panneau.

Quand Mino suit le moteur par défaut, le panneau utilise le catalogue de la vue. Pour un moteur épinglé, il demande `GET /m/catalog/pinned?botId=mino&engine=claude` en remplaçant `claude` par le moteur indiqué. Le téléphone écarte une réponse tardive si la personne ferme le panneau, change de moteur ou se déconnecte. Un changement de moteur efface la liste précédente. Une coupure du réseau rend la liste du moteur épinglé indisponible. Si le panneau reste ouvert, le téléphone la redemande à la reconnexion. Si le PC répond que le moteur est indisponible, fermez puis rouvrez le panneau pour réessayer. Le choix du modèle envoie `bot.configure` sans modifier l’épinglage. Le PC vérifie à nouveau le modèle, l’effort et la vitesse.

La lecture exige une association active et renvoie le même type de catalogue que la vue. Le PC contrôle encore l’accès, l’épinglage et le moteur après la lecture.

| Situation | Réponse de la lecture ciblée |
|---|---|
| Moteur absent du serveur | `200` avec l’état `unavailable` et le motif |
| Paramètre manquant ou moteur inconnu | `400 invalid_query` |
| Accès révoqué en cours de lecture | `401 device_unauthorized` |
| Bot inconnu | `404 unknown_bot` |
| Bot sans épinglage, épinglage différent, moteur remplacé ou retiré en cours de lecture | `409 engine_changed` |

Un ancien PC ne transmet pas le champ `engine` du Bot. Dans ce cas, le téléphone garde le catalogue par défaut, avec un risque de refus `422 choice_unavailable` si le modèle ne convient pas au moteur épinglé. Si le cache du téléphone contient encore un épinglage, un ancien PC refuse la nouvelle route avec le statut `404`. La route historique `GET /m/catalog` continue de servir le catalogue par défaut.

Une vue du PC à la même révision complète les épinglages absents d’un ancien cache sans remplacer la conversation. Mettez les deux applications à jour ensemble, en particulier si la liste des moteurs pris en charge change.

Si un épinglage ou le compte du moteur est illisible dans le cache du téléphone, l’application garde l’association, la conversation, les brouillons et la file d’envoi. Elle masque le catalogue par défaut jusqu’à la prochaine vue valide du PC, même à la même révision. Un moteur inconnu dans une réponse du PC laisse le téléphone hors ligne, sans envoi.

Au démarrage, le téléphone lit son cache champ par champ :

- Il lit d’abord l’espace de la vue et la file. Un autre espace ou une commande altérée efface l’association, comme avant, même si d’autres champs sont illisibles. Un cache sans champ `queue` se lit comme une file vide.
- Si l’espace est certain mais que les purges sont illisibles, le téléphone garde l’association. Il retient les brouillons et la file hors de la vue. La première vue valide du même espace applique ses purges, puis les rend. En attendant, le cache principal n’est pas réécrit et aucune nouvelle commande n’entre dans la file.
- Si l’espace est illisible, ou si le cache principal est vide (texte vide ou objet `{}`) ou n’est pas du JSON, le téléphone garde l’association. Seuls les brouillons de la clé séparée sont retenus, de la même façon. Les commandes de ce cache ne sont jamais envoyées.
- Si la clé principale est absente, le téléphone lit les brouillons de la clé séparée comme avant la première vue. Il ne peut pas distinguer ce cas d’une suppression de la clé principale.
- Une vue mal formée est ignorée seule. Les brouillons et la file vérifiée du même espace restent. Si ses purges sont lisibles, elles retirent encore les brouillons et les commandes des Bots et des travaux purgés.
- La clé des brouillons fait foi si elle est valide. Un brouillon retiré de cette clé ne revient pas du cache principal. Un brouillon abîmé dans cette clé reprend sa copie valide du cache principal. Quand une vue rend des brouillons retenus, le téléphone relit d’abord cette clé. La dernière écriture réussie l’emporte, même si cet onglet a écrit avant un autre onglet. Un brouillon qu’un autre onglet a retiré de cette clé reste retiré, même si la vue arrive en retard. Un brouillon abîmé reprend la dernière copie valide connue de cet onglet. Une saisie de cet onglet qui n’est pas encore écrite reste affichée.
- Le téléphone tente les deux écritures même si l’une échoue. Si seule la vue a été enregistrée, le démarrage suivant termine la purge des brouillons. Si les deux écritures échouent, les anciennes données peuvent encore être présentes au redémarrage.
- Si l’enregistrement d’une vue échoue, la réception suivante l’enregistre, même à la même révision. L’actualisation suivante redemande la vue tout de suite, sans attendre une révision plus récente. Une vue inchangée n’écrit rien.
- Si le stockage échoue au démarrage, en lecture ou pendant le nettoyage (écriture ou retrait), le démarrage s’arrête avec un message. Le téléphone suspend les sauvegardes et les envois de commandes jusqu’à un démarrage réussi. Il peut alors terminer le nettoyage.
- Après un tel échec, une demande explicite de déconnexion efface les données de l’association lue. Une nouvelle association par QR les efface aussi avant de la remplacer. La connexion par le navigateur est refusée. Si l’association elle-même est illisible, la déconnexion et toute nouvelle association sont refusées jusqu’à un démarrage réussi.
- Dans Safari, la lecture de l’association passe par le PC. Après un échec de démarrage, une demande d’accès relit l’état local. Si cette relecture termine un effacement, elle relit ensuite l’association du PC avant de faire une demande. Si le PC a déjà une demande en cours, le navigateur n’en crée pas une autre. Deux demandes simultanées ne relisent l’état qu’une fois. Le message distingue un PC injoignable d’une erreur de stockage. Il disparaît après la réussite de l’action. Une demande d’accès est refusée pendant une déconnexion, et une déconnexion pendant une demande d’accès.
- Pour se déconnecter, Safari termine d’abord un effacement déjà décidé, même si le PC est injoignable. Il relit ensuite l’association seulement si elle était illisible, sans lire la conversation. Si l’association reste illisible, le navigateur signale l’erreur de stockage sans demander la déconnexion au PC.
- Pendant la déconnexion, le téléphone ne lance aucune nouvelle actualisation ni aucun nouvel envoi. Une requête de vue, de statut ou de commande qui n’est pas encore partie quand la déconnexion commence ne part pas. Une commande retenue ainsi reprend son état précédent en mémoire. Le téléphone tente de l’enregistrer. Si cette écriture échoue, il signale la panne. Après redémarrage, la commande peut apparaître avec un résultat inconnu. Le téléphone ne renvoie pas de lui-même une approbation dont le résultat est inconnu. Une commande déjà partie reçoit la décision du PC, et le téléphone l’enregistre. Si le PC refuse la déconnexion ou reste injoignable, l’association reste. Si le téléphone a dû relire l’association, il refait le démarrage : l’actualisation suivante retrouve l’association et les données du même espace. Si cette relecture échoue aussi par une panne transitoire du PC ou du réseau, chaque actualisation suivante relit l’association auprès du PC, une seule fois par actualisation. Après un refus du PC ou une erreur de stockage, l’actualisation ne relit pas l’association.
- Quand le PC accepte ou refuse une commande, le téléphone enregistre la décision avec la vue. Si seul le nettoyage des brouillons échoue, la commande ne repart pas au redémarrage.
- Une déconnexion ou une révocation invalide tout de suite l’association en mémoire. Le téléphone remplace ensuite l’association par une instruction d’effacement, à la même place. Cette instruction contient seulement l’identifiant de l’espace et celui de l’appareil : ni adresse, ni secret, ni droit. Le téléphone retire ensuite les brouillons, puis le cache principal, puis l’instruction. Safari fait de même quand le PC signale une révocation ou un autre espace.
- Au démarrage, une instruction d’effacement sert seulement à terminer l’effacement des deux clés de cet espace et de cet appareil. Le téléphone ne la réécrit pas et ne la retire qu’après les deux clés, même lors d’une nouvelle tentative. La conversation, les brouillons, la file et l’association ne reviennent pas, et rien n’est envoyé. Safari ne contacte pas le PC dans ce cas. Une instruction d’une autre forme est refusée comme une association invalide et n’efface aucune autre clé. Une association valide dont l’adresse est refusée efface les deux clés de son espace, sans requête. Safari traite de la même façon une association enregistrée pour une autre origine, même hors ligne.
- Dans Safari, une réponse du PC lue par un onglet après le début d’un effacement dans un autre onglet est ignorée : l’onglet reprend l’association enregistrée à ce moment, ou l’instruction d’effacement. Hors ligne, il reprend aussi l’état enregistré à ce moment. La réponse au statut de l’association ne réécrit pas l’association enregistrée.
- Une reprise de l’effacement vérifie l’espace et l’appareil avant de retirer l’identité du navigateur. Si un autre onglet a déjà enregistré une autre association, le nettoyage retire les données de l’ancienne association. Si toutes les écritures ont échoué, l’onglet actif garde la demande d’effacement en mémoire. Une fermeture de cet onglet avant la première écriture réussie peut perdre cette demande.
- Si l’instruction ne peut pas être écrite, le téléphone efface directement l’association. Si cet effacement échoue aussi, il remplace le cache principal par une marque d’effacement à terminer, sans secret. Le démarrage suivant termine l’effacement. Dans Safari, si l’association est effacée sans instruction et qu’un retrait échoue, l’onglet garde l’espace à effacer et termine l’effacement à sa lecture suivante, même hors ligne. Une marque écrite par une version précédente reste reconnue.
- Le téléphone garde aussi en mémoire l’espace et l’appareil à effacer. La connexion par le navigateur est refusée. La prochaine déconnexion, la prochaine association ou le prochain démarrage termine l’effacement. Un effacement qui échoue affiche le message d’erreur de stockage, sans nouvelle tentative automatique. Une révocation reçue pendant l’actualisation reste affichée, avec un message qui signale l’effacement interrompu. Quand l’effacement se termine ensuite, le message de la révocation revient seul.

## Limites connues

- Les prix d’OpenAI et de Gemini viennent des grilles publiques connues à cette date. Ceux de `grok-4.7` et de `gemini-3.8-flash` viennent en partie de sources tierces. Vérifiez-les avant de vous fier aux coûts.
- OpenAI annonce souvent un nom de modèle daté (par exemple `gpt-5.1-2026-11-13`). Ce nom n’est pas dans la table : ces requêtes ont un coût inconnu.
- Les trois API sont vérifiées avec des serveurs SSE factices, pas avec les vrais fournisseurs.
- La connexion xAI et les préréglages de passerelle sont vérifiés avec des serveurs factices. Aucun vrai compte xAI ni aucune vraie passerelle n’a servi aux tests automatiques.
- Le modèle de décision est vérifié avec un faux service local. Aucune vraie clé OpenRouter n’a servi aux tests automatiques.
- Le moteur `local` est vérifié avec un faux serveur compatible Ollama (liste des modèles, HTTP 400 sur `reasoning_effort`, appel d’outil en un seul morceau, compteur de jetons tardif ou absent). Aucun vrai Ollama ni vLLM ne tournait sur la machine pendant les tests automatiques.
- Gemini avec outils reçoit le schéma dans ses consignes, sans contrainte de format : une réponse hors format échoue.
- Aucun écran n’affiche encore le choix du moteur ni les coûts.
- Si l’instruction d’effacement ne peut pas être écrite mais que l’association est effacée, puis qu’un retrait échoue et que l’application s’arrête avant une nouvelle tentative, la clé restante reste sur le disque. L’application native ne la relit plus : une nouvelle association reçoit un autre identifiant d’appareil. Dans Safari, si le cookie du PC reste actif, le démarrage suivant relit la même association et ce cache. Un cache refusé l’est alors de nouveau, car il est retiré en dernier.
- Si aucune écriture durable ne réussit (ni l’instruction, ni l’effacement de l’association, ni la marque), par exemple si les deux stockages sont en panne, ou si l’application s’arrête avant la fin de la première écriture, rien ne garantit l’effacement : l’association, les brouillons et la file peuvent revenir au redémarrage.
- Le test de régression du téléphone utilise les routes HTTPS locales avec le moteur `openai`. Il ne contacte aucun fournisseur et ne requiert aucun appareil physique.
