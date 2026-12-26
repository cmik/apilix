[![GitHub release](https://img.shields.io/github/v/release/cmik/apilix.svg)](https://github.com/cmik/apilix/releases/latest)

# Apilix — API Lightweight Interface eXplorer

A lightweight, open-source alternative API testing tool — available as a **desktop app** (macOS, Windows, Linux) or as a local web app.

<img width="1383" alt="Apilix: the Requests view with a Test collection and several requests open in tabs" src="wiki/images/request-view.png" />

## Features

- **Import** Postman collections (v2.1) and environments
- **Browser Capture** — attach to Chrome via CDP, inspect live network traffic, filter/sort requests, review headers/cookies, and import selected requests into a collection
- **Send HTTP requests** (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS)
- **MongoDB requests** — query, insert, update, delete, aggregate, and run scripts against MongoDB databases directly from a collection; mixed HTTP + MongoDB collections supported in the runner
- **Database panel** — manage reusable connections and run ad-hoc SQL/CQL, MongoDB, Redis, and DynamoDB operations from a dedicated workspace view
- **Query params, Headers, Body** (raw JSON/text, form-data, url-encoded)
- **Authentication** (Bearer, Basic, API Key)
- **Pre-request & Test scripts** (`apx.*` Postman-compatible API, including `apx.sendRequest()`)
- **Secrets kept from scripts** — variables marked secret cannot be read by scripts unless you allow it (per collection, globally, or with `--allow-script-secrets` in the CLI and MCP). See [Scripting](wiki/Scripting.md#secret-variables)
- **Allowed domains per collection** — requests and scripts can only call the listed domains; a new one is blocked and offered for adding (CLI: `--allow-domain`). See [Scripting](wiki/Scripting.md#allowed-domains)
- **Collection Runner** with CSV data-driven testing and multi-iteration support
- **Headless CLI runner** (`@apilix/cli`) — run collections from CI/CD pipelines without the UI; supports JSON, JUnit, and table reporters, CSV data files, and `setNextRequest()` flow control; ships as a standalone binary (no Node.js required)
- **Optional AI (off by default)** — bring your own key (Anthropic or any OpenAI-compatible endpoint, including local models); requests are masked before anything is sent and the key is encrypted with your OS keychain. Features so far: documentation descriptions, assertion suggestions (each verified against the response before you see it), requests generated from a sentence (reviewed and applied by you), test data sets for the runner (also without AI) and import from API documentation (curl commands and OpenAPI blocks are extracted locally first). See the [AI Features](wiki/AI-Features.md) page
- **API documentation export** — turn a collection or folder into self-contained HTML, Markdown, or OpenAPI 3.0.3/3.1 (JSON/YAML) from the app or with `apilix docs`; credentials are redacted by name by default
- **Environment variables** with `{{variable}}` substitution
- **Global variables** — cross-collection variables manageable via the Globals panel and scriptable with `apx.globals.*`
- **Saved database connections** — workspace-scoped MySQL, PostgreSQL, MongoDB, SQLite, Redis, Cassandra, DynamoDB, Oracle, and MSSQL profiles reusable across requests, scripts, and the Database panel
- **Tabbed request editing** — open multiple requests simultaneously, save changes independently
- **Mock Server** — define static or dynamic responses for any endpoint; start a local HTTP server without a real backend
- **Console panel** — view a log of every request and response with resolved variable values; pop out into a live-updating detached window
- **Status bar** — quick access to the console toggle with an unread count badge and last response summary
- **Workspace sync** — back up and share workspaces via Git, S3 / S3-compatible (MinIO, Backblaze B2, Cloudflare R2, etc.), HTTP Endpoint, or a self-hosted Team Server
- **Advanced workspace sync conflicts** — three-way merge UI at request/code level, stale-version recovery, and recent sync activity telemetry
- **Response schemas** — keep named JSON Schemas in a workspace library, infer one from a response, link it to a request per status (`200`, `4xx`, `default`), and check responses in the app, in the Collection Runner, in the CLI (`--schema-mode off|warn|strict`) and with `apx.expect(...).to.matchSchema("Name")`. See the [Response Schemas](wiki/Response-Schemas.md) page
- **Web version (no install, no server)** — a prototype that runs in the browser at `https://apilix.cmik.me`: requests, scripts in a Web Worker and the Collection Runner, with your data kept in the browser. Databases, cookies, proxies, mock and schedules need an optional local agent (`npm run agent`). See the [Web Version](wiki/Web-Version.md) page
- **Load testing** — `apilix load` runs a collection with virtual users (constant, ramp or steps), reports throughput, p50-p99 latency and errors, and can fail a pipeline on a threshold. Limited to 50 users and 60 s unless confirmed, and asks before targeting a host that is not yours. See the [Load Testing](wiki/Load-Testing.md) page

---

## Desktop App (Electron)

Pre-built installers are available on the [**GitHub Releases page**](https://github.com/cmik/apilix/releases/latest):

| Platform | File |
|---|---|
| macOS | `Apilix-x.x.x.dmg` |
| Windows | `Apilix Setup x.x.x.exe` |
| Linux | `Apilix-x.x.x.AppImage` |

Download the installer for your platform from the [releases page](https://github.com/cmik/apilix/releases/latest), install, and launch — no Node.js required.

If you want the latest macOS installer from the terminal, use GitHub CLI:

```bash
gh release download --repo cmik/apilix --latest --pattern "Apilix*.dmg"
```

Or use curl for a direct download:

```bash
DMG_URL=$(curl -fsSL https://api.github.com/repos/cmik/apilix/releases/latest \
  | grep browser_download_url \
  | grep -E 'Apilix.*\.dmg' \
  | head -n 1 \
  | cut -d '"' -f 4)
curl -fL -o Apilix.dmg "$DMG_URL"
```

Data (collections, environments) is stored locally in the app profile:
- **macOS:** `~/Library/Application Support/Apilix/`
- **Windows:** `%APPDATA%\Apilix\`
- **Linux:** `~/.config/Apilix/`

---

## Run from Source

### Prerequisites

- **Node.js** v22.12+
- **npm** v9+

### Repository layout

| Package | Workspace name | Description |
|---|---|---|
| `packages/core` | `@apilix/core` | HTTP engine, scripting sandbox, OAuth, TLS, collection runner |
| `packages/cli` | `@apilix/cli` | Headless CLI runner — shipped as a standalone binary |
| `packages/client` | `apilix-client` | React + Vite frontend |
| `packages/server` | `@apilix/server` | Express API server |
| `packages/ai` | `@apilix/ai` | Optional AI foundation — provider abstraction, context redaction, schema validation |
| `packages/mcp` | `@apilix/mcp` | MCP server (`apilix mcp`) — lets external agents browse, run and document collections |

### Install dependencies

```bash
npm install
```

Install from the repo root — npm workspaces link all packages automatically.

### Start (web mode)

```bash
npm start
```

- API server: **http://localhost:3001**
- App: **http://localhost:5173**

### Start (Electron desktop mode)

```bash
npm run electron:dev
```

### Test

```bash
# All workspaces
npm test

# Individual suites
npm run test:server    # packages/server (node --test)
npm run test:client    # packages/client (vitest)
npm run test:core      # packages/core
npm run test:cli       # packages/cli
```

### Run Collections From CI

Use the CLI runner when you want to execute a collection in a pipeline without launching the UI:

- Preferred syntax: `apilix run ./collection.json`
- Legacy syntax still supported for compatibility: `apilix run --collection ./collection.json`

```bash
npm run cli -- run \
  ./collection.json \
  -e ./environment.json \
  --reporter all \
  --out-dir ./artifacts
```

The collection file can be passed either as a positional argument (`run ./collection.json`) or with the legacy flag (`run --collection ./collection.json`).

This writes:

- `./artifacts/apilix-run.json`
- `./artifacts/apilix-run.junit.xml`

Common patterns:

```bash
# Default run: terminal summary table (Newman-style)
npm run cli -- run \
  ./collection.json \
  -e ./environment.json

# Print JSON report to stdout
npm run cli -- run \
  ./collection.json \
  -e ./environment.json \
  --reporter json

# Write a single JUnit file for CI test publishing
npm run cli -- run \
  ./collection.json \
  --reporter junit \
  --out ./artifacts/apilix.junit.xml

# Drive one iteration per CSV row
npm run cli -- run \
  ./collection.json \
  -e ./environment.json \
  --csv ./data.csv \
  --reporter all \
  --out-dir ./artifacts

# Backward-compatible legacy syntax
npm run cli -- run \
  --collection ./collection.json \
  --environment ./environment.json \
  --reporter json

# Disable ANSI colors for plain CI logs
npm run cli -- run \
  ./collection.json \
  --no-color
```

Useful flags:

- `--csv ./data.csv` to run one iteration per CSV row
- `--iterations 5` to repeat a run without a CSV file
- `--databases ./databases.json` to enable SQL-like, named MongoDB, Redis, and DynamoDB connections in headless CLI runs
- `--execute-child-requests` to allow `apx.sendRequest()` inside scripts
- `--no-conditional-execution` to ignore `setNextRequest()` flow overrides
- `--timeout 10000` to override the default request timeout
- `--ssl-verification` to enforce TLS verification in CI
- `--no-follow-redirects` to surface redirect responses instead of following them automatically
- `--no-color` to output plain text without ANSI color sequences
- `--schema-mode off|warn|strict` (default `warn`) to set the run-level ceiling for [response schema](wiki/Response-Schemas.md) checks: `warn` reports violations without failing, `strict` lets links set to `strict` fail the run, `off` skips all checks
- `--schema-timeout 2000` (100-10000 ms, also `APILIX_SCHEMA_TIMEOUT_MS`) to limit one schema validation; the standalone binary cannot enforce it and rejects risky regular expressions instead
- `--max-child-depth 10` (0-1000, `0` = no limit) to set how many levels deep `apx.executeRequest()` may go; a request that calls itself stops there with a failed test

Database file shape for `--databases`:

```json
[
  {
    "_id": "mysql_local",
    "name": "Local MySQL",
    "type": "mysql",
    "host": "127.0.0.1",
    "port": 3306,
    "username": "root",
    "password": "{{dbPassword}}",
    "database": "app",
    "ssl": false,
    "createdAt": "2026-01-01T00:00:00.000Z"
  },
  {
    "_id": "pg_ci",
    "name": "CI PostgreSQL",
    "type": "postgres",
    "host": "127.0.0.1",
    "port": 5432,
    "username": "postgres",
    "password": "{{pgPassword}}",
    "database": "app",
    "ssl": false,
    "createdAt": "2026-01-01T00:00:00.000Z"
  },
  {
    "_id": "mongo_named",
    "name": "Named MongoDB",
    "type": "mongodb",
    "connectionUri": "mongodb://127.0.0.1:27017",
    "ssl": false,
    "createdAt": "2026-01-01T00:00:00.000Z"
  },
  {
    "_id": "sqlite_local",
    "name": "Local SQLite",
    "type": "sqlite",
    "filePath": "./data/app.sqlite",
    "readonly": false,
    "createdAt": "2026-01-01T00:00:00.000Z"
  },
  {
    "_id": "redis_local",
    "name": "Local Redis",
    "type": "redis",
    "host": "127.0.0.1",
    "port": 6379,
    "db": 0,
    "createdAt": "2026-01-01T00:00:00.000Z"
  },
  {
    "_id": "dynamo_local",
    "name": "Local DynamoDB",
    "type": "dynamodb",
    "region": "us-east-1",
    "endpoint": "http://127.0.0.1:8000",
    "createdAt": "2026-01-01T00:00:00.000Z"
  }
]
```

Database request IDs in collections map to these entries as follows:

- Preferred: `request.database.connectionId` for SQL-like, Redis, and DynamoDB request types.
- Legacy SQL compatibility: `request.sql.connectionId` is still supported.
- MongoDB named connections: `request.mongodb.connection.connectionId`.

Exit codes:

- `0` successful run with no failed assertions or request errors
- `1` failed assertions (including `strict` response schema violations), request errors, or runner flow errors
- `2` invalid CLI usage or unreadable/invalid input files (including an invalid `--schema-mode`, `--schema-timeout` or `--max-child-depth`)

Notes:

- By default, the CLI prints a per-request summary table to the terminal.
- `json`, `junit` and `html` reporters write to standard output unless you pass `--out` or `--out-dir`.
- `--reporter all` (json + junit + html) always requires `--out-dir`. The former `both` reporter was removed.
- `--reporter html` writes a self-contained HTML report; credentials are masked unless you pass `--include-credentials`. `apilix report <report.json>` builds the same report from an existing JSON report.
- Malformed CSV input fails fast with exit code `2` instead of silently falling back to iteration-only execution.
- Response schemas are read from the collection file itself (`apilix.schemas` and each request's `apilix.schemaLinks`, written by Postman JSON export). A schema violation in `warn` mode does not change the exit code; it is counted as `schemaWarnings` in the summary.

---

## MCP Server (use Apilix from an AI agent)

`apilix mcp` starts a [Model Context Protocol](https://modelcontextprotocol.io) server on stdio so an external agent (Claude Code, Cursor, ...) can list collections, read requests, run them and generate docs. Apilix does not call any model itself.

```bash
claude mcp add apilix -- apilix mcp --workspace ./api                                  # read-only browsing (default)
claude mcp add apilix -- apilix mcp --workspace ./api --allow-host api.example.com     # also run requests, to that host only
claude mcp add apilix -- apilix mcp --workspace ./api --allow-any-host                 # run requests to ANY host (explicit opt-in)
```

Tools: `list_collections`, `list_requests`, `get_request`, `export_docs`, `get_last_results`; `run_request` / `run_collection` only with `--allow-host` or `--allow-any-host`; `import_collection` only with `--allow-write`. Access is limited to the `--workspace` folder(s), credentials are redacted by default, outputs are bounded. **Running requests sends real HTTP requests and executes collection scripts**, so it is never on by default. The check that stops `variables`/`data` from redirecting a request is best effort: the real barrier is `--allow-host` with precise hosts, and a cross-origin redirect to an allowed host still receives the headers that are not recognised as credentials, and the body on a 307 or 308. See the [MCP Server wiki page](wiki/MCP-Server.md) for the flags and the threat model.

---

## Standalone CLI Binaries

Pre-built `apilix` binaries for macOS, Linux, and Windows are available on the [**GitHub Releases page**](https://github.com/cmik/apilix/releases/latest) — no Node.js required.

| Platform | File |
|---|---|
| macOS | `apilix-macos` |
| Linux | `apilix-linux` |
| Windows | `apilix-win.exe` |

Download the binary, make it executable (macOS/Linux: `chmod +x apilix-macos`), and run it directly:

If you want to fetch the latest binary from the terminal, GitHub CLI is the easiest option:

```bash
gh release download --repo cmik/apilix --latest --pattern "apilix-*"
```

Or use curl for a direct download:

```bash
curl -L -o apilix-macos https://github.com/cmik/apilix/releases/latest/download/apilix-macos
```

```bash
./apilix-macos run ./collection.json -e ./environment.json
```

### Build from Source

To build standalone `apilix` binaries yourself using `pkg`:

```bash
npm run cli:build:binaries
```

Output directory:

- `dist/cli/`

---

## Build Desktop Installers

Always run server dist preparation first. This installs production server dependencies and rebuilds native modules (for example `better-sqlite3`) for the packaged Electron runtime.

```bash
npm run dist:prepare:server
```

```bash
# All platforms
./build-all.sh

# Or individually
npm run dist:mac    # → dist/Apilix-x.x.x.dmg
npm run dist:win    # → dist/Apilix Setup x.x.x.exe
```

`better-sqlite3` is a native addon. Desktop installers must be built on the same OS/arch they target (for example, build Windows installers on Windows runners).

If you hit an Electron native addon ABI mismatch error (for example `NODE_MODULE_VERSION` mismatch), re-run:

```bash
npm run dist:prepare:server
```

> For reliable desktop packaging, prefer host-native builds per platform (for example, CI matrix jobs on macOS + Windows + Linux).

---

## Helper Scripts

### macOS / Linux

```bash
./install.sh   # install all dependencies
./start.sh     # start server + client
./stop.sh      # stop both services
./restart.sh   # restart both services
./status.sh    # check health
```

### Windows (PowerShell)

```powershell
.\install.ps1
.\start.ps1
.\stop.ps1
.\restart.ps1
.\status.ps1
```

> If PowerShell blocks unsigned scripts, run once:
> ```powershell
> Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
> ```

---

## Mock Server

The **🎭 Mock** tab lets you spin up a local HTTP server that returns custom responses without a real backend.

### Setup

1. Open the **Mock** tab in the sidebar.
2. Set the port (default `3002`) and click **Start**.
3. Click **+ Add Route** to define a mock endpoint.

### Route options

| Field | Description |
|---|---|
| Method | HTTP verb or `*` (any) |
| Path | URL path, supports `:param` and `:param(regex)` segments (e.g. `/api/users/:id`, `/api/users/:id([0-9]+)`) |
| Status Code | HTTP status to return |
| Response Headers | Custom headers (e.g. `Content-Type`) |
| Response Body | Static text, JSON, or a template with substitutions |
| Delay (ms) | Artificial delay before the response is sent |

Path pattern examples:

```text
/api/users/:id
/api/users/:id([0-9]+)
/posts/:slug([a-z-]+)
```

Regex constraints apply to a single path segment and must match the full segment.

### Dynamic substitution

Use template placeholders in the response body or header values:

```
{{param.id}}       → path segment (:id)
{{query.page}}     → query string (?page=2)
{{body.username}}  → JSON request body field
```

Example response body:

```json
{
  "id": "{{param.id}}",
  "page": "{{query.page}}",
  "echo": "{{body.message}}"
}
```

Routes are matched in order — the first enabled route whose method and path match wins. Toggle individual routes on/off without deleting them. All routes and the selected port are persisted across sessions.

### Notes

- The mock server runs inside the Apilix backend process, so the Apilix server must be running
- Routes are **hot-synced** to the running server as you add, edit, or disable them — no restart needed
- CORS headers are added automatically, so browser-based frontends can call the mock server directly

---

## Browser Capture (Chrome CDP)

The **📡 Capture** tab lets you attach Apilix to a Chrome instance exposing the Chrome DevTools Protocol (CDP) and inspect live browser network traffic.

### Connecting

In the **Electron desktop app**:

1. Open the **📡 Capture** tab in the sidebar.
2. Leave the default Chrome path or point it at a custom Chrome/Chromium executable.
3. Keep the default debug port `9222` unless you launched Chrome on a different port.
4. Click **Launch Chrome** to start Chrome with remote debugging enabled, then connect automatically.

In **web mode** or if Chrome is already running:

1. Start Chrome manually with remote debugging enabled:

```bash
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222
```

1. Open the **📡 Capture** tab.
2. Set the matching port and click **Connect**.

### What you can inspect

Each captured request shows:

- Method, domain, URL path, resource classification, status, duration, and size
- Full request headers and response headers
- Request body and response body (text responses only; large bodies may be truncated)
- Request cookies and parsed response `Set-Cookie` attributes

### Filtering and sorting

Use the filter bar to narrow captured traffic by:

- URL text search
- Domain
- HTTP method
- Status group (`2xx`, `3xx`, `4xx`, `5xx`, `failed`, `pending`)
- Chrome resource type (`XHR`, `Fetch`, `Document`, `Script`, `Stylesheet`, `Image`, etc.)

The table headers are sortable for method, domain, URL, type, status, duration, and size. Capture filters and sorting are preserved when switching away from the panel and back during the same session.

### Importing captured requests

1. Select one or more captured rows with the checkbox column.
2. Click **Import to new collection** to create a new collection from the selected requests.
3. Or choose **Import to existing…** to append them to an existing collection.

### Capture Notes

- **Clear** removes the current capture session without affecting collections already imported.
- The Electron-only **Launch Chrome** button is a convenience wrapper around Chrome's `--remote-debugging-port` startup flag.
- Binary response bodies are not fully displayed in the panel; they are shown as binary placeholders where applicable.

---

## Database Sidebar and Panel

Open the **Database** icon in the Activity Bar to manage saved connections for the current workspace and run ad-hoc database operations outside a collection.

### Database sidebar

The left side of the Database view is a connection registry.

- Click **+ New** to add a connection.
- Filter by name/host text or by database type.
- Use the row menu to **Edit**, **Test**, **Duplicate**, **Copy ID**, **Export**, or **Delete** a connection.
- Import one or more connection JSON files with the **Import** button or by drag-and-drop.

Supported saved connection types:

- **MySQL**
- **PostgreSQL**
- **MongoDB**
- **SQLite**
- **Redis**
- **Cassandra**
- **DynamoDB**
- **Oracle**
- **MSSQL**

### Query editor

The main Database panel has two tabs:

- **Connection** — review the selected connection, re-test it, and open the full editor
- **Query Editor** — run interactive operations against the selected connection

Query Editor mode depends on the engine:

- **SQL / CQL engines**: enter a query plus an optional JSON params array
- **MongoDB**: pick a database, pick a collection, choose an operation, then send JSON document/options payloads
- **Redis**: enter a command plus a JSON args array
- **DynamoDB**: choose an operation and send a JSON input object

The panel also provides:

- **Export CSV** for SQL-style result grids
- **Copy JSON** for all result types
- live MongoDB database/collection discovery when the selected connection resolves successfully

### Import/export and variable resolution

Saved database connections are stored in the active workspace and are reused by:

- database requests in collections
- `apx.db.*` script helpers
- the Database panel query editor
- workspace duplication and workspace sync

Connection fields support `{{variable}}` placeholders. When you test a connection or run a query from the Database view, Apilix resolves those placeholders using the active environment plus globals.

When you export connections, Apilix strips secret fields such as passwords, API keys, and tokens from the JSON file. Re-enter those secrets after import before testing or running queries.

For SQLite connections:

- the **desktop app** includes a **Browse** button in the connection editor
- **web mode** requires typing the file path manually

### Database requests in collections

Saved connections from the Database view are reused directly in the request builder.

- Select **MONGO**, **MYSQL**, **POSTGRESQL**, **SQLITE**, **CASSANDRA**, **ORACLE**, **MSSQL**, **REDIS**, or **DYNAMODB** from the method dropdown.
- The request switches from the normal URL editor to dedicated database tabs.
- Database requests run in the **Collection Runner** alongside HTTP requests.
- Database requests cannot be sent to the **Mock Server**.

---

## Importing from Postman

1. In Postman, export your collection as **Collection v2.1**
2. Export any environments you use
3. In Apilix, click **Import** in the sidebar and select the JSON files

---

## Variables

Apilix resolves `{{variable}}` placeholders in URLs, headers, body, and auth fields. Variables are merged from multiple scopes in order of increasing priority — a higher-priority scope wins when the same key exists in multiple scopes.

| Priority | Scope | Description |
|:---:|---|---|
| 1 (lowest) | **Collection definition** | Variables declared in the collection JSON `variable[]` array |
| 2 | **Global** | Cross-collection variables managed in the 🌐 Globals panel |
| 3 | **Collection (runtime)** | Per-collection variables set by scripts via `apx.collectionVariables.set()` |
| 4 | **Environment** | Active environment — only enabled rows apply |
| 5 (highest) | **Data row** | CSV column values injected by the Runner for each iteration |

### Environments

Open the **🌍 Envs** tab in the sidebar to create, edit, activate, import, and export environments. Click the environment name in the top bar to switch active environments. Click the 👁 icon to quick-edit variables without leaving the current request.

### Global Variables

Open the **🌐 Globals** sub-tab inside the Envs panel to manage global variables. Globals are shared across all collections and persist across sessions. You can also import/export globals as a Postman-compatible JSON file.

Globals can be read and written from scripts:

```javascript
apx.globals.set("api_version", "v2");
apx.globals.get("api_version");   // → "v2"
apx.globals.unset("api_version");
apx.globals.clear();              // remove all globals
```

Changes made in scripts are propagated back to the store after the request completes and carry forward to subsequent requests in the Runner.

---

## Collection Runner with CSV

Create a CSV file where each column is a variable name:

```csv
username,password,expectedStatus
admin,secret,200
guest,wrong,401
```

Upload the CSV in the Runner panel. Each row becomes one iteration and every column header is available as a `{{variable}}` in your requests and scripts (`apx.iterationData.get("username")`). A preview table shows the first five rows before you run.

Without a CSV you can still set **Iterations** (1–100) to repeat a collection multiple times.

### Runner Streaming Memory Behavior

Runner executions started through the server streaming endpoint (`/api/run`) are processed in low-memory mode:

- The server streams per-request events as they happen.
- The server does **not** retain full per-request payload history in memory.
- The server does **not** retain per-iteration history in memory.

This keeps memory usage stable for large CSV runs and large response bodies.

---

## Tabs

Click any request in the sidebar to open it in a tab. Unsaved changes are indicated by an orange dot on the tab. Use the **Save** button (or the save icon in the tab) to write changes back to the collection. Tabs for a deleted collection are automatically closed.

---

## Console

The **Console** panel (toggle via the status bar at the bottom) logs every request and response with:

- Resolved URL (variables already substituted)
- Request headers and body
- Response status, duration, and body
- Expandable rows for full detail

Click **New window** to pop the console out into a separate browser tab that live-updates as new requests come in.

---

## Test Scripts (`apx` and `pm` API)

Apilix supports a subset of the Postman `pm` scripting API:

```javascript
// Tests
apx.test("Status is 200", () => {
  apx.response.to.have.status(200);
});

apx.test("Response has id", () => {
  const json = apx.response.json();
  apx.expect(json.id).to.exist;
});

// Environment variables (active environment)
apx.environment.set("token", apx.response.json().token);
apx.environment.get("baseUrl");
apx.environment.unset("token");

// Global variables (all collections)
apx.globals.set("api_version", "v2");
apx.globals.get("api_version");
apx.globals.unset("api_version");
apx.globals.clear();

// Collection variables (current collection scope)
apx.collectionVariables.set("requestId", Date.now().toString());
apx.collectionVariables.get("requestId");
apx.collectionVariables.unset("requestId");

// Response
apx.response.code         // status code
apx.response.responseTime // ms
apx.response.json()       // parsed body
apx.response.text()       // raw body
apx.response.xml()        // parsed DOM document (for XML/SOAP responses)
apx.response.xmlPath("//token")    // first XPath match text, or null
apx.response.xmlPathAll("//item")  // array of all XPath match texts
apx.response.headers.get("Content-Type")

// xpath global — full XPath library
const doc   = apx.response.xml();
const token = xpath.value("//token", doc);
apx.environment.set("authToken", token);

// Request chaining — make additional HTTP calls from scripts
apx.sendRequest("https://api.example.com/token", (err, res) => {
  if (!err) {
    apx.environment.set("access_token", res.json().access_token);
  }
});

// Full options object (Postman-compatible)
apx.sendRequest({
  url: "https://api.example.com/login",
  method: "POST",
  header: [{ key: "Content-Type", value: "application/json" }],
  body: { mode: "raw", raw: JSON.stringify({ user: "admin", pass: "secret" }) }
}, (err, res) => {
  apx.environment.set("token", res.json().token);
});

// Database queries (connection IDs from the Database panel)
const sqlOut = await apx.db.query("main_mysql", "SELECT id FROM users WHERE id = ?", [123]);
if (!sqlOut.success) throw new Error(sqlOut.error);

const mongoOut = await apx.db.mongoQuery(
  "main_mongo",
  "find",
  { database: "app", collection: "users", query: { status: "active" } },
  { limit: 10 },
);
if (!mongoOut.success) throw new Error(mongoOut.error);
```

`apx.sendRequest` accepts a URL string or a Postman-format options object and provides the callback response with `.code`, `.status`, `.headers.get(name)`, `.json()`, and `.text()`.
Works in both **pre-request** and **test** scripts. All chained requests complete before the next request in the collection starts.

---

## Workspaces

Workspaces let you keep separate sets of collections, environments, and variables. Switch between them from the sidebar — each workspace is stored independently on disk.

Open **Manage Workspaces** (gear icon next to the workspace name) to:

- Create, rename, duplicate, or delete workspaces
- Assign a colour to each workspace for quick identification
- Sync a workspace to a remote provider (Git, S3 / S3-compatible, HTTP, or a Team server)
- Browse and restore automatic snapshots (History tab)

### Git Sync

The **Sync** tab lets you back up and share a workspace via a Git repository.

#### Prerequisites

- Git must be installed on the machine running the Apilix server (`git --version` to verify)
- A remote repository (GitHub, GitLab, Gitea, etc.) — **create it empty** (no initial README) for a clean first push

#### Setting up

1. Create an **empty** repository on your Git host.
2. Generate a **Personal Access Token** with repo write access:
   - GitHub: Settings → Developer settings → Personal access tokens → `repo` scope
   - GitLab: Settings → Access Tokens → `read_repository` + `write_repository`
3. Open **Manage Workspaces → Sync**, select **Git Repository**, and fill in the fields:

| Field | Required | Notes |
|---|:---:|---|
| Remote URL | ✅ | `https://github.com/user/repo.git` |
| Branch | — | Defaults to `main` if left blank |
| Username | — | Required only for HTTPS auth (not SSH) |
| Token / Password | — | Required together with Username for private repos |
| Author Name | ⚠ | Used for git commits — needed if no global `git config user.name` |
| Author Email | ⚠ | Used for git commits — needed if no global `git config user.email` |

4. Click **Push ↑** — Apilix initialises a local git repo and pushes `workspace.json` to the remote.
5. On any other machine, fill in the same config and click **Pull ↓** (or **Import once ↓** if you don't want to save the config).

#### Buttons

| Button | Behaviour |
|---|---|
| **Push ↑** | Saves config, commits the current workspace, and pushes to the remote |
| **Pull ↓** | Saves config, fetches the remote, and replaces the local workspace |
| **Save config** | Persists the connection details without pushing or pulling |
| **Import once ↓** | Pulls once without saving the config — useful for a one-time clone |

> **Tip:** If the remote already has commits (not empty), click **Import once ↓** before pushing to avoid a divergent-branches error.

### Amazon S3 / S3-Compatible Sync

Stores the workspace as a JSON object in an S3-compatible bucket using presigned URLs generated inside the Electron main process — AWS credentials never reach the renderer. Both Amazon S3 and self-hosted S3-compatible services (MinIO, Backblaze B2, Cloudflare R2, DigitalOcean Spaces) are supported.

> **Electron only** — S3 sync is not available in browser/web mode.

#### Setting up (AWS S3)

1. Create an S3 bucket (or reuse an existing one).
2. Create an IAM user or role with the following permissions on the bucket:
   ```
   s3:GetObject
   s3:PutObject
   s3:HeadObject
   ```
3. Generate an **Access Key ID** and **Secret Access Key** for that user.
4. Open **Manage Workspaces → Sync**, select **S3 Storage**, and fill in the fields:

| Field | Required | Notes |
|---|:---:|---|
| Endpoint URL | — | Leave blank for AWS S3. Set to server URL for S3-compatible services, e.g. `http://localhost:9000` |
| Bucket | ✅ | S3 bucket name (e.g. `my-apilix-bucket`) |
| Region | — | AWS region (e.g. `us-east-1`). Optional for S3-compatible services |
| Prefix | — | Key prefix for the object, defaults to `apilix/` |
| Access Key ID | ✅ | AWS credential — stored encrypted on disk |
| Secret Access Key | ✅ | AWS credential — stored encrypted on disk |

5. Click **Test connection** to verify credentials, then **Push ↑** to upload. The workspace is stored at `{prefix}{workspaceId}.json` in the bucket.

#### Setting up (MinIO / S3-compatible)

1. Start MinIO or your S3-compatible service.
2. Create a bucket and generate an access key + secret.
3. Open **Manage Workspaces → Sync**, select **S3 Storage**.
4. Set **Endpoint URL** to your server URL (e.g. `http://localhost:9000`), fill in Bucket, Access Key ID, and Secret Access Key.
5. Click **Test connection** to verify, then **Save config** and **Push ↑**.

---

### HTTP Endpoint Sync

Pushes and pulls workspace JSON to/from any HTTP endpoint that accepts a JSON body — useful for a self-hosted sync service or a serverless function.

#### Expected API contract

| Operation | Method | Body / Response |
|---|---|---|
| Push | `PUT {endpoint}` | Body: `{ data, lastModified }` → any 2xx |
| Pull | `GET {endpoint}` | Response: `{ data: WorkspaceData }` or 404 |
| Timestamp | `HEAD {endpoint}` | `Last-Modified` or `X-Last-Modified` header |

#### Setting up

1. Deploy (or identify) an HTTP endpoint that implements the contract above.
2. Open **Manage Workspaces → Sync**, select **HTTP Endpoint**, and fill in the fields:

| Field | Required | Notes |
|---|:---:|---|
| Endpoint URL | ✅ | Full URL, e.g. `https://api.example.com/workspaces/prod` |
| Bearer Token | — | Sent as `Authorization: Bearer <token>` if provided |

3. Click **Push ↑** to upload or **Pull ↓** to download.

---

### Team Server Sync

Syncs with a self-hosted **Apilix team server** that provides role-based access control (RBAC) for shared workspaces. Deploy the standalone `apilix-team-server` project and follow its README for setup instructions.

#### Connecting a workspace

1. Obtain a JWT token from the team server (login endpoint or admin console).
2. Note the **Server Workspace ID** assigned to your workspace on the server.
3. Open **Manage Workspaces → Sync**, select **Team Server**, and fill in the fields:

| Field | Required | Notes |
|---|:---:|---|
| Server URL | ✅ | Base URL of the team server, e.g. `https://apilix.yourcompany.com` |
| Server Workspace ID | ✅ | The workspace ID as registered on the server (for example, a server-generated hex ID) |
| JWT Token | ✅ | Session token — RBAC is enforced server-side |

4. Use **Test connection** to verify before pushing.
5. Click **Push ↑** to upload or **Pull ↓** to sync the latest version from the server.

---

## Team Management

The Apilix team server is a self-hosted Express service available as the standalone `apilix-team-server` project. It lets multiple users share workspaces with role-based access control and runs as a separate process from the main API server.

### Roles

| Role | Pull data | Push data | Manage members | Delete workspace |
|---|:---:|:---:|:---:|:---:|
| **viewer** | ✅ | ✗ | ✗ | ✗ |
| **editor** | ✅ | ✅ | ✗ | ✗ |
| **owner** | ✅ | ✅ | ✅ | ✅ |

The workspace creator is automatically the **owner**. The bootstrap admin (see below) is also an owner globally.

### Starting the server

See the `apilix-team-server` project for full setup instructions.

Environment variables:

| Variable | Default | Description |
|---|---|---|
| `TEAM_PORT` | `3003` | Port the team server listens on |
| `TEAM_DATA_DIR` | `~/.apilix-team` | Directory where user and workspace data is stored |
| `ADMIN_EMAIL` | — | Email for the bootstrap admin user (created on first run) |
| `ADMIN_PASSWORD` | — | Password for the bootstrap admin user |

Example:

```bash
TEAM_PORT=3003 \
ADMIN_EMAIL=admin@yourcompany.com \
ADMIN_PASSWORD=changeme \
node index.js
```

The admin credentials are only used on **first run** to create the admin user. The password is hashed (bcrypt when available, SHA-512 otherwise) and the plaintext is never stored.

Data is stored as JSON files under `TEAM_DATA_DIR/team/`:

```
~/.apilix-team/team/
  users.json          ← user accounts
  workspaces.json     ← workspace metadata and member lists
  .secret             ← JWT signing secret (auto-generated, mode 600)
  data/
    {workspaceId}.json  ← workspace data blobs
```

### API reference

All routes except `/auth/login` and `/health` require a `Authorization: Bearer <token>` header.

#### Authentication

```
POST /auth/login
Body: { "email": "...", "password": "..." }
Response: { "token": "eyJ...", "user": { "id", "name", "email", "role" } }
```

Tokens are valid for **30 days**.

#### Workspaces

| Method | Path | Min role | Description |
|---|---|---|---|
| `GET` | `/workspaces` | any member | List workspaces the caller belongs to |
| `POST` | `/workspaces` | authenticated | Create a new workspace |
| `GET` | `/workspaces/:id` | viewer | Get workspace metadata |
| `DELETE` | `/workspaces/:id` | owner | Delete a workspace and its data |
| `PUT` | `/workspaces/:id/members` | owner | Add or update a member |
| `DELETE` | `/workspaces/:id/members/:uid` | owner | Remove a member |
| `GET` | `/workspaces/:id/data` | viewer | Pull workspace data |
| `PUT` | `/workspaces/:id/data` | editor | Push workspace data |
| `HEAD` | `/workspaces/:id/data` | viewer | Get `X-Last-Modified` timestamp |
| `GET` | `/health` | — | Health check |

#### Creating a workspace (curl example)

```bash
# 1. Log in and capture the token
TOKEN=$(curl -s -X POST http://localhost:3003/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@yourcompany.com","password":"changeme"}' \
  | jq -r .token)

# 2. Create a workspace
curl -X POST http://localhost:3003/workspaces \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"My Team Workspace"}'
# → { "workspace": { "id": "a1b2c3d4", "name": "My Team Workspace", ... } }

# 3. Add a member (replace USER_ID and role as needed)
curl -X PUT http://localhost:3003/workspaces/a1b2c3d4/members \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"userId":"<USER_ID>","role":"editor"}'
```

#### Connecting Apilix to the team server

1. Start the team server and note its URL (e.g. `http://localhost:3003` or your public hostname).
2. Each team member logs in to get their JWT token (via the `/auth/login` endpoint above or a future login UI).
3. In **Manage Workspaces → Sync**, select **Team Server** and enter:
   - **Server URL** — base URL of the team server
   - **Server Workspace ID** — the `id` returned when the workspace was created (`a1b2c3d4` in the example above)
   - **JWT Token** — the member's personal token
4. Click **Test connection** to verify, then **Push ↑** / **Pull ↓** to sync.
