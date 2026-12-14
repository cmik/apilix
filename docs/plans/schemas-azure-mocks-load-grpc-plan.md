# Plan : schémas élargis, Azure OpenAI, mocks OpenAPI, test de charge, gRPC

Préparé le 2026-12-14, après la beta.34. Il reprend les points non faits relevés dans le wiki (`Response-Schemas.md`, `AI-Features.md`) et trois fonctions que Postman ou ApiArk ont et qu'Apilix n'a pas encore.

## Règles communes

- Chaque lot : une PR, ses tests, la mise à jour du wiki, un essai sur l'application réelle, fusion après accord.
- Un nouveau module de `@apilix/core` demande : une entrée `exports` dans `packages/core/package.json`, des ré-exports dans `src/index.js` et `src/index.d.ts`, et l'enregistrement dans `packages/client/vite.config.ts` et `vitest.config.ts`.
- Les scripts, spécifications, collections, `.proto`, XML et réponses sont des entrées non fiables : pas de regex à retour arrière sur du texte non fiable, boucles bornées, tailles plafonnées.

## Ordre

| # | Lot | Ampleur | Risque |
|---|---|---|---|
| 1 | Schémas : requêtes enfants (`apx.executeRequest`) | petite | faible |
| 2 | Azure OpenAI | petite à moyenne | faible |
| 3 | Mocks depuis OpenAPI + simulation de pannes | moyenne | faible |
| 4 | Schémas : bases de données, puis XML | moyenne | moyen |
| 5 | Test de charge | grande | moyen |
| 6 | gRPC | très grande | élevé |

Les petits lots d'abord, car ils ne dépendent de rien. gRPC en dernier : il touche le moteur, le client, la CLI et plus tard le MCP.

## Décisions (2026-12-14)

1. **XML** : converti en objet puis validé par le même moteur Ajv. Pas de XSD natif.
2. **Test de charge** : limites par défaut (50 utilisateurs, 60 s) et confirmation pour les hôtes qui ne sont ni locaux ni privés : acceptées.
3. **Azure OpenAI** : voie classique (`/openai/deployments/<déploiement>/…`, en-tête `api-key`). Entra hors périmètre.
4. **gRPC** : unaire et flux serveur d'abord ; flux client et bidirectionnel plus tard.
5. **Schémas et bases de données** : le lien se fait dans le même panneau « Response schemas » que pour HTTP.

---

## Lot 1 : validation des schémas pour `apx.executeRequest()`

**Constat.** `buildSchemaTest` n'est appelé que par `collection-runner.js`, après `executeRequest`. Les requêtes enfants lancées par un script passent par `executeRequestFn` (`script-runtime.js`) et n'ont ni vérification ni lien de schéma.

**Approche**
1. Sortir `buildSchemaTest`, `resolveSchemaLink` et `effectiveSchemaMode` du runner vers un module `@apilix/core/schema-link`.
2. Passer à l'enfant le contexte du run : `schemas`, `linksByRequestId`, `schemaMode`, `schemaCtx` (le contexte porte déjà `schemaRegistry`).
3. Ajouter le test synthétique `Schema: <statut>` au `testResults` de l'enfant.
4. Dans le runner, compter ces tests dans le run et les afficher avec le nom de la requête enfant.
5. Hors runner (envoi unique) : vérifier si `schemaMode` est transmis par `POST /api/execute` (il transmet `schemas`), sinon l'ajouter.

**Vigilance**
- Réutiliser le cache `timedOut` du run : un schéma lent ne bloque pas chaque enfant.
- Les violations ne contiennent jamais de valeurs de réponse (test dédié).

**Tests** : enfant avec lien strict et corps invalide (échec) ; mode `warn` (rétrogradé) ; mode `off` ; schéma hors délai ignoré pour la suite du run ; comportement du parent inchangé.

**Doc** : retirer « Child requests » de *Limits and Known Gaps*.

---

## Lot 2 : Azure OpenAI

**Constat.** `provider.js` choisit entre `anthropic` et `openai-compat`. Ce dernier construit `…/v1/chat/completions` avec `Authorization: Bearer`. Azure diffère par l'URL (`https://<ressource>.openai.azure.com/openai/deployments/<déploiement>/chat/completions?api-version=…`), l'en-tête (`api-key`) et le « modèle » (nom du déploiement).

**À vérifier avant de coder** (documentation Azure actuelle) : si l'API `/openai/v1/` accepte `Bearer`, `openai-compat` avec un en-tête configurable pourrait suffire. Dans le doute, on implémente la voie classique.

