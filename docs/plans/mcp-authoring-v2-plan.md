# Plan : compléter les outils MCP (déplacement, copie, documentation, héritage, lots)

Suite de `mcp-authoring-plan.md`, à partir des manques constatés pendant l'essai sur l'application réelle (2026-12-07 et 08) : une quarantaine de fenêtres d'approbation à valider, et des requêtes recréées une à une pour les regrouper.

État : préalable fait (PR #152), lot A fait (branche `feat/mcp-authoring-tools`), lot B à faire.

## Préalable (à corriger dans la PR #152)

`sensitiveChanges` (`client/src/utils/mcpBridge.ts`) compare l'authentification des requêtes et des collections, **pas celle des dossiers**. Aucun outil ne l'écrit aujourd'hui, mais l'application est censée décider seule de ce qui est sensible, sans faire confiance à l'appelant. Ajouter la comparaison et son test.

## Constats dans le code

- L'application sait déplacer entre collections (`CollectionTree.tsx`, deux `UPDATE_COLLECTION`) et modifier la description d'une collection (`ItemSettingsModal.tsx`). Ce sont des manques du serveur MCP seulement.
- `sensitiveChanges` retrouve un élément par identifiant **dans le même parent** : un élément déplacé est vu comme nouveau.
- Toute modification passe par `mutate()` : un document, un `workspace.apply`, donc une seule fenêtre. Un outil par lot n'a pas besoin d'un autre mécanisme côté application.
- L'exécution applique les scripts de collection et de dossier, mais **ne résout pas l'authentification héritée** (comme la CLI, voir `wiki/MCP-Server.md`).

## Lot A : organiser et documenter : **fait**

### 1. Déplacer entre collections
- `move_item` reçoit `toCollection` (même workspace seulement). Les identifiants sont conservés.
- **Sécurité :** changer de collection change ce dont la requête hérite (authentification, scripts, variables). Une requête de l'agent déplacée sous une collection authentifiée enverrait ces identifiants à son URL.
  - L'application demande une approbation quand le contexte hérité diffère entre l'origine et la destination, et montre ce qui change.
  - Sans différence, pas de fenêtre. Cela suppose de retrouver les éléments par identifiant dans tout le workspace.
  - En mode fichiers, la même condition rend le changement sensible.
- Onglets : un onglet garde `collectionId`. Vérifier ce que fait l'application lors de son propre déplacement et appliquer la même règle ; un onglet modifié non enregistré bloque (`EDIRTY`).

### 2. Copier une requête ou un dossier
- `copy_item` (même collection ou autre), nouveaux identifiants, nom suffixé en cas de doublon.
- Même règle d'héritage que le déplacement ; la copie est un contenu nouveau, donc approuvée comme tel.

### 3. Nom et description d'une collection
- `update_collection` (`newName`, `description`) remplace `rename_collection`, qui n'est pas encore publié.
- La description n'est pas sensible.

## Lot B : moins répéter, moins valider

### 4. Scripts et authentification de collection et de dossier
- `update_collection` et `upsert_folder` acceptent `scripts` et `auth` (mêmes formes que `upsert_request`, valeurs en `{{variables}}`).
- Toujours sensibles. La fenêtre indique combien de requêtes en héritent.
- La description de l'outil précise que l'authentification héritée n'est pas appliquée aux exécutions de l'agent.

### 5. Création et modification par lot
- `upsert_requests` : jusqu'à 25 requêtes d'une même collection.
- Atomique : une erreur sur une entrée n'écrit rien.
- Une seule fenêtre, groupée par requête, chaque script restant lisible. La limite évite qu'une liste trop longue soit acceptée sans être lue.

## Tests

- Opérations pures : déplacement et copie sans perte (exemples enregistrés, champs inconnus), lot atomique.
- Application : contexte hérité différent ou identique, authentification de dossier, onglets.
- MCP : droits (`requests:write`), refus entre workspaces, revision unique pour un lot.

## Livraison

Préalable dans la PR #152, puis une PR par lot après sa fusion. Mettre à jour `wiki/MCP-Server.md` à chaque lot.

## À faire plus tard (après les lots A et B)

### Types de requêtes
- Corps `form-data`, fichier et GraphQL (aujourd'hui : texte brut ou `urlencoded`). Un fichier désigne un chemin local : à encadrer, l'agent ne doit pas pouvoir faire envoyer un fichier de son choix.
- Authentification OAuth2 (aujourd'hui : bearer, basic, clé d'API).

### Éléments sans outil
- Exemples de réponses enregistrés.
- Bibliothèque de schémas de réponse.
- Choix de l'environnement actif.

### Exécution
- Requêtes de base de données (`databases:execute`).
- Démarrage et arrêt du serveur de mocks (`mocks:execute`).
- Exécutions de l'agent dans l'historique de l'application (aujourd'hui absentes, voir `get_last_results`).

### Journal des actions de l'agent, visible dans l'application
- Existant : l'application écrit `mcp-journal.json` (500 entrées : date, outil, workspace, `basis`, noms des changements, appliqué / refusé / échec, sans valeurs). Le mode fichiers tient `.apilix-journal/mcp-journal.jsonl`.
- Manque : un écran dans l'application (liste, filtres par workspace et résultat), et la journalisation des lectures et des exécutions (`run_request`, `run_collection`), que seul le serveur MCP connaît aujourd'hui.
- Jamais de valeurs, d'en-têtes ni de corps dans le journal.

## Décisions (2026-12-08)

1. `update_collection` remplace `rename_collection`.
2. Un lot contient au plus 25 requêtes.
3. Un déplacement n'est soumis à approbation que si l'héritage change.

## Questions ouvertes

Aucune.
