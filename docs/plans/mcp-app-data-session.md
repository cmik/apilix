# Plan : MCP, données de l'app, variables de session, avertissements

Date : 2026-12-06. Branche : `feat/mcp-app-data-session`.

## Problèmes à résoudre

1. `--workspace` sur le dossier de l'app perd des collections : snapshots et historiques épuisent les limites du scan (34 listées, 21 manquantes ; seul `scanTruncated` le signale).
2. Ce qu'un script écrit (`apx.environment.set`) est perdu à la fin de l'appel : `run_request Login` puis `run_request Me` envoie `{{accessToken}}` tel quel.
3. Une surcharge `variables` masquée par l'environnement, ou un `{{x}}` non résolu, ne produisent aucun avertissement.

## Constats qui contraignent le plan

- **Les secrets d'environnement sont chiffrés sur disque** (`safeStorage` d'Electron). Le serveur MCP, un processus Node ordinaire, ne peut pas les déchiffrer. Aujourd'hui, sur une copie d'un fichier de l'app, il prend le texte chiffré pour la valeur (lecture du code, non vérifié par un envoi). C'est le cas des environnements `iWantTFC` et `Test Environment`.
- Dans l'app, les variables de collection modifiées et les globales sont stockées au niveau du workspace (`collectionVariables[collection._id]`, `globalVariables`), pas dans la collection. Le MCP les ignore aujourd'hui.
- `executePreparedCollectionRun` ne restitue pas les variables finales : le point 2 demande un ajout dans `@apilix/core`.
- Priorité actuelle : collection < globales < `variables` de l'agent < environnement < ligne de données.
- `apx.environment.unset()` ne retire pas la clé de l'environnement mis à jour par le moteur (fusion simple). La session ne gérera donc que les ajouts et les modifications.

## Découpage : 3 PR, dans cet ordre

### PR 1 : avertissements (point 3)

Petite, sans changement de `core`, utile aux deux suivantes.

- `exec.js` : après le run, relever les `{{nom}}` restés dans `resolvedUrl` (y compris encodés `%7B%7B`), `requestHeaders` et `requestBody`, avant masquage. Exclure les jetons `{{$...}}`.
- `run_request` / `run_collection` renvoient :
  - `unresolvedVariables: ["accessToken"]`, par résultat et agrégé ;
  - `ignoredVariables: [{ name, shadowedBy: "environment" | "data" }]`.
