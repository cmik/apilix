# Apilix

> **API Lightweight Interface eXplorer**

Apilix is a lightweight, open-source API development and testing tool built for developers who want full control over their workflow — without cloud lock-in. It ships as a native **desktop app** (macOS, Windows, Linux) powered by Electron, or as a **self-hosted local web app** running on Node.js.

![Apilix Overview](images/overview.png)

---

## Why Apilix?

| | Apilix | Cloud-based tools |
|---|---|---|
| Data ownership | Your disk, your rules | Vendor cloud |
| Offline use | Full functionality | Limited or none |
| Team sync | Git, S3, HTTP, Team server | Proprietary cloud |
| Scripting API | `apx.*` + `pm.*` compatible | Vendor-specific |
| Mock server | Built-in, WebSocket-capable | Paid add-on |
| Open source | Yes (MIT) | Closed |

---

## Features at a Glance

| | Feature | | Feature |
|---|---|---|---|
| 🌐 | Full HTTP request builder | 🔐 | OAuth 2.0 (Code + PKCE, Client Credentials) |
| 📁 | Collections, folders & tabbed editing | 🔁 | Collection Runner with CSV data-driven testing |
| 🌍 | Environments & variable scopes | 🎭 | Built-in Mock Server with WebSocket support |
| ✍️ | Pre-request & test scripts (`pm.*` compatible) | 🔄 | Sync via Git, S3, HTTP, or Team server |
| 📥 | Import: Postman, OpenAPI, cURL, HAR, Hurl | 🌊 | Chrome CDP browser traffic capture (desktop app) |
| 📤 | Export: Postman, cURL, Hurl, Code Snippets, HTML/Markdown/OpenAPI docs | 🔍 | Response search, JSONPath/JMESPath tester |
| 🕸️ | GraphQL with schema introspection | 🏷️ | Network timeline, TLS chain, redirect chain |
| 🍪 | Cookie manager | 🕐 | Request History with snapshot re-open |
| ⚡ | Keyboard shortcuts & dark/light theme | 🖥️ | Headless CLI runner — JSON & JUnit reporters, CSV data |
| 📐 | Response schemas — infer, link per status, validate in Runner/CLI | 🔀 | Flows — chain requests on a canvas, with conditions and loops |

---

## Quick Start

### Desktop App

