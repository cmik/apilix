# Web Version

Apilix also runs as a **web page with no installation and no server**: open the site, import a collection and send requests from the browser. Everything the browser cannot do on its own (databases, cookies, proxies...) comes back when you connect an optional **local agent** running on your machine.

The public site is at `https://apilix.cmik.me`. It is rebuilt and published to Cloudflare Pages by the "Deploy web version" workflow when the client, the core or the web-version files change on `main` (or when the workflow is run by hand). You can also build it yourself (see [Build it yourself](#build-it-yourself)).

> This is a prototype. The desktop app and the local web app (`npm start`) are unchanged and remain the complete versions.

---

## What works in the browser

| Feature | Notes |
|---|---|
| Collections, environments, variables, tabs | Same editor as the other versions |
| Single requests | Sent with the browser's `fetch`: variables, path variables, headers, raw / urlencoded / form-data / GraphQL / SOAP bodies |
| Authentication | Bearer, Basic, API key |
| Declarative assertions | Same as elsewhere |
| Pre-request and test scripts | Run in a Web Worker with the real `apx.*` / `pm.*` runtime, including `apx.executeRequest` for child requests. 30 s limit per script (child requests not counted) |
| Collection Runner | The real runner: iterations, CSV / JSON data rows, retries, `setNextRequest`, stop on failure, budgets, schema checks, pause / stop |
| [Flows](Flows) | The same editor and the same runner: branches, loops, flows run by other flows, scripts. The blocks a browser cannot do are marked before the run |
| Import | Postman collections and environments (checked in Chrome); the other import formats run in the client but have not been checked one by one in this version |

Your data stays in this browser (`localStorage`). Nothing is sent to the site that serves the page.

---

## What the browser cannot do

Without an agent, these are not available, and the app says so at once instead of failing silently:

- **CORS applies.** The API you call must allow the site's origin. On a network error, a hint reminds you of this. The agent removes the limit, since it sends the request from your machine.
- Cookie jar, OAuth flows, Digest authentication, file bodies.
- Databases (SQL, MongoDB, Redis, DynamoDB, Cassandra...), gRPC, WebSocket requests.
- Proxy, TLS options, request timings.
- Mock server and Schedules (they need a server that stays running).

The request types that need a server are hidden from the method list until an agent is connected.

---

## Scripts are not isolated

Scripts run in a Web Worker for convenience and for the time limit, **not as a security boundary**. As with the other versions, only enable scripts you have read; scripts of an imported collection stay disabled until you review them.

---

## The local agent (optional)

The agent is the normal Apilix server, started on your machine and trusted by the site you name. Once connected, every server call goes to it and the web version behaves like the local web app.

### Start it

From a clone of the repository (Node 22.22.2 or later):

```bash
npm install
npm run agent -- https://apilix.cmik.me
```

It prints an address (default `http://127.0.0.1:3001`) and an **access token**. Options:

| Option | Meaning |
|---|---|
| `--port <n>` | Listen on another port |
| `--token <value>` | Use this token (or set `APILIX_AGENT_TOKEN`, which keeps it out of the process list) |
| Several origins | List each site that may call the agent, e.g. `npm run agent -- https://apilix.cmik.me http://localhost:5173` |

Only the origins you list are allowed (listing any origin replaces the default: the local web app at `http://localhost:5173` is refused unless you list it too) (plain origins only: no path, no `*`), and the token is **always required**.

### Connect the site

1. Open **Settings → Local agent**.
2. Enter the address and the access token, then press **Test connection**: it tells you whether the agent accepts this site and this token (a wrong token gives a message about the token; a site the agent does not allow gives "No answer from …", which names the address to pass to `npm run agent`).
3. Press **Use this agent**. The status bar shows the agent's state instead of "Web version".

The address is kept in the browser. The token stays in the current tab only, unless you tick **Remember**. If you reopen the site without it, enter the token again.

### Security

The agent runs scripts and reaches your files and databases **with your rights**. Only give its token to a site you trust, and give the agent that site's address only. Do not start it with other origins "to be safe".

### Browser support

- **Chrome:** tried with the site and the agent on the same machine. The server answers Chrome's private-network preflight. Chrome may ask for the "local network" permission when an HTTPS site calls the agent; that prompt has not been tried on the deployed site yet.
- **Other browsers:** Firefox is not tested. Safari is not tested either, and it is known to block an HTTPS page that calls `http://127.0.0.1`. The address field also accepts an `https://` address for the agent, but that case has not been tried. The local web app (`npm start`) is the way to use the server features in these browsers.

---

## Build it yourself

```bash
npm run build:web
```

This builds the client with `VITE_APILIX_LIGHT=1` into `packages/client/dist/` and copies `deploy/web-light/_headers` (the Content-Security-Policy and other security headers) next to `index.html`. Serve that folder with any static host that applies those headers.

The policy allows `unsafe-eval`: the script Worker builds functions from script text, and the Postman import validator compiles its schemas the same way.

---

## See also

- [Getting Started](Getting-Started)
- [Scripting](Scripting)
- [Collection Runner](Collection-Runner)
- [Settings and Configuration](Settings-and-Configuration)
