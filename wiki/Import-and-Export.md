# Import and Export

Apilix can exchange data with other tools through a variety of formats — both on the import side (bringing in requests from Postman, Insomnia, OpenAPI specs, HAR recordings, cURL commands, and HURL files) and on the export side (saving collections to Postman JSON, HAR, or HURL).

---

## Table of Contents

- [Import and Export](#import-and-export)
  - [Table of Contents](#table-of-contents)
  - [Opening the Import Dialog](#opening-the-import-dialog)
  - [Opening the Export Dialog](#opening-the-export-dialog)
  - [Import — Upload File](#import--upload-file)
  - [Import — JSON (Paste)](#import--json-paste)
  - [Import — Insomnia](#import--insomnia)
  - [Import — cURL](#import--curl)
    - [Steps](#steps)
  - [Import — HURL](#import--hurl)
    - [Steps](#steps-1)
  - [Import — OpenAPI / Swagger](#import--openapi--swagger)
    - [Paste spec text](#paste-spec-text)
    - [Import from URL](#import-from-url)
      - [Selective request import](#selective-request-import)
      - [Host rewrite before import](#host-rewrite-before-import)
    - [Upload a spec file](#upload-a-spec-file)
    - [How endpoints are mapped](#how-endpoints-are-mapped)
  - [Import — From docs (text, Markdown, HTML)](#import--from-docs-text-markdown-html)
  - [Import — HAR](#import--har)
    - [Steps](#steps-2)
  - [Export Formats](#export-formats)
    - [Postman JSON](#postman-json)
    - [HAR](#har)
    - [HURL](#hurl)
    - [API documentation](#api-documentation)
  - [Exporting — Web Mode](#exporting--web-mode)
  - [Exporting — Desktop (Electron)](#exporting--desktop-electron)
  - [Selecting Collections and Environments](#selecting-collections-and-environments)
  - [Format Reference](#format-reference)
  - [Common Workflows](#common-workflows)
    - [Import from Insomnia](#import-from-insomnia)
    - [Import from Postman](#import-from-postman)
    - [Seed a collection from an OpenAPI spec](#seed-a-collection-from-an-openapi-spec)
    - [Record browser traffic and export as HAR](#record-browser-traffic-and-export-as-har)
    - [Convert a cURL snippet from the browser](#convert-a-curl-snippet-from-the-browser)
    - [Export for use in CI](#export-for-use-in-ci)
    - [Backup your workspace](#backup-your-workspace)
    - [Share a workspace without sync](#share-a-workspace-without-sync)

---

## Imported scripts are disabled until you review them

A script acts for you: it can send requests and use your database connections. When you import a Postman, Insomnia or HURL file, or a workspace file, its scripts (pre-request, test, MongoDB and mock route scripts) are set aside and **do not run**: not on Send, in the Collection Runner, in the mock server or through an agent.

An amber **scripts off** badge appears on the collection, with a notice in the request editor and the runner (in the mock server panel for route scripts). Choose **Review** to read all the scripts, then **Enable** them if you trust where the file came from. Exporting a collection keeps its scripts; whoever imports it reviews them again.

Scripts received by synchronisation are reviewed the same way when they are new on this computer: see [Sync and Collaboration](Sync-and-Collaboration#new-scripts-wait-for-your-review).

Not covered: backup restores, and files run directly with the CLI.

---

## Opening the Import Dialog

Click **Import** in the Sidebar toolbar (or use the keyboard shortcut) to open the Import modal. Four tabs are available across the top of the modal:

| Tab | What it imports |
|---|---|
| **Upload File** | Any supported file type via file picker or drag-and-drop |
| **URL** | A spec or collection fetched from a URL (for example an OpenAPI document) |
| **Paste** | Text pasted into a box, with a **Format** selector: **Postman JSON** (also Environment JSON and Insomnia exports, v4 JSON / v5 YAML), **cURL**, **HURL**, **OpenAPI**, **HAR** or **WSDL** |
| **From docs** | Requests described in API documentation text (examples such as `curl` commands), turned into requests; credentials found are replaced by variables |

---

## Opening the Export Dialog

Click **Export** in the Sidebar toolbar to open the Export modal. Choose a format, select which collections (and environments) to export, then click **Export**.

---

## Import — Upload File

The **Upload File** tab accepts files via a click-to-browse picker or by dragging and dropping files onto the panel. Multiple files can be selected at once.

![Import — Upload File tab](images/import-upload-file.png)

**Accepted file types:**

| Extension | Detected as |
|---|---|
| `.json` (with `__export_format: 4` + `resources` keys) | Insomnia v4 export |
| `.yaml` / `.yml` (with `type: collection.insomnia.rest/…` key) | Insomnia v5 export |
| `.json` (with `info` + `item` keys) | Postman Collection v2.1 |
| `.json` (with `name` + `values` keys) | Postman Environment |
| `.json` / `.yaml` / `.yml` (with `openapi` or `swagger` key) | OpenAPI / Swagger spec |
| `.hurl` | HURL request file |
| `.har` | HTTP Archive |

Auto-detection reads the file extension first. For `.json` files without a clear extension hint, the file contents are inspected to determine the format.

Each file is processed independently. Success and error messages are shown after each file is parsed.

---

## Import — JSON (Paste)

On the **Paste** tab, the **Postman JSON** format accepts raw JSON pasted into a text area.

**Supported payloads (auto-detected):**

- **Insomnia v4 export (JSON)** — must contain `__export_format: 4` and a `resources` array. Creates one collection per workspace and one environment per named environment with data.
- **Insomnia v5 export (YAML or JSON)** — must contain `type: collection.insomnia.rest/5.x` and a `collection` array. Creates one collection and optionally one environment.
- **Postman Collection v2.1** — must contain `info` and `item` keys. Creates a new collection.
- **Postman Environment** — must contain `name` and `values` keys. Creates a new environment. Variable keys are trimmed of surrounding whitespace; empty keys are discarded.
- **OpenAPI / Swagger JSON** — if the pasted object contains an `openapi` or `swagger` root key, it is parsed as an OpenAPI spec and a new collection is created.

See [Import — Insomnia](#import--insomnia) for full details on both Insomnia formats.

Click **Import** after pasting. An error is shown if the JSON is malformed or in an unrecognised format.

---

## Import — Insomnia

Apilix imports both **Insomnia v4** (`.json`, legacy format) and **Insomnia v5** (`.yaml`/`.yml`, produced by Insomnia 10+). Both formats are auto-detected — no manual format selection is needed.

### Insomnia v4 (JSON)

Produced by **Insomnia ≤ 9** via the Application Menu → Preferences → Data → Export Data.

#### Steps

1. In Insomnia, open **Application Menu → Preferences → Data → Export Data**.
2. Select **All** or choose specific workspaces. Keep the format as **Insomnia v4** and save the `.json` file.
3. In Apilix: **Import → Upload File** → select the file (or drag and drop it onto the panel).
   Alternatively: **Import → JSON** → paste the file contents.
4. Apilix shows a confirmation: `Insomnia import: N collection(s), M environment(s).`

**What gets imported:** One **collection per workspace**. Request groups (folders) become nested folders (unlimited depth). Each workspace's named environments with at least one variable become Apilix environments.

> **Variable key normalisation:** On import, all variable keys are automatically trimmed of leading and trailing whitespace. Keys that are empty after trimming are silently discarded.

### Insomnia v5 (YAML)

Produced by **Insomnia 10+** via the collection **Export** button in the top-right of the collection view.

#### Steps

1. In Insomnia, open the collection you want to export.
2. Click the **⋮ menu → Export** and save the `.yaml` file.
3. In Apilix: **Import → Upload File** → select the `.yaml` file (or drag and drop it).
   Alternatively: **Import → JSON** → paste the YAML text.
4. Apilix shows a confirmation: `Insomnia import: 1 collection(s), M environment(s).`

**What gets imported:** One **collection** with all requests from the flat `collection[]` array. If the `environments` block has at least one variable, one Apilix environment is created.

> **Note:** Insomnia v5 exports one collection per file. If you have multiple collections, export them separately and import each file.
>
> **Variable key normalisation:** Variable keys are automatically trimmed of surrounding whitespace on import. Empty keys are silently discarded.

### What gets imported — request fields

This mapping applies to both v4 and v5 requests.

| Insomnia field | Apilix mapping |
|---|---|
| `method` | HTTP method (uppercased; defaults to `GET` if empty) |
| `url` | Request URL |
| `headers` | Request headers (disabled headers are excluded) |
| `parameters` | URL query parameters (disabled params are excluded) |
| `body` | Request body — see [Body types](#body-types) below |
| `authentication` | Request auth — see [Auth types](#auth-types) below |
| `description` | Request description |

#### Body types

| Insomnia `mimeType` | Apilix body mode |
|---|---|
| `application/json` | Raw (language: JSON) |
| `text/plain`, `text/html` | Raw (language: text) |
| `text/xml`, `application/xml` | Raw (language: XML) |
| `application/x-www-form-urlencoded` | URL-encoded form (disabled params excluded) |
| `multipart/form-data` | Form data (disabled params excluded) |
| `application/graphql` | GraphQL (query + variables extracted) |
| other / empty | Raw fallback if text is present; otherwise no body |

#### Auth types

| Insomnia `authentication.type` | Apilix auth type |
|---|---|
| `bearer` | Bearer Token |
| `basic` | Basic Auth (username + password) |
| `apikey` | API Key (header or query, depending on `addTo`) |
| `oauth2` | OAuth 2.0 (token must be configured manually after import) |
| anything else, or `disabled: true` | No auth |

#### Environments

Each Insomnia `environment` resource with at least one variable is imported as an **Apilix environment**. The environment name is preserved.

Insomnia stores variable values as plain text, numbers, or booleans. Apilix converts all values to strings; non-string values are serialised with `JSON.stringify`.

> **Note about base environments:** Insomnia creates a hidden "Base Environment" per workspace alongside named sub-environments. If the base environment has variables defined, it appears as a regular environment in Apilix. Base and named environments are imported as peers — Apilix does not have an environment hierarchy.

### Variable syntax compatibility

Both Insomnia and Apilix use `{{variableName}}` syntax for variable references. No conversion is needed — URLs, headers, and body text that reference `{{vars}}` work immediately after import.

---

## Import — cURL

On the **Paste** tab, the **cURL** format converts a single `curl` command into a collection request.

![Import — Paste tab with the cURL format](images/import-curl.png)

### Steps

1. Select the **target collection** from the dropdown. The request is appended to this collection. You must have at least one collection before importing a cURL command.
2. Paste the complete `curl` command into the text area.
3. Click **Import**.

**What gets parsed:**

| cURL flag | Mapped to |
|---|---|
| `-X` / `--request` | HTTP method |
| URL argument | Request URL |
| `-H` / `--header` | Request header |
| `-d` / `--data` / `--data-raw` | Raw body (`Content-Type` determines language) |
| `--data-urlencode` | URL-encoded form body |
| `-F` / `--form` | Multipart form body |
| `-u` / `--user` | Basic Auth (username + password) |

The imported request is named from the last path segment of the URL (e.g. `POST /users` → `users`).

---

## Import — HURL

[HURL](https://hurl.dev/) is a plain-text HTTP request format. A single `.hurl` file can contain multiple requests separated by blank lines.

![Import — Paste tab with the HURL format](images/import-hurl.png)

### Steps

1. Optionally select a **target collection**. If a collection is selected, all parsed requests are appended to it. If no collection exists yet, Apilix creates a new one named `HURL Import`.
2. Paste the HURL content into the text area.
3. Click **Import**.

**Minimal HURL syntax supported:**

```hurl
GET https://api.example.com/users
Authorization: Bearer {{token}}

HTTP *


POST https://api.example.com/users
Content-Type: application/json

{"name": "Alice"}

HTTP *
```

> Each request starts with a method line (`GET`, `POST`, `PUT`, etc.) followed by the URL. Headers follow immediately. The body (if any) comes after a blank line. `HTTP *` is an optional assertion line that Apilix ignores on import.

Requests are appended to an existing collection or a new `HURL Import` collection is created if none exists.

---

## Import — OpenAPI / Swagger

On the **Paste** tab (or **URL**), the **OpenAPI** format imports an OpenAPI 3.x or Swagger 2.0 specification and converts each endpoint into a collection request.

![Import — Paste tab with the OpenAPI format](images/import-openapi.png)

### Paste spec text

Paste a YAML or JSON spec directly into the text area, then click **Import from text**.

### Import from URL

Enter the public URL of the spec (e.g. `https://petstore3.swagger.io/api/v3/openapi.json`) and click **Fetch** or **Import**. Apilix fetches the spec directly in the browser and parses it before creating a collection.

Two optional **OpenAPI-only** switches appear above the URL field:

| Switch | What it does |
|---|---|
| **Select requests before import** | After fetching, shows a filterable preview list of every endpoint. Only checked requests are imported. |
| **Rewrite hosts before import** | After fetching, shows a mapping row for each detected base host. Enter a replacement (or an environment variable token such as `{{baseUrl}}`) for each one. |

When either switch is on, the button label changes to **Fetch** to indicate that clicking it shows the preview panel rather than importing immediately. After configuring the preview, click **Import Previewed Requests** to complete the import.

> Both switches are independent. You can use one, both, or neither.

#### Selective request import

1. Check **Select requests before import**.
2. Enter the spec URL and click **Fetch**.
3. The preview panel lists every endpoint (`METHOD /path`, tag). All are checked by default.
4. Uncheck individual endpoints, or use the **Filter** field to narrow the list and then click **Select all** to select only the visible rows.
5. The selection count shows how many requests will be imported.
6. Click **Import Previewed Requests**.

Tag folders (tree structure) and collection-level authentication are preserved — empty folders (all requests deselected) are pruned automatically.

#### Host rewrite before import

1. Check **Rewrite hosts before import**.
2. Enter the spec URL and click **Fetch**.
3. The preview panel shows a row for each unique host detected in the spec (e.g. `https://api.example.com`).
4. Type the replacement value in the right-hand field for each host you want to change:
   - A literal URL: `https://staging.example.com`
   - An environment variable token: `{{baseUrl}}`
   - Leave a row blank to keep that host unchanged.
5. Click **Import Previewed Requests**.

Only the `raw` URL of each request is rewritten. Requests whose URLs do not start with a given host are unaffected.

### Upload a spec file

Switch to the **Upload File** tab and drop a `.yaml`, `.yml`, or `.json` OpenAPI file — it is detected automatically.

### How endpoints are mapped

| OpenAPI concept | Apilix mapping |
|---|---|
| `info.title` | Collection name |
| `tags` | Collection folders (one folder per tag) |
| Untagged operations | Top-level items in the collection |
| `parameters` (query) | Query params on the URL |
| `parameters` (header) | Request headers |
| `parameters` (path) | Path variables (e.g. `{id}` → `{{id}}`) |
| `requestBody` — `application/json` | JSON body (with example values filled in) |
| `requestBody` — `application/x-www-form-urlencoded` | URL-encoded form body |
| `servers[0].url` | Base URL prepended to each path |
| Global `securitySchemes` (Bearer, API Key, OAuth2) | Collection-level auth |

`operationId` is used as the request name when available; otherwise `METHOD /path` is used.

---

## Import — From docs (text, Markdown, HTML)

The **From docs** tab of the Import dialog rebuilds requests from API documentation you paste or load as a text, Markdown or HTML file (PDF is not supported). It works in this order:

1. Credentials found in the text are replaced by `{{variables}}`, and the import can create a new environment that holds them (as secret values).
2. OpenAPI blocks (a whole spec, fenced code blocks or a bare `paths:` fragment) and curl commands are converted locally, with no AI.
3. If **Smart import** is enabled in Settings → AI, **Extract the rest with AI** sends only the remaining text, in sections, after showing the sizes and caps. See [AI Features](AI-Features#import-from-documentation).

Every request is validated against the Postman v2.1 schema; requests that fail are listed and not imported. You choose which requests to import and the collection name.

## Import — HAR

On the **Paste** tab (or **Upload File**), the **HAR** format imports an HTTP Archive file that was exported from browser DevTools, Apilix Browser Capture, or another proxy tool.

![Import — Paste tab with the HAR format](images/import-har.png)

### Steps

1. Paste the HAR JSON into the text area.
2. Click **Import**.

A new collection named `HAR Import` is created containing one request per HAR entry (only `log.entries` is read). The collection name is taken from the filename when imported via the **Upload File** tab.

**What gets imported from each HAR entry:**

| HAR field | Mapped to |
|---|---|
| `request.method` | HTTP method |
| `request.url` | URL (parsed into host, path, query) |
| `request.headers` | Request headers |
| `request.postData` | Body (mode detected from `mimeType`) |

Response data is not imported.

---

## Export Formats

Four formats are available from the Export modal:

| Format | Button label | File extension | Includes environments |
|---|---|---|---|
| **Postman JSON** | Postman JSON | `*.postman_collection.json` | Yes (`*.postman_environment.json`) |
| **HAR** | HAR | `*.har` | No |
| **HURL** | HURL | `*.hurl` | No |
| **Docs** | Docs | `*.docs.html`, `*.docs.md`, `*.openapi.yaml/json` | No |

Select the format using the four-button toggle at the top of the Export modal.

### Postman JSON

Exports each selected collection as a **Postman Collection v2.1** JSON file. Includes the collection's auth settings, pre/post scripts, collection-level variables, and any saved examples (see [Saved examples](API-Documentation#saved-examples)).

When environments are selected, each is exported as a separate `*.postman_environment.json` file that can be imported directly into Postman, Insomnia, or another Apilix instance.

**Response schemas.** Schema links and schemas travel in `apilix` extension fields that Postman ignores: `request.apilix.schemaLinks` on each request and a top-level `apilix.schemas`. The export writes the schemas linked from the collection's requests plus the schemas they reference by name with `$ref`; unused schemas are left out. On import, those schemas are merged into the workspace's schema library: a schema whose id already exists is skipped, and a schema whose name clashes with a different schema is renamed (with its `$ref`s rewritten). See [Response Schemas](Response-Schemas#postman-import-and-export).

### HAR

Exports each selected collection as an **HTTP Archive (HAR)** file. HAR files can be loaded into browser DevTools, Charles Proxy, Fiddler, or any HAR-compatible tool for replay or analysis.

### HURL

Exports each selected collection as a **HURL** plain-text file. HURL is a simple, VCS-friendly format runnable with the `hurl` CLI tool.

### API documentation

The **Docs** format generates human-readable documentation (static HTML or Markdown) or an OpenAPI 3.0.3/3.1 spec for a single collection. Select exactly one collection, pick **Docs** and click **Configure…** (the button replaces **Export**) to open the documentation dialog, where you choose options, check the preview and click **Save…**. The folder picker described under [Exporting — Desktop](#exporting--desktop-electron) is not used for this format. Credentials are redacted by default. You can also right-click a collection or folder and choose **Export documentation…**, or run `apilix docs` from the CLI. See [API Documentation](API-Documentation) for all options.

---

## Exporting — Web Mode

In browser mode, each file is downloaded individually using the browser's native download mechanism. If multiple collections are selected, one download is triggered per collection (plus one per environment in Postman JSON format).

![Export modal — web mode](images/export-modal-web.png)

---

## Exporting — Desktop (Electron)

In the desktop app, clicking **Export** opens a **folder picker** dialog. All selected files are written directly to the chosen folder in a single operation — no individual save dialogs.

![Export modal in the desktop app](images/export-modal-desktop.png)

This is particularly useful for batch exports: select 10 collections, pick an output folder, and all 10 files are written at once.

---

## Selecting Collections and Environments

The Export modal lists all collections and (in Postman JSON mode) all environments with checkboxes.

| Action | How |
|---|---|
| Select / deselect one | Click its checkbox |
| Select all | Click **Select all** next to the section heading |
| Deselect all | Click **Deselect all** |
| Filter the list | A search box appears automatically when you have more than 6 collections or environments |

The heading shows a running count: `Collections (3/10)`.

> Environments are only shown when **Postman JSON** format is selected. HAR and HURL exports do not include environment data.

---

## Format Reference

| Format | Import | Export | Use case |
|---|---|---|---|
| Insomnia v4 JSON | ✅ | — | Migrate from Insomnia ≤ 9 (multi-workspace, collections + environments) |
| Insomnia v5 YAML | ✅ | — | Migrate from Insomnia 10+ (single collection + environment per file) |
| Postman Collection v2.1 JSON | ✅ | ✅ | Share with Postman / other Apilix users |
| Postman Environment JSON | ✅ (import) | ✅ (Postman format) | Move environments between tools |
| OpenAPI 3.x / Swagger 2.0 | ✅ (YAML + JSON + URL) | — | Bootstrap collection from an API spec |
| HAR | ✅ | ✅ | Browser DevTools → Apilix, proxy recordings |
| HURL | ✅ | ✅ | Text-based CI/CD-friendly HTTP requests |
| cURL | ✅ (single command) | — | Copy from browser DevTools → Apilix |
| API documentation (HTML / Markdown / OpenAPI 3.0.3 or 3.1) | — (OpenAPI output can be re-imported) | ✅ (Docs format, context menu, `apilix docs`) | Share read-only API docs or feed gateways and SDK generators |
| **Apilix flow file** (`.flow.json`) | ✅ (via **Flows → Import**) | ✅ (via **Flows → Export**) | [Give one flow](Flows#give-a-flow-to-someone-else), with the requests it sends |
| **n8n workflow** | — | ✅ (via **Flows → Export**) | [Go on with a flow in n8n](Flows#export-a-flow-to-n8n) |
| **Apilix Workspace Export** | ✅ (via Manage Workspaces) | ✅ (via Manage Workspaces) | Full workspace backup and transfer between Apilix instances |
| **Apilix Sync Config Export** | ✅ (via Manage Workspaces) | ✅ (via Sync tab) | Move sync credentials to a new machine |

---

## Common Workflows

### Import from Insomnia

**Insomnia ≤ 9 (v4 JSON):**

1. Open the **Application Menu → Preferences → Data → Export Data**.
2. Select **All workspaces** (or choose specific ones). Keep the format as **Insomnia v4**. Save the `.json` file.
3. In Apilix: **Import → Upload File** → select the exported `.json` file.
4. All workspaces become collections and all named environments with variables are created automatically.

**Insomnia 10+ (v5 YAML):**

1. Open the collection you want to export.
2. Click the **⋮ menu → Export** and save the `.yaml` file.
3. In Apilix: **Import → Upload File** → select the `.yaml` file.
4. One collection is created; if the base environment has variables, one environment is created.

**Both formats:**

- Variable syntax (`{{variableName}}`) is identical between Insomnia and Apilix — no conversion needed.
- If your requests use `{{variables}}`, verify those values are set in the corresponding Apilix environment after import.

> **OAuth 2.0 note:** Insomnia's OAuth 2 configuration (client ID, secret, token URL, scopes) is not transferable from the export format. Apilix creates the auth entry with type `oauth2` but the credentials must be re-entered in the request's **Auth** panel after import.

### Import from Postman

1. In Postman: **File → Export** → **Collection v2.1** → save the `.json` file.
2. In Apilix: **Import → Upload File** → select the file.
3. The collection appears in your sidebar immediately. Saved example responses attached to requests are kept and show up as a **▸ N** toggle on the request in the collection tree.

To also migrate environments:
1. In Postman: **Environments** → export each environment as JSON.
2. In Apilix: **Import → Upload File** → select the environment files.

### Seed a collection from an OpenAPI spec

**Basic import:**

1. **Import → OpenAPI** → paste your spec or enter the spec URL and click **Import**.
2. Apilix creates a collection with folders matching your API tags.
3. Rename the collection and add environment variables for the base URL and auth tokens.

**Import only specific endpoints:**

1. **Import → URL tab**.
2. Check **Select requests before import**.
3. Enter the spec URL and click **Fetch**.
4. Uncheck or filter out the endpoints you do not need.
5. Click **Import Previewed Requests**.

**Make requests environment-aware (replace hardcoded hosts):**

1. **Import → URL tab**.
2. Check **Rewrite hosts before import**.
3. Enter the spec URL and click **Fetch**.
4. Type `{{baseUrl}}` (or another variable token) in the replacement field next to the detected host.
5. Click **Import Previewed Requests**.
6. Create an environment with `baseUrl` set to the appropriate value for each target environment (dev, staging, production).

### Record browser traffic and export as HAR

1. Open your browser DevTools → **Network** tab.
2. Perform the actions you want to capture.
3. Right-click any request → **Save all as HAR with content**.
4. In Apilix: **Import → Upload File** → select the `.har` file.

Alternatively, use [Browser Capture](Browser-Capture.md) to record directly into Apilix without leaving the app.

### Convert a cURL snippet from the browser

1. In your browser DevTools → **Network** tab → right-click a request → **Copy as cURL**.
2. In Apilix: **Import → Paste** → format **cURL** → select a target collection if asked → paste → **Import**.

### Export for use in CI

1. **Export** → select **HURL** format.
2. Choose the collections to export.
3. The generated `.hurl` files can be run directly with:
   ```bash
   hurl --variable token=$API_TOKEN my-collection.hurl
   ```

### Backup your workspace

Use the workspace export feature to create a portable backup of an entire workspace, including all collections, environments, variables, the cookie jar, and mock server routes.

1. Open **Manage Workspaces** (gear icon in the sidebar).
2. Find the workspace row and click the **⬇** export button.
3. A file named `apilix-workspace-{name}.json` is downloaded.

To restore later, or copy to another machine:

1. Open **Manage Workspaces → Workspaces** tab.
2. Click **↑ Import workspace file** (or drag and drop the file onto that area).
3. Review the confirmation card and click **Import workspace**.

> The workspace export includes collections, environments, variables, cookie jar, and mock routes. It does **not** include sync credentials, snapshot history, or request logs. See [Workspaces — Exporting and Importing](Workspaces#exporting-and-importing-workspaces) for full details.

### Share a workspace without sync

If a colleague does not use the same sync provider, export the workspace and send them the file:

1. Export the workspace using the **⬇** button in the workspace row.
2. Send the `.json` file (email, file share, etc.).
3. On the other machine: **Manage Workspaces → Workspaces** → drag the file onto the **↑ Import workspace file** zone → click **Import workspace**.
