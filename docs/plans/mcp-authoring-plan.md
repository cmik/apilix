# Plan : gérer les workspaces Apilix depuis un agent LLM (lecture + écriture)

Préparé le 2026-12-06, révisé après précision de l'objectif : **l'utilisateur veut créer et gérer ses workspaces Apilix depuis un agent, avec des droits de lecture et d'écriture.** Rien n'est implémenté.

## Conséquence sur la conception

Deux modes de gestion, **mêmes outils, mêmes droits**, deux « backends » :

| Mode | Cible | Quand l'utiliser |
|---|---|---|
| **Application** (`--app`) | Workspaces de l'application ouverte | Travail courant : lecture à jour, secrets chiffrés, affichage immédiat |
| **Hors application** (`--workspace <dossier>`) | Fichiers de workspace au format `WorkspaceData` dans un dossier | Application fermée, CI, serveur, dépôt git ; fichiers importables ensuite dans l'application |

Un workspace « hors application » est un fichier `<nom>.workspace.json` (même structure que `workspaces/<id>.json` de l'application). Le serveur sait déjà le lire (`app-data.js`).

## Constats dans le code

| Constat | Où | Conséquence |
|---|---|---|
| Seul outil d'écriture : `import_collection` (un fichier, une collection) | `packages/mcp/src/write-tools.js` | Insuffisant |
| L'application garde le workspace en mémoire et réécrit **tout** le fichier 300 ms après un changement | `packages/client/src/store.tsx` | Une écriture externe sur ses fichiers est écrasée sans avertissement |
| Écriture Electron non atomique (`writeFileSync`) | `electron/main.js` (`write-json-file`) | Lecteur possible d'un fichier partiel |
| Secrets chiffrés avec `safeStorage` | `storageDriver.ts` | Un processus externe ne peut pas les chiffrer |
| Variables de collection dans `collectionVariables[_id]`, à part | `packages/core/types/index.ts`, `mcp/src/app-data.js` | Les écritures doivent respecter ce format |
| `CREATE_WORKSPACE` bascule sur le nouveau workspace et ferme les onglets | `store.tsx` | À remplacer par une création sans bascule |
| **Livré (PR #150) :** `--app-data` lit `workspaces.json` et les seuls `workspaces/<id>.json`, sans scan, en lecture seule ; `--app-data-workspace`, `--app-data-active-only` ; `--allow-write` refusé | `packages/mcp/src/app-data.js` | Le problème du scan tronqué est résolu pour la lecture. L'écriture reste à faire |
| **Livré :** les secrets chiffrés ne sont jamais envoyés ni renvoyés ; `--secrets-file` fournit les valeurs, avec `--allow-host` | `packages/mcp/src/secrets.js` | Le plan reprend ce mécanisme, sans le réinventer |
| **Livré :** avertissements `unresolvedVariables` / `ignoredVariables` sur les runs | `packages/mcp/src/exec.js` | Rien à faire |
| **Planifié, non livré :** variables de session entre appels (PR 3 de `docs/plans/mcp-app-data-session.md`) | `docs/plans/` | À coordonner : touche aussi `exec.js` et le verrou de session |
| En mode web, données dans `localStorage` | `storageDriver.ts` | Hors périmètre : application de bureau seulement |

## Décision : jamais deux écrivains sur les mêmes données

- Mode application : `apilix mcp --app` envoie des opérations à l'application ouverte, qui les applique au store (chiffrement, snapshots, affichage immédiat). Application fermée : erreur claire, **sans écriture directe dans ses données**.
- Mode fichiers : le serveur écrit seul dans son dossier. Il refuse de pointer sur le dossier de données de l'application (`~/Library/Application Support/Apilix`) tant que l'application peut être ouverte ; son usage sur ce dossier application fermée reste une question ouverte (ci-dessous).

Les opérations sont écrites comme des fonctions pures (document + opération → document) dans `@apilix/core`, réutilisables par le mode fichiers.

## Modèle de droits : droits × fonctionnalité, global ou par workspace

Chaque fonctionnalité reçoit un **ensemble de droits** indépendants (pas une échelle) : `read`, `write`, `delete`, `execute`. L'opérateur les fixe pour la session ; l'agent ne peut jamais les élargir.

| Droit | Signification |
|---|---|
| `read` | être autorisé à lire. **N'est pas un périmètre** : il n'en restreint pas l'étendue (tout ce que contient la fonctionnalité est lisible, hors valeurs secrètes) |
| `write` | créer et modifier |
| `delete` | supprimer (n'implique pas `write`) |
| `execute` | envoyer des requêtes, lancer le runner, exécuter des requêtes de base de données. **Distinct de `read`** : l'un n'implique pas l'autre |

`execute` sans `read` : l'agent voit les noms et identifiants de ce qu'il peut lancer, pas leur contenu (URL, en-têtes, corps, scripts). Il reçoit les résultats expurgés comme aujourd'hui. `read` sans `execute` : lecture seule, rien n'est envoyé. `write` sans `read` est refusé au démarrage (modifier à l'aveugle n'a pas de sens).

| Fonctionnalité | Droits utiles | Garde-fou supplémentaire |
|---|---|---|
| `workspaces` (créer, renommer, dupliquer, supprimer) | read, write, delete | liste des workspaces concernés |
| `requests` (collections, dossiers, requêtes, scripts) | read, write, delete | écriture de scripts : approbation (voir Sécurité) |
| `environments` (environnements, globales, variables de collection) | read, write, delete | valeurs secrètes jamais lues ni écrites |
| `runner` (`run_request`, `run_collection`) | read (résultats), execute | `allowHosts` comme aujourd'hui |
| `databases` (connexions, requêtes SQL/Mongo) | read, execute, write (connexions) | liste de connexions ; identifiants jamais renvoyés |
| `mocks` | read, write, execute (démarrer/arrêter) | |
| `history` (historique, résultats) | read | |
| `docs` (export) | read | déjà expurgé |

### Droits globaux et par workspace

- Un bloc **global** s'applique à tous les workspaces.
- Un bloc **par workspace** (nom ou identifiant) **remplace** le global pour les fonctionnalités qu'il cite ; les autres restent au global. Le plus précis gagne, dans les deux sens (un workspace peut être plus ouvert ou plus fermé que le global).
- `workspaces.create` est un droit **global** (le workspace n'existe pas encore) : on décide s'il peut en créer, pas dans lequel.
- Un workspace créé par l'agent reçoit les droits d'un bloc `created` (par défaut : `read`, `write`, `delete` sur ses requêtes et environnements, sans `execute`).
- Les workspaces de synchronisation d'équipe restent en lecture seule, quoi que dise la politique.

```json
{
  "global": {
    "workspaces": ["read", "create"],
    "requests": ["read"],
    "environments": ["read"],
    "docs": ["read"]
  },
  "workspaces": {
    "Test": {
      "requests": ["read", "write", "delete"],
      "environments": ["read", "write"],
      "runner": { "rights": ["execute", "read"], "allowHosts": ["api.example.com"] }
    },
    "Default": { "runner": ["read"] }
  },
  "created": { "requests": ["read", "write", "delete"], "environments": ["read", "write"] }
}
```

Drapeaux équivalents (pour un essai rapide) :

```bash
apilix mcp --app --allow requests:read --allow-in Test requests:read,write,delete --allow-in Test runner:execute --allow-host api.example.com
```

### Règles

- **Refus par défaut.** Seule exception : `read` sur `requests`, `environments`, `docs` et `runner` (résultats des runs), c'est-à-dire le comportement actuel. `--read-only` force `read` partout et retire tout le reste.
- **Un outil dont le droit manque n'est pas listé** (comme `run_*` aujourd'hui) ; un appel direct renvoie une erreur qui nomme le droit manquant et le workspace.
- **Un outil est listé dès qu'au moins un workspace l'autorise** ; le contrôle réel se fait **à l'appel, pour le workspace visé**.
- **Contrôle côté serveur MCP, jamais sur la foi de l'agent.** En mode application, le canal local revérifie la politique (copie transmise à la connexion, jeton lié à cette politique).
- **Combinaisons dangereuses**, évaluées **par workspace** : `requests:write` avec `execute` sur le runner ou les bases est refusé au démarrage sans `--unsafe-allow-write-and-run` (un script écrit peut ensuite s'exécuter) ; `environments:write` avec `execute` est signalé (URL ou jeton modifiés).
- Politique effective affichée au démarrage (stderr) et, en mode application, dans l'application : liste des droits par workspace et bouton pour tout révoquer.
- La politique est lue **au démarrage uniquement** ; la modifier exige de relancer le serveur (aucun outil ne la change).

## Outils prévus

- Workspaces : `list_workspaces`, `create_workspace`, `rename_workspace`, `duplicate_workspace`, `delete_workspace`. Pas de changement de workspace actif par l'agent (cela perturbe l'écran) : il désigne le workspace dans chaque appel.
- Contenu : `upsert_request`, `upsert_folder`, `move_item`, `delete_item`, `import_collection`, `set_collection_variables`, `upsert_environment`, `set_globals`.
- Existants (lecture, exécution, docs) : acceptent un paramètre `workspace`.

## Phases

### Phase 0 : fondations (petite) : **faite** (branche `feat/mcp-policy-engine`)
- ~~Scan tronqué~~ : résolu par `--app-data` (PR #150).
- Moteur de politique : analyse de `--policy` / `--allow`, contrôle central avant chaque outil, liste des outils filtrée, refus des combinaisons dangereuses, tests.
- Electron : écriture atomique.

### Phase 1 : canal application (grande, cœur du besoin) : **faite pour le workspace ouvert** (branche `feat/mcp-file-backend`)

Écarts : l'application ne chiffre ni ne déchiffre rien pour l'agent ; elle lui remet une copie sans valeurs secrètes (`client/src/utils/mcpBridge.ts`) et les opérations pures restent dans `packages/mcp/src/ops.js`, exécutées côté MCP puis renvoyées (`workspace.apply`, avec révision, fenêtre de validation, snapshot et « Annuler »). Réglage : Paramètres → Agent. Seul le contenu du workspace ouvert est accessible. Création, renommage, duplication et suppression de workspaces passent par l'application (création sans bascule ; suppression refusée pour le workspace ouvert et le dernier, copie préalable dans `workspaces-trash/`). Onglets : un changement qui toucherait une requête modifiée et non enregistrée dans un onglet est refusé (`EDIRTY`) ; les autres onglets sont rafraîchis depuis le changement ; « Annuler » est bloqué de la même façon.
- Electron ouvre un canal **local uniquement** : socket Unix (0600) ou named pipe Windows, avec jeton. Pas de port TCP, pas via le serveur Express.
- Désactivé par défaut, activé dans les réglages, indicateur visible.
- Processus principal → renderer par IPC (`preload.js`) → actions du store.
- Action « créer workspace » sans bascule ; refus si le workspace n'est pas dans la liste blanche.
- Lecture via le canal : outils de lecture sur l'état réel.

### Phase 2 : outils de gestion des workspaces (moyenne)
- `list/create/rename/duplicate/delete_workspace` avec les droits ci-dessus.
- Snapshot automatique avant chaque lot, et « Annuler les changements de l'agent ».

### Phase 3 : outils de contenu (moyenne)
- Outils de requêtes, dossiers, variables, environnements.
- Chaque écriture exige la révision lue (empreinte), échoue si le contenu a changé ; `dryRun` qui renvoie la différence.
- Onglet ouvert avec modifications non enregistrées : refuser l'écriture sur cette requête.

### Phase 1ter : exécution en mode application : **faite** (branche `feat/mcp-file-backend`)

Décision (2026-12-07) : le serveur MCP exécute lui-même, avec sa chaîne existante (garde des hôtes au niveau des sockets, budgets, masquage). L'exécuter dans l'application aurait obligé à réécrire un contrôle d'hôtes côté application (impossible au niveau des sockets sans gêner les envois de l'utilisateur) et à dupliquer budgets et masquage.
- La copie remise à l'agent n'a pas de valeurs secrètes : sans autre, un secret reste indéfini et est signalé (`undecryptableSecrets`).
- Réglage **Paramètres → Agent → « Laisser le serveur MCP utiliser mes secrets pour exécuter »** (désactivé par défaut) : l'application répond alors à `workspace.secrets` avec les valeurs secrètes du workspace ouvert ; le serveur les garde en mémoire (jamais écrites, pas même dans le miroir), seuls les outils `run_*` les chargent, le masqueur les connaît, elles sont redemandées après chaque changement.
- Variables de collection et globales du workspace ouvert appliquées aux exécutions (comme dans l'application).
- La garde des hôtes laisse passer uniquement le socket exact du canal de l'application.
- Garde des hôtes : le canal n'est joignable que pendant l'appel synchrone du client du serveur (pas par chemin pour tout le processus). Même alors, un script qui s'échapperait du bac à sable n'obtient rien d'utile : l'application décide elle-même de ce qui est sensible (comparaison des deux documents, fenêtre qui montre le texte avant/après) et ignore les drapeaux `sensitive` / `approval` envoyés ; seule la case « sans me demander » des Paramètres (désactivée par défaut, remise à zéro quand l'accès agent est coupé) supprime la fenêtre. `--no-approval` est sans effet en `--app`.
- Masquage : valeur exacte et formes JSON/URL/base64 (y compris dans un en-tête Basic), texte de script espacé ou ponctué retenu en entier ; une vraie transformation (inversion, hexadécimal) n'est pas reconnue, d'où le texte des scripts montré dans la fenêtre. Secrets de moins de 4 caractères ou mots courants non utilisés (nom journalisé). Une erreur de l'application sur `workspace.secrets` fait échouer l'exécution avec sa cause.

### Rattrapage du plan : **fait** (branche `feat/mcp-file-backend`)

Bloc `created` appliqué (défaut : ajoute lecture/écriture/suppression sur requêtes et environnements, retire `execute`) ; `approval` par workspace (fichier de politique, et réglage de l'application pour l'ouvert) ; outils `rename_collection`, `list_databases` / `upsert_database` / `delete_database` (aucun identifiant lu ni écrit), `list_mocks` / `upsert_mock_collection` / `upsert_mock_route` / `delete_mock`, `list_history` (`--app`) ; paramètre `workspace` sur les outils de lecture et d'exécution ; journal (fichiers : `.apilix-journal/`, application : `mcp-journal.json`) ; l'application affiche les droits du serveur connecté avec « tout révoquer » ; copie de la liste des workspaces avant chaque opération. Reste hors périmètre : exécuter des requêtes de base de données (`databases:execute`) et démarrer/arrêter le serveur de mocks (`mocks:execute`) restent sans outil, test Windows (named pipe) et essai avec l'application réelle.

### Phase 1bis : backend fichiers (moyenne, indépendant de la phase 1) : **faite** (branche `feat/mcp-file-backend`)

Écarts avec ce qui était prévu : pas d'interface `WorkspaceBackend` séparée (les opérations pures sont dans `packages/mcp/src/ops.js`, le backend fichiers dans `workspace.js` et `workspace-tools.js`) ; elles passeront dans `@apilix/core` au moment du canal application. Sans fenêtre de validation en mode fichiers, les changements sensibles sont **refusés** tant que `--no-approval` n'est pas donné (`dryRun` les montre). Pas de `rename_collection` pour l'instant.
- Interface commune `WorkspaceBackend` (lister, lire, appliquer une opération) avec deux implémentations : application et fichiers.
- Backend fichiers : mêmes outils de workspaces et de contenu, sur des fichiers `WorkspaceData` d'un dossier `--workspace`.
- `create_workspace` crée un nouveau fichier, sans jamais en écraser un ; `delete_workspace` n'agit que sur ces fichiers et exige le droit `delete`.
- Écriture atomique avec copie de sauvegarde, révision par empreinte, conservation des champs inconnus.
- Secrets : l'agent ne peut ni lire ni écrire une valeur secrète ; l'application ne chiffre qu'à sa prochaine écriture.
- Peut être livré **avant** la phase 1 : il rend déjà le besoin utilisable, application fermée.

## Sécurité

- **Écriture + exécution** reste refusée par défaut.
- **Nouveau risque :** un script écrit par l'agent s'exécutera quand *vous* cliquerez sur Send, et une URL modifiée peut envoyer votre jeton ailleurs. Réponse : la fenêtre de validation (activée par défaut, voir plus haut).
- **Secrets :** l'agent peut créer une variable `secret` vide, jamais lire ni remplacer une valeur secrète ; une valeur masquée renvoyée telle quelle ne remplace jamais la vraie.
- Journal des écritures (outil, cible, heure), sans valeurs.

### Fenêtre de validation des changements sensibles (option, activée par défaut)

Mode application uniquement (il faut l'application pour afficher la fenêtre). Quand l'agent modifie un **script, une URL, une authentification ou une variable**, l'application affiche la différence (avant / après) et attend que vous acceptiez ou refusiez. Rien n'est appliqué avant la réponse ; le refus est renvoyé à l'agent comme erreur claire.

- **Paramètre :** `approval` dans la politique, `"on"` par défaut, `"off"` pour désactiver ; drapeau `--no-approval`. Réglable globalement ou par workspace (par exemple `off` sur un workspace de test).
- **Portée de `on` :** scripts (pré-requête et tests), URL, blocs d'authentification, variables (de collection, d'environnement, globales). Création et modification, pas la lecture.
- **Lot :** les changements d'un même appel sont présentés ensemble, avec « Tout accepter » et « Tout refuser ».
- **Application fermée ou fenêtre sans réponse :** refus après un délai (par défaut 120 s, réglable), jamais acceptation automatique.
- **Désactivation :** `off` est choisi par l'opérateur, jamais par l'agent. Un avertissement s'affiche au démarrage et dans l'indicateur de l'application. Les snapshots et le journal restent actifs.
- **Mode fichiers (hors application) :** pas de fenêtre possible. Combinaison refusée au démarrage : `approval: on` sans application est impossible, donc le serveur le signale. Il propose `--dry-run-only` (l'agent obtient seulement la différence, rien n'est écrit) ou `approval: off` explicite.
- **Dépendance :** livrée avec le canal de la phase 1. Tant qu'elle n'existe pas, l'écriture en mode application n'est pas activée.

### Suppression : confirmation demandée par l'agent

**Révision (2026-12-07), après essai sur l'application réelle :** en `--app`, l'application confirme aussi les suppressions dans sa fenêtre d'approbation (réglage séparé « Ask me before an agent deletes something », activé par défaut ; détection par comparaison des documents, `delete_workspace` compris). Le mode fichiers est inchangé. Ce qui suit reste vrai pour `basis`.

Le serveur MCP ne peut pas vérifier ce que l'utilisateur a dit à l'agent. Ce garde-fou est donc **comportemental**, pas une barrière : la barrière reste le droit `delete`.

- Les outils de suppression portent `destructiveHint: true` et leur description impose : « demander une confirmation explicite à l'utilisateur avant d'appeler, sauf s'il vient de demander explicitement cette suppression ».
- Chaque appel de suppression exige un paramètre `basis` : `user_requested` (demande explicite de l'utilisateur) ou `user_confirmed` (confirmation obtenue après proposition). Une valeur absente est refusée. Ce champ est déclaratif et sert à la traçabilité.
- Les `instructions` du serveur MCP rappellent la règle à l'agent.
- Filet de sécurité réel : snapshot automatique avant toute suppression, annulable (mode application), copie de sauvegarde (mode fichiers).
- Les suppressions et leur `basis` sont consignées dans le journal des écritures.

## Tests

- Opérations pures : tests unitaires, aller-retour sans perte sur de vrais formats.
- MCP : droits par drapeau, liste blanche, conflit de révision, secrets préservés.
- Application : écriture pendant une édition, application fermée, jeton invalide, annulation, workspace en lecture seule.
- macOS d'abord ; Windows à vérifier pour le named pipe.

## Livraison

Une PR par phase. Mettre à jour `wiki/MCP-Server.md` à chaque phase.

## Compatibilité avec l'existant

Les drapeaux déjà livrés restent valides et deviennent des **raccourcis de la politique** : `--no-run` = pas de `execute` sur `runner` ; `--allow-host` = `execute` sur `runner` avec ces hôtes ; `--allow-write` = `write` sur `requests` ; `--app-data-workspace` / `--app-data-active-only` = liste des workspaces du bloc global. Le comportement par défaut (lecture seule, pas d'exécution) est inchangé. `--app-data` reste la lecture directe des fichiers ; l'écriture sur ces fichiers reste refusée, et passe par le canal avec l'application.

## Décisions prises

- `read` est un droit, pas un périmètre ; `execute` est indépendant de `read` ; `execute` sans `read` montre les noms, pas le contenu.
- Droits globaux avec remplacement par workspace.
- Mode fichiers sur le dossier de données de l'application : **interdit en écriture** (la lecture reste possible avec `--app-data`) ; l'écriture hors application passe par un dossier dédié.
- Cookies, bases de données et mocks : ajoutés plus tard.
- Fenêtre de validation : option `approval`, **activée par défaut**, désactivable par l'opérateur (globalement ou par workspace).
- Suppression : pas de confirmation dans l'application ; l'agent doit demander une confirmation explicite à l'utilisateur, sauf demande explicite de suppression (voir Sécurité).

## Questions ouvertes

Aucune.

## Remarque hors périmètre

Le serveur Express écoute sur toutes les interfaces (`app.listen(PORT)`, observé sur `*:3001`) et je n'ai pas vu d'authentification générale. À vérifier séparément.
