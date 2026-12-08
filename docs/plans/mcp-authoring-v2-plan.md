# Plan : compléter les outils MCP (déplacement, copie, documentation, héritage, lots)

Suite de `mcp-authoring-plan.md`, à partir des manques constatés pendant l'essai sur l'application réelle (2026-12-07 et 08) : une quarantaine de fenêtres d'approbation à valider, et des requêtes recréées une à une pour les regrouper.

État : préalable et lot A faits et fusionnés (PR #152 et #155), lot B fait (branche `feat/mcp-inheritance-batch`).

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

## Lot B : moins répéter, moins valider : **fait**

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

## À faire plus tard

Voir `mcp-later-plan.md`.

## Décisions (2026-12-08)

1. `update_collection` remplace `rename_collection`.
2. Un lot contient au plus 25 requêtes.
3. Un déplacement n'est soumis à approbation que si l'héritage change.

## Questions ouvertes

Aucune.
