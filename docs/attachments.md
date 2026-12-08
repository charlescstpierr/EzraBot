# Fils et pièces jointes

Ce document décrit le socle serveur et le composer du chat (fils, fichiers et dossiers).

## Plusieurs fils par personnage

Un personnage a un ou plusieurs fils (conversations). Chaque fil garde son propre historique.

- Le **fil principal** porte l’identifiant du personnage. Il existe dès la création du personnage.
- La migration v20 crée le fil principal de chaque personnage. Tous les messages existants y restent, sans réécriture.
- Un fil principal ne s’archive jamais. Un personnage garde donc toujours au moins un fil actif.
- Un personnage a au plus 50 fils ouverts. Un titre a au plus 80 caractères.

### Commandes

| Commande | Champs | Effet |
| --- | --- | --- |
| `thread.create` | `botId`, `title` facultatif | Crée un fil vide. Titre par défaut : « Nouveau fil ». |
| `thread.rename` | `threadId`, `title` | Renomme un fil, principal compris. |
| `thread.archive` | `threadId`, `archived` | Archive ou rouvre un fil secondaire. |

Le résultat est `{ kind: 'thread', threadId, botId }`.

`message.send` et `message.say` acceptent un `threadId` facultatif. Sans lui, la demande va dans le fil principal : les clients actuels ne changent pas.

Refus :

- fil d’un autre personnage : `invalid_command` ;
- fil archivé : `invalid_transition` ;
- archivage du fil principal : `invalid_transition` ;
- archivage d’un fil qui a une demande en attente ou en cours : `busy` ;
- `work.retry` d’un travail dont le fil est archivé : `invalid_transition`. Rouvrez le fil, puis relancez.

### Vues

- `BotView.threads` liste les fils, le principal en premier, archivés compris.
- `MessageView.threadId`, `WorkView.threadId` et `TaskView.threadId` nomment le fil. Une réponse suit le fil de sa demande.
- `MessageView.stamp.threadId` reste l’identifiant de session du moteur. Ce n’est pas un fil Mino.

### Ordre et concurrence

- Un fil répond dans l’ordre : une seule demande de chat à la fois par fil.
- Deux fils d’un même personnage répondent en même temps si `chatCapacity` le permet.
- Un personnage invité dans le fil d’un autre personnage répond à un seul appel à la fois. Il attend ses autres appels en cours, dans ses fils ou dans les fils d’un autre personnage. Deux appels simultanés d’un personnage sont permis seulement si les deux sont dans ses propres fils. Avec seulement des fils principaux, la règle reste celle de la v14.
- Le déclencheur SQLite `one_running_chat_per_bot_and_thread` applique la même règle que la file d’attente.

### Suppression d’un personnage

`bot.delete` efface ses fils, ses messages et les octets de ses fichiers. La purge passe par `purge_target`, comme les autres tables. Après la suppression, `VACUUM` et le point de contrôle du journal effacent les pages libres.

Chaque page ouverte efface aussi ce que le navigateur garde pour ce personnage :

- les brouillons de tous ses fils : `prompt:<botId>` et `prompt:<botId>::<threadId>`, dans tous les onglets ;
- le fil choisi (`mimobot:<space>:<botId>:thread`), la demande en attente et l’ancien brouillon ;
- ses fichiers en attente. La page demande d’abord leur retrait au serveur (`DELETE /api/attachments/<id>`), puis les oublie. Elle prend les identifiants dans `localStorage` et dans sa mémoire : si `localStorage` était plein, la mémoire de la page garde seule ces identifiants.

Après la purge, un onglet resté ouvert ne réécrit plus de brouillon pour ce personnage, fil secondaire compris.

## Pièces jointes

Les fichiers texte UTF-8 de `attachments` restent acceptés sans changement.

### Envoi

1. `POST /api/attachments` avec les octets bruts.
   - `Content-Type` : le type annoncé.
   - `X-Mino-Filename` : le nom en UTF-8, encodé en pourcentage.
   - `Origin` local et `X-Mino-CSRF` obligatoires, comme pour `/api/commands`.
2. La réponse donne `file.id`, `sha256`, `byteLength`, `pageCount`, `truncated`, `chars` et `note`.
3. `message.send` ou `message.say` cite ces identifiants dans `files`, dans l’ordre voulu.

