# Plan : les points MCP reportés à plus tard

Préparé le 2026-12-08, après la fusion des PR #151, #152 et #155. Les lots C et D sont faits.

Il reprend la section « À faire plus tard » de `mcp-authoring-v2-plan.md` et la décision « cookies, bases de données et mocks : plus tard » de `mcp-authoring-plan.md`. Le lot B du plan v2 (scripts et authentification de dossier, création par lot) n'est pas un report : il reste dans le plan v2.

## Règles communes

- L'agent ne lit et n'écrit aucun secret.
- L'application décide seule de ce qui demande une approbation, à partir des documents.
- Tout nouvel envoi réseau ou toute exécution est un droit `execute` séparé, refusé par défaut, et incompatible avec l'écriture sans `--unsafe-allow-write-and-run`.
- Chaque lot : une PR, ses tests, `wiki/MCP-Server.md`, un essai sur l'application réelle.

## Ordre proposé

| Lot | Contenu | Ampleur | Risque |
|---|---|---|---|
| C | Journal des actions de l'agent, visible dans l'application | moyenne | faible |
| D | Environnement actif, exemples de réponses, schémas de réponse | petite à moyenne | faible |
| E | Corps GraphQL, form-data, fichier ; OAuth2 | moyenne | moyen |
| F | Exécution : base de données, serveur de mocks | grande | élevé |
| G | Cookies | petite | élevé |

C vient en premier : vous l'avez demandé, et il permet de contrôler ce que font les lots suivants.

## Lot C : voir ce que fait l'agent : **fait** (branche `feat/mcp-agent-journal`)

**Existant**
- L'application écrit `mcp-journal.json` (`client/src/utils/agentSupport.ts`) : modifications et opérations sur les workspaces, avec le résultat (appliqué, refusé, échec).
- Le mode fichiers tient `.apilix-journal/mcp-journal.jsonl`.

**À faire**
1. Un écran dans l'application : liste datée, filtres par workspace, outil et résultat, bouton pour vider.
2. Journaliser aussi les lectures et les exécutions. Seul le serveur MCP les connaît : ajouter un message `agent.log` sur le canal local, borné en taille et en débit.
3. Pour une exécution : méthode, hôte, statut, durée, tests réussis ou non. Jamais l'URL complète, les en-têtes ni les corps.
4. Exécutions dans l'historique de l'application (aujourd'hui absentes) : entrées marquées « agent ».

**Sécurité :** le journal vient en partie d'un processus extérieur. L'application revalide chaque champ et l'affiche comme du texte.

## Lot D : éléments sans outil : **fait** (branche `feat/mcp-lot-d`)

1. `set_active_environment` : change ce que les prochains envois de l'utilisateur utiliseront (adresses, jetons). Toujours soumis à approbation.
2. Exemples de réponses : lecture, ajout, suppression. Un exemple peut contenir des données reçues d'un serveur : masquage des en-têtes et clés sensibles à la lecture, comme pour les mocks.
3. Schémas de réponse : lecture, ajout, modification, lien avec une requête. Retirer ou assouplir un schéma lié affaiblit un contrôle : approbation. À vérifier avant : que l'application des changements de l'agent conserve bien la bibliothèque.

## Lot E : types de requêtes

**Fait** : GraphQL, form-data texte, corps fichier (contenu en base64, 1 Mo, jamais un chemin) et OAuth2 `client_credentials` (secret obligatoirement en `{{variable}}`). Les autres grants OAuth2 demandent une connexion de l'utilisateur : à faire dans l'application. Les champs fichier d'un form-data restent refusés.

1. **GraphQL** (`query`, `variables`) : déjà exécuté par le moteur. Le plus simple.
2. **form-data, champs texte** : déjà exécuté.
3. **Fichiers** : le corps « fichier » contient les données en base64 dans la requête ; les champs fichier d'un form-data sont ignorés par le moteur. Proposition : l'agent fournit le contenu (taille bornée), jamais un chemin local. L'envoi de fichiers en form-data demande d'abord un changement du moteur, hors MCP.
4. **OAuth2** : configuration seulement (adresses, identifiant client, portées). Secret client et jetons en `{{variables}}` secrètes saisies par l'utilisateur. L'adresse du jeton reçoit le secret : toujours soumise à approbation, et soumise à `--allow-host` à l'exécution (à vérifier dans `oauth.js`).

## Lot F : exécution

1. **Base de données** (`databases:execute`) : **fait** pour PostgreSQL, MySQL et SQLite, en lecture seule demandée à la base (`packages/server/database-readonly.js`), avec approbation à la première requête sur une connexion. PostgreSQL vérifié sur un serveur réel (écritures, CTE, instructions multiples, COMMIT, délai) ; MySQL non vérifié sur un serveur réel. Texte d'origine :
   - Lecture seule d'abord, avec des limites de lignes et de temps.
   - La lecture seule ne peut pas reposer sur l'analyse du texte de la requête : utiliser un compte ou une transaction en lecture seule, et refuser les moteurs où ce n'est pas possible.
   - Les résultats sont des données non fiables et peuvent contenir des données personnelles : masquage et taille bornée.
   - Connexions utilisables : celles du workspace sélectionné (`--app`) ou du fichier de workspace (mode fichiers), jamais une adresse fournie par l'agent. En mode fichiers, les mots de passe viennent de `--secrets-file`.
2. **Serveur de mocks** (`mocks:execute`) : démarrer et arrêter, sur `127.0.0.1` seulement. Les routes peuvent exécuter des scripts : même règle que pour écriture + exécution. À vérifier avant.

## Lot G : cookies

À faire seulement si le besoin apparaît. Les cookies sont des identifiants de session : l'agent pourrait voir les noms et domaines et en supprimer, jamais lire ni écrire les valeurs.

## À vérifier à part

- Essai sous Windows (canal par « named pipe ») : jamais fait.
- Authentification héritée dans les exécutions de l'agent et de la CLI : **fait** (appliquée par le moteur, `core/src/inherit-auth.js`).
- Durcir l'accès au serveur local de l'application (hors MCP), avant le lot F.

## Décisions (2026-12-08)

1. Ordre C, D, E, F, G.
2. Le journal garde 500 entrées.
3. Lot F : oui pour la base de données. Les connexions sont celles du workspace sélectionné dans l'application, ou du fichier de workspace en mode fichiers.
4. Lot G : seulement si le besoin apparaît.
