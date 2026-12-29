# Security and Encrypted Data

Apilix is designed to keep your credentials, tokens, and secrets safe at rest and in transit. This page covers every security layer in the application — from how sensitive environment variables are stored on disk to how TLS certificates are verified when making requests.

---

## Table of Contents

- [Security and Encrypted Data](#security-and-encrypted-data)
  - [Table of Contents](#table-of-contents)
  - [Secret Environment Variables](#secret-environment-variables)
    - [Marking a variable as secret](#marking-a-variable-as-secret)
    - [What the secret flag does — and does not — protect](#what-the-secret-flag-does--and-does-not--protect)
  - [Secret Global Variables](#secret-global-variables)
  - [UI Secret Masking](#ui-secret-masking)
    - [What gets masked](#what-gets-masked)
    - [Which values are considered secrets](#which-values-are-considered-secrets)
    - [Important scope note](#important-scope-note)
    - [Turning masking off](#turning-masking-off)
  - [OS Keychain Encryption (Electron)](#os-keychain-encryption-electron)
    - [Key properties](#key-properties)
    - [What happens when decryption fails](#what-happens-when-decryption-fails)
  - [Browser Mode Limitations](#browser-mode-limitations)
  - [Database and Sync Credentials](#database-and-sync-credentials)
  - [Remote Data Encryption](#remote-data-encryption)
    - [How it works](#how-it-works)
    - [Shared workspaces](#shared-workspaces)
  - [TLS and SSL Verification](#tls-and-ssl-verification)
    - [SSL verification setting](#ssl-verification-setting)
    - [Per-request SSL control (OAuth token endpoints)](#per-request-ssl-control-oauth-token-endpoints)
    - [HTTPS agents](#https-agents)
  - [OAuth 2.0 Security](#oauth-20-security)
    - [PKCE (Proof Key for Code Exchange)](#pkce-proof-key-for-code-exchange)
    - [Token storage](#token-storage)
    - [Automatic token refresh](#automatic-token-refresh)
  - [S3 Presigned URLs](#s3-presigned-urls)
  - [Electron Security Model](#electron-security-model)
  - [Script Sandbox Isolation](#script-sandbox-isolation)
  - [File System Path Protection](#file-system-path-protection)
  - [Proxy and Traffic Interception](#proxy-and-traffic-interception)
  - [MongoDB Connection Registry](#mongodb-connection-registry)
    - [What is encrypted](#what-is-encrypted)
    - [Connection API validation](#connection-api-validation)
    - [Introspect endpoints](#introspect-endpoints)
    - [Rotating the encryption key](#rotating-the-encryption-key)
    - [Browser mode](#browser-mode)
  - [Security Best Practices](#security-best-practices)

---

## Secret Environment Variables

Any environment variable value can be marked as **secret**. Secret variables are:

- Displayed as `••••••••` in the environment editor and the quick-panel.
- Encrypted on disk using the OS keychain before being written to `workspaces/<id>.json`.
- Decrypted transparently when the workspace is loaded, so they are available to requests and scripts as normal.

### Marking a variable as secret

1. Open **Environments** in the sidebar (or the quick-panel via the environment selector in the toolbar).
2. Add or edit a variable row.
3. Click the **lock icon** (🔒) next to the value field to toggle the secret flag.
   - Orange lock = secret (encrypted at rest).
   - Grey lock = plain (stored as-is).
4. Click **Save**.

> **Tip:** Use secret variables for tokens, passwords, API keys, and any other value you would not want visible in a screenshot or a shared screen.

### What the secret flag does — and does not — protect

| Scenario | Protected? |
|---|---|
| Value written to disk in Electron | ✅ Encrypted via OS keychain |
| Value in memory (Redux state) at runtime | ❌ Plain — required for request execution |
| Value written to localStorage in browser mode | ❌ No encryption available |
| Value transmitted during remote sync | ⚠️ Only if **Encrypt remote data** is enabled — see [Remote Data Encryption](#remote-data-encryption) |
| Value visible in request history / console | ✅ Redacted by default when **Mask secret variable values** is enabled |

---

## Secret Global Variables

Global variables can also be marked as **secret** from the Globals panel using the lock icon on each row.

Secret global variables follow the same protection model as secret environment variables:

- Masked in the Globals editor by default.
- Encrypted on disk in Electron using OS keychain-backed `safeStorage`.
- Included in UI redaction when **Mask secret variable values in console, logs, and history** is enabled.

Like environment secrets, secret globals are still resolved normally at runtime and sent in requests where referenced.

---

## UI Secret Masking

Apilix can redact known secret values in user-facing logs to reduce accidental exposure during demos, screenshots, and screen sharing.

### What gets masked

When **Mask secret variable values in console, logs, and history** is enabled (default), Apilix replaces matching secret values with `••••••••` in:

- Console row URL
- Console request details (URL, request headers, request body)
- Console script log lines
- Request History URL rows
- Console pop-out window (including live updates)

### Which values are considered secrets

Redaction values are built from:

- Secret rows in the **active environment** (enabled rows only)
- Secret **global variables**

Rows/values are included only when they are:

- Marked secret (lock enabled)
- Enabled (for environment rows)
- At least 4 characters long

### Important scope note

Masking is a UI redaction layer. It does not change the underlying request/response data used by execution, scripts, exports, or sync.

### Turning masking off

Open **Settings → Requests** and disable **Mask secret variable values in console, logs, and history**.

---

## OS Keychain Encryption (Electron)

When running as a desktop app, Apilix uses Electron's `safeStorage` API to encrypt and decrypt secret values. This API delegates to the platform's native keychain:

| Platform | Keychain backend |
|---|---|
| macOS | Keychain Services |
| Windows | DPAPI (Data Protection API) |
| Linux | libsecret / Gnome Keyring |

Encrypted values are stored as **base64-encoded ciphertext** inside the JSON workspace files. The encryption key is tied to the OS user account — encrypted data cannot be decrypted on a different machine or by a different OS user.

### Key properties

- The encryption key is managed by the OS, not by Apilix.
- No passphrase is required from the user for local encryption.
- Reinstalling Apilix or resetting the OS keychain will make previously encrypted values unrecoverable. Back up plain-text copies of critical secrets before reinstalling.

### What happens when decryption fails

If `safeStorage` cannot decrypt a value (e.g., after an app reinstall or machine migration), Apilix logs a warning and returns the raw ciphertext as a fallback. The variable will appear with garbled content — this is intentional to surface the problem rather than silently losing data.

---

## Browser Mode Limitations

When Apilix runs in a browser (no Electron wrapper), `window.electronAPI` is absent and the `safeStorage` API is not available. In this mode:

- Secret variable values are stored in `localStorage` **without encryption**.
- Sync credentials and database passwords are stored in `localStorage` in plaintext.
- No OS keychain integration is available.

**Browser mode is intended for development and evaluation only.** Use the desktop (Electron) build for any work involving real credentials or sensitive data.

---

## Database and Sync Credentials

Since beta.40, the desktop app encrypts these values with `safeStorage` before writing them, like secret variables:

| Saved in | Encrypted |
|---|---|
| Database connections (`workspaces/<id>.json`) | passwords, secret access keys, session tokens, and a connection URI that carries a password |
| Sync settings (`sync-config.json`) | access keys, tokens, the remote passphrase, and an address that carries a password or a token |
| Snapshots, deleted workspaces kept in `workspaces-trash`, and the copies in `localStorage` | the same values |
| Backups protected by a passphrase | database credentials too, with the passphrase |

A value that is only a `{{variable}}` is not a credential and stays readable, like host names, user names and database names.

**Files saved by an older version** are converted once, a few seconds after the first start. An older version of Apilix does not read the converted values: after going back to it, enter the passwords again. It also refuses a backup made with beta.40 or later. The CLI cannot use the credentials of a workspace file of the app given to `--databases`: write them in a file of your own, or use a `{{variable}}`. The browser engine may keep a previous copy of `localStorage` in its own files for a while: to be sure that a password saved before beta.40 is of no use, change it.

**When the values cannot be read** (data folder copied from another computer, access to the keychain refused), Apilix shows a warning in the Databases and Sync tabs, keeps the values as they are and does not send them to the sync server. Enter them again; for databases and variables, you can also restore a backup made on the other computer; for a shared workspace, import a new share file.

**After an update on macOS**, the system may ask again for access to the Apilix item of your keychain, because each version has a different signature. Click **Always Allow**, or the saved values cannot be read.

**When the system does not encrypt** (access to the keychain refused, some Linux desktops without a keyring), values already encrypted stay so, new ones are saved as they are, and the Environments, Databases and Sync panels say it.

Not covered: what a sync sends to the remote (see [Remote Data Encryption](#remote-data-encryption)), including the local copy of a Git remote in `git-sync`; tokens typed in the authorization of a request (use a secret variable); the proxy address and client certificates in the settings.

In browser mode, sync and database credentials are stored in `localStorage` as plaintext.

---

## Remote Data Encryption

When syncing a workspace to a remote store (S3, MinIO, HTTP backend, Git, or team server), you can enable **Encrypt remote data** to protect the workspace payload at rest on the remote side.

### How it works

1. In the **Sync** panel, enable the **Encrypt remote data** toggle.
2. Enter a **passphrase**. This passphrase is used as the encryption key — it is never sent to the remote; only you (and anyone you share the passphrase with) can decrypt the data.
3. When Apilix pushes a workspace, the JSON payload is encrypted with the passphrase before upload.
4. When Apilix pulls, the ciphertext is decrypted locally using the stored passphrase.

> **Important:** If you lose the passphrase, the remote data cannot be recovered. Store it in a password manager.

### Shared workspaces

When sharing a workspace with team members via a share link or team sync, the receiving user imports the workspace and is prompted for the passphrase if the workspace was encrypted. Apilix marks imported encrypted workspaces with an `importedEncrypted` flag so the UI can prompt for the passphrase at the right time.

---

## TLS and SSL Verification

### SSL verification setting

Apilix checks the certificate of every HTTPS and gRPC server it calls: requests, redirects, `apx.sendRequest()` in scripts and OAuth 2.0 token calls. When a certificate cannot be trusted, nothing is sent, and the response shows the server and the reason.

> Up to 1.0.0-beta.40 certificates were **not** checked by default. The first start of a newer version turns the check on, also when it was off: older versions saved "off" for everyone, so it cannot be told from a choice. If you turn it off afterwards, it stays off.

The trusted authorities are:

1. **Node's built-in Mozilla CA bundle**
2. **The authorities added to your system** (macOS Keychain, Windows store, Linux files), for example the one of your company or of `mkcert` (from source, this needs Node.js 22.15 or later)
3. The file named by `NODE_EXTRA_CA_CERTS`
4. Your [custom CA certificates](Settings-and-Configuration#custom-ca-certificate)

### Servers with a self-signed certificate

![A refused certificate, with Trust this server](images/security-certificate-refused.png)

Click **Trust this server** in the notice of the response, the Runner or the load test. Only this server and port are concerned; a redirect to another server is still checked. The list is in **Settings → Requests → Trusted servers**. It is kept on this computer, never in a collection.

A trusted server is not checked at all: someone on the network could take its place. For a server that you do not reach locally, add its authority to the custom CA certificates instead.

### Turning the check off

**Settings → Requests → SSL certificate verification** turns it off for every server. The settings of a request and of an OAuth 2.0 configuration can turn it on or off for themselves; a collection that you import can hold such a setting. Trusted servers are accepted in any case.

### Command line

`apilix run` and `apilix load` check certificates too: use `--ca-cert` or `NODE_EXTRA_CA_CERTS` to add an authority, `--insecure-host <host:port>` to accept one server, or `--no-ssl-verification`. The [MCP server](MCP-Server) has the same options.

---

## OAuth 2.0 Security

Apilix implements several security measures for OAuth 2.0 flows:

### PKCE (Proof Key for Code Exchange)

The Authorization Code flow with PKCE is supported. Apilix:

1. Generates a cryptographically random **code verifier** (128 characters from the unreserved character set, using `crypto.randomInt`).
2. Derives the **code challenge** by SHA-256 hashing the verifier and base64url-encoding the result.
3. Sends only the challenge to the authorization server; the verifier never leaves the client until the token exchange step.

### Authorization Code without PKCE (legacy providers)

For providers that do not support PKCE, Apilix offers the **Authorization Code (no PKCE)** grant type. Because there is no PKCE binding between the authorization request and the token exchange, this flow enforces a mandatory **Client Secret** — the secret authenticates the application at the token endpoint, compensating for the absent verifier.

- `code_challenge` and `code_challenge_method` are **not** sent to the authorization server.
- The `code_verifier` is **not** sent during token exchange.
- A missing or blank `clientSecret` is rejected with an error before any request is made.

Use the PKCE variant wherever the provider supports it.

### Token storage

Access tokens and refresh tokens are stored within the collection/request auth configuration in the workspace data. If the variable holding the token is marked as **secret**, it is encrypted on disk. For maximum security, store OAuth tokens in secret environment variables and reference them via `{{variableName}}` in the auth configuration.

### Automatic token refresh

Apilix automatically refreshes expired tokens before executing a request when:

- A **refresh token** is available (any grant type).
- The grant type is **client_credentials** (a new token is fetched directly).

If a token cannot be refreshed (e.g., for an Authorization Code flow where the user has not yet authorized), Apilix surfaces an explicit error rather than silently sending an unauthenticated request.

---

## S3 Presigned URLs

When using S3 or MinIO as a sync backend, Apilix generates **short-lived presigned URLs** in the Electron main process rather than exposing your AWS/MinIO credentials to the renderer process. This means:

- The `accessKeyId` and `secretAccessKey` are never passed to renderer-side JavaScript.
- Presigned URLs expire after **60 seconds**, limiting the window of exposure if a URL is intercepted.
- Supported operations are restricted to `GET`, `PUT`, and `HEAD` — arbitrary S3 operations cannot be requested.

---

## Electron Security Model

The Apilix desktop app enforces Electron's recommended security settings:

| Setting | Value | Effect |
|---|---|---|
| `nodeIntegration` | `false` | Renderer process cannot access Node.js APIs directly |
| `contextIsolation` | `true` | Renderer and preload script run in separate JavaScript contexts |
| `devTools` | Disabled in production | DevTools are off in packaged builds by default |

The renderer communicates with the main process only through the `contextBridge`-exposed `window.electronAPI` object, which provides a narrow, audited API surface. The main process limits what the page can ask (see [File System Path Protection](#file-system-path-protection)).

External `http://` and `https://` links opened within the app are redirected to the system browser via `shell.openExternal` instead of opening in a new Electron window — preventing arbitrary web content from gaining access to the Electron context. The app window never shows another page, and the native functions answer only to the app's own page.

---

## Script Sandbox Isolation

Pre-request and test scripts, MongoDB scripts and mock route scripts each run in a V8 context of their own, created for that script and thrown away after it. The API they see (`apx`, `db`, `Buffer`, `crypto`...) is built inside that context, and only text is exchanged with the app: a script holds no object of the app. The sandbox:

- Does not expose Node.js built-in modules (`fs`, `child_process`, `net`, etc.) to script code.
- Provides a controlled `crypto` object (the Web Crypto API) for hashing and signing operations.
- Limits `apx.sendRequest()` calls to HTTP/HTTPS requests only, using a dedicated Axios instance.
- Surfaces test failures and assertion errors back to the response viewer without crashing the server process.

Scripts can read and write environment variables, globals, and collection variables via the `apx.*` API, but they cannot access the file system, spawn processes, or interact with other OS resources.

A sandbox lowers the risk of a script you did not write; it does not make it harmless. Within its API a script can still send requests to the allowed domains and use your database connections, so review imported scripts before you enable them. In the [web version](Web-Version), scripts run in a Worker of the browser instead.

---

## File System Path Protection

The page of the desktop app does not choose freely what the native side does:

- **Data folder:** it reads, writes and deletes only its own files (settings, workspaces, sync, snapshots...). The other files of the folder, such as the access of agents, are out of its reach.
- **Other files:** it reads or writes only a file or a folder that you picked in a native dialog since the app started.
- **Browser capture:** Chrome, Chromium, Edge and Brave start from their usual place. For any other program, Apilix asks you once in a native window.
- **Terminal:** Apilix asks you once, the first time a terminal is opened, because a terminal can run any command.

Your answers are kept in `native-approvals.json` in the data folder. Delete that file to be asked again.

---

## Proxy and Traffic Interception

Apilix supports routing all outgoing requests through an HTTP/HTTPS proxy (**Settings → Proxy**). This is useful for:

- Corporate proxy servers that require authentication.
- Security research tools such as Burp Suite or OWASP ZAP for inspecting traffic.

When using an intercepting proxy for security testing, add the authority of the proxy to the [custom CA certificates](Settings-and-Configuration#custom-ca-certificate), or turn **SSL certificate verification** off (Settings → Requests). Do not use this combination against production systems.

The `noProxy` list lets you exclude specific hostnames (e.g., `localhost, .internal.corp`) from proxy routing so that local services are not accidentally routed through the proxy.

---

## MongoDB Connection Registry

Named MongoDB connections are stored in an AES-256-GCM encrypted file on disk:

- **Path:** `~/.apilix/mongo-connections.enc.json`
- **Encryption key:** Derived from the `APILIX_MONGO_SETTINGS_KEY` environment variable if set, otherwise derived from the system hostname. Set `APILIX_MONGO_SETTINGS_KEY` to a stable secret in production environments to survive hostname changes.
- **Auth tag:** Each record includes a 12-byte random IV and a GCM authentication tag, ensuring integrity verification on read.

### What is encrypted

| Field | Encrypted? |
|---|---|
| Connection URI (may contain password) | ✅ Yes — entire file is encrypted at rest |
| Connection name / alias | ✅ Yes |
| Database default | ✅ Yes |
| Connection list (names only, no URIs) returned by `GET /api/mongo/connections` | ❌ No — only metadata; URIs are never returned over the API |

### Connection API validation

`POST /api/mongo/connections` enforces strict input validation before writing to disk:

- `id` must match `^[a-z0-9_-]{1,64}$`.
- Reserved IDs (`__proto__`, `prototype`, `constructor`) are rejected.
- `uri` must use `mongodb://` or `mongodb+srv://`.

`DELETE /api/mongo/connections/:id` and `POST /api/mongo/connections/:id/test` reject malformed IDs with HTTP 400.

### Introspect endpoints

The `POST /api/mongo/introspect/databases` and `POST /api/mongo/introspect/collections` endpoints accept either a direct MongoDB URI (`uri`) or a named connection reference (`connectionId`) and contact the target server on behalf of the Apilix server process. To limit misuse as an SSRF vector, both endpoints enforce:

- The URI **must** use the `mongodb://` or `mongodb+srv://` scheme. Requests with any other scheme (e.g. `http://`, `file://`) are rejected with HTTP 400.
- `connectionId` must match `^[a-z0-9_-]{1,64}$`; malformed IDs are rejected with HTTP 400.
- Unknown named connection IDs return HTTP 404.
- Upstream MongoDB connectivity/auth errors are mapped to HTTP 502 (input is valid, upstream failed).
- These endpoints are intended for use only by the Apilix UI on `localhost`. Do **not** expose the Apilix server port (`3001`) to the public internet.

### Rotating the encryption key

1. Export your connections by calling `GET /api/mongo/connections` and noting the IDs and names (URIs are not included).
2. Re-add each connection via `POST /api/mongo/connections` with the new `APILIX_MONGO_SETTINGS_KEY` set.
3. The old encrypted file is overwritten with the new key on the first write.

### Browser mode

Named MongoDB connections are stored via the same server-side API in both Electron and browser (web app) mode. The encryption key derivation is the same; however, in browser mode the key is derived from the server's hostname, not the user's OS keychain.

---

## Security Best Practices

| Recommendation | Why |
|---|---|
| Use the **desktop (Electron) build** for real credentials | Browser mode stores secrets in plaintext localStorage |
| Mark all tokens and passwords held in variables as **secret** | Encrypts them on disk via the OS keychain |
| Enable **Encrypt remote data** when syncing to shared storage | Protects your workspace if the remote store is compromised |
| Store a **passphrase backup** in a password manager | Remote encrypted data is unrecoverable without the passphrase |
| Keep **SSL certificate verification** on, and trust only your own local servers | Protects against someone intercepting real traffic |
| Keep secret values in **environment variables** rather than hardcoded in requests | Prevents accidental exposure in shared collections or exports |
| Rotate secrets stored in environments after sharing a collection export | Exports may include environment values depending on export options |