**Approche**
1. Nouveau type `azure-openai` dans `IMPLS` (`providers/azure-openai.js`). Extraire dans un module partagé le corps de requête, l'extraction et la gestion des jetons (`TOKEN_PARAM`) de `openai-compat`, sans copier.
2. Configuration : `endpoint`, `deployment`, `apiVersion` (valeur par défaut modifiable), clé.
3. Sortie structurée : le support de `response_format` dépend de la version d'API et du modèle. Repli sur « JSON demandé dans le prompt » ; la validation Ajv et le nouvel essai de `provider.js` restent le filet.
4. Client : type de fournisseur dans les réglages IA et dans `aiTypes.ts`. Clé chiffrée comme les autres.
5. Serveur : `ai-routes.js` valide la configuration (`https` obligatoire, pas d'identifiants dans l'URL).

**Sécurité** : le nom du déploiement est inséré dans le chemin : le valider (`[A-Za-z0-9._-]+`) et l'encoder. La clé ne doit jamais apparaître dans une erreur (`scrubKey` s'applique ; ajouter un test avec `api-version` dans l'URL).

**Tests** : faux serveur vérifiant chemin, requête et en-tête `api-key` ; erreur 401 ; déploiement invalide ; clé absente des messages ; repli de la sortie structurée.

**Doc** : retirer « Not supported yet » de `AI-Features.md`, ajouter un exemple de configuration.

---

## Lot 3 : mocks depuis OpenAPI + simulation de pannes

**Constat.** Le serveur de mocks a déjà : délai (`delay`), règles conditionnelles, scripts de réponse, import depuis une collection ou un HAR, routes WebSocket. Il manque l'import OpenAPI et l'injection de pannes.

### 3a. Import depuis OpenAPI
- Module pur `@apilix/core/openapi-mock` : spécification OpenAPI 3.x en entrée (résolution de `$ref` par `openapi-refs.js`), routes en sortie.
- Une route par opération et par code de réponse. Corps pris dans l'ordre : `example`, `examples`, valeur générée depuis le schéma (types, `enum`, `format`, bornes). Génération déterministe (graine fixe) pour des tests stables.
- Route par défaut : le premier code 2xx ; les autres codes en routes désactivées.
- Chemins `{id}` convertis dans la syntaxe des routes du mock.
- Bornes : taille de la spécification, profondeur de schéma, nombre de routes ; `$ref` externes refusés ; cycles de `$ref` coupés.
- Interface : onglet « From OpenAPI » dans `MockServerPanel`, à côté de « From collection » et « From HAR ».

### 3b. Simulation de pannes
Champ `chaos` par route et réglage global :
- latence fixe, ou plage min/max avec gigue ;
- taux d'erreur `{ rate, status }` ;
- coupure de connexion (réponse tronquée, socket fermé) ;
- réponse lente (corps envoyé par morceaux).

Graine optionnelle pour la reproductibilité ; le journal de trafic marque une réponse « panne injectée ».

**Tests** : génération de valeurs (chaque type, `enum`, `oneOf`, cycles) ; import d'une spécification type Petstore ; taux d'erreur à graine fixe ; essai réel du Runner contre le mock.

**Doc** : `Mock-Server.md` (« Import from OpenAPI », « Fault injection »).

---

## Lot 4 : validation des schémas, bases de données et XML

À faire après le lot 1. Aujourd'hui `buildSchemaTest` ignore ce qui n'est pas HTTP (`result.protocol !== 'http'`) et exige du JSON.

### 4a. Résultats de base de données
- Les résultats SQL, Mongo, Redis et DynamoDB sont déjà des objets (`protocol: 'sql' | …`) : valider l'objet sans `JSON.parse`.
- Forme validée : SQL = tableau des lignes ; Mongo = tableau de documents ; Redis et DynamoDB = la valeur renvoyée.
- Le lien reste dans le panneau « Response schemas ». Le champ `match` vaut `default` ou `ok` à la place d'un code de statut.
- Normaliser les valeurs spéciales (`ObjectId`, `Date`, `Buffer`, `BigInt`) en JSON avant validation (`mongo-json.js`).

### 4b. XML
- Conversion XML vers objet, puis validation par Ajv. Règles à documenter : attributs préfixés (`@id`), éléments répétés en tableau, texte mixte, espaces de noms.
- Sécurité : entités externes et DTD désactivées (XXE), plafonds de taille, de profondeur et de nombre d'éléments (entités imbriquées), analyseur sans résolution d'entités.
- L'inférence de schéma (`schema-inference.js`) accepte un exemple XML.
- Choix du format par `Content-Type` (`application/xml`, `text/xml`, `+xml`), sinon par le contenu.

**Tests** : XML valide et invalide ; DTD refusée ; entité externe non résolue ; document trop profond ; résultat SQL valide et invalide ; `ObjectId` normalisé.

