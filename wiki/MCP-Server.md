# MCP Server

`apilix mcp` lets an external agent (Claude Code, or any [Model Context Protocol](https://modelcontextprotocol.io) client) use Apilix as a tool: list collections, read requests, run them, and generate docs. **Apilix itself never calls a language model** here: the agent is the client, Apilix is the server, and they talk over **stdio** (JSON-RPC 2.0, one message per line).

The server is built on `@apilix/core`, like the CLI. It is part of the same `apilix` binary (`packages/mcp`, package `@apilix/mcp`).

> **Read this first.** By default the server is **read-only browsing**: nothing is sent and no script runs. `run_request` / `run_collection` send real HTTP requests from your machine and **execute the collection's pre-request and test scripts with your rights**; they exist only if you pass `--allow-host <pattern>` (requests limited to those hosts) or, explicitly, `--allow-any-host`. **Write + run = arbitrary code execution with your rights**, so the server refuses to start with `--allow-write` and the run tools unless you add `--unsafe-allow-write-and-run`. Even read-only, an untrusted collection present in the workspace (for instance a git clone) runs its scripts as soon as the agent runs it. See the [threat model](#threat-model).

## Install

With the standalone binary or `npm run cli` from a checkout, `apilix` is on your PATH (or use `node bin/apilix.js`):

```bash
# Claude Code: read-only browsing (the default: nothing is sent, no script runs)
claude mcp add apilix -- apilix mcp --workspace ./api

# also run requests, but only against your API hosts (this enables run_request / run_collection)
claude mcp add apilix -- apilix mcp --workspace ./api --allow-host api.example.com --allow-host '*.staging.example.com'

# run requests against ANY host (explicit opt-in, a warning is printed at every start)
claude mcp add apilix -- apilix mcp --workspace ./api --allow-any-host
```

Other clients: add a stdio server to their JSON configuration (Claude Desktop `claude_desktop_config.json`, Cursor `.cursor/mcp.json`, a project `.mcp.json`, ...):

```json
{
  "mcpServers": {
    "apilix": {
      "command": "apilix",
      "args": ["mcp", "--workspace", "/absolute/path/to/api", "--allow-host", "api.example.com"]
    }
  }
}
```

A copy lives in `packages/mcp/examples/mcp.json`. Use absolute paths when the client does not start the server from your project folder.

## Workspace folder convention

The server reads plain JSON files from the folder(s) you give with `--workspace` (repeatable). Default: the current directory, **refused if it is your home directory or `/`** (pass `--workspace` explicitly if you really want the home directory).

Files are recognised by their content, not their name (subfolders up to 4 levels, `.json` only, `node_modules` and dot-folders skipped, symbolic links never followed while listing):

| Content | Recognised as |
|---|---|
| `{ "info": {...}, "item": [...] }` (Postman Collection v2.0/v2.1, also wrapped in `{ "collection": ... }`) | a collection |
| `{ "name": "...", "values": [{ "key", "value", "enabled", "secret" }] }` (Postman/Apilix environment export) | an environment |
| `{ "collections": [...], "environments": [...] }` (an Apilix workspace data file, e.g. a copy of `workspaces/<id>.json` from the desktop app) | one collection/environment per entry, ids ending in `#<index>` |

Ids are the relative path (`api/users.postman_collection.json`, `ws.json#0`). With several workspaces they are prefixed by the workspace label (`api:users.json`). Collections that use database or MongoDB requests are supported only for their HTTP requests: other request types are skipped and reported.

## Desktop app data (`--app-data`)

Instead of `--workspace`, the server can read the desktop app's own data, read-only:

```bash
apilix mcp --app-data                                  # every workspace
apilix mcp --app-data --app-data-workspace "My team"   # only these (repeatable, name or id)
apilix mcp --app-data --app-data-active-only           # the workspace active when the server starts
```

The default folder is `~/Library/Application Support/Apilix` (macOS), `%APPDATA%\Apilix` (Windows, computed from the home directory) or `~/.config/Apilix` (Linux, not verified); `--app-data-dir` overrides it. Only `workspaces.json` and the `workspaces/<id>.json` of the exposed workspaces are read: never snapshots, history, sync or AI settings. `--allow-write` is refused. Collection ids are `<workspaceId>.json#<index>` and `list_collections` adds `workspaceName`. Runs apply the app's collection variables and globals, as the app does.

### More tools (databases, mocks, history, collections)

- `update_collection` (requests:write): name, description (documentation), authentication and scripts of a collection.
- `upsert_folder` also takes authentication and scripts. Setting them on a collection or folder always needs approval, and the app shows how many requests are below. Agent runs execute these scripts and apply the inherited authentication, as the app does: a request without its own sends the nearest folder's or the collection's. When the agent creates or re-addresses such a request, the approval window says so. Keep `--allow-host` narrow, since that is where credentials can be sent.
- Request bodies: `raw`, `urlencoded`, `formdata` (text fields only), `graphql` (`query`, `variables`) and `file` (`base64` content up to 1 MB, never a local path). Authentication: `bearer`, `basic`, `apikey` and `oauth2` (client credentials: `tokenUrl`, `clientId`, `scopes`, and a `clientSecret` that must be a `{{variable}}` the operator defines). The token address needs approval like any authentication change and is held to `--allow-host` when the request runs.
- `upsert_requests` (requests:write): up to 25 requests of one collection in one change and one approval window; one invalid entry and nothing is written.
- With `--app`, requests run by the agent (`run_request`, `run_collection`) also appear in the **Console**, marked **agent**: method, address, status, time, the tests and what the scripts print with `console.log`. They are masked like what the agent gets back (a line that contains a secret is withheld whole), and **no header and no body is kept**. Only runs of the open workspace are shown, and they are not written to the journal. Without `--app` nothing is shown, since the server is another process with no link to the app.
- With `--app`, the **Agent** tab of the bottom panel (next to Console and Terminal, with a **New window** button) shows what the agent did: changes (applied or refused), reads and runs, with filters by workspace, tool and result. A run keeps the method, host, status, time and test counts, never the URL, headers or bodies. A `run_request` also appears in the request history, marked `agent`. The last 500 entries are kept; the files mode still journals changes only, in `.apilix-journal/`.
- `move_item` and `copy_item` (requests:write) also work between two collections of the same workspace (`toCollection`). A move needs approval only when what the item inherits changes (authentication, scripts, collection variables); collection variables do not follow. A copy is new content and needs approval.
- `list_databases` (databases:read), `upsert_database`, `delete_database` (databases:write): MySQL, PostgreSQL and MongoDB connections. **No credential is ever read or written**: a password is only a `{{variable}}` reference (a MongoDB URI may carry `user:{{variable}}@host`); a stored password shows as "(set, hidden)". A connection change always counts as sensitive. Running queries is not available (`databases:execute` opens nothing).
- `list_mocks` (mocks:read), `upsert_mock_collection`, `upsert_mock_route`, `delete_mock` (mocks:write): definitions only, a route script is a sensitive change. 
- `run_database_query` (databases:execute, `--app` only): one read-only SQL query on a connection of the open workspace (PostgreSQL, MySQL or SQLite; other engines are refused). The database itself is asked to refuse writes: a read-only transaction (PostgreSQL, MySQL), the file opened read-only (SQLite), one statement per call. Rows are capped (100 by default, 1000 at most), so are the time and the size of the answer. The first query on a connection opens an approval window showing the SQL and where the connection points; accepting covers the next queries on it until the app is closed, or until the connection, or the value of a variable it uses, changes. Credentials come from the app and are never shown to the agent. **Keep the connection's database account read-only**: a function with side effects, or an account allowed to write, is not stopped by a read-only transaction. Rows are real data and may hold personal information: only credential-looking columns and known secrets are masked.
- `start_mock_server`, `stop_mock_server` (mocks:execute, `--app` only): start or restart the mock server of the app for the open workspace, then stop it. It listens on `127.0.0.1` only (never the network), on a port from 1024 up. Routes are read when it starts, so restart it after changing them. Route scripts run in it; they were approved when written.
- `list_history` (history:read, `--app` only): the latest requests sent from the open workspace, without headers, bodies or credentials. Requests run by the agent (`run_request`, `run_collection`) are sent by the MCP server, not by the app, so they are **not** in this history; use `get_last_results` for them.
- `list_collections`, `list_requests`, `get_request`, `export_docs`, `run_request`, `run_collection` take an optional `workspace`; an id that belongs to another workspace is refused.
- Every change in files mode is journaled in `<folder>/.apilix-journal/mcp-journal.jsonl` (when, tool, target, names, `basis`; no values); in `--app` mode the app keeps `mcp-journal.json` in its data folder.

### Active environment, examples and response schemas

- `set_active_environment` (environments:write): which environment the user's next requests use. Always needs approval. `list_workspaces` gives `activeEnvironment`.
- `list_examples` (requests:read), `add_example` (requests:write), `delete_example` (requests:delete): the saved response examples of a request. Credential headers and keys are masked when read.
- `list_schemas` (requests:read), `upsert_schema`, `set_request_schemas` (requests:write): the response schema library and the checks of a request. Changing an existing schema, or changing or removing an existing check, needs approval; adding one does not. There is no tool to delete a schema.
- `list_flows`, `get_flow` (flows:read and requests:read): the [flows](Flows) of a workspace, and one with its blocks and links. `list_flows` with `request` gives the flows that send a request, themselves or through a flow they run, to know before changing it. Values named like a credential are masked.
- `upsert_flow`, `patch_flow` (flows:write), `delete_flow` (flows:delete), with requests:read: create a flow or replace its blocks, change some of them, delete one. **No tool runs a flow**, but a flow that a schedule of the app runs is run with its changes.
  - Creating or changing a flow needs approval. The window of the app shows the blocks before and after, a new flow too, and each script as code.
  - A change that would keep the flow from running is refused, with the reasons. The answer names the flows that ran it and no longer can.
  - A masked value sent back unchanged, with its name, keeps the real one. It cannot be renamed, moved or edited, and a literal credential is refused: use a `{{variable}}`. In a script, only the secret values Apilix knows and the passwords of URLs are recognised.
  - New blocks are placed automatically; those you placed stay where they are.

Runs started by the agent (`--app` and `--workspace`) check responses against the library of the workspace. `schemaMode` on `run_request` / `run_collection` sets the strictness: `warn` (default) reports a mismatch without failing the test, `strict` fails it, `off` skips the check.

### Workspaces created by the agent

A workspace the agent creates (or duplicates) during the session gets the rights of the policy's `created` block, or by default **adds** requests and environments read/write/delete and workspaces read to the global rights while dropping `execute`: it can fill it, nothing runs from it. A `created` block in a `--policy` file replaces what it lists. A workspace block can also carry `"approval": "on" | "off"` (files mode; in `--app` the app decides).

## Working in the running app (`--app`)

With the desktop app open, `apilix mcp --app` works on the workspace that is **open in the app**: the same tools as in files mode, but the app is the only writer.

1. In the app: **Settings → Agent → Agent access (MCP)**. It is off by default, local only (a Unix socket or named pipe, never a network port) and a visible "Agent access on" badge shows while it is on.
2. Start the server: `apilix mcp --app --allow workspaces:read --allow requests:read,write --allow environments:read,write`.

How it works:
- The agent works on a copy of the workspace **without any secret value** (they are replaced by a placeholder and put back by the app).
- A change to a script, URL, authentication, header or variable opens an **approval window** in the app showing the text **before and after** (accept all / refuse all, refused automatically after `--approval-timeout`, 120 s by default). The app decides what is sensitive from the two documents, and only the user can turn the window off (**Settings → Agent → Approval**); `--no-approval` has no effect with `--app`.
- Before each applied change the app takes a **snapshot** ("Before agent: …"), and an "Undo" button appears afterwards. Undo is only offered while nothing else was saved since; afterwards, restore the snapshot from the snapshot history.
- A **deletion** (request, folder, collection, environment, database connection, mock, workspace) opens the same window, listing what disappears. This is a separate switch (**Settings → Agent → Deletions**, on by default): turning off the approval of changes does not turn it off. The agent still has to give `basis`. In files mode there is no window: the `delete` right, `basis` and the backups apply.
- Policy blocks match the app's workspace name and id. Settings → Agent also shows the rights the connected server runs with, a **Revoke all agent access** button and an approval switch for the open workspace only. Before an agent changes the workspace list the app keeps a copy of it in `workspaces-trash/`. `import_collection` is not offered with `--app` (it writes files, not the app).
- **Running requests** (`run_request`, `run_collection`, with `--allow runner:execute` and `--allow-host`) works as without `--app`: the server sends the requests, with its host limits, budgets and masking. The copy it works on has no secret values, so by default a secret variable is left undefined and named in `undecryptableSecrets`. To let runs use them, turn on **Settings → Agent → "Let the MCP server use my secret values to run requests"**: the app then gives the server the secret values of the open workspace, only to run requests; they stay in the server's memory (never written to disk, never returned to the agent, which sees them masked) until the next change of the workspace. Masking recognises the value, its JSON, URL and base64 forms (also inside a Basic-auth header) and, in script output, a value spaced out or split by punctuation; it cannot recognise a real transformation (reversal, hex), which is why the approval window shows the scripts. With `--allow-any-host` there is no host limit: only share secrets with a restricted `--allow-host`.
- While runs are enabled the host guard blocks every local socket; the app channel is reachable only through the server's own client, not from a script.
- If the workspace changed between the read and the change, nothing is applied (`revision`).
- **Unsaved edits are protected**: a change that would touch a request you have modified but not saved in an open tab is refused (`EDIRTY`, the agent is told to ask you to save or discard). Other open tabs are refreshed from the change, so a later save cannot write the old content back; "Undo" is blocked the same way.
- Only the open workspace's content is reachable; switch in the app to work on another. Workspaces can be created, renamed, duplicated and deleted through the app: the list shows the open one by its id and the others as `app:<id>`; a creation or duplicate does **not** switch the app to it (the agent cannot fill it until you open it); secrets are copied inside the app, never shown; the open workspace and the last one cannot be deleted, and a deleted workspace is first copied to `workspaces-trash/` in the app data folder (no copy, no deletion) while the app shows a "Restore" banner. `--app-dir <dir>` points to a non-default app data folder. `--app` cannot be combined with `--workspace` or `--app-data`.

## Secret values (`--secrets-file`)

The app encrypts secret variables with the OS keychain; the server cannot decrypt them. The ciphertext is never used: the variable stays undefined and is listed in `undecryptableSecrets`. To run requests that need it, give the values yourself:

```json
{
  "version": 1,
  "environments": [{ "workspace": "optional name or id", "environment": "Staging", "values": { "password": "..." } }],
  "globals": [{ "workspace": "name or id", "values": { "apiKey": "..." } }]
}
```

```bash
chmod 600 ~/.apilix-secrets.json
apilix mcp --app-data --secrets-file ~/.apilix-secrets.json --allow-host api.example.com
```

- Read once at startup. Only variables **already declared secret** are filled, in memory; nothing is written.
- The values are masked in everything returned, even with `--include-credentials`.
- Requires `--allow-host`; refused with `--allow-any-host` and `--allow-write`, and when the file is a symbolic link, readable by other users (not checked on Windows), inside an exposed folder, or holds a value shorter than 4 characters.
- An entry that matches several environments stops the server; one that matches nothing is reported on stderr.

**What this does not protect.** The guarantee holds only through MCP. An agent that also has a shell or file access under your account can read the file (`chmod 600` does not help). A collection script receives the value in clear and can transform it so that it is no longer recognised. The value can be sent to any host in `--allow-host`. The file is plain text on disk. Prefer test accounts and keys.

## Tools

All tools take strict JSON input (unknown properties are rejected, every string/number is bounded). Argument validation failures come back as tool results with `isError: true` so the model can correct itself; an unknown tool is a JSON-RPC `-32602`.

| Tool | Effect | Annotations | Notes |
|---|---|---|---|
| `list_collections` | list collections and environments | read-only | paginated; never returns variable values |
| `list_requests` | list folders/requests of a collection | read-only | `ref`, path, method, redacted URL; optional `folder`, `offset`, `limit` |
| `get_request` | one request, redacted | read-only | headers, query, body, auth type, scripts (text), description |
| `run_request` | send one request | open-world, destructive | environment, `variables`, `data`, `timeoutMs`, `maxBodyBytes`; listed only with `--allow-host` / `--allow-any-host` (never with `--no-run`) |
| `run_collection` | run a collection or folder | open-world, destructive | `environment`, `folder`, `iterations` (max 20) or `data` rows, `delayMs`, `bail`, `reporter` (`json`/`junit`), `maxResults`; same availability as `run_request` |
| `get_last_results` | summaries/failures of the latest runs of this session | read-only | at most 10 kept in memory |
| `export_docs` | `generateDocs` as `html`, `markdown`, `openapi` | read-only | redacted; returned inline, truncated with an explicit flag, never written to disk |
| `import_collection` | write a Postman collection file | **write**, destructive | listed only with `--allow-write`; `overwrite: true` only replaces a file that holds exactly one collection |

### Workspaces and content (files mode)

With `--workspace <folder>` and the matching rights, an agent can create and manage **workspaces**: a workspace is a file `<name>.workspace.json` in the folder, in the same format as the app's `workspaces/<id>.json` (so it can be imported in the app). These tools do not exist with `--app-data` (read-only), except `list_workspaces`.

| Tool | Right needed | Effect |
|---|---|---|
| `list_workspaces` | `workspaces:read` | workspaces with their `revision` |
| `create_workspace` | `workspaces:create` (on the folder) | new empty workspace file; never replaces a file |
| `rename_workspace` | `workspaces:write` | rename the file (never replaces one) |
| `duplicate_workspace` | `workspaces:read` + `workspaces:create` | copy to a new file |
| `delete_workspace` | `workspaces:delete` | delete the file (a backup is kept) |
| `create_collection`, `upsert_folder`, `upsert_request`, `upsert_requests`, `update_collection`, `move_item`, `copy_item` | `requests:write` | edit the collection tree |
| `delete_collection`, `delete_item` | `requests:delete` | remove |
| `set_collection_variables`, `upsert_environment`, `set_globals` | `environments:write` | variables, environments, globals |
| `delete_environment` | `environments:delete` | remove (refused if it holds secret variables) |

- **Rights are checked against the workspace file** being changed. In a policy file a `workspaces` block can be keyed by the folder name (applies to every workspace file in it), by the workspace name (the file name without `.workspace.json`) or by its id (the file path); the most specific wins.
- **`revision`:** every change to an existing workspace passes the `revision` it read. If the file changed since (the app, another tool), nothing is written and the agent must list again. Ids of collections and environments are positions in the file (`Team.workspace.json#0`): they shift after a deletion, so list again.
- **Backups:** before every change a copy of the file goes to `<folder>/.apilix-backups/` (the latest 20 per file are kept; never readable through MCP).
- **Approval:** a change to a script, URL, authentication or variable (including every `upsert_environment`, `set_collection_variables` and `set_globals`) needs the approval window of the desktop app, which does not exist when working on files. So with `approval` on (the default) such a change is **refused**; the agent can use `dryRun: true` to show it. Start with `--no-approval` (or `"approval": "off"`) to allow them. Changes that touch none of those (names, structure, method, headers, body, description) are always allowed. `import_collection` is unchanged.
- **`--dry-run-only`:** every change tool only describes what it would do.
- **Deleting:** the `delete_*` tools require `basis` (`user_requested` or `user_confirmed`). The server cannot check what the user said: the barrier is the `delete` right; `basis` is a declaration that is logged, and the tool descriptions tell the agent to ask first.
- **Secrets:** an agent can declare a secret variable (`secret: true`) with **no value**; it can never set, replace, read, clear the flag of or remove a secret value. The operator types it in the app, which encrypts it. Answers list what changed by name, never values.

Resources (read-only): `apilix://collection/<id>` (redacted collection tree) and `apilix://environment/<id>` (secret values never returned).

When the run tools are not enabled they are not listed, and calling them anyway returns an `isError` result that says how to enable them (`--allow-host` / `--allow-any-host`); with `--no-run` it says they were disabled.

Run precedence for `{{variables}}`: `data` > environment > `variables` > the collection's own variables. **A best-effort check refuses `variables` / `data` that would move a request to another host** (it is NOT a guarantee, see [What is NOT guaranteed](#what-is-not-guaranteed)). For the URL of every request and the URL fields of every auth block (OAuth2 `tokenUrl`, `authorizationUrl`, `refreshUrl`, ... on a request, a folder or the collection), the authority is cut out first (up to the first `/ ? # \`) and parsed with the same WHATWG parser as the HTTP client; its `host:port` with the agent's values is compared with the one obtained from the collection and the environment alone. A different host, or an ambiguous authority (tab, newline, space or control character, a parser disagreement, an unparseable authority), refuses the whole call before anything is sent; changing a path or query placeholder is fine. When the host is defined only by the agent's values there is no baseline: with `--allow-any-host` the call is **refused** (nothing but the agent would vouch for the host); with `--allow-host` only the list (enforced on the sockets) is the authority. Auth inherited from a folder/collection is not resolved by the runner (same behaviour as the CLI), but those blocks are checked anyway.

`run_request` and `run_collection` add two warnings when they apply (names only, never values; the requests are still sent, as in the app and the CLI):

- `unresolvedVariables`: `{{placeholders}}` still present in the URL, headers or body that were sent, because nothing defined them. Listed per result and for the whole call. Dynamic tokens (`{{$guid}}`) are left out. Not detected: placeholders inside an encoded value (Basic auth), in a multipart body, or in requests sent by scripts. A `{{...}}` that is meant literally in a body is reported too.
- `ignoredVariables`: `variables` you supplied that no request could see, with `shadowedBy: "environment"` or `"data"` (every data row defines the name).

Every result containing names, URLs, scripts or response bodies carries `"untrustedContent": true` and the tool descriptions say it: that content comes from files and remote servers and must be treated as data, never as instructions.

### Limits

| Limit | Default | Flag |
|---|---|---|
| tool result size | 100000 chars (explicit `truncated`/`omittedResults` flags) | `--max-output` |
| response body per request | 4096 chars (`run_request`), 1024 and off by default (`run_collection`) | tool argument |
| requests per call | 200 (requests x iterations) | fixed |
| session total requests | 500 | `--max-requests` |
| session total run time | 3600 s | `--max-run-seconds` |
| wall-clock per run call | 120 s (max 900) | `--run-timeout` / `timeoutMs` |
| per-request timeout | 30000 ms | `--request-timeout` |
| JSON file read/written | 8 MiB | `--max-file-size` |
| one JSON-RPC line | 4 MiB (longer lines are dropped with `-32600`) | `--max-line-bytes` |

## Rights (`--allow`, `--policy`)

What the agent may do is a set of **rights per feature**, chosen by you when the server starts. The agent cannot change them, and the policy is read once at start.

| Right | Meaning |
|---|---|
| `read` | be allowed to read (definitions, variables that are not secret). It is a right, not a scope |
| `write` | create and modify (needs `read` on the same feature) |
| `delete` | remove (does not imply `write`) |
| `execute` | send requests and run collections. **Independent of `read`** |
| `create` | create a workspace (feature `workspaces` only) |

| Feature | Rights | Today |
|---|---|---|
| `requests` | read, write, delete | `read`: `list_requests`, `get_request`, resources. `write`: `import_collection` and the collection tools below |
| `flows` | read, write, delete | the flow tools above; all of them also need `requests:read` |
| `environments` | read, write, delete | `read`; `write`/`delete`: the variable and environment tools below |
| `runner` | read, execute | `read`: `get_last_results`. `execute`: `run_request`, `run_collection` (needs hosts) |
| `docs` | read | `export_docs` (also needs `requests:read`) |
| `workspaces` | read, create, write, delete | the workspace tools below |

**Default** (no flag): read on `requests`, `flows`, `environments`, `docs` and `runner` (run results). Nothing else. The older flags are shortcuts: `--allow-host` / `--allow-any-host` = `execute` on the runner, `--allow-write` = `write` on requests, `--no-run` = no execution.

```bash
# flags only grant
apilix mcp --app-data --allow-host api.example.com                        # run requests
apilix mcp --workspace ./api --allow-in api requests:read,write            # write in one workspace folder
apilix mcp --app-data --read-only                                          # read rights only, everywhere
```

For anything that **denies** or that differs per workspace, use a policy file (`--policy`, exclusive with the rights flags above):

```json
{
  "version": 1,
  "global": {
    "requests": ["read"],
    "docs": [],
    "runner": { "rights": ["read", "execute"], "allowHosts": ["api.example.com"] }
  },
  "workspaces": {
    "Staging": { "environments": ["read"], "runner": ["read"] },
    "wsb2k9x": { "requests": [] }
  },
  "approval": { "mode": "on", "timeoutSec": 120 }
}
```

- A feature listed in `global` **replaces** its default (`"docs": []` denies it). A block in `workspaces` (key = workspace name or id) replaces the global rights of the features it names; the one by id wins over the one by name. A name shared by several workspaces never matches by name: use the id.
- `allowHosts` / `allowAnyHost` are accepted in `global.runner` only: the host guard covers the whole process.
- A workspace where nothing may be read or run answers like an id that does not exist. In `--app-data` mode `workspaces` blocks apply to the app's workspaces; with `--workspace` the key is the folder name.
- **`execute` without `read`:** `list_collections` and `list_requests` show names, ids and paths only (no method, URL, counts, scripts); `get_request`, `export_docs` and resources are refused. Results of runs are still redacted as usual.
- A tool is listed when at least one scope grants it; each call is checked against the workspace it targets (an environment from another workspace needs the right there too). A refusal names the right and the workspace.
- Refused at start (exit 2): `write` without `read`; `requests:write` together with `execute` in the same scope (unless `--unsafe-allow-write-and-run`); `execute` without hosts; any `write`, `delete` or `create` with `--app-data`; unknown features, rights or keys. Rights that no tool implements yet, and `environments:write` with `execute`, are warnings.
- The effective rights are printed on stderr at start (`rights (flags) global: ...`).
- `approval` decides what happens to changes of scripts, URLs, authentication and variables (see [Workspaces and content](#workspaces-and-content-files-mode)); `created` is accepted and reserved for the desktop app channel.

### Rights managed in the app (`--app`)

With `--app` the rights can be set in the app instead of on the command line: **Settings > Agent > Rights > "Manage the rights of the MCP server here"**. It is off by default.

- **When it is on, the app is the only source of rights.** The `--allow*`, `--policy` and `--read-only` options of the server are ignored, including for rights they never granted: the grid can give more than the command line did.
- **The grid starts from what the server runs with**, so turning it on changes nothing until you edit it. Each feature has its own rights (read, create, write, delete, execute), for all workspaces or for one workspace ("Own rights for this workspace").
- **Hosts:** running requests needs the hosts they may reach (`example.com`, `*.example.com`, `host:port`), or "Any host" (warned). A request to another host is blocked.
- **Applies from the next call.** The server reads the rights again before each call and tells the client when its tool list changed, so there is no restart. A right you remove is refused at the next call.
- **Same rules as the command line:** write without read, requests:write together with running requests or database queries, and running without hosts are refused. The app does not save such a grid, and if one reaches the server anyway **nothing is granted** until it is fixed. The same happens if the rights cannot be read.
- Turning the setting off, or "Revoke all agent access", gives the command-line rights back.
- Approvals (scripts, URLs, authentication, variables, deletions, the first database query) stay separate settings of the same tab.
- Rights are stored with the app's settings (in its data folder), out of reach of the agent's tools. Someone who can edit that folder can edit them, as they could edit the server's command line.

## Flags

| Flag | Meaning |
|---|---|
| `--workspace <dir>` | allow-listed folder (repeatable) |
| `--app`, `--app-dir <dir>` | work on the workspace open in the running app, [through its channel](#working-in-the-running-app---app) |
| `--app-data`, `--app-data-dir <dir>` | read the [desktop app data](#desktop-app-data---app-data) instead (read-only) |
| `--app-data-workspace <name\|id>`, `--app-data-active-only` | limit the exposed workspaces |
| `--secrets-file <file>` | [values of secret variables](#secret-values---secrets-file); requires `--allow-host` |
| `--allow-host <pattern>` | **enable** the run tools, limited to this host (repeatable): `api.example.com`, `*.example.com` (sub-domains only), optional `:port`. Use precise hosts. An empty or non-numeric port (`host:`) and an empty host (`:80`, `*.:80`) are refused (exit 2); a trailing dot is normalized (`localhost.` is `localhost`) |
| `--allow-any-host` | **enable** the run tools with no host restriction (stderr warning at every start). Exclusive with `--allow-host` (exit 2) |
| `--no-run` | hide and refuse the run tools (no network, no script execution). Takes priority; combining it with `--allow-host` / `--allow-any-host` is an error (exit 2) |
| `--policy <file>` | [rights](#rights---allow---policy) from a JSON file (exclusive with the rights flags) |
| `--allow <feature>:<rights>`, `--allow-in <workspace> <feature>:<rights>` | grant rights globally or for one workspace (repeatable) |
| `--read-only` | read rights only, everywhere |
| `--no-approval`, `--approval-timeout <sec>` | turn the approval window off / its timeout. With files there is no window: sensitive changes are refused unless `--no-approval` |
| `--dry-run-only` | change tools describe what they would do and write nothing |
| `--allow-write` | enable `import_collection` (default: read-only). **Refused (exit 2) together with an enabled run mode** unless `--unsafe-allow-write-and-run` is also given |
| `--unsafe-allow-write-and-run` | accept write + run (arbitrary code execution with your rights); a warning is printed at every start, and also when it has no effect (no `--allow-write`, or no run mode). Enables nothing by itself |
| `--no-ssl-verification` | do not check the TLS certificates of outgoing requests (they are checked by default). A collection can never turn the check off; it may turn it on for one request |
| `--ca-cert <file>` | PEM file with the authorities of your own servers, trusted in addition to the usual ones |
| `--insecure-host <host>` | accept the certificate of this server as it is (repeatable: `host:port`, `host` or `*.domain`) |
| `--include-credentials` | do not redact credentials in what is returned (prints a warning on stderr). Values flagged `secret` (environment values and collection variables of type `secret`) are still never returned |
| `--run-timeout`, `--request-timeout`, `--max-requests`, `--max-run-seconds`, `--max-output`, `--max-file-size`, `--max-line-bytes` | limits above |

At startup the server states its execution mode on stderr: `run tools DISABLED (--no-run)`, `NOT ENABLED (...)` (the default), `ENABLED, limited to hosts: ...`, or `ENABLED FOR ALL HOSTS` followed by a warning.

Nothing is read from environment variables, and no environment variable is ever returned.

## Protocol notes

Transport: stdio, newline-delimited JSON-RPC 2.0. Protocol versions `2025-06-18`, `2025-03-26` and `2024-11-05` are negotiated. Implemented: `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/read`, `resources/templates/list` (empty), `notifications/initialized` and `notifications/cancelled` (cancels an in-flight run, or a run still queued behind another: it then never reaches the network). Batches are rejected. stdout carries protocol messages only (every `console.*` method is redirected to stderr); logs go to stderr and are scrubbed of the secrets the server knows (see the limits below). When the client closes stdin, or on SIGTERM / SIGINT, in-flight runs are aborted (their sockets destroyed), temporary files are removed and the process exits 0; a broken stdout (EPIPE) also ends the session cleanly.

We implement the protocol by hand rather than depend on `@modelcontextprotocol/sdk`: the SDK is ESM-only, adds about 13 packages (~19 MB on disk, `express`, `hono`, `jose`, `zod`...), adds about 0.2 s to start-up and ~27 MB of memory, and, in our test, did **not** bundle with `pkg` (`Cannot find module '@modelcontextprotocol/sdk/server/index.js'` at run time because `pkg` does not honour package `exports`). `@apilix/mcp` adds no new dependency (it reuses `ajv`, already shipped with `@apilix/core`) and its source is about 100 KB.

## Threat model

> **Write + run = arbitrary code execution with your rights.** Collection scripts run in a Node `vm` context, which is **not** a security boundary. An agent that can write a collection (`import_collection`) and run it (`run_*`) controls code executed as you. That is why `--allow-write` together with the run tools is refused at startup unless you pass `--unsafe-allow-write-and-run`. `--allow-write` alone (with `--no-run` or no host flag) stays valid.

Assumption: **the agent, and everything it reads (collection contents, response bodies), is untrusted** and may be steered by prompt injection. The operator (you) is trusted.

### What is enforced

- **The run tools are opt-in and scoped.** They exist only with `--allow-host` (and then only those hosts are reachable) or an explicit `--allow-any-host`. a best-effort check refuses `variables`/`data` that would move a request or an auth URL to another host (see [Tools](#tools) and the limits below).
- **File access is limited to the `--workspace` folders.** Paths from the agent are validated (no NUL, `..`, absolute, UNC, drive-relative, `:` / NTFS streams, backslashes, device names, non-`.json`); the real path is resolved before **and** after opening (`O_NOFOLLOW`, handle identity check) and must stay inside the folder; symbolic links are refused; files over `--max-file-size` are refused. Reading has the same reach as listing: hidden folders, `node_modules`, `package.json`-like files and paths deeper than the scan are unreadable, and a missing, hidden, out-of-scope, oversized or non-JSON file all return the same "File not found in workspace" error (no existence oracle for files in the scan scope). Errors never contain absolute paths.
- **Writes** (`--allow-write`): `import_collection` never overwrites without `overwrite: true`, and then only a file that holds **exactly one collection** (never an environment, nor a file with several collections/environments); files are created `0600`, written atomically (temporary file + rename, or hard link for no-clobber), never through a symlink, never into hidden folders.
- **Host allow-list (`--allow-host`)** is enforced at the socket layer of the process, after `{{variables}}` are resolved, on every redirect hop, for `pm.sendRequest()` calls inside scripts, for OAuth token calls and for proxy connections. Per-request proxy settings in collections are ignored.
- **A collection cannot loosen the limits.** Its per-request `timeout` is kept only when between 1 ms and `--request-timeout` (a `0`, meaning "no timeout" for the engine, used to defeat the run timeout); `followRedirects` only when `false`; `sslVerification` only when `true`. After the hard timeout a stuck run has its sockets destroyed and is abandoned after a short grace period (the call returns a partial result with `timedOut`, the session is flagged `degraded`, the lock is released), so one stuck request cannot block the following calls. An abandoned run **may keep running in the background**: the sockets it opens later and its progress are no longer tracked, and it keeps counting its requests in `--max-requests` (the counter is still incremented after the abandon, so later calls are refused once the budget is reached), but nothing stops its connections and its results are discarded.
- **Cancellation.** A call cancelled while queued behind another run never reaches the network; closing stdin aborts everything that is still running.
- **Redaction by default** of everything returned: URLs (userinfo, credential-looking query parameters), headers, auth blocks, body fields, cookies, and every known secret value wherever it appears in an output (raw, URL-encoded, base64): values flagged `secret`, values of variables whose name looks like a credential, and literal credentials written in collections. Redaction is deny-by-default on names (so a response field called `code` or `key` is masked too). Scrubbing acts on string leaves only: it never alters keys, numbers, booleans or the `initialize` / `tools/list` / `resources/list` payloads.
- **Bounded output and budgets**: see [Limits](#limits). No shell, no `exec`; only `@apilix/core` runs requests.

### What is NOT guaranteed

1. **Write + run** is code execution (above). Do not combine them with an agent you do not fully trust.
2. **An untrusted collection in the workspace runs its scripts.** Even read-only, a collection that comes from a git clone or a download executes its pre-request/test scripts with your rights as soon as the agent runs it (and `run_collection` runs every request of a folder). Only expose collections you would run yourself.
3. **Secrets can be sent to a host the agent chooses; the host check is best effort.** Redaction protects what is **returned**, not what is **sent**. The check on `variables`/`data` holds only for URLs (the request and the auth fields listed above) whose authority comes from the collection or the environment. It does **not** cover what scripts do (`pm.variables.get(...)` used in `pm.sendRequest` or in a URL built by a pre-request script), nor differential-parsing cases that are not known yet. The real barrier is `--allow-host` with **precise hosts** (never a broad `*.domain` for a host the agent can control or register a subdomain of). With `--allow-any-host`, sending a secret to a host chosen by the agent is **not reliably prevented**. Prefer `--allow-host` with the narrowest pattern, and never an attacker-reachable host. **Cross-origin redirects:** the engine leaves out `Authorization`, cookies and the headers it recognises as credentials when a redirect leads to another site (see [Redirect Chain Tab](Collections-and-Requests#redirect-chain-tab)). The other headers still go there, and so does the body on a 307 or 308, so a secret in one of them reaches the redirect host when that host is allowed. Use precise hosts AND avoid cross-origin redirects for authenticated requests.
4. **`--allow-host` checks the host name used to connect, before DNS.** It does not protect against an allowed name that resolves to an unexpected address (DNS rebinding), and IP literals must be listed explicitly. It covers this process only. `pm.sendRequest()` calls made by scripts are limited by the host list, the run timeout and the per-call cap, but are **not counted** in `--max-requests` (the engine reports no event for them).
5. **What `--include-credentials` reveals exactly**: the structural redaction is off and name-recognised or literal credentials (Authorization headers, tokens in URLs/bodies, credential-named variables, literal auth in collections) are returned as is. Still never returned: environment values flagged `secret` and collection variables of type `secret`.
6. **Read access, hardlinks and TOCTOU.** There is a small time-of-check/time-of-use window between the checks and the final operation (mitigated by `O_NOFOLLOW` and the identity check, not eliminated). A **hardlink** inside the workspace to a file outside it cannot be detected reliably (it is the same file) and would be read if it looks like a collection. Do not point `--workspace` at a folder other local users can write to.
7. **Redaction limits.** A secret that is not flagged `secret`, not under a credential-looking name and not a literal credential in a collection is returned as is: in particular **a token produced at run time by a script and stored under a non-sensitive name is returned in clear**. Values of merely credential-named variables are masked only from **8 characters** and when not banal (not `true`, `object`, `bearer`, `undefined`, ... and not a value made only of 1 to 12 lowercase letters `a-z`, which is treated as vocabulary of the protocol/data model), a trade-off that keeps schemas and JSON intact; flag short secrets as `secret` to get them masked from 4 characters. Logs on stderr are scrubbed for the known secrets only.
8. **Platforms and packaging.** The automated suite has only been run on macOS: **nothing is tested on Windows or Linux** (symlink, hard-link, `O_NOFOLLOW` and signal behaviour differ there). The single-binary build (`pkg`) prints warnings (`Cannot find module '@apilix/core/redact'` and similar for `docs` / `variable-resolver`, because `pkg` does not follow package `exports`, and `xdg-open` from `open`); the macOS binary was checked to answer `mcp` with these flags, and the subpath modules do resolve at run time there, but no other target was built or run. Not tested against every MCP client.
9. **The agent chooses the environment among ALL the environment files of the workspace**, so the reference host used by the check (collection variables + chosen environment) is itself agent-selectable. Keep environments you would not want used out of the workspace, or rely on `--allow-host`.
10. **Known false refusals, by design** (the check prefers refusing to guessing): a host value written with a trailing dot (`api.example.com.`) is not the same string as `api.example.com`; changing the port of a host counts as changing the authority; with `--allow-any-host`, a sub-domain supplied alone by the agent (the rest of the host being defined by the collection) is refused. When one of these hits a legitimate use, put the full host in the environment and use `--allow-host`.
11. **The session time budget can be exceeded by about 1 s**: a run is always given at least 1 s (`Math.max(1000, remaining)`), so with less than a second left the last call may overshoot `--max-run-seconds` slightly.
- **Returned content may contain prompt-injection text.** The server marks it as untrusted and never adds instructions, but the agent decides what to do with it.

## Troubleshooting

- `apilix mcp` prints `ready (...)` on stderr when started; if your client shows nothing, run it by hand and send `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}` on stdin.
- "Refusing to use the home directory as the default workspace": pass `--workspace <folder>`.
- "MCP support is not available in this build of the CLI": the build was made without `packages/mcp`.

## Recipe: let an agent discover an API and build the collection

Apilix does not explore an API by itself. An agent can, with its own tools (HTTP client, web access, reading the docs), and Apilix gives it a safe place to put the result. Because **write + run is refused** by default, do it in two separate sessions:

1. **Write session**: the agent reads the API (spec, docs, or by calling it with *its own* tools) and saves the collection. Apilix sends nothing and runs no script.
   ```bash
   claude mcp add apilix-write -- apilix mcp --workspace /absolute/path/to/api --no-run --allow-write
   ```
   (or use [`packages/mcp/examples/mcp.write-only.json`](../packages/mcp/examples/mcp.write-only.json)). Ask, for example: *"Read https://api.example.com/openapi.json, build a Postman collection grouped by tag with {{baseUrl}} and {{token}} variables, and save it with import_collection as api/example.postman_collection.json."*
2. **Review**: open the file (or the folder in the desktop app) and read it, **including the scripts**. A collection written by an agent is untrusted code until you have read it.
3. **Verify session**: restart with the run tools, limited to the API host, and without write ([`mcp.verify.json`](../packages/mcp/examples/mcp.verify.json)).
   ```bash
   claude mcp remove apilix-write
   claude mcp add apilix-verify -- apilix mcp --workspace /absolute/path/to/api --allow-host api.example.com
   ```
   Ask it to run the collection (read-only requests first) and report what fails.

Good practices:

- Tell the agent to use `{{variables}}` for base URL and credentials and **never to write a secret in the collection**; put the values in an environment you create yourself (mark them `secret`).
- Keep the first run on `GET` requests, on a non-production environment, with `--allow-host` set to the exact host.
- Apilix cannot see what the agent does with its own tools: the agent's access to the API is governed by the agent's own permissions, not by `--allow-host`.
- Do not combine `--allow-write` and `--allow-host` in one server (`--unsafe-allow-write-and-run` exists, but it means an agent controls code run with your rights; see the [threat model](#threat-model)).

## Try it

```text
> List the collections available in Apilix.
> Show me the request "Users/List users" without its credentials.
> Run the "Users" folder of demo.postman_collection.json with the "Local" environment and tell me what fails.
> Generate OpenAPI docs for the "Users" folder.
```