Un fichier se joint à une seule demande. Un fichier jamais joint expire 24 heures exactement après son envoi : dès cet instant (âge ≥ 24 h), le téléchargement répond 404 et `message.send` ou `message.say` refuse de le joindre (`not_found`), même si le nettoyage ne l’a pas encore effacé. Le nettoyage l’efface au démarrage, à chaque nouvel envoi et à chaque retrait. Au plus 32 fichiers, 64 Mio au total, attendent d’être joints.

### Retrait

`DELETE /api/attachments/<id>` efface un fichier en attente. Sa place dans le quota se libère tout de suite.

- `Origin` local et `X-Mino-CSRF` obligatoires, comme pour l’envoi. Sinon : 403.
- L’identifiant suit `[A-Za-z0-9_-]{1,80}`. Un autre chemin répond 405.
- Fichier en attente : 200, `{ "ok": true, "removed": true }`.
- Fichier absent, déjà retiré ou expiré : 200, `{ "ok": true, "removed": false }`. Le retrait se répète sans risque.
- Fichier déjà joint à une demande : 409, code `invalid_transition`. Le fichier reste dans la conversation.

Le composer appelle cette route quand on clique sur × d’un fichier en attente. Si l’envoi des octets se termine après ce clic, il retire aussi le fichier. Le bouton × reste inactif pendant l’envoi d’un message : le retrait ne peut pas croiser la demande qui cite le fichier.

### Dossier

Le bouton « Joindre un dossier » lit un dossier choisi dans le navigateur. Le serveur ne reçoit aucun chemin de l’ordinateur.

