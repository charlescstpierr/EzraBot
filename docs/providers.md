# Fournisseurs de chat

Un tour de chat part vers un seul moteur. Cinq moteurs existent :

| Moteur | Type | Connexion |
| --- | --- | --- |
| `codex` | CLI local | compte ChatGPT de `codex login` |
| `claude` | CLI local | compte de `claude` puis `/login` |
| `openai` | API HTTP | `OPENAI_API_KEY` |
| `anthropic` | API HTTP | `ANTHROPIC_API_KEY` |
| `gemini` | API HTTP | `GEMINI_API_KEY` |

## Configuration

```bash
OPENAI_API_KEY=… ANTHROPIC_API_KEY=… GEMINI_API_KEY=… npm start
MINO_CHAT_ENGINE=anthropic ANTHROPIC_API_KEY=… npm start
```

- `MINO_CHAT_ENGINE` choisit le moteur par défaut : `codex` (par défaut), `claude`, `openai`, `anthropic` ou `gemini`. Un moteur API par défaut exige sa clé, sinon le serveur refuse de démarrer.
- Un moteur API existe seulement quand sa clé est donnée.
- Codex existe toujours : les documents passent par lui.
- Claude Code existe quand il est le moteur par défaut ou quand `MINO_CLAUDE_BIN` le nomme.
- `MINO_OPENAI_BASE_URL`, `MINO_ANTHROPIC_BASE_URL` et `MINO_GEMINI_BASE_URL` remplacent l’adresse du fournisseur, par exemple pour un proxy ou un test local. L’adresse doit être https, ou http sur la boucle locale (`127.0.0.1`, `localhost`, `[::1]`). Elle ne contient ni identifiant, ni requête, ni fragment. Une adresse sans sa clé arrête le démarrage.

## Clés API

Le serveur lit chaque clé et chaque adresse au démarrage, puis les retire de son environnement. Aucun processus enfant ne les reçoit : Codex, Claude Code, les serveurs MCP, les conteneurs Podman et le navigateur isolé. Un serveur MCP ne peut pas non plus les déclarer dans son propre environnement.

Une clé ne va jamais dans les journaux, dans une réponse HTTP, dans `/api/diagnostics` ni dans `mino.sqlite`. Gemini la reçoit dans l’en-tête `x-goog-api-key`, jamais dans l’adresse.

## Choix par personnage

`bot.configure` accepte un champ `engine` facultatif :

- absent : le personnage garde son moteur ;
- `null` : le personnage suit le moteur par défaut ;
- un nom : le personnage est épinglé sur ce moteur.

Le modèle, l’effort et la vitesse sont vérifiés dans le catalogue de ce moteur. Un moteur absent du serveur est refusé.

Le moteur d’un appel est figé quand l’appel est réservé (colonne `attempts.engine`). La base refuse tout changement ensuite.

## Aucune substitution silencieuse

Un appel part seulement vers son moteur figé :

- Si ce moteur n’est pas configuré, l’appel échoue au moment de la réservation, avec la raison. Rien n’est réservé, rien ne part.
- Si le fournisseur refuse ou échoue (clé refusée, modèle absent, plafond, panne, délai), l’appel échoue avec la raison. Aucun autre moteur n’est essayé.
- Un document passe seulement par Codex. Un personnage épinglé ailleurs reçoit un refus clair pour un document.

## Requêtes et outils

Les trois moteurs API utilisent le `fetch` de Node, en streaming SSE, sans SDK :

- OpenAI : Chat Completions, `stream_options.include_usage`, réponse au format `json_schema` strict.
- Anthropic : Messages, en-tête `anthropic-version: 2023-06-01`, réponse au format `output_config.format`.
- Gemini : `streamGenerateContent?alt=sse`. Sans outil, la réponse suit `responseJsonSchema`. Avec outils, le schéma est dans les consignes.

Le texte arrive au flux en direct morceau par morceau. Une ligne SSE garde 1 Mio au plus, une réponse 16 Mio. Un tour dure 5 minutes au plus. L’annulation coupe la requête tout de suite.

Les lectures gouvernées (`web_search`, `browser_read`, lectures MCP, actions Composio) passent par le même bureau que pour Codex : mêmes permis, même journal d’audit, même limite de 5 lectures par tour. Le moteur fait au plus 5 tours d’outils. La requête suivante n’autorise aucun appel d’outil. Un outil non offert arrête le tour. Le moteur Claude Code ne reçoit jamais d’outil.

## Budgets

Chaque fournisseur API a sa capacité (`openai.chat`, `anthropic.chat`, `gemini.chat`) et son budget du même nom : 200 appels par jour par défaut, réglable avec `MINO_BUDGETS`. Un appel de chat réserve une place pour tout son tour, tours d’outils compris. Codex et Claude Code gardent `codex.chat`.

Le prix réel dépend des jetons. La réservation n’a donc pas de prix : le coût est inscrit après coup dans le registre d’usage. Aucun plafond de dépense ne bloque encore un appel API.

## Registre d’usage

La table `usage_ledger` (schéma v19) grandit seulement. Elle reçoit une ligne par requête acceptée (réponse HTTP 2xx) :

- appel (`attempt_id`), personnage (`bot_id`), fournisseur et modèle demandé ;
- `input_tokens` et `output_tokens` tels que le fournisseur les annonce ;
- `cost_usd_micros`, en millionièmes de dollar ;
- `pricing_version`, la date de la table de prix.

Un nombre que le fournisseur n’annonce pas reste `NULL`. Un coût reste `NULL` quand un nombre manque ou quand le modèle n’a pas de prix. Un coût inconnu n’est jamais compté comme zéro. Une requête annulée en cours est inscrite avec des nombres inconnus.

Les lignes d’un appel partent avec lui quand son personnage est supprimé.

## Table de prix

Version `2026-12-01`. Dollars US par million de jetons, entrée / sortie :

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
| Gemini | `gemini-3-pro-preview` | 2 / 12 ; au-delà de 200 000 : 4 / 18 |

Seuls ces modèles sont proposés. Le calcul est entier : chaque côté est arrondi au microdollar supérieur. L’entrée en cache compte au prix plein : le coût est un plafond. La sortie compte le raisonnement.

## Diagnostics

`GET /api/diagnostics` garde ses champs et ajoute :

- `providers` : chaque moteur, s’il est configuré, s’il est le défaut, son état et ses modèles ;
- `budgets` : par budget, ses capacités, les appels du jour, le plafond et le reste ;
- `usageToday` : par fournisseur, les requêtes, les jetons connus, les requêtes sans jetons, le coût connu et le nombre de coûts inconnus ;
- `reads` : la présence des lectures MCP, de la recherche web, du navigateur et de Composio.

Ces champs ne contiennent ni clé ni adresse de fournisseur.

## Limites connues

- Les prix d’OpenAI et de Gemini viennent des grilles publiques connues à cette date. Vérifiez-les avant de vous fier aux coûts.
- Les trois API sont vérifiées avec des serveurs SSE factices, pas avec les vrais fournisseurs.
- Gemini avec outils reçoit le schéma dans ses consignes, sans contrainte de format : une réponse hors format échoue.
- Aucun écran n’affiche encore le choix du moteur ni les coûts.
