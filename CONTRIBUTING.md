# Contributing to Apilix

Thank you for your interest in contributing! This document covers the repository layout, how to get a development environment running, and the conventions used across the codebase.

---

## Repository structure

Apilix is an **npm workspaces monorepo**.

```
apilix/
├── packages/
│   ├── core/          @apilix/core   — execution engine, sandbox, OAuth, TLS utils
│   ├── cli/           @apilix/cli    — headless CLI runner (shipped as a binary)
│   ├── client/        apilix-client  — React + Vite frontend
│   ├── server/        @apilix/server — Express API server
│   ├── ai/            @apilix/ai     — optional AI foundation (providers, redaction, schemas)
│   └── mcp/           @apilix/mcp    — MCP server (`apilix mcp`): stdio JSON-RPC, workspace allow-list, run/docs tools
├── electron/          Electron desktop wrapper
├── bin/               Entry-point shim for the CLI (apilix.js)
└── package.json       Root workspace manifest, pkg bundler config
```

`packages/core` is the shared library consumed by both `packages/server` and the CLI. All HTTP execution logic, scripting, OAuth, and TLS configuration live there.

The root `workspaces` field covers `packages/*`, so a single `npm install` from the repo root links all five workspace packages and hoists shared dependencies.

---

## Prerequisites

| Tool | Minimum version |
|------|-----------------|
| Node.js | 22.14.0 (22.22.2 to build the desktop app) |
| npm | 9 |

---

## Getting started

```bash
# Clone the repo
git clone https://github.com/cmik/apilix.git
cd apilix

# Install all workspaces in one step
npm install

# Start in web mode (server + Vite dev server)
npm start

# Or start the Electron desktop app
npm run electron:dev
```

---

## Running tests

```bash
# All workspace package tests
npm test

# Server tests (Node built-in test runner)
npm run test:server

# Client tests (Vitest)
npm run test:client

# MCP server tests (node:test; spawns the server over stdio, local fake HTTP API)
npm run test:mcp
```

All three suites are run in parallel in CI via the GitHub Actions test matrix.

### Writing tests

**Server (`packages/server/*.test.js`):**
- Uses Node.js built-in `node:test` and `node:assert/strict` — no external framework.
- Co-locate test files next to the module under test.
- Use the `withServer(handler, fn)` helper (from `executor.test.js`) for tests that need a real HTTP response.

**Client (`packages/client/src/**/*.test.ts`):**
- Uses Vitest 4.x.
- Co-locate test files next to the module under test.
- Mock `../store` imports that reference browser globals: `vi.mock('../store', () => ({ generateId: () => ... }))`.

---

## Code style

- **TypeScript** for all client code; **CommonJS JavaScript** for server and packages.
- Tailwind CSS for UI — dark theme by default (`bg-slate-*`, `text-slate-*`, orange accent `text-orange-400`).
- No external icon library — inline SVGs only (`w-4 h-4`, `stroke="currentColor"`).
- Do not hardcode hex colours; use the Tailwind palette defined in `client/src/index.css`.

---

## Branches

| Branch | Purpose |
|--------|---------|
| `main` | Stable, tagged releases |
| `feat/*` | New feature work |
| `fix/*` | Bug fixes |

---

## Pull requests

1. Branch from `main`.
2. Keep PRs focused — one logical change per PR.
3. All CI checks (lint, test matrix, smoke test) must pass before merging.
4. Add or update tests for any changed server/client utility logic.

---

## Wiki