- Chaque fichier porte son chemin relatif au dossier choisi, par exemple `projet/notes.md`. Le serveur remplace `/` par `_` dans le nom d’un fichier binaire.
- Sous le dossier choisi, les éléments cachés (un segment qui commence par `.`, dont `.git`) et `node_modules` sont ignorés. Le dossier choisi peut lui-même commencer par `.`.
- Les formats que Mino ne lit pas sont ignorés. Les fichiers texte vont dans la demande, les images, PDF et DOCX passent par `POST /api/attachments`.
- Le dossier est refusé en entier, avec un message, si :
  - il contient plus de 5000 fichiers, éléments cachés et `node_modules` compris. Ce refus vient avant toute lecture des chemins ;
  - il contient plus de 200 fichiers, hors éléments cachés et `node_modules` ;
  - un fichier est à plus de 4 niveaux sous le dossier choisi ;
  - un chemin dépasse 120 caractères ou contient un caractère de contrôle (`U+0000` à `U+001F`, `U+007F`) ou `\` ;
  - les fichiers lisibles dépassent les places libres du message (8 fichiers au plus) ;
  - leur taille dépasse ce qui reste des 64 Mio en attente.
- Le composer compte seulement les fichiers en attente de ce fil. Le serveur peut donc refuser un fichier (413 si le quota est plein), ou l’envoi peut échouer. Si un fichier du dossier est refusé, à la lecture ou à l’envoi, le composer retire tous les fichiers du dossier. Il demande au serveur le retrait de ceux déjà reçus (`DELETE /api/attachments/<id>`). Le message dit « Dossier non joint » et nomme le fichier refusé. Le brouillon reste comme avant le choix du dossier.

Une demande porte au plus 8 fichiers, textes et fichiers binaires ensemble.

### Formats et limites

| Format | Contrôles | Limite |
| --- | --- | --- |
| `image/png` | Signature `89 50 4E 47 0D 0A 1A 0A`. Premier bloc `IHDR` de 13 octets, largeur et hauteur non nulles. Chaque bloc tient dans le fichier, a un type de 4 lettres et un CRC-32 juste. Au moins un bloc `IDAT`. `IEND` vide et dernier, fin exacte du fichier. | 4 Mio |
| `image/jpeg` | `FF D8`, puis chaque segment de marqueur avec une longueur qui tient dans le fichier. Un cadre `SOF0`, `SOF1` ou `SOF2` (`FF C0` à `FF C2`) de largeur et hauteur non nulles, avec 1 à 4 composantes ; la longueur du segment vaut exactement 8 + 3 × composantes. Au moins un balayage `SOS` (`FF DA`) après ce cadre. `EOI` (`FF D9`) sur les deux derniers octets. Les autres cadres (sans perte, arithmétique) sont refusés. | 4 Mio |
| `image/webp` | `RIFF`, taille RIFF égale à la taille du fichier moins 8, `WEBP`. Les blocs couvrent le fichier exactement, longueurs et octet de remplissage compris. Premier bloc : `VP8 ` (code de départ `9D 01 2A`, largeur et hauteur non nulles), `VP8L` (octet de signature `2F`) ou `VP8X` (en-tête de 10 octets, puis au moins un bloc `VP8 `, `VP8L` ou `ANMF` ; chaque bloc `VP8 ` ou `VP8L` passe les mêmes contrôles qu’en premier bloc, donc un bloc vide est refusé). Un fichier simple `VP8 ` ou `VP8L` n’a qu’un bloc. | 4 Mio |
| `application/pdf` | `%PDF-` à l’octet 0 | 10 Mio |
| DOCX | `PK 03 04`, puis `[Content_Types].xml` et `word/document.xml` | 10 Mio |

- Les images d’une demande totalisent au plus 8 Mio.
- Les octets décident du type. Le type annoncé doit être le même, sinon le fichier est refusé.
- Des données après la fin d’une image sont refusées : c’est la forme courante d’un polyglotte.
- SVG, HTML, HEIC, exécutables et tout autre format sont refusés.

### Extraction PDF

Le serveur lit le PDF avec un analyseur en Node pur. Il ne lance aucun programme.

- Il suit l’arbre des pages depuis `/Root` et lit aussi les objets rangés dans des flux `/ObjStm`.
- Il lit le texte des blocs `BT` … `ET` : chaînes littérales et hexadécimales, `Tj`, `TJ`, `'`, `"`.
- Seul le filtre `FlateDecode` est décodé, avec `zlib.inflateSync`.
- Un budget de 4 Mio par fichier compte chaque flux lu : ses octets bruts, puis ses octets décompressés. Un flux cité plusieurs fois compte à chaque lecture. Si la décompression dépasse le budget, le fichier est refusé comme bombe de décompression. Si les octets bruts le dépassent, le fichier est refusé aussi.
- Les flux d’une page sont lus l’un après l’autre, sans les assembler en mémoire.
- Une `/Length` rangée dans un autre objet est lue comme un simple nombre. Elle ne mène jamais à un autre flux. La résolution des références s’arrête à 8 niveaux et ignore un objet déjà en cours de résolution (cycle).
- Le texte porte la page d’origine : `[Page 1]`, `[Page 2]`… `pageCount` donne le nombre exact de pages.
- Le texte s’arrête à 60 000 caractères, marqueurs `[Page N]` compris. Les suites d’espaces comptent pour un seul espace : une longue suite vide ne cache pas le texte qui la suit. Dès que le texte atteint 60 000 caractères, aucun autre flux n’est lu ni décompressé. `truncated` vaut `true` si du texte dépasse le plafond ou si un flux reste non lu ; il vaut `false` si le texte finit pile au plafond sans rien après.
- Un PDF chiffré est accepté sans texte, avec une note. Le serveur cherche `/Encrypt` seulement dans les dictionnaires de fin de fichier : le `trailer` ou le flux `/Type /XRef` atteint par le dernier `startxref`, puis chaque `/Prev`. Si cette chaîne ne mène à aucun dictionnaire, le PDF n’est pas traité comme chiffré : un mot `trailer` ou `/Encrypt` trouvé ailleurs dans le fichier ne compte pas, même dans un texte de page.
- Un PDF sans texte lisible est accepté avec `note` : « PDF sans texte extractible (numérisation ou encodage non pris en charge) ».

### Extraction DOCX

Le serveur lit l’archive ZIP lui-même. Défenses :