- Noms seulement, jamais de valeurs ; passés par `redactor.text`, listes bornées.
- Limite à documenter : un `{{x}}` encodé en base64 (auth Basic) n'est pas détecté, et un `{{ }}` voulu dans un corps sera signalé.
- La requête est toujours envoyée (même comportement que l'app et la CLI) ; on avertit seulement.
- Tests (`tests/exec.test.js`) : URL, en-tête, corps ; jeton dynamique ignoré ; surcharge masquée ; aucune valeur dans la sortie.

### PR 2 : mode `--app-data` (point 1)

**Options**
- `--app-data` : dossier par défaut de l'OS, calculé depuis `os.homedir()` (le serveur ne lit aucune variable d'environnement).
- `--app-data-dir <dir>` : autre emplacement.
- Par défaut, **tous les workspaces** sont exposés.
- `--app-data-workspace <nom|id>` (répétable) : seulement ceux-là. Nom inconnu ou porté par plusieurs workspaces : exit 2.
- `--app-data-active-only` : seulement le workspace actif, lu au démarrage (changer de workspace dans l'app demande un redémarrage). Incompatible avec `--app-data-workspace`.
- Ces deux options exigent `--app-data` ou `--app-data-dir`.
- Refusées avec `--workspace` et avec `--allow-write` (l'app réécrit ces fichiers).

**Lecture**
- Nouveau module `src/app-data.js`, avec la même interface que `createWorkspaces` (`index`, `loadCollection`, `loadEnvironment`, `labels`).
- Lire `workspaces.json`, puis les seuls `workspaces/<id>.json` des workspaces retenus. Aucun parcours de dossier : ni snapshots, ni historiques, ni `sync-config.json`, ni `ai-config.json`.
- Réutiliser la lecture sûre de `workspace.js` (realpath, `O_NOFOLLOW`, taille maximale) ; valider les ids du manifeste avant de former un chemin.
- Ids inchangés (`<wsId>.json#<n>`) ; `list_collections` ajoute `workspaceName`.
- Fichier en cours d'écriture par l'app (JSON invalide) : un nouvel essai, puis erreur explicite.

**Parité avec l'app**
- Appliquer `collectionVariables[collection._id]` et `globalVariables` à l'exécution.
- Les enregistrer dans le rédacteur (secrets et noms sensibles), et les inclure dans la vérification d'hôte.

**Secrets chiffrés** (vaut aussi en mode `--workspace`)
- Détecter la forme chiffrée (même motif que `looksLikeEncryptedBlob`, recopié dans `src/secrets.js` : le client reste inchangé).
- Traiter la variable comme absente : jamais envoyée, jamais renvoyée. Elle apparaît dans `unresolvedVariables`, avec `undecryptableSecrets: [noms]`.

**Tests** : dossier factice avec manifeste, snapshots et historique ; seuls les workspaces demandés sont lus ; id de manifeste malveillant (`../`) ; lien symbolique ; blob chiffré jamais envoyé ; options incompatibles (exit 2).

#### `--secrets-file <chemin>`

Fournit au serveur les valeurs qu'il ne peut pas déchiffrer. Vaut avec `--app-data` et `--workspace`.

```json
{
  "version": 1,
  "environments": [
    { "workspace": "Nom ou id (facultatif)", "environment": "iWantTFC", "values": { "password": "..." } }
  ],
  "globals": [
    { "workspace": "Nom ou id", "values": { "apiKey": "..." } }
  ]
}
```

**Fonctionnement**
1. Lu une fois au démarrage ; une modification demande un redémarrage.
2. Quand un environnement est chargé, chaque entrée remplace en mémoire la variable de même nom **déjà déclarée comme secrète**. Une entrée ne crée pas de variable et ne remplace pas une variable ordinaire.
3. La valeur compte comme celle de l'environnement (mêmes priorités) et sert de référence à la vérification d'hôte.
4. Elle est enregistrée comme secret strict : masquée partout, même avec `--include-credentials`.
5. Au démarrage, les entrées sans correspondance sont signalées sur stderr (noms seulement). Un secret chiffré sans entrée reste non résolu et apparaît dans `undecryptableSecrets`.

**Garde-fous**
- Exige `--allow-host` ; refusé avec `--allow-any-host` et avec `--allow-write`.
- Fichier refusé s'il est dans un dossier exposé ou dans les données de l'app, s'il est un lien symbolique, ou lisible par le groupe ou les autres (`chmod 600`, hors Windows).
- Valeur de moins de 4 caractères refusée (le rédacteur ne pourrait pas la masquer).
- Aucun outil ni ressource MCP ne lit ce fichier ; son chemin n'est jamais renvoyé.

**Ce que cela ne garantit pas**
- La protection ne vaut qu'à travers le MCP. Un agent qui a aussi un shell ou un accès aux fichiers sous le même compte (Claude Code, par exemple) peut lire le fichier ; `chmod 600` n'y change rien.
- Un script de collection reçoit la valeur en clair ; s'il la transforme puis la journalise, le masquage ne la reconnaît plus.
- La valeur peut partir vers tout hôte de `--allow-host`.
- Le fichier est en clair sur le disque.

**Tests** : injection dans une variable secrète seulement ; valeur absente de toutes les sorties, y compris en écho ; chaque refus (exit 2) ; entrée sans correspondance.

### PR 3 : variables de session (point 2)

**Core**
- Option `onVariables({ iteration, environment, collectionVariables, globals })` dans `executePreparedCollectionRun`, appelée après chaque requête (reprises comprises).
- Un rappel, pas un événement : les flux de `/api/run` et de la CLI ne changent pas.

**MCP**
- Stockage en mémoire, par couple (collection, environnement). Rien n'est écrit sur disque.
- On garde uniquement les clés dont la valeur diffère de celle passée au départ. Les `variables` de l'agent et les lignes de données ne sont jamais capturées.
- Lecture et écriture sous le verrou de session ; un run abandonné n'écrit rien.
- Capture après chaque requête : un timeout conserve ce qui a déjà réussi.
- `run_*` : argument `useSessionVariables` (défaut `true`), sortie `sessionVariablesSet: [noms]`.
- Nouvel outil `reset_session_variables` ; option serveur `--no-session-variables`.
- Priorité : les valeurs de session remplacent celles du fichier (environnement ou collection). Les `variables` de l'agent restent sous l'environnement ; la ligne de données reste au-dessus de tout.

**Sécurité** (les valeurs viennent de réponses de serveurs, donc non fiables)
- `findHostOverride` : les valeurs de session ne font **jamais** partie de la référence ; elles sont contrôlées comme les valeurs de l'agent. Le contrôle passe sous le verrou.
- `--allow-host` reste la vraie barrière (appliquée sur les sockets).
- Rédacteur : enregistrer les valeurs capturées avant de mettre en forme la réponse. Nom sensible : secret strict. Autre nom : masquer si au moins 20 caractères, sans espace et hors URL.
- Bornes : 200 clés, 10 000 caractères par valeur, 50 couples.
- Mettre à jour le modèle de menace : un jeton obtenu dans un appel reste utilisable par les suivants.

**Tests** : login puis requête authentifiée ; isolation entre collections et environnements ; remise à zéro ; option désactivée ; session qui déplacerait un hôte (refus) ; jeton jamais visible, même renvoyé en écho sous un autre nom ; run annulé ou abandonné.

## Commun aux 3 PR

- Mettre à jour `wiki/MCP-Server.md`, l'aide (`args.js`), les descriptions des outils et `INSTRUCTIONS`.
- `npm run test:mcp`, `npm run test:cli`, et `npm run test:core` pour la PR 3.
- Vérifier que le binaire `pkg` inclut les nouveaux fichiers.

## Décisions

| # | Sujet | État |
|---|---|---|
| 1 | Workspaces exposés avec `--app-data` | Décidé : tous, sauf `--app-data-workspace` ou `--app-data-active-only` |
| 2 | Secrets chiffrés | Décidé : `--secrets-file` (fonctionnement ci-dessus, à valider) |
| 3 | Variables de session actives par défaut | Ouvert ; recommandé : oui, quand l'exécution est activée |
| 4 | Seuil de masquage des valeurs de session au nom anodin | Ouvert ; recommandé : 20 caractères |

## Hors périmètre

Écriture dans les données de l'app, déchiffrement par le trousseau du système, cookies de session entre appels, points 4 à 7 de l'analyse.