Download the installer for your platform from the [Releases](https://github.com/cmik/apilix/releases) page and run it — no additional dependencies required.

| Platform | Installer |
|---|---|
| macOS | `Apilix-x.x.x-arm64.dmg` (Apple Silicon), `Apilix-x.x.x.dmg` (Intel) |
| Windows | `Apilix Setup x.x.x.exe` |
| Linux | No desktop installer: `apilix-linux` is the command line; for the app, run it [from source](Getting-Started) |

To download the latest release asset from the terminal, use GitHub CLI:

```bash
gh release download --repo cmik/apilix --pattern "Apilix*"
```

Or use curl for a direct download (macOS example):

```bash
DMG_URL=$(curl -fsSL https://api.github.com/repos/cmik/apilix/releases/latest \
	| grep browser_download_url \
	| grep -E 'Apilix.*\.dmg' \
	| head -n 1 \
	| cut -d '"' -f 4)
curl -fL -o Apilix.dmg "$DMG_URL"
```

### From Source (Web Mode)

**Prerequisites:** Node.js v22.14.0+ and npm v9+

```bash
# 1. Clone the repository
git clone https://github.com/cmik/apilix.git
cd apilix

# 2. Install all dependencies
./install.sh          # macOS / Linux
# — or on Windows PowerShell:
.\install.ps1

# 3. Start the app
./start.sh            # macOS / Linux
.\start.ps1           # Windows
```

The API server starts on **http://localhost:3001** and the UI opens at **http://localhost:5173**.

### From Source (Electron Desktop Mode)

```bash
npm run setup
npm run electron:dev
```

### Helper Scripts (macOS / Linux)

```bash
./install.sh   # Install all dependencies
./start.sh     # Start server + client
./stop.sh      # Stop both services
./restart.sh   # Restart both services
./status.sh    # Check health
```

> **Data storage:** On desktop, all collections and environments are stored locally:
> - **macOS:** `~/Library/Application Support/Apilix/`
> - **Windows:** `%APPDATA%\Apilix\`
> - **Linux:** `~/.config/Apilix/`

---

## Interface Overview

![Apilix Main Interface](images/main-interface.png)

The Apilix UI is divided into five main zones:

| Zone | Description |
|---|---|
| **Activity Bar** (far left) | Switch between Collections, Environments, Request History, Globals, Variables, Runner, Flows, Mock Server, Browser Capture (desktop app), Database, and Schemas |
| **Sidebar** | Collection tree — browse, create, and organize collections, folders, and requests |
| **Tab Bar** | Open requests as tabs; each tab saves independently |
| **Request Builder** | Main editor — URL bar, method picker, Params / Headers / Body / Auth / Scripts / Settings tabs |
| **Response Viewer** | Response body, headers, cookies, network timeline, TLS certificate chain, and redirect chain |
| **Status Bar** | Bottom bar — active environment indicator, last response summary, console toggle with unread badge |

---

## Wiki Contents

### Getting Started
- [Getting Started](Getting-Started) — Installation, first request, interface walkthrough
- [Web Version](Web-Version) — Apilix in the browser with no install or server, what it cannot do, and the optional local agent

### Core Concepts
- [Workspaces](Workspaces) — Create, switch, sync, and snapshot workspaces
- [Collections & Requests](Collections-and-Requests) — Organize HTTP requests and database requests in the same collections
- [Variables & Environments](Variables-and-Environments) — `{{variable}}` scopes, environments, globals

### Authentication
- [Authentication](Authentication) — Bearer, Basic, API Key, and full OAuth 2.0

### Scripting & Testing
- [Scripting](Scripting) — Pre-request & test scripts, `apx.*` / `pm.*` API, assertions, snippets, and saved database helpers

### Advanced Workflows
- [Collection Runner](Collection-Runner) — Data-driven runs, pause/resume/stop, performance metrics, headless CLI
- [Flows](Flows) — Chain requests on a canvas: values passed from one to the next, conditions, loops; also `apilix flow run`
- [gRPC Requests](gRPC-Requests) — unary and server-stream calls from a `.proto`: message, metadata, TLS/mTLS, response mapped to HTTP
- [Load Testing](Load-Testing) — `apilix load`: virtual users, constant/ramp/steps profiles, latency percentiles, thresholds, safety guard-rails
- [Response Schemas](Response-Schemas) — JSON Schema library, inference from a response, per-status links, runner/CLI `--schema-mode`, `matchSchema()`
- [Mock Server](Mock-Server) — Routes, dynamic responses, WebSocket support, traffic inspector
- [Request History](Request-History) — Automatic per-workspace request log, day-grouped, snapshot re-open
- [Sync & Collaboration](Sync-and-Collaboration) — Git, S3, HTTP, Team server sync; conflict resolution

### Tools
- [Browser Capture](Browser-Capture) — desktop app: Chrome CDP integration, live traffic capture
- [Import & Export](Import-and-Export) — Postman, OpenAPI, cURL, HAR, Hurl
- [API Documentation](API-Documentation) — Export a collection or folder as HTML, Markdown or OpenAPI docs (app or `apilix docs` CLI), redaction of secrets, saved examples
- [Code Generation](Code-Generation) — Request code snippets in multiple languages

### Reference
- [Settings & Configuration](Settings-and-Configuration) — Theme, proxy, SSL, timeouts, CORS, and where database tools live
- [Keyboard Shortcuts](Keyboard-Shortcuts) — Full shortcut reference table
- [MCP Server](MCP-Server) — Let an external agent (Claude Code, ...) browse, run and document collections through `apilix mcp`; read-only by default, redaction, host allow-list, threat model
- [AI Features](AI-Features) — Optional AI setup, providers (Anthropic, OpenAI-compatible, local), what is sent and masked, key storage
- [Security & Encrypted Data](Security-and-Encrypted-Data) — OS keychain, secret variables, remote encryption, TLS, sandbox

---

## Architecture

Apilix is composed of three layers:

```
┌──────────────────────────────────────────────────────────────┐
│                    Electron Shell                            │
│  (native APIs: file system, safeStorage, CDP, S3 signing)    │
│                                                              │
│  ┌───────────────────────┐   ┌───────────────────────────┐   │
│  │   React / Vite UI     │◄──►  Express.js API Server    │   │
│  │   (client/src/)       │   │   (server/index.js)       │   │
│  │   port 5173           │   │   port 3001               │   │
│  └───────────────────────┘   └───────────────────────────┘   │
└──────────────────────────────────────────────────────────────┘
```

- **React + TypeScript + Tailwind CSS** — all UI
- **Express.js** — handles request execution (bypasses browser CORS), OAuth token exchange, mock server routing, and collection runner streaming via SSE
- **Electron** — wraps both in a desktop shell; exposes IPC for native capabilities (encrypted credential storage, direct Chrome launch, S3 presigned URL generation)

---

## Contributing

Contributions are welcome. Please open an issue or pull request on [GitHub](https://github.com/cmik/apilix).

---

## License

Apilix is released under the [MIT License](../blob/main/LICENSE).