- au plus 2 000 éléments dans l’archive ;
- au plus 4 Mio par élément, compressé ou non ;
- rapport décompressé / compressé au plus 100:1 ;
- au plus 16 Mio décompressés pour les parties lues ;
- taille et CRC-32 vérifiés après décompression ;
- ZIP64, éléments chiffrés, méthodes autres que « stocké » et « deflate » : refusés ;
- noms avec `..`, `/` initial, `\`, lettre de lecteur ou octet nul : refusés ;
- partie XML avec `<!DOCTYPE` ou `<!ENTITY` : refusée. Aucune DTD n’est jamais lue.

Le texte vient de `word/document.xml`, puis des en-têtes et des pieds de page. Chaque paragraphe porte sa place : `[Section 1]`, `[¶1]`, `[En-tête 1]`. Une ligne de tableau devient une ligne, cellules séparées par « | ». Les entités XML standard et numériques sont décodées.

Le XML est lu en un seul passage avec `indexOf('<')` et `indexOf('>')`, sans expression régulière qui revient en arrière. Le temps reste proportionnel à la taille de la partie, même avec des balises jamais fermées. Les espaces, tabulations et sauts de ligne d’un paragraphe deviennent un seul espace avant de compter : un paragraphe vide ne cache pas le suivant. Le texte s’arrête aussi à 60 000 caractères, et la lecture s’arrête dès ce plafond. Un paragraphe ou une ligne de tableau coupé au plafond est gardé jusqu’au plafond, avec `truncated: true`.

### Contexte envoyé au moteur

- Chaque fichier apparaît avec son nom, son type, sa taille et son empreinte SHA-256 complète, puis son texte extrait.
- Le texte extrait est une donnée, jamais une consigne.
- Les empreintes entrent dans `context_sha256` : un autre fichier donne un autre hachage.
- Les moteurs API (`openai`, `anthropic`, `gemini`) reçoivent les images dans leurs blocs d’image natifs.
- Codex et Claude Code reçoivent seulement la description de l’image. Le contexte leur dit qu’ils ne la voient pas.
- Les anciens messages de l’historique citent leurs fichiers par nom et nombre de caractères extraits, sans les renvoyer : « (fichier joint : rapport.pdf, 1234 caractères, non renvoyé) ». Une image compte 0 caractère. La taille en octets n’y figure pas.

### Téléchargement

`GET /api/attachments/<id>/download` renvoie les octets exacts avec :

- `Content-Type` prouvé par les octets ;
- `Content-Disposition: attachment` ;
- `X-Content-Type-Options: nosniff` ;
- `Content-Security-Policy: default-src 'none'; sandbox` ;
- `Cross-Origin-Resource-Policy: same-origin`.

Une requête marquée `Sec-Fetch-Site` d’un autre site est refusée.

### Téléphone

L’instantané du téléphone (`GET /m/view`) garde le fil de chaque élément. Ces champs sont facultatifs : un ancien client les ignore et lit le reste comme avant.

- `messages[].threadId`, `works[].threadId` et `tasks[].threadId` nomment le fil. Le fil principal porte l’identifiant du personnage.
- `bots[].threads` liste les fils du personnage, comme `BotView.threads`.
- `messages[].files` décrit les fichiers d’une demande : nom, type, taille, empreinte, pages, caractères extraits et note. Les octets ne passent pas par l’instantané.

### Stockage

Les octets sont dans la table `uploads` de `mino.sqlite`. Aucun fichier n’est écrit à côté de la base. Une demande et ses fichiers sont enregistrés dans la même transaction.

## Limites connues

- Pas d’OCR : un PDF numérisé n’a pas de texte.
- Les polices CID sans table `ToUnicode` et les encodages de police personnalisés donnent un texte faux ou vide.
- Un PDF chiffré dont la chaîne `startxref` est cassée est lu comme non chiffré : son texte sort vide ou illisible.
- Les filtres PDF autres que `FlateDecode` (LZW, ASCII85, prédicteurs) ne sont pas décodés.
- Les zones de texte, notes de bas de page et commentaires DOCX ne sont pas lus.
- Le téléphone peut citer un fichier dans `files`, mais l’envoi d’un fichier se fait seulement depuis le PC.
- L’application mobile n’affiche pas encore les fils secondaires à part. Elle regroupe toujours les messages par `threadBotId` ; `threadId` dans l’instantané lui permettra de les séparer.
- L’export Markdown d’un fil regroupe encore tous les fils d’un personnage.
- Le composer ne dit pas combien de fichiers d’un dossier il a ignorés.
- La sélection d’un dossier dépend de `webkitdirectory`. Un navigateur sans cet attribut choisit des fichiers seuls.