**Doc** : réécrire *Limits and Known Gaps*.

---

## Lot 5 : test de charge

**Constat.** Le Runner est séquentiel. `budgets.js` fournit déjà `--budget-max-ms` et `--budget-p95-ms` (code de sortie 3).

**Conception**
- Module pur `@apilix/core/load-runner` : N utilisateurs virtuels, chacun exécute une requête ou un dossier. Profils : **constant**, **montée** (de A à B sur D secondes), **paliers**.
- Mesures : débit, latence p50/p90/p95/p99/max, taux d'erreurs par statut, octets reçus. Histogramme borné en mémoire.
- Seuils : réutiliser `budgets.js` (p95, taux d'erreurs) pour le code de sortie 3.
- Variables isolées par utilisateur virtuel (copie de l'environnement), lignes CSV réparties entre eux.
- Scripts et tests exécutés normalement, désactivables (`--no-scripts`) pour mesurer le serveur plutôt que le bac à sable.

**Garde-fous** (décision 2)
- Limites par défaut : 50 utilisateurs, 60 s. Au-delà, confirmation explicite.
- Hôte ni local ni privé : confirmation dans l'application, drapeau `--i-own-this-target` dans la CLI.
- Arrêt immédiat (bouton, signal) et coupe-circuit sur un taux d'erreurs.
- Limites de connexions et de débit.
- Pas d'exposition au MCP au début (droit `execute` séparé, refusé par défaut).

**Surfaces** : CLI `apilix load ./collection.json --users 20 --duration 30s --ramp 10s` avec rapports JSON et HTML (`run-report-html.js`) ; vue dans le Runner avec courbes de latence et d'erreurs en direct (SVG en ligne, aucune bibliothèque).

**Mise en garde à écrire dans la doc** : la mesure est limitée par le client lui-même (Node, mono-thread). Les chiffres sont indicatifs, visés pour des charges légères à moyennes ; k6 ou wrk restent plus précis à forte charge.

**Tests** : planificateur de profils (horloge simulée), percentiles, isolation des variables, coupe-circuit, limites, essai contre un serveur local de test.

**Doc** : nouvelle page `Load-Testing.md`, mise à jour de `Collection-Runner.md`.

---

## Lot 6 : gRPC

À livrer en trois PR.

### 6a. Moteur
- Dépendances : `@grpc/grpc-js` et `@grpc/proto-loader` (JavaScript pur). **À vérifier d'abord** : compatibilité avec `pkg` (binaire CLI) et Electron.
- Nouveau `requestType: 'grpc'` dans `request-engine.js`, à côté de `mongodb` et `graphql`. Champs : cible `host:port`, TLS (aucun, TLS, mTLS via `tls-utils.js`), définition du service (`.proto` importé ou **reflection**), service, méthode, message JSON, métadonnées.
- Décision 4 : **unaire et flux serveur** d'abord. Flux client et bidirectionnel plus tard (interface d'envoi interactif).
- Résultat ramené à la forme existante (`status`, `body` JSON, `headers`, `protocol: 'grpc'`, durée, plus code et message d'état gRPC) : assertions, scripts, schémas et Runner fonctionnent sans changement.
- Variables `{{…}}` résolues dans le message, les métadonnées et la cible.
- La garde des hôtes du serveur local couvre gRPC comme HTTP.

### 6b. Application
- Onglet de requête gRPC : cible, import `.proto` ou bouton « Reflection », liste des services et méthodes, éditeur de message avec exemple généré depuis le schéma Protobuf, métadonnées.
- Visualiseur : messages d'un flux au fil de l'eau, code d'état gRPC.
- Les `.proto` sont stockés dans le workspace (aucun chemin local relu à l'exécution). Gérer les imports (`google/protobuf/…`) et les chemins relatifs.

### 6c. Intégration
- CLI et Runner : exécution des requêtes gRPC (presque gratuit si la forme du résultat est la même).
- Génération de code (`grpcurl`), documentation d'API, import cURL.
- MCP : hors périmètre pour l'instant.

**Risques** : taille et compatibilité du binaire CLI ; acheminement d'un flux vers l'interface (aujourd'hui HTTP/SSE) ; un `.proto` est une entrée non fiable (taille, profondeur d'imports, aucune lecture hors du dossier fourni).

**Tests** : serveur gRPC de test lancé par le test lui-même (`@grpc/grpc-js` et un petit `.proto`, aucun service externe) : unaire, flux serveur, erreur gRPC, métadonnées, délai, TLS.

---

## Hors périmètre

Authentification Entra pour Azure ; XSD natif ; flux client et bidirectionnel gRPC ; gRPC et test de charge via MCP ; visualiseur de réponse ; coffre de secrets externe (idées relevées, non planifiées).