The pages of the [GitHub wiki](https://github.com/cmik/apilix/wiki) come from the `wiki/` folder. Edit them there, in a pull request: each release tag copies the folder to the wiki and overwrites any change made on the web.

A notable feature also gets an entry in `packages/client/src/utils/whatsNew.ts`, shown in the **What's new** tab after an update. Every version needs one, with an empty list if there is nothing to show: a test checks it.

---

## Releases

1. In a pull request: the new version in the `package.json` files and the lock file, and the notes in `release-notes/<tag>.md` (without that file, GitHub lists the merged pull requests).
2. Once merged, push the tag `v<version>`. The workflow builds every file, checks them, then publishes the release with its notes.

Do not create the release by hand: it would be public without its files until the end of the build.

---

## Security

Run `npm audit` before opening a PR. Address any high or critical advisories. Moderate advisories in indirect dependencies may be noted rather than blocked if no upstream fix is available.

---

## Commit messages

Follow conventional commits:

```
feat: short description of the feature
fix: short description of the bug fix
chore: dependency updates, CI changes, refactoring
docs: documentation-only changes
test: adding or updating tests
```

---

## Adding a new dependency

- **`packages/core`** — declare in `packages/core/package.json`. These become peer-deps of the CLI and are bundled into the binary via `pkg`.
- **`client/`** — declare in `client/package.json`.
- **`server/`** — declare in `server/package.json`.
- **Root** — only for dev tooling shared across all packages.

Do not add the same dependency in multiple places; prefer pulling shared runtime deps into `packages/core`.

---

## Adding an AI prompt or output schema

AI features live on top of `packages/ai` (`@apilix/ai`). Everything that leaves the machine must go through its redaction (`src/redact.js`).

1. Add the JSON Schema of the model output to `packages/ai/src/schemas/index.js` (root must be an object schema: the Anthropic provider uses it as a tool `input_schema`).
2. Add a prompt in `packages/ai/src/prompts/index.js` with a `version`. Wrap anything untrusted (responses, field names, imported text) with `wrapUntrusted()`.
3. Build the context with `redactContext()`/`buildPreviewContext()` in `src/context.js`; never concatenate raw request or response data into a prompt.
4. Call `provider.complete({ system, messages, schema })`; it validates the output and retries once.
5. Add a route under `/api/ai/` in `packages/server/ai-routes.js` (loopback-only, 2 MB limit, one request at a time) and cover it in `ai-routes.test.js` with a fake provider. Tests must never call a real model.
6. Do not log prompts, replies or keys.

Rules learned the hard way (each one comes from a bug caught in review):

- **The model never writes what the app executes or stores.** Validate the output against the schema, then rebuild it field by field on the server (known keys only, bounded sizes, capped counts) and clean text with `neutralizeAiText` (from `@apilix/core/docs`). Build CSV and Postman items locally from that structured data. A proposed script is shown as a diff after a static screen and an isolated dry-run; nothing is applied or run without a user action.
- **Respect shape-only mode** (`sendResponseBodies: false`): send names, types and limits, never response, header or variable values, and drop free text such as enum values or hints. Say in the wiki what your feature sends in each mode.
- **Preview must equal the payload.** `/api/ai/preview` has to show exactly what the real call sends, built by the same function (a test should compare the two).
- **Regexes on user or model text must be linear.** Avoid nested quantifiers, ambiguous alternations such as `(?:\\.|(?!Q).)*`, and a lazy or whitespace run followed by an anchor. Prefer a small scanner, and add a time-bound test on hostile input (about 1M characters). CodeQL flags polynomial regexes.
- **Never compile or evaluate model- or user-derived code in the server process.** Parse-only checks and dry-runs go through the isolated child worker in `packages/ai/src/dry-run.js`.
- **Every fix ships a regression test that fails on the old code.** Check it by reverting the fix on a scratch copy.

## Adding a new export to @apilix/core

1. Create `packages/core/src/<module>.js` with your implementation.
2. Add a subpath entry in `packages/core/package.json` under `"exports"`:

   ```json
   "./my-module": {
     "require": "./src/my-module.js",
     "default": "./src/my-module.js"
   }
   ```

3. Create a co-located declaration file `packages/core/src/<module>.d.ts` that exports the same symbols with TypeScript types. See `src/variable-resolver.d.ts` as a reference.
4. Re-export from the barrel (`packages/core/src/index.js`) if the symbol should be available via the root import.
5. Add path aliases for the new subpath in:
   - `tsconfig.json` (root IDE/type-checking)
   - `client/tsconfig.json` (if client needs it)
   - `client/vitest.config.ts` (test resolution) — **important:** the alias config must use the array form (not object) so that subpath aliases appear before the catch-all `@apilix/core` entry; otherwise Vite treats `@apilix/core` as a string prefix and produces invalid paths like `index.js/subpath`
   - `client/vite.config.ts` (if client needs it at build time)
