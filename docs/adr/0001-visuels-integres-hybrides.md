---
status: accepted
---

# Architecture hybride pour les visuels intégrés dans le chat

EzraBot rend les **Visuels intégrés** au fil des réponses de chat via deux blocs Markdown balisés dans `reply` (`mermaid` et `visual`), servis tous les deux par une route HTTP locale dédiée (`GET /api/messages/:messageId/visuals/:index?theme=light|dark`) dans une iframe `sandbox="allow-scripts"` sans `allow-same-origin`. Cette route impose un contrôle serveur de provenance (refus sur les tours `event`, les reçus `tool_execution_id`, les canaux externes et toute provenance inconnue), applique une CSP stricte (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts`), inline localement `mermaid` (config `securityLevel: 'strict'`, `htmlLabels: false`, `%%{init}%%` neutralisé) ou `Chart.js` (uniquement si utilisé, dépendances épinglées sans CDN) et communique la hauteur au parent par un pont `postMessage` vérifiant `event.origin === 'null'` et `event.source === iframe.contentWindow`.

## Options considérées

- **Iframe `srcdoc` côté client + `mermaid` dans le DOM principal** : écarté car `srcdoc` hérite du `script-src 'self'` de la page principale (qui bloque le JS en ligne et `Chart.js`), tandis que `mermaid` dans la page principale exposerait l’origine portant le jeton CSRF aux XSS SVG et alourdirait de plusieurs Mo le bundle unique `react-app.js`.
- **Catalogue de composants fermé (`@json-render/react` ou `A2UI`)** : sécurité et portage mobile facilités, mais écarté comme solution unique parce qu’il bride les schémas explicatifs libres (boîtes imbriquées, icônes sur mesure, widgets originaux).
- **Champ structuré séparé dans `OUTPUT_SCHEMA`** : écarté au profit de blocs balisés dans `reply`, qui permettent de mêler naturellement texte avant et après un visuel, de diffuser en continu via `ReplyPartial` sur les 6 moteurs IA existants et de conserver la compatibilité de l’historique.
- **Remplacement complet du chat par un framework UI externe (`assistant-ui`)** : écarté car le chat existant gère déjà des flux propres à EzraBot (fils multiples, mentions `@Bot`, file hors-ligne `SendBook`, cartes Missions, Outils et Mémoire).

## Conséquences

- Un seul chemin d’isolation serveur couvre `mermaid` et `visual`, fonctionne à 100 % hors ligne dans Electron sans grossir `react-app.js`, et s’accompagne d’une garde `will-frame-navigate` et `will-redirect` restreinte aux routes `/api/messages/.../visuals/...` et `/api/.../preview` dans Electron. Hors Electron (client web local dans un navigateur classique), l’isolation repose sur la CSP HTTP, `sandbox="allow-scripts"`, le désarmement des liens et le verrouillage non configurable des constructeurs WebRTC en tête de cadre, sans garde `will-frame-navigate` ni blocage réseau au niveau du moteur navigateur.
- Les blocs visuels sont bornés (max 3 par message, 8 000 caractères par bloc, 3 chargés simultanément par vue avec `loading="lazy"`), condensés en `[Visuel intégré : <titre>]` dans `composeHistory`, et dégradés proprement sans faire échouer le tour au-delà des bornes.
- L’export « Télécharger HTML » produit un fichier statique filtré par une liste d’autorisation stricte d’éléments et d’attributs (sans `<script>` ni gestionnaires `on*`) muni d’une CSP `<meta>` `script-src 'none'`, vérifié à l’ouverture en `file://`. Le code source complet reste consultable en texte brut via « Voir le code ».
- L’application mobile affiche d’abord une carte de repli lisible (titre du visuel, sans code brut) avant un ticket dédié au rendu natif par WebView isolée.
