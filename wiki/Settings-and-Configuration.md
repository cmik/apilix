# Settings and Configuration

The **Settings** modal provides global configuration for Apilix. Changes take effect immediately and are persisted at the app level across workspaces.

Open it by clicking the gear icon (⚙️) in the bottom-left corner of the Activity Bar, or via the keyboard shortcut **⌘,** / **Ctrl+,**.

---

## Table of Contents

- [Settings and Configuration](#settings-and-configuration)
  - [Table of Contents](#table-of-contents)
  - [Appearance](#appearance)
  - [Requests](#requests)
  - [Custom CA Certificate](#custom-ca-certificate)
  - [Client Certificates (mTLS)](#client-certificates-mtls)
  - [Proxy](#proxy)
  - [CORS](#cors)
  - [About](#about)
  - [MySQL without TLS](#mysql-without-tls)
  - [Closing the desktop app](#closing-the-desktop-app)
  - [Settings Reference](#settings-reference)

---

## Appearance

![Settings — Appearance tab](images/settings-appearance.png)

**Theme**

Choose how Apilix renders its UI:

| Option | Behaviour |
|---|---|
| 🌙 **Dark** | Dark slate theme (default) |
| ☀️ **Light** | Light theme |
| 🖥 **System** | Follows your OS light/dark preference |

**Request layout**

| Option | Behaviour |
|---|---|
| ⬜ **Stacked** | The response appears below the request (default) |
| ◫ **Split** | The request and the response sit side by side |

**Workspace behavior**

**Restore tabs on workspace switch / restart** reopens the tabs you had open (off by default).

**Runner history**

**Runs used to find unstable requests** chooses what the Runner looks at to spot requests that fail now and then: *Simple* uses the last 5 runs and the runs you saved (the default on the web), *Complete* also keeps a compact copy of every finished run, up to 50 per collection (the default in the desktop app).

---

## Requests

![Settings — Requests tab](images/settings-requests.png)

Controls applied to every request Apilix sends through its local proxy server.

| Setting | Default | Description |
|---|---|---|
| **Request timeout (ms)** | `30000` | Maximum time (milliseconds) to wait for a response. Set to `0` to disable the timeout entirely and wait indefinitely. |
| **Follow redirects** | On | When enabled, Apilix automatically follows HTTP 3xx redirects. Disable to inspect the raw redirect response. |
| **SSL certificate verification** | On | Checks the certificate of every server. For a server with a self-signed certificate, trust that server below rather than turning this off. See [TLS and SSL Verification](Security-and-Encrypted-Data#tls-and-ssl-verification). |
| **Trusted servers** | none | Servers whose certificate is not checked, one per line: `localhost:8443`, `host` (every port) or `*.domain`. **Trust this server** in a response adds one. |
| **Mask secret variable values in console, logs, and history** | On | Redacts known secret values (from enabled secret rows in the active environment) in Console and Request History UI surfaces. |
| **Schema validation time limit (ms)** | `2000` | Maximum time for one [response schema](Response-Schemas#validation-time-limit) check, from `100` to `10000`. Values outside the range are clamped. Stops a check that never finishes, for example a `pattern` regular expression that backtracks forever. |

---

## Custom CA Certificate

Add a trusted Certificate Authority (CA) so Apilix accepts HTTPS endpoints that use a private or self-signed CA — without disabling SSL verification globally.

| Setting | Description |
|---|---|
| **Custom CA certificate (PEM)** | Paste or load the PEM-encoded CA certificate(s) to add to the trust store. Multiple certificates can be concatenated in a single PEM block. |

This setting only takes effect when **SSL certificate verification** (Requests tab) is enabled. Adding a custom CA lets you keep verification on while still reaching internal services that use a private PKI.

> **Tip:** To import from a file, click **Load from file…** in the Settings UI and select a `.pem` or `.crt` file. The file content is pasted directly into the text area.

---

## Client Certificates (mTLS)

Configure per-host client certificates for mutual TLS (mTLS). When a request is sent to a matching hostname, Apilix presents the client certificate alongside the request.

Each entry has the following fields:

| Field | Description |
|---|---|
| **Host** | Hostname or `*.wildcard` pattern to match. Use `*` to apply the certificate to all hosts. Example: `api.internal.corp` or `*.internal.corp` |
| **Certificate (PEM)** | PEM-encoded client certificate. |
| **Private key (PEM)** | PEM-encoded private key for the certificate. |
| **Passphrase** | Optional passphrase to decrypt an encrypted private key. |
| **Enabled** | Toggle switch. Disabled entries are stored but never applied. |

**Managing entries**

1. Click **Add Certificate** to create a new entry.
2. Fill in the Host, then load or paste the Certificate and Private Key PEM content. Click **Load from file…** next to each field to import from disk.
3. Optionally enter a Passphrase if the key is encrypted.
4. Toggle the entry on or off using the enable switch.
5. Click the trash icon to remove an entry permanently.

> Client certificates are passed directly to the Node.js TLS stack. Apilix never transmits certificate material outside the local machine.

---

## Proxy

![Settings — Proxy tab](images/settings-proxy.png)

Route all outgoing requests through an HTTP/HTTPS proxy (e.g. a corporate proxy, Burp Suite, or Charles Proxy).

| Setting | Description |
|---|---|
| **Enable proxy** | Master toggle. When off, all proxy fields are greyed out and ignored. |
| **HTTP Proxy URL** | Proxy URL for `http://` requests. Example: `http://proxy.example.com:8080` |
| **HTTPS Proxy URL** | Proxy URL for `https://` requests. Can be the same as the HTTP proxy. Example: `http://proxy.example.com:8080` |
| **No proxy** | Comma-separated list of hostnames or domains that bypass the proxy. Example: `localhost, 127.0.0.1, .internal.example.com` |

> **Tip:** To intercept traffic with a local proxy tool like Burp Suite, set both proxy URLs to `http://127.0.0.1:8080` and add the authority of that tool as a custom CA certificate (or turn SSL certificate verification off in the **Requests** tab).

---

## CORS

![Settings — CORS tab](images/settings-cors.png)

The Apilix local server enforces a `localhost`-only CORS policy by default. Use this tab to whitelist additional origins that need to reach the Apilix API server directly.

| Setting | Description |
|---|---|
| **Allowed origins** | Comma-separated list of origins to add to the CORS allow-list. The built-in localhost rule always applies regardless of what is entered here. |

**Example:**
```
https://app.example.com, http://custom.host:5000
```

This is useful when you run Apilix in web mode (e.g. `http://localhost:3001`) and want to allow a separate front-end origin to make requests to the Apilix API server on port `3000`.

---

## About

![Settings — About tab](images/settings-about.png)

Displays the current application version and provides links to the project repository.

**Update check**

Click **Check for update** to query the [GitHub Releases API](https://api.github.com/repos/cmik/apilix/releases/latest) for the latest published release:

| Status | Indicator |
|---|---|
| Checking | Spinning arrow |
| Up to date | Green checkmark — "Up to date" |
| Update available | Amber warning — "vX.Y.Z available" (links to the releases page) |
| Error | Red text — "Could not reach GitHub" + Retry link |

**Check for updates at startup** (on by default)

When a newer version is published, a card at the bottom right offers to **Download** it or to **Skip this version** (no card until a newer one); the status bar shows it too. Turn the option off and Apilix does not contact GitHub at startup. The public web version updates itself: it has neither the option nor the **Check for update** button.

**Links**

- **GitHub** — opens `https://github.com/cmik/apilix` in a new tab.

**What's new**

After an update, a **What's new** tab opens once with the main changes since the version you had, each with a link to its wiki page. (Updating from beta.38 or older, which did not record their version, shows the changes since beta.38.) To open it again, click the version number in the status bar or, in the desktop app, use **Help > What's New**.

---

## MySQL without TLS

A MySQL 8 server protects the password with a key it sends when the connection does not use TLS. Someone on the network could replace that key and read the password, so Apilix accepts it only from a server on this computer (`localhost`, `127.0.0.1`, `::1`). For another server:

- turn on SSL for the connection (recommended), or
- tick **Allow public key retrieval** in the connection, if you trust the network. In a CLI `--databases` file, add `"allowPublicKeyRetrieval": true`.

---

## Closing the desktop app

When request tabs have unsaved changes, Apilix asks before it closes, and waits for your answer: **Close anyway** discards them, **Cancel** keeps the app open.

On macOS, closing the window leaves Apilix in the Dock with its server running, so schedules go on. **Quit** (⌘Q) stops it.

---

## Settings Reference

| Key | Type | Default | Where used |
|---|---|---|---|
| `theme` | `'dark' \| 'light' \| 'system'` | `'dark'` | Appearance tab |
| `requestTimeout` | `number` (ms) | `30000` | Requests tab; applied by the executor for every request |
| `followRedirects` | `boolean` | `true` | Requests tab; executor redirect behaviour |
| `sslVerification` | `boolean` | `true` | Requests tab; executor TLS check |
| `tlsExceptions` | `string[]` | `[]` | Requests tab; servers whose certificate is not checked |
| `maskSecrets` | `boolean` | `true` | Requests tab; redacts known secret values in Console and Request History |
| `schemaValidationTimeoutMs` | `number` (ms) | `2000` | Requests tab; time limit for one response schema validation (100 to 10000, clamped) |
| `proxyEnabled` | `boolean` | `false` | Proxy tab; whether proxy settings are applied |
| `httpProxy` | `string` | `''` | Proxy tab; proxy URL for HTTP targets |
| `httpsProxy` | `string` | `''` | Proxy tab; proxy URL for HTTPS targets |
| `noProxy` | `string` | `''` | Proxy tab; bypass list |
| `corsAllowedOrigins` | `string` | `''` | CORS tab; extra allowed origins for the local server |
| `customCAs` | `string` | `''` | Custom CA Certificate tab; PEM CA bundle appended to the system trust store |
| `clientCertificates` | `ClientCertificate[]` | `[]` | Client Certificates tab; per-host mTLS certificate entries |
| `terminalShellPath` | `string \| undefined` | system default | Terminal tab; absolute path to shell executable |
| `terminalFontSize` | `number` | `13` | Terminal tab; output font size in pixels |
| `terminalScrollbackLimit` | `number` | `2000` | Terminal tab; maximum scrollback lines retained in memory |
| `checkUpdatesAtStart` | `boolean` | `true` | About tab; asks GitHub at startup for a newer version |
| `skippedVersion` | `string \| undefined` | none | Set by **Skip this version** on the update card; the card comes back for a newer version |

All settings are stored in the active workspace and persist across sessions.

> Database connection entries are tracked separately from `settings` in workspace data (`databases`), and are managed in the **Database** panel.

## Network access

The API server only listens on this computer (`127.0.0.1` and `::1`) and only answers to the names `localhost`, `127.0.0.1` and `[::1]`.

To run it behind a reverse proxy or reach it from another machine, set before starting it:

| Variable | Effect |
|---|---|
| `APILIX_ALLOWED_HOSTS` | Extra names the server answers to, comma separated (for example the public name of your reverse proxy) |
| `APILIX_HOST` | Address to listen on instead of the loopback ones (for example `0.0.0.0`) |
| `APILIX_ACCESS_TOKEN` | Secret every call to the API must send in an `X-Apilix-Token` header (see below) |

### Access token

The desktop app creates a new random token each time it starts, gives it to its own server and to its window, and the server refuses any other call to `/api` (except `/api/health` and the OAuth redirect `/oauth/callback`). Other programs on the computer therefore cannot use the server, and a script of yours that called it directly must now send the header; there is nothing to configure.

In web mode, `npm start` also makes a token for each run and gives it to the server and to the page. It keeps out the other websites open in your browser. It does not keep out a program of this computer, which can read the page and find the token there: use the desktop app for that.

To call the API of `npm start` from a script, choose the token yourself before starting: `export APILIX_ACCESS_TOKEN=$(openssl rand -hex 32)`. The page then uses that one. It is never written into a build.

`npm run server` alone requires no token unless `APILIX_ACCESS_TOKEN` is set, and says so when it starts. With `npm run client` in another terminal, set the same value for both. Without a token the server has no authentication: do not open it to the network.
