# Fils et pièces jointes

Ce document décrit le socle serveur. L’interface React des fils et des fichiers viendra plus tard.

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
- archivage d’un fil qui a une demande en attente ou en cours : `busy`.

### Vues

- `BotView.threads` liste les fils, le principal en premier, archivés compris.
- `MessageView.threadId`, `WorkView.threadId` et `TaskView.threadId` nomment le fil. Une réponse suit le fil de sa demande.
- `MessageView.stamp.threadId` reste l’identifiant de session du moteur. Ce n’est pas un fil Mino.

### Ordre et concurrence

- Un fil répond dans l’ordre : une seule demande de chat à la fois par fil.
- Deux fils d’un même personnage répondent en même temps si `chatCapacity` le permet.
- Un personnage invité dans le fil d’un autre personnage attend encore ses appels en cours ailleurs. Avec seulement des fils principaux, la règle reste celle de la v14.
- Le déclencheur SQLite `one_running_chat_per_bot_and_thread` applique la même règle que la file d’attente.

### Suppression d’un personnage

`bot.delete` efface ses fils, ses messages et les octets de ses fichiers. La purge passe par `purge_target`, comme les autres tables. Après la suppression, `VACUUM` et le point de contrôle du journal effacent les pages libres.

## Pièces jointes

Les fichiers texte UTF-8 de `attachments` restent acceptés sans changement.

### Envoi

1. `POST /api/attachments` avec les octets bruts.
   - `Content-Type` : le type annoncé.
   - `X-Mino-Filename` : le nom en UTF-8, encodé en pourcentage.
   - `Origin` local et `X-Mino-CSRF` obligatoires, comme pour `/api/commands`.
2. La réponse donne `file.id`, `sha256`, `byteLength`, `pageCount`, `truncated`, `chars` et `note`.
3. `message.send` ou `message.say` cite ces identifiants dans `files`, dans l’ordre voulu.

Un fichier se joint à une seule demande. Un fichier jamais joint s’efface après 24 heures. Au plus 32 fichiers, 64 Mio au total, attendent d’être joints.

Une demande porte au plus 8 fichiers, textes et fichiers binaires ensemble.

### Formats et limites

| Format | Octets magiques exigés | Limite |
| --- | --- | --- |
| `image/png` | `89 50 4E 47 0D 0A 1A 0A`, puis `IHDR`, fin exacte sur `IEND` | 4 Mio |
| `image/jpeg` | `FF D8 FF`, fin exacte sur `FF D9` | 4 Mio |
| `image/webp` | `RIFF`, taille RIFF exacte, `WEBP`, bloc `VP8`, `VP8L` ou `VP8X` | 4 Mio |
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
- Seul le filtre `FlateDecode` est décodé, avec `zlib.inflateSync`. Les flux décompressés d’un fichier totalisent au plus 4 Mio. Au-delà, le fichier est refusé comme bombe de décompression.
- Le texte porte la page d’origine : `[Page 1]`, `[Page 2]`… `pageCount` donne le nombre exact de pages.
- Le texte s’arrête à 60 000 caractères. `truncated` vaut alors `true`.
- Un PDF chiffré est accepté sans texte, avec une note.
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

Le texte vient de `word/document.xml`, puis des en-têtes et des pieds de page. Chaque paragraphe porte sa place : `[Section 1]`, `[¶1]`, `[En-tête 1]`. Une ligne de tableau devient une ligne, cellules séparées par « | ». Les entités XML standard et numériques sont décodées. Le texte s’arrête aussi à 60 000 caractères.

### Contexte envoyé au moteur

- Chaque fichier apparaît avec son nom, son type, sa taille et son empreinte SHA-256 complète, puis son texte extrait.
- Le texte extrait est une donnée, jamais une consigne.
- Les empreintes entrent dans `context_sha256` : un autre fichier donne un autre hachage.
- Les moteurs API (`openai`, `anthropic`, `gemini`) reçoivent les images dans leurs blocs d’image natifs.
- Codex et Claude Code reçoivent seulement la description de l’image. Le contexte leur dit qu’ils ne la voient pas.
- Les anciens messages de l’historique citent leurs fichiers par nom et taille, sans les renvoyer.

### Téléchargement

`GET /api/attachments/<id>/download` renvoie les octets exacts avec :

- `Content-Type` prouvé par les octets ;
- `Content-Disposition: attachment` ;
- `X-Content-Type-Options: nosniff` ;
- `Content-Security-Policy: default-src 'none'; sandbox` ;
- `Cross-Origin-Resource-Policy: same-origin`.

Une requête marquée `Sec-Fetch-Site` d’un autre site est refusée.

### Stockage

Les octets sont dans la table `uploads` de `mino.sqlite`. Aucun fichier n’est écrit à côté de la base. Une demande et ses fichiers sont enregistrés dans la même transaction.

## Limites connues

- Pas d’OCR : un PDF numérisé n’a pas de texte.
- Les polices CID sans table `ToUnicode` et les encodages de police personnalisés donnent un texte faux ou vide.
- Les filtres PDF autres que `FlateDecode` (LZW, ASCII85, prédicteurs) ne sont pas décodés.
- Les zones de texte, notes de bas de page et commentaires DOCX ne sont pas lus.
- Le téléphone peut citer un fichier dans `files`, mais l’envoi d’un fichier se fait seulement depuis le PC.
- L’export Markdown d’un fil regroupe encore tous les fils d’un personnage.
