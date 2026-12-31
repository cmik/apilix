# Collection Runner

The Collection Runner executes multiple requests from a collection in sequence, repeating them across iterations, optionally driven by a CSV or JSON data file. It is the primary tool for automated testing, data-driven API validation, and scripted workflow execution.

---

## Table of Contents

- [Collection Runner](#collection-runner)
  - [Table of Contents](#table-of-contents)
  - [Overview](#overview)
  - [Database Requests in the Runner](#database-requests-in-the-runner)
  - [Run Collections from the CLI](#run-collections-from-the-cli)
    - [Before You Start](#before-you-start)
    - [Basic Workflow](#basic-workflow)
    - [Reporter Output](#reporter-output)
    - [CLI Examples](#cli-examples)
    - [Standalone Binary Examples](#standalone-binary-examples)
    - [CLI Flags Reference](#cli-flags-reference)
    - [Re-run Failed Requests from the CLI](#re-run-failed-requests-from-the-cli)
    - [Performance Budgets from the CLI](#performance-budgets-from-the-cli)
    - [Run Presets from the CLI](#run-presets-from-the-cli)
    - [Run by Tags from the CLI](#run-by-tags-from-the-cli)
    - [Compare Two Runs from the CLI](#compare-two-runs-from-the-cli)
    - [TLS and Certificates](#tls-and-certificates)
    - [Exit Codes](#exit-codes)
  - [Opening the Runner](#opening-the-runner)
  - [Selecting Requests](#selecting-requests)
    - [Selecting by Tag](#selecting-by-tag)
    - [Reordering Requests](#reordering-requests)
  - [Configuring the Run](#configuring-the-run)
    - [Run Presets](#run-presets)
    - [Iterations](#iterations)
    - [Delay](#delay)
    - [Retry on Failure](#retry-on-failure)
    - [Conditional Execution](#conditional-execution)
    - [Execute Child Requests](#execute-child-requests)
    - [Response Schema Checks](#response-schema-checks)
    - [Mock Server Mode](#mock-server-mode)
  - [Data-driven Runs](#data-driven-runs)
    - [CSV Files](#csv-files)
    - [JSON Files](#json-files)
    - [Accessing Data in Scripts](#accessing-data-in-scripts)
  - [Running, Pausing, and Stopping](#running-pausing-and-stopping)
  - [Live Results](#live-results)
    - [Iteration Blocks](#iteration-blocks)
    - [Request Rows](#request-rows)
    - [Test Results](#test-results)
    - [Child Requests](#child-requests)
    - [setNextRequest Jump Indicators](#setnextrequest-jump-indicators)
  - [Performance Metrics](#performance-metrics)
    - [Statistics](#statistics)
    - [Bar Chart](#bar-chart)
  - [Execution Control from Scripts](#execution-control-from-scripts)
    - [Skip a Request](#skip-a-request)
    - [Jump to a Named Request](#jump-to-a-named-request)
    - [Stop the Run](#stop-the-run)
    - [Jump by Request ID](#jump-by-request-id)
  - [Run History and Saved Runs](#run-history-and-saved-runs)
    - [Automatic Recent Runs](#automatic-recent-runs)
    - [Saving a Run Manually](#saving-a-run-manually)
    - [Browsing Runs in the Sidebar](#browsing-runs-in-the-sidebar)
    - [Loading a Past Run](#loading-a-past-run)
    - [Re-running Only the Failed Requests](#re-running-only-the-failed-requests)
    - [Comparing Two Runs](#comparing-two-runs)
    - [Performance Budgets in the Runner](#performance-budgets-in-the-runner)
    - [Persistence and Limits](#persistence-and-limits)
  - [Common Patterns](#common-patterns)
    - [Pattern 1 — Login Once, Use Token Everywhere](#pattern-1--login-once-use-token-everywhere)
    - [Pattern 2 — Data-driven CRUD Test](#pattern-2--data-driven-crud-test)
    - [Pattern 3 — Polling Loop](#pattern-3--polling-loop)
    - [Pattern 4 — Stop on First Failure](#pattern-4--stop-on-first-failure)
    - [Pattern 5 — Retry Flaky Requests](#pattern-5--retry-flaky-requests)
  - [See Also](#see-also)

---

## Overview

The Runner executes requests in the order you choose, one at a time, running pre-request and test scripts for each. Results stream in live as each request completes.

Key capabilities:

| Capability | Description |
|---|---|
| **Multi-iteration** | Run the same set of requests N times |
| **Data-driven** | Each CSV row or JSON object becomes one iteration, with row data available as `apx.iterationData` |
| **Retry on failure** | Automatically re-run a request when its tests fail or a network error occurs, with configurable delay and backoff |
| **Conditional flow** | Scripts can jump to a named request or stop the run early via `apx.execution.setNextRequest()` |
| **Performance metrics** | Min/avg/max/P50/P95/P99 response time statistics with a live bar chart |
| **Live streaming** | Results appear as each request completes — no waiting for the full run |
| **Child requests** | Requests triggered by `apx.executeRequest()` inside scripts are shown nested under their parent |
| **Database requests** | SQL-like, MongoDB, Redis, and DynamoDB operations run in the same sequence as HTTP requests, with protocol-specific status labels in the results stream. |

## Run Collections from the CLI

> A request with no authentication of its own (or set to inherit) uses its folder's, or the collection's, as in the app. A folder set to no authentication stops this. Earlier versions of the CLI sent such requests without credentials.

The same runner engine is also available from the command line for CI jobs, scheduled checks, and headless local validation. Use the CLI when you want Apilix to execute a collection, apply environments and data files, and emit machine-readable JSON or JUnit reports without opening the UI.

Preferred syntax uses a positional collection file path (`apilix run ./collection.json`). For backward compatibility with older scripts, `--collection ./collection.json` is still supported.

### Generating API Documentation from the CLI

The same binary can turn a collection file into API documentation (HTML, Markdown or OpenAPI) without running any request: `apilix docs ./collection.json --format openapi --openapi-format yaml --out api.yaml`. Literal credentials are redacted unless `--include-credentials` is passed. See [API Documentation Export](API-Documentation#cli) for all `docs` options.

### Before You Start

- Export or save the collection you want to run as a Postman/Apilix collection JSON file.
- Export the environment, globals, or collection variables you want to apply as JSON files when needed.
- If you want data-driven iterations, prepare a CSV file with a header row, or a JSON file containing an array of objects.

### Basic Workflow

1. Open a terminal in your Apilix project checkout.
2. Run the CLI with the `run` command and pass a collection file.
3. Optionally add `-e/--environment`, `--globals`, `--collection-vars`, `--csv`, or `--data`.
4. Choose a reporter: `table`, `json`, `junit`, `html`, or `all`.
5. Write the report to terminal, standard output, a single file, or an output directory.

Basic example:

```bash
npm run cli -- run \
  ./collection.json \
  -e ./environment.json
```

Legacy-compatible syntax (still supported):

```bash
npm run cli -- run \
  --collection ./collection.json \
  --environment ./environment.json
```

By default, the CLI writes a terminal summary table and prints a short completion summary to standard error.

### Reporter Output

| Reporter | Output | Best for |
|---|---|---|
| `table` | Newman-like request table (request, status, time, assertions) | Quick local runs and troubleshooting |
| `json` | Apilix run report with summary, config, iterations, request results, and errors | Local debugging, custom scripts, artifact storage |
| `junit` | JUnit XML with request, test, child-request, and run-error cases | CI systems that ingest test reports |
| `both` | Writes both formats together | Pipelines that want machine-readable artifacts plus test dashboards |

### Coverage of an OpenAPI specification

`apilix coverage <collection> --spec <openapi.json|yaml>` tells which operations of an OpenAPI 3.x or Swagger 2.0 specification (JSON or YAML) the collection exercises:

- the **operations that no request covers**, with their tags (deprecated ones are marked);
- for the covered operations, the **documented responses that no test checks**;
- the **requests that match no operation** (a typo, a removed endpoint, a path the specification does not describe);
- with `--report run.json` (the JSON report of a run), the **statuses really returned**, and the ones the specification **does not document**.

A request covers an operation when the method is the same and its path fits the path template. The host, `{{baseUrl}}` and the base path of the specification (`servers`, `basePath`) are ignored; `{{variables}}`, `:params` and literal values fit a `{parameter}`; `/users/me` wins over `/users/{id}`. A response counts as tested when a test script of a matching request mentions its status code (a heuristic: it does not read the assertion), when a saved example has that code, or when the run returned it. `2XX`-style keys match the whole range, and `default` documents any status.

Options: `--min-coverage <pct>` (exit code `1` below it, `0` otherwise: without it the command only reports), `--ignore-deprecated`, `--format text|json|html`, `--out <file>`.

`--format html` writes a self-contained page to share or keep as a CI artifact: the percentage (red, amber or green, or against `--min-coverage` when given), one row per operation with its documented responses (green when tested, amber when never tested), filters (all, not covered, responses untested, fully covered) that work without any script, the requests that match no operation and the statuses the specification does not document. Like the run report, it has no script and no external resource, and credentials in URLs and request names are masked.

```bash
apilix coverage ./collection.json --spec ./openapi.yaml --report ./run.json --min-coverage 80
```

In the app, **right-click a collection → OpenAPI coverage and contract…** opens a window with three tabs on the same specification (choose a file or paste it). Everything it computes stays in the window.

- **Coverage** does the same as `apilix coverage`: the coverage, the operations that are missing, the documented responses that are not tested, and the requests that match no operation. If the collection has a recent or saved run, its statuses are used too (a checkbox turns that off). **Create the request** on a missing operation adds the request the specification describes at the root of the collection; move it where it belongs.
- **Conformance** does the same as `apilix conformance` on the last run of the collection: **Check the last run** validates the response bodies against the schemas of the specification and lists the ones that do not match (`/user/id: must be integer`, never the value itself), with **Open the request** to jump to it. The check runs on the local server, with the same time limit as the Schema tab, on at most 500 responses.
- **Changes** does the same as `apilix spec-diff`, between the loaded specification and the version it replaced (or another one you choose or paste; **Swap** reverses the direction). Breaking changes come first, and each change that concerns an operation lists **the requests of your collection that call it** ("used by: Delete user"). **Copy as Markdown** puts the comparison on the clipboard for a release note or a pull request, and **Create the request** adds a request for each new operation that has none.

**The specification is remembered for the collection**, together with the version it replaced, so you do not load it again. It is kept in this browser or app profile only: it is never part of the collection, an export, a snapshot or the sync (a specification can name internal hosts). A specification over 1.5 MB is used but not kept. **Forget** removes it, and the ones of deleted collections are dropped.

### Do the responses match the specification?

`apilix conformance <run.json> --spec <openapi>` checks the response **bodies** of a run (`apilix run --reporter json`) against the schemas the specification documents for them: each result is paired with its operation, the schema of the status is picked (exact code, then `2XX`, then `default`; the response's `Content-Type` chooses the media type, else the JSON one) and the body is validated.

```bash
apilix run ./collection.json --reporter json --out run.json
apilix conformance run.json --spec ./openapi.yaml --fail-on-violation
```

The output lists the responses that do not match, with the path in the body and what is wrong (`/user/id: must be integer`, `missing required property "name"`). Messages never contain a value from the response. What was not checked is counted with its reason: status or schema not documented, empty body, a media type other than JSON, no operation matching the request.

Notes: `nullable` / `x-nullable`, OpenAPI 3.0 exclusive bounds and `$ref` to the schemas of the same document (recursive ones too) are handled; other references accept any value and are counted. Validation uses the same guard as the Schema tab (time limit, patterns prone to backtracking are refused), and a very large schema is skipped rather than expanded.

Options: `--fail-on-violation` (exit code `1` when a response does not match; without it the command only reports), `--format text|json`, `--out <file>`. Exit code `2` for an unreadable file.

### Comparing two versions of a specification

`apilix spec-diff <old> <new>` compares two OpenAPI 3.x / Swagger 2.0 files (JSON or YAML, the two may differ) and lists what would break a client:

```bash
apilix spec-diff ./openapi-v1.yaml ./openapi-v2.yaml --fail-on breaking
```

- **Breaking:** an operation removed, a success (`2xx`) response removed, a new required parameter, a parameter that became required, a new required property or a request body that became required, a changed type, an enum value no longer accepted (request) or a new one a client may not expect (response), a property removed from or made optional in a response, a tightened `minLength` / `maximum` / ..., authentication added, a media type removed.
- **Warning:** a parameter or request property removed (clients may still send it), a deprecation, a changed format, pattern or security scheme, `oneOf` / `anyOf` alternatives that changed, a different server or `basePath`.
- **Other:** operations, optional parameters, properties and responses that were added, and relaxed rules.

`{id}` and `{userId}` are the same path, so renaming a path parameter is not a removal. References (`$ref`) inside the document are followed and `allOf` is merged; external references are not fetched.

Options: `--fail-on breaking|warning` (exit code `1` when a change of that level is found; without it the command only reports), `--format text|json`, `--out <file>`. Exit code `2` for an unreadable or unrecognised file.

### Monitoring: scheduled runs and alerts

`apilix monitor <config.json|yaml>` runs collections on a schedule, keeps every JSON report, and sends a **webhook alert** when a target starts failing and another when it is back. Nothing is sent while it keeps failing (unless you ask for a reminder), so a broken API does not flood a channel.

```yaml
# monitor.yaml
outDir: monitor-reports        # reports and monitor-state.json (default: monitor-reports next to this file)
keepReports: 20                # per target
alerts:
  alertAfter: 2                # failures in a row before the first alert (default 1)
  onRecovery: true             # default
  repeatEvery: 6h              # optional reminder while it keeps failing
  webhooks:
    - urlEnv: SLACK_WEBHOOK    # a webhook URL is a secret: read it from an environment variable
      format: slack            # generic (default) | slack | teams
targets:
  - name: smoke                # letters, digits, . _ - (it names a folder)
    collection: ./collection.json
    environment: ./prod.json
    preset: smoke              # a preset stored in the collection; or tags: [smoke]
    every: 15m                 # 10s to 7d
    alerts:                    # optional: rules of this target only, they replace the common ones above
      alertAfter: 3
      webhooks:
        - urlEnv: SMOKE_WEBHOOK
```

A target can run a [flow](Flows) of an exported workspace instead of a collection:

```yaml
targets:
  - name: checkout
    flow: Checkout             # its name or its id
    workspace: ./workspace.json
    inputs: { user: "ada" }    # optional: values for the inputs of the Start block, always in quotes
    environment: ./prod.json   # optional: instead of the one of the Start block
    allowAi: true              # optional: its AI blocks may call the AI of the APILIX_AI_* variables
    aiShapeOnly: true          # optional: send it only the structure of the responses
    every: 15m
```

`preset`, `tags`, `csv` and `collectionVars` are for collections only. When the workspace file has an `allowedDomains` object (`{ "<collection id>": ["api.example.com"] }`, as **Export for a server** writes it), each collection calls only its own domains; `allowDomains` or `--allow-domain` takes the place of that list. For a flow, `allowScriptSecrets` can also be a list of collection ids: only their scripts read the secret variables.

- `apilix monitor monitor.yaml` keeps running (Ctrl+C stops it); `--once` runs every target once and exits with code `1` when one fails, which suits cron or a CI schedule. `--out-dir` overrides `outDir`.
- A target is **pass** (exit code 0), **fail** (failed tests or errors, or a budget exceeded) or **error** (the run could not be done: unreadable collection, bad preset). A fail that turns into an error is the same incident.
- An alert whose webhook could not be reached is sent again at the next run, to that webhook only. The webhook URL is never printed.
- What is sent: the target, the number of failed requests, and for up to 10 of them the method, the URL **without its query string**, the status and the names of the failed tests. Credentials found in messages are masked. Webhook URLs must be `https` (`http` only for localhost), and redirects are refused.
- Email (SMTP) alerts are not part of this command yet. For schedules inside the app, see the next section.

#### Schedules tab (in the app)

The **Schedules** tab runs a collection or a [flow](Flows#run-a-flow-on-a-schedule) of the workspace on an interval, with the same alert rules as `apilix monitor` (one alert when it starts failing, one when it recovers, and only the webhooks that missed an alert are tried again).

The tab has two panes. The **list of schedules is on the left** (state badge, name, collection, interval and next run), and the schedule you pick is shown **on the right** with its state, alerts and run history. **Edit** and **+ New schedule** open the form in that right pane; the list is locked until you save or cancel. Drag the bar between the two panes to change the width of the list (double click resets it, arrow keys nudge it when the bar has focus); the width is remembered.

- **New schedule**: a name, the collection, optionally one of its run presets (which requests, iterations, retries, budgets), or a new one made right there with **or create a preset…** (a name, the requests to run, iterations and a delay; it is stored in the collection when you save the schedule, so the Runner and the CLI can use it too; cancelling the schedule removes it again) and an environment, the interval (`10s` to `7d`), and the alerts: after how many failed runs, a reminder interval, a recovery message, and up to 5 webhooks (generic, Slack or Teams).
- **From a run**: the **Schedule…** button above the results of a run, or the clock icon of a run in the list on the left of the Runner, opens the same form filled in with the collection, the environment, the requests and the options of the run. When no preset of the collection matches them, a new one is added when you create the schedule (nothing is stored if you cancel). The form says what will differ from the run: no data file, no mock server, none of your cookies, a request that is gone or that scripts jump to without being selected, or no test at all.
- The right pane shows the state of the schedule (pass, fail, error, running, or **no result yet** until a run has finished since the server started), the next and last run, since when it fails, and a history of its last 20 runs with the failed requests. **Run now** runs it immediately without moving the next scheduled run; **Pause** stops the timer.
- **Only the active workspace runs.** Each workspace has its own schedules, but the local server holds one list: when you switch workspace, the schedules of the other one stop, and when you come back they start over (a full interval before the next run, history and alert state lost, so one that was already failing may announce it again). To watch several workspaces at once, export each with **Export for a server**.
- **It runs while Apilix is open.** The local server runs the schedules and keeps their state in memory only: after a restart the app sends the list again, and a schedule that was already failing may announce its failure once more. For monitoring around the clock, use `apilix monitor`.
- The collection, environment and variables are sent to the server as they are, a moment after you change them; cookies are not (a scheduled run does not carry your cookie jar). A schedule whose collection, preset or environment was deleted does not run, and says why.
- **Webhook URLs stay on this computer**, in this app's storage for the workspace: they are not in the collection, its exports, snapshots or sync. The server never sends a URL back to the app, only its host. Alerts carry what the CLI's carry: failed requests with the query string removed and credentials masked.
- **Export for a server**: the button downloads `apilix-monitor.tar`, the schedules of the workspace as a folder for `apilix monitor`, so they run around the clock without the app. Unpack it (`tar -xf apilix-monitor.tar`) on a machine with the Apilix CLI, copy `.env.example` to `.env`, fill in the webhook URLs, and start `set -a; . ./.env; set +a; apilix monitor monitor.json`. Under systemd, run that command as the service and put the variables in `EnvironmentFile=`; the CLI stops cleanly on SIGTERM.
  - The folder holds `monitor.json` (one target per schedule, with its own alert rules), the collections (with their run presets) and the environments, globals and collection variables the schedules use. **Webhook URLs are not exported**: `monitor.json` only names the variable that holds each one (`APILIX_WEBHOOK_<SCHEDULE>_<n>`), which `.env.example` lists.
  - The certificate choices of the app go with it, per target: `insecureHosts` (the trusted servers), `caCert` (a PEM file with the custom CA certificates) and `sslVerification: false` when the check is off. A server certificate is checked otherwise.
  - **The environments are written with their secrets**, as the schedules need them to run: keep the folder private. Paused schedules and those whose collection, preset or environment is gone are left out, and the message says how many. Response schemas used by a collection travel inside its file (with the schema mode of the app), so a strict schema still fails the run; database connections are not part of the folder.
- A request counts as failed when it errors or one of its tests or assertions fails. A response with a bad status code and no assertion on it passes, as in a normal run: give the requests of a scheduled collection a **status** assertion (Assertions tab).

### Finding flaky tests

`apilix flaky <report.json|dir>...` reads several JSON reports of the same collection (files, or directories of `.json` files) and tells which requests and tests are unstable. Reports are ordered by their date (the order of the arguments when a report has none). Each request is observed once per iteration of each run (a request run several times in one iteration, with `setNextRequest()`, counts once and is failed if any execution failed); skipped requests are ignored. Requests are matched by id; when any report lacks ids (reports from older versions), all reports are matched by name, method and URL instead.

| Status | Meaning |
|---|---|
| `FLAKY` | The result changes back and forth, or the request is green only because of a retry |
| `REGRESSED` | It passed, then fails from some run on |
| `FIXED` | It failed, then passes from some run on |
| `ALWAYS FAILS` | It never passed |

A request needs at least 3 observations (`--min-runs <n>` to change it) before it is judged. Inside an unstable request, the unstable tests are listed with their failure rate.

Options: `--format text|json`, `--out <file>`, `--fail-on-flaky` (exit code `1` when a request is flaky, `0` otherwise: without it the command only reports).

```bash
apilix flaky artifacts/nightly/ --fail-on-flaky
```

#### Unstable requests in the Runner

When a run has finished, the Runner shows **Unstable requests**: the requests (and tests) that do not give the same result from one run to the next, with the same statuses as `apilix flaky`. A request that is flaky or has regressed also gets a badge in the results. The panel needs at least 3 remembered runs; the HTML report you export from the Runner includes the same list.

Which runs are remembered is set in **Settings → Appearance → Runner history**:

- **Simple**: the last 5 runs and the runs you saved.
- **Complete**: also a compact copy of every finished run (no response bodies or headers), up to 50 per collection and 300 overall. A run of more than 5,000 results is not kept.

The default is **Complete on the desktop app** (the history is a file next to the other run files) and **Simple on the web** (browser storage is small). Switching to Complete starts the history from the next run.

### HTML report

`--reporter html` (or `all`) produces one HTML file with no script and no external resource, so it can be attached to a ticket or opened offline:

- the verdict and the summary (requests, passed, failed, request errors, skipped, schema warnings, budget breaches, duration)
- the performance budgets, with the requests above the limit and the measured p95
- the run configuration (preset, tags, iterations, retries...)
- every request of every iteration, with filters (all, failed, retried, over budget, skipped), a response-time bar, and a detail with the request, response, tests, script logs, warnings and child requests

Credentials are **masked by default**: sensitive headers, URL query values, request and response bodies, script logs and error messages. Pass `--include-credentials` to keep them. Response bodies longer than 20,000 characters are cut in the HTML; the JSON report keeps them whole. The JSON report itself is not masked.

#### Exporting a report from the Runner

Once a run has finished (or when you view a saved run), **Export report** in the results bar downloads it as:

- **HTML report**: the same page as `--reporter html`.
- **JSON report**: the format of `apilix run --reporter json`, so the file works with `apilix run --rerun-failed` and `apilix compare`.
- **JUnit XML**: for CI dashboards.

**Mask credentials** is checked by default and applies to the HTML and JSON files (headers, URL parameters, bodies, script logs, data rows). Untick it to keep the literal values. The Runner does not time a run as a whole, so reports exported from it have no start time and no duration, and the run configuration only lists the settings the Runner records (retries, iterations, delay, child requests, conditional flow, budgets).

To build the HTML later from a JSON report: `apilix report run.json --out report.html` (`--theme dark|light|auto`, `--include-credentials`).

Output rules:

- `--reporter table` prints to terminal only.
- `--reporter json` writes JSON to standard output unless `--out` or `--out-dir` is set.
- `--reporter junit` writes JUnit XML to standard output unless `--out` or `--out-dir` is set.
- `--reporter html` writes a self-contained HTML report to standard output unless `--out` or `--out-dir` is set (`apilix-run.html`). See [HTML report](#html-report).
- `--reporter all` requires `--out-dir` and writes `apilix-run.json`, `apilix-run.junit.xml` and `apilix-run.html`. It replaces the former `both` reporter, which now fails with a message pointing to `all`.
- Invalid collection files, unreadable files, malformed JSON, and malformed CSV input fail immediately with exit code `2`.
- In the JSON report, each request result carries a `requestId` (the id of the request in the collection) in addition to its `name`. Names are not unique, so tools that match results between two runs should use `requestId`. Requests without an id, and reports produced before this field existed, do not have it.

### CLI Examples

Run a collection once and print JSON to the terminal:

```bash
npm run cli -- run \
  ./collection.json \
  -e ./environment.json \
  --reporter json
```

Write a JUnit report for CI test publishing:

```bash
npm run cli -- run \
  ./collection.json \
  -e ./environment.json \
  --reporter junit \
  --out ./artifacts/apilix.junit.xml
```

Run one iteration per CSV row and publish both report formats:

```bash
npm run cli -- run \
  ./collection.json \
  -e ./environment.json \
  --csv ./users.csv \
  --reporter all \
  --out-dir ./artifacts
```

Run one iteration per JSON data object:

```bash
npm run cli -- run \
  ./collection.json \
  -e ./environment.json \
  --data ./users.json \
  --reporter json
```

Retry each failing request up to 3 times with exponential backoff:

```bash
npm run cli -- run \
  ./collection.json \
  -e ./environment.json \
  --retry 3 \
  --retry-delay 500 \
  --retry-backoff exponential \
  --reporter json
```

Enable child requests and keep `setNextRequest()` flow control active:

```bash
npm run cli -- run \
  ./workflow.json \
  -e ./environment.json \
  --execute-child-requests \
  --reporter json \
  --out ./artifacts/workflow.json
```

Disable conditional jumps and force straight-line execution order:

```bash
npm run cli -- run \
  ./workflow.json \
  --no-conditional-execution \
  --reporter json
```

Adjust network behavior for CI:

```bash
npm run cli -- run \
  ./collection.json \
  --timeout 10000 \
  --no-follow-redirects \
  --reporter json
```

Trust a private CA:

```bash
npm run cli -- run \
  ./collection.json \
  -e ./environment.json \
  --ca-cert ./certs/internal-ca.pem \
  --reporter json
```

Present a client certificate for mTLS against all hosts:

```bash
npm run cli -- run \
  ./collection.json \
  -e ./environment.json \
  --ca-cert ./certs/internal-ca.pem \
  --client-cert ./certs/client.pem \
  --client-key ./certs/client.key \
  --reporter json
```

Scope the client certificate to a specific host pattern:

```bash
npm run cli -- run \
  ./collection.json \
  -e ./environment.json \
  --client-cert ./certs/client.pem \
  --client-key ./certs/client.key \
  --client-cert-host '*.internal.corp' \
  --reporter json
```

Use an encrypted private key:

```bash
npm run cli -- run \
  ./collection.json \
  --client-cert ./certs/client.pem \
  --client-key ./certs/client.key \
  --client-key-passphrase 'my-passphrase' \
  --reporter json
```

Disable ANSI colors for plain CI logs:

```bash
npm run cli -- run \
  ./collection.json \
  --no-color
```

Build standalone CLI binaries (macOS/Linux/Windows):

```bash
npm run cli:build:binaries
```

On Linux and Windows the Apple Silicon binary comes out unsigned unless `ldid` is installed, and macOS does not start it: build it on a Mac.

### Standalone Binary Examples

After building binaries, run Apilix directly without `npm run`.

To download the latest CLI binary from the terminal, use GitHub CLI:

```bash
gh release download --repo cmik/apilix --pattern "apilix-*"
```

Or use curl for a direct download (macOS example, Apple Silicon; the Intel one is `apilix-macos`):

```bash
curl -fL -o apilix-macos-arm64 https://github.com/cmik/apilix/releases/latest/download/apilix-macos-arm64
```

macOS (`apilix-macos-arm64` on Apple Silicon, `apilix-macos` on Intel):

```bash
./dist/cli/apilix-macos-arm64 run ./collection.json -e ./environment.json
```

Linux:

```bash
./dist/cli/apilix-linux run ./collection.json -e ./environment.json --reporter json
```

Windows (PowerShell):

```powershell
.\dist\cli\apilix-win.exe run .\collection.json -e .\environment.json --reporter all --out-dir .\artifacts
```

If you rename one binary to `apilix` and put it on your `PATH`, you can use shorter commands:

```bash
apilix run ./collection.json --reporter table
apilix run ./collection.json --reporter junit --out ./artifacts/apilix.junit.xml
```

> **Tips**
>
> - Use `--csv` or `--data` when each row/object should become a separate iteration; `--iterations` is only used when no data file is supplied. You cannot use both flags at once.
> - Use `--reporter all --out-dir ...` when your CI system needs JUnit for test dashboards, JSON for later analysis and HTML to share with people who do not read JSON.
> - Use `--retry` for flaky tests or rate-limited endpoints. The `retryAttempts` count is included in the JSON report and annotated in the JUnit `classname` attribute.

### CLI Flags Reference

| Flag | Short | Description |
|---|---|---|
| `./collection.json` (positional) | | Collection JSON file path — preferred syntax |
| `--collection <path>` | | Legacy alternative to the positional argument |
| `--environment <path>` | `-e` | Environment JSON file to apply |
| `--globals <path>` | | Globals JSON file to apply |
| `--collection-vars <path>` | | Collection variables JSON file to apply |
| `--databases <path>` | | Database connections JSON file (array or `{ "databases": [] }`) for SQL-like, named MongoDB, Redis, and DynamoDB requests |
| `--csv <path>` | | CSV file for data-driven iterations (one row = one iteration) |
| `--data <path>` | | JSON array file for data-driven iterations (one object = one iteration) |
| `--data-source <path>` | | Read the rows from a database connection of `--databases` (see [Data Set from a Database](#data-set-from-a-database)); not with `--csv`, `--data` or `--rerun-failed` |
| `--iterations <n>` | | Number of iterations when no data file is supplied (default: `1`) |
| `--tag <tags>` | | Run only the requests with one of these tags, folder tags included (comma-separated, repeatable; see [Run by Tags from the CLI](#run-by-tags-from-the-cli)) |
| `--exclude-tag <tags>` | | Skip the requests with any of these tags (comma-separated, repeatable) |
| `--preset <name\|id>` | | Run a preset stored in the collection (see [Run Presets from the CLI](#run-presets-from-the-cli)); options typed on the command line win |
| `--rerun-failed <report.json>` | | Re-run only the requests that failed in a previous JSON report (see [Re-run Failed Requests from the CLI](#re-run-failed-requests-from-the-cli)) |
| `--budget-max-ms <ms>` | | Performance budget: fail any request slower than this (see [Performance Budgets from the CLI](#performance-budgets-from-the-cli)) |
| `--budget-p95-ms <ms>` | | Performance budget: fail the run when the p95 of the response times is above this |
| `--retry <n>` | | Max retries per request on failure (0–10, default: `0`) |
| `--retry-delay <ms>` | | Base delay between retries in ms (default: `1000`) |
| `--retry-backoff <type>` | | Backoff strategy: `fixed` (default) or `exponential` |
| `--retry-on <target>` | | What triggers a retry: `both` (default), `failures`, or `errors` |
| `--mongo-uri <uri>` | | Override MongoDB connection URI for all MongoDB requests in the collection |
| `--mongo-db <db>` | | Override MongoDB database name for all MongoDB requests |
| `--reporter <type>` | | Output format: `table` (default), `json`, `junit`, `html`, or `all` |
| `--out <path>` | | Write `json`, `junit` or `html` output to this file instead of stdout |
| `--out-dir <path>` | | Write the report files here (required for `--reporter all`) |
| `--report-theme <theme>` | | Theme of the HTML report: `dark` (default), `light` or `auto` |
| `--include-credentials` | | HTML report: keep literal credentials (masked by default) |
| `--timeout <ms>` | | Per-request timeout in milliseconds (default: `30000`) |
| `--execute-child-requests` | | Execute HTTP calls made inside scripts via `apx.executeRequest()` |
| `--max-child-depth <n>` | | Levels deep `apx.executeRequest()` may go: a request that calls itself stops there with a failed test (`0` = no limit, default `10`) |
| `--no-conditional-execution` | | Ignore `setNextRequest()` calls; run requests in listed order |
| `--bail` | | Stop the run on the first test failure or request error |
| `--schema-mode <mode>` | | Run-level ceiling for [response schema](Response-Schemas) checks: `off`, `warn` (default), or `strict`. `warn` downgrades `strict` links to warnings; `strict` lets each link's own mode apply (a link set to `off` stays off) |
| `--schema-timeout <ms>` | | Time limit for one schema validation, `100`–`10000` (default: `2000`; also `APILIX_SCHEMA_TIMEOUT_MS`). Out of range exits with code `2` |
| `--no-ssl-verification` | | Do not check TLS certificates. They are checked by default since 1.0.0-beta.41; `--ssl-verification` is still accepted |
| `--insecure-host <host>` | | Accept the certificate of this server as it is (repeatable: `host:port`, `host` or `*.domain`) |
| `--ca-cert <path>` | | PEM CA certificate(s) to add to the trust store |
| `--client-cert <path>` | | PEM client certificate for mTLS (must be paired with `--client-key`) |
| `--client-key <path>` | | PEM private key for `--client-cert` (must be paired with `--client-cert`) |
| `--client-key-passphrase <pass>` | | Passphrase for an encrypted `--client-key` |
| `--client-cert-host <pattern>` | | Hostname or `*.wildcard` scope for the client certificate (default: `*` — all hosts) |
| `--no-follow-redirects` | | Return redirect responses instead of following them automatically |
| `--no-color` | | Disable ANSI colour sequences — useful for plain CI logs |

The command line runs MySQL, PostgreSQL and MongoDB requests only: those of the other databases fail.

`--databases` file example:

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
  }
]
```

Use IDs from this file in:

- `request.database.connectionId` (preferred for SQL requests)
- `request.sql.connectionId` (legacy SQL compatibility)
- `request.mongodb.connection.connectionId` (named MongoDB)

### Re-run Failed Requests from the CLI

Save the JSON report of a run, then run again only what failed:

```bash
node bin/apilix.js run ./collection.json -e ./env.json --reporter json --out run1.json
node bin/apilix.js run ./collection.json -e ./env.json --rerun-failed run1.json --reporter json --out run2.json
```

- A request counts as failed when it has a request error or at least one failed test.
- Only the iterations that had a failure are run again, with the **same data row** and the **same iteration number** as in the first run (so `run2.json` can be compared with `run1.json`). The new report records the first run in `config.rerunOf`.
- You still pass the collection, environment and other options yourself: the report does not store them.
- Do not combine it with `--csv`, `--data` or `--iterations` (exit code `2`).
- If the report has no failure, nothing runs and the exit code is `0`.
- Failures are matched by request id. A report made before ids were recorded is matched by name, method and URL, with a warning. A failed request that no longer exists in the collection is skipped with a warning; if none of them exists, the command stops with exit code `2`.
- **Limit:** each iteration starts from a clean set of variables, so a request that relied on a value set by an earlier request of the same iteration (a token from a login request, for example) may fail when run alone. Re-run the whole iteration in that case.
- If a script in a re-run jumps with `setNextRequest()` to a request that is not part of the re-run, the jump is treated as a missing target and the iteration ends.

### Performance Budgets from the CLI

Fail a run when the API gets too slow, without mixing that up with a broken API:

```bash
node bin/apilix.js run ./collection.json --budget-max-ms 800 --budget-p95-ms 400
```

- `--budget-max-ms <ms>`: every request must answer within this time. Each request gets a synthetic test `Budget: response time <= N ms`, shown with the other tests and in the JUnit report. A slow request fails it with the measured time.
- `--budget-p95-ms <ms>`: the 95th percentile (nearest rank) of the response times of the whole run must stay under this value. Requests that got no response are left out, and so are the child requests of scripts.
- Both are optional and can be combined. Values are milliseconds between 1 and 3 600 000; anything else is a usage error (exit code `2`).
- Exit code `3` means a budget was exceeded **and nothing else failed**. If an assertion fails or a request errors, the exit code stays `1`, so a pipeline can tell "slower" from "broken".
- The JSON report gets a `budgets` section (`maxMs`, `p95Ms`, `p95ValueMs`, `maxBreaches`, `p95Breached`) and `summary.budgetFailed`. The run summary line on stderr adds a `Budgets:` line.
- Budget tests count as failed tests, so `--rerun-failed` runs the slow requests again too.

### Load Testing from the CLI

`apilix load <collection>` runs the collection with several virtual users in a loop and reports throughput, latency percentiles (p50 to p99) and errors, with thresholds (`--budget-p95-ms`, `--budget-max-ms`, `--max-error-rate`, exit code `3`). It is limited to 50 users and 60 s unless `--allow-large` is given, and asks for `--i-own-this-target` for a host that is neither local nor private. The Runner has a **Load test** mode too (switch at the top of the panel) with live curves. See [Load Testing](Load-Testing).

---

### Run Presets from the CLI

A preset is a named run configuration stored in the collection file, under `apilix.presets`:

```json
{
  "info": { "name": "Shop API" },
  "item": [ ... ],
  "apilix": {
    "presets": [
      { "id": "p-smoke", "name": "Smoke", "requestIds": ["req-login", "req-health"], "iterations": 1, "bail": true, "budgetMaxMs": 800 },
      { "id": "p-fast", "name": "Fast checks", "tags": ["smoke"], "excludeTags": ["slow"] }
    ]
  }
}
```

```bash
node bin/apilix.js run ./collection.json -e ./env.json --preset Smoke
```

- `--preset` takes the name (case-insensitive) or the id. `requestIds` is the list of requests to run, **in that order**; leave it out to run the whole collection.
- A preset selects requests with `requestIds` (run in that order), with a tag filter (`tags`: any of, `excludeTags`: none of; see [Run by Tags from the CLI](#run-by-tags-from-the-cli)), or both: the tags then narrow the listed requests, whose order is kept. With tags only, the requests run in tree order and requests tagged later are included.
- **`--tag` and `--exclude-tag` typed on the command line win**, each on its own: `--preset "Fast checks" --exclude-tag flaky` keeps the preset's `tags` and replaces its `excludeTags`.
- Supported options: `iterations`, `delay`, `executeChildRequests`, `conditionalExecution`, `bail`, `maxRetries`, `retryDelay`, `retryBackoff`, `retryOn`, `budgetMaxMs`, `budgetP95Ms`. Invalid values are dropped.
- **Options typed on the command line win** over the preset (`--preset Smoke --iterations 3` runs 3 iterations).
- A preset never holds a data file, an environment or a secret: pass `-e`, `--csv`, `--data` yourself.
- Requests of the preset that no longer exist are skipped with a warning. If none exists, or the preset is unknown, the command exits with `2`. `--preset` cannot be combined with `--rerun-failed`.
- The JSON report records the preset in `config.preset`.

### Run by Tags from the CLI

Requests and folders can carry tags, stored in the collection file under `apilix.tags` of each item. A request has its own tags plus those of every folder above it:

```json
{
  "item": [
    { "id": "req-login", "name": "Login", "apilix": { "tags": ["smoke", "auth"] }, "request": { ... } },
    { "name": "Reports", "apilix": { "tags": ["slow"] }, "item": [ ... ] }
  ]
}
```

Tags are case-insensitive (stored in lower case) and made of letters, digits and `. _ : / -`, up to 40 characters, 20 per item.

```bash
# requests tagged smoke OR auth
apilix run ./collection.json --tag smoke,auth

# everything except the slow requests
apilix run ./collection.json --exclude-tag slow

# a preset, restricted to its smoke requests (the preset order is kept)
apilix run ./collection.json --preset Nightly --tag smoke
```

- `--tag` keeps a request when it has **at least one** of the tags; `--exclude-tag` drops it when it has **any** of them. Both flags can be repeated and take comma-separated lists.
- Without `--preset`, the kept requests run in tree order.
- Requests that a kept request starts with `setNextRequest()` still run when conditional execution is on.
- An invalid tag, a filter that keeps no request, or tags combined with `--rerun-failed` is a usage error (exit code `2`).
- The JSON report records the filter in `config.tags` and `config.excludeTags`.

### Compare Two Runs from the CLI

Compare two JSON reports of the same collection, for example the last green run and the run of a pull request:

```bash
node bin/apilix.js compare baseline.json current.json
node bin/apilix.js compare baseline.json current.json --format json --out diff.json
```

Requests are matched inside the same iteration number, by request id (by name, method and URL when a report has no ids). Each request is one of:

| Label | Meaning |
|---|---|
| `REGRESSION` | Passed in the first report, fails in the second, **or** already failed and now has a test that newly fails |
| `FIXED` | Failed in the first report, passes in the second |
| `STILL FAILING` | Fails in both, with the same failing tests |
| `CHANGED` | Same pass/fail state, but the status code or the list of tests differs |
| `ADDED` / `REMOVED` | Only in the second / only in the first report |

A request is also listed as `SLOWER` or `FASTER` when its response time changed by at least `--time-min-ms` (default 100) **and** `--time-min-pct` (default 25). Unchanged requests are not listed.

Exit codes: `1` when there is at least one `REGRESSION`, `0` otherwise (slower requests and other changes are reported but do not fail the command), `2` for a usage error such as an unreadable file or a file that is not an Apilix JSON report. `--format json` writes a `kind: "comparison"` document with the summary and every entry.

### TLS and Certificates

The CLI supports three levels of TLS credential configuration.

#### Custom CA Certificate (`--ca-cert`)

Use `--ca-cert <file>` to inject one or more PEM-encoded CA certificates into the trust store. The custom CA is merged with the operating system's system CAs, not replacing them.

- Accepts a single PEM file. To trust multiple CAs, concatenate them into one file.
- Has **no effect** on HTTP requests with `--no-ssl-verification` (the CLI emits a warning).
- Equivalent to the **Custom CA Certificate** field in the Settings modal.

```bash
npm run cli -- run ./collection.json \
  --ca-cert ./certs/internal-ca.pem
```

#### Client Certificate for mTLS (`--client-cert` / `--client-key`)
Use `--client-cert` and `--client-key` together to present a client certificate during the TLS handshake (mutual TLS). Both flags must always be used together — providing only one produces an exit code `2` error.

| Flag | Description |
|---|---|
| `--client-cert <file>` | PEM-encoded client certificate |
| `--client-key <file>` | PEM-encoded private key for the certificate |
| `--client-key-passphrase <pass>` | Passphrase to decrypt an encrypted key (optional) |
| `--client-cert-host <pattern>` | Hostname or `*.wildcard` to scope the certificate; defaults to `*` (all hosts) |

`--client-cert-host` supports three formats:

| Pattern | Matches |
|---|---|
| `api.example.com` | That exact hostname only |
| `*.example.com` | Any subdomain of `example.com` |
| `*` (default) | Every request in the run |

> The certificate of the server is checked too. If it is signed by a private authority, add `--ca-cert`; if it is self-signed, use `--insecure-host`.

### Exit Codes

| Code | Meaning |
|---|---|
| `0` | Successful run — no failed assertions and no request errors |
| `1` | One or more failed assertions, request errors, or runner flow errors (including `strict` response schema violations) |
| `2` | Invalid CLI usage or unreadable / invalid input file (collection, environment, CSV, JSON data), or an invalid `--schema-mode` / `--schema-timeout` / `--max-child-depth` / `--budget-*` value |
| `3` | A [performance budget](#performance-budgets-from-the-cli) was exceeded and nothing else failed |

Response schema violations in `warn` mode (the default) do not change the exit code; they are counted as `schemaWarnings` in the summary and shown at the end of the completion line.

---

## Database Requests in the Runner

Collections can contain any mix of HTTP and database requests. The runner processes them in sequence, and each database request receives the current environment and collection variable state.

**Status column:** Database requests show protocol-specific status labels instead of HTTP status codes:

- MongoDB: `MONGO_SUCCESS`, `MONGO_PARTIAL`, `MONGO_ERROR`
- SQL-like: `SQL_SUCCESS`, `SQL_ERROR`
- Redis: `REDIS_SUCCESS`, `REDIS_ERROR`
- DynamoDB: `DYNAMODB_SUCCESS`, `DYNAMODB_ERROR`

**Retry:** The retry setting does **not** apply to database requests. Each database request executes once per iteration to reduce accidental duplicate writes on transient failures.

**Timeout:** The per-run maximum of 1800 seconds applies across all requests (HTTP + database combined). Long-running queries and operations consume from this shared budget.

**Variables propagate normally:** Capture values from database results in test scripts and use them in subsequent requests in the same iteration:

```js
// In test script of a database request
const result = apx.response.json();
apx.environment.set('newUserId', String(result.insertedId));
```

See [MongoDB Requests](MongoDB-Requests) for MongoDB-specific behavior.

---

## Opening the Runner

Click the **Runner** icon in the Activity Bar (left sidebar) to open the Runner panel. The Runner opens as its own view in place of the request builder.

You can also right-click any collection or folder in the Collection Tree and choose **Execute in Runner** to open the Runner pre-configured with that collection (or folder) and all its requests selected.

![Runner panel — configuration view](images/runner-config.png)

---

## Selecting Requests

The **Request Selection Tree** mirrors the collection's folder structure. Each request has a checkbox; folders have an aggregate checkbox with an indeterminate state when partially selected.

![Request selection tree](images/runner-selection-tree.png)

| Control | Action |
|---|---|
| **Collection dropdown** | Switch which collection to run |
| **Folder checkbox** | Select or deselect all requests inside the folder |
| **Request checkbox** | Toggle a single request |
| **Select All** | Check every request in the collection |
| **Deselect All** | Uncheck all requests |
| Request count badge | e.g. `(3/5)` — selected / total in folder |

**Request badges** shown in the tree:

| Badge | Meaning |
|---|---|
| `next` (amber) | This request's script calls `setNextRequest()` — it will influence execution order |
| `child` (violet) | This request's script calls `apx.executeRequest()` — it spawns child requests at run time |
| tag (grey) | A tag of the request, its own or one of its folders' (the first three; hover `+N` for the rest) |

### Selecting by Tag

When requests of the collection carry [tags](Collections-and-Requests#tags), a **Filter by tag** row lists every tag with its number of requests. Each click on a tag moves it to the next state:

| State | Look | Effect |
|---|---|---|
| Included (first click) | orange, `+` | Only requests with at least one included tag are selected |
| Excluded (second click) | red, struck through, `−` | Requests with an excluded tag are left out |
| Cleared (third click) | grey | The tag no longer filters; with no filter left, every request is selected again |

Folder tags count for their requests, and the selection is rebuilt in tree order each time. As soon as you tick, untick or reorder a request by hand, the filter no longer applies and the chips go back to grey.

Saving a [preset](#run-presets) while a filter is active stores the **filter** rather than the list of requests, so requests tagged later are run too.

From the CLI, use `--tag` and `--exclude-tag` (see [Run by Tags from the CLI](#run-by-tags-from-the-cli)).

### Reordering Requests

The **Execution Order** list below the selection tree shows the selected requests in run order. Drag any row up or down to change the order. The execution order is independent of the folder hierarchy — you can interleave requests from different folders.

![Execution order drag-and-drop](images/runner-execution-order.png)

---

## Configuring the Run

### Run Presets

A preset saves the request selection (with its order) and the run options under a name, so you can replay the same run in one click. Presets are stored in the collection (`apilix.presets`): they travel with the exported collection file and the CLI runs them with `apilix run --preset <name>` (see [Run Presets from the CLI](#run-presets-from-the-cli)).

The **Preset** row sits under the collection selector:

| Action | What it does |
|---|---|
| **Choose a preset** | Selects the preset's requests in its order and sets its options. Options the preset does not hold go back to their defaults. Requests deleted since the preset was saved are left out, with a warning. |
| **Save as…** | Saves the current selection and options as a new preset. Names are unique in a collection (case ignored). |
| **Update** | Replaces the chosen preset with the current selection and options. |
| **Rename** / **Delete** | Renames or deletes the chosen preset (deleting asks for a confirmation). |

A preset holds: the selected requests (left out when every request runs in tree order or when a [tag filter](#selecting-by-tag) is active, so requests added or tagged later run too) or the tag filter, iterations, delay, retry settings, conditional execution, child requests and performance budgets. It never holds the data file, the environment or any secret. A collection holds at most 50 presets.

### Iterations
> When a data file (CSV or JSON) is uploaded, the iteration count is ignored — the runner runs one iteration per data row instead.

### Delay

Set an inter-request delay in milliseconds. A non-zero delay inserts a pause between each request. Useful for rate-limited APIs or simulating realistic user pacing.

### Retry on Failure

Configure automatic retries for requests that fail with a network error or test assertion failure.

| Setting | Description |
|---|---|
| **Max Retries** | Number of additional attempts per request (0 = disabled, max 10). When `0`, retry is off. |
| **Delay (ms)** | Base pause between retry attempts (visible when Max Retries > 0). |
| **Backoff** | `Fixed` — every retry waits the same delay. `Exponential` — delay doubles on each attempt (capped at 30 s). |
| **Retry on** | `Both` — retry on test failures or network errors. `Failures` — retry only when a test assertion fails. `Errors` — retry only on network/connection errors. |

When a request is retried, the final result (the last attempt's response and test results) is what gets recorded. An amber **retried ×N** badge appears on the request row to indicate how many extra attempts were made.

> **Retry vs. Bail:** If `--bail` is also active, a run stops on the first request that still fails after all retries are exhausted.

### Conditional Execution

When **Conditional Execution** is enabled (default: on), the runner resolves `setNextRequest()` chains before the run begins. If a selected request's script statically references a `setNextRequest('Target Name')` call, the named target is automatically appended to the execution chain after that request — even if it wasn't manually selected.

Auto-added requests are shown in an **Execution Preview** panel below the configuration. Requests shown in this panel that were not manually selected are labelled *auto-added*.

When disabled, every request executes in the listed order regardless of any `setNextRequest()` calls in scripts. The calls are still executed at runtime but have no effect on ordering.

### Execute Child Requests

When enabled, the runner also executes HTTP requests triggered inside scripts via `apx.executeRequest()`. These appear as **child rows** nested under their parent request in the results panel, tagged `pre` (triggered in a pre-request script) or `test` (triggered in a test script).

Requests launched by requests may go **10 levels deep** by default. A request that calls itself (or two that call each other) stops there and the run shows a failed test named `apx.executeRequest depth limit`, instead of looping until the 30-minute limit of a run. The limit is on the depth only: a request that launches itself twice still makes about 2^depth calls, so keep the value low if your scripts fan out. Change it in **Settings → Requests** (`0` = no limit) or with `--max-child-depth` in the CLI.

### Response Schema Checks

The **Response schemas (limit)** selector sets how the run treats [response schemas](Response-Schemas) linked to requests: **Off** (no checks), **Warn** (default: violations are shown but never fail the run), or **Strict** (each link keeps its own mode, so `strict` links fail the test). The selector is a ceiling over the per-link modes, and your choice is remembered.

For every request with a link that matches the response status, the runner adds a test named `Schema: <status>`. See [Response Schemas](Response-Schemas#schema-checks-in-the-collection-runner) for what counts as a violation (an empty body is skipped, a non-JSON body is a violation).

### Mock Server Mode

When the Mock Server is running and **Run in Mock Server** is enabled, all requests in the run are routed through the mock server's base URL. Useful for testing your collection against mock responses without hitting a live backend.

See [Mock Server](Mock-Server) for how to define routes and start the server.

---

## Data-driven Runs

Upload a data file to drive iterations with real data. Each row (CSV) or object (JSON) becomes one iteration, with its values available as variables in scripts and URL/header/body templates.

### CSV Files

> **Generate dataset…** (next to **Data File**) builds a CSV for the selected requests' `{{variables}}`: valid, boundary, invalid, unicode and input-validation (injection-lite) values, with `case` and `expected_status` columns. It works without AI; see [AI Features](AI-Features#generate-test-data-runner). Only use it against APIs you are responsible for.

```csv
username,password,expectedRole
alice,secret1,admin
bob,secret2,user
carol,secret3,viewer
```

- The **first row** is the header row — column names become variable keys.
- Each **subsequent row** is one iteration.
- Values are always strings. Convert in scripts when needed (e.g. `Number(apx.iterationData.get('count'))`).
- A **preview table** (first 5 rows) is shown after upload.

Use `--csv <path>` from the CLI.

### JSON Files

```json
[
  { "username": "alice", "password": "secret1", "expectedRole": "admin" },
  { "username": "bob",   "password": "secret2", "expectedRole": "user"  }
]
```

- The file must contain a **top-level JSON array** of objects.
- Keys from the first object are used as headers for the preview table.
- Values can be any JSON primitive (strings, numbers, booleans) — they are available in scripts as-is, and substituted as strings in `{{variable}}` placeholders.
- A **preview table** (first 5 objects) is shown after upload.

Use `--data <path>` from the CLI. You cannot use `--csv` and `--data` together.

### Data Set from a Database

Instead of a file, the rows of a run can come from a table, a collection or a query of a database connection of the workspace. One row is one iteration, the column names become the variables, every value becomes text and NULL becomes an empty string.

- **Runner**: *Data File → From database…*. Pick a connection (PostgreSQL, MySQL, SQLite or MongoDB), then a table, a collection or a query, and *Preview*. *Use these rows once* copies the rows like a file. *Read at every run* keeps the source and reads it again each time the collection runs. The connection holds the credentials; the data set only names it.
- **Read-only**: the database is asked for a read-only transaction, one statement, at most 1000 rows (100 by default). A filter or sort that contains `;` or a comment is refused. The account of the connection should itself be read-only.
- **Table mode** takes the columns, a filter (the text after `WHERE`) and a sort (after `ORDER BY`). Set a sort if the order of the iterations matters. **Collection mode** (MongoDB) takes a filter and sort as JSON and the fields to read (`address.city`). **Query mode** takes a `SELECT`, or a MongoDB aggregation pipeline over a collection (`$out`, `$merge`, `$where`, `$function` are refused).
- `{{variables}}` in the source and in the connection are replaced with the environment, collection and global values.
- When the source has more rows than its limit, the run uses the first rows and says so (a warning when the limit is the default 100 or the maximum 1000, a plain note when you typed another number). An empty result stops the run with an error. A re-run of failed requests keeps the rows of the original run.
- **CLI**: `--data-source <file>` with a JSON file such as `{ "type": "database", "connectionId": "pg", "mode": "table", "table": "users", "orderBy": "id", "limit": 50 }`, together with `--databases`. The CLI reads PostgreSQL, MySQL and MongoDB. When rows are left out, stderr says `Warning: the data source has more rows than its limit…` for the default (100) or maximum (1000) limit, and `Note: …` with the same text for any other limit.

### Accessing Data in Scripts

Both formats expose the current row's values through `apx.iterationData`. It is read-only (`.get()` and `.has()` only).

```js
// Pre-request script — inject data file values into the request body
const username = apx.iterationData.get('username');
const password = apx.iterationData.get('password');

// Store as environment variables for use in {{variable}} placeholders
apx.environment.set('username', username);
apx.environment.set('password', password);
```

```js
// Test script — validate against expected value from the data file
apx.test("Role matches expected", () => {
  const expected = apx.iterationData.get('expectedRole');
  apx.expect(apx.response.json().role).to.equal(expected);
});
```

The current row's values are also shown in the **Iteration Block header** during the run (e.g. `username=alice | expectedRole=admin`).

---

## Running, Pausing, and Stopping

| Control | Action |
|---|---|
| **Run** | Start the run. The configuration panel collapses and the results panel appears. |
| **Pause** | Pause after the current request completes. The run waits until resumed. |
| **Resume** | Continue from where it was paused. |
| **Stop** | Cancel the run immediately after the current request. Partial results are preserved. |

While a run is in progress, the configuration panel is hidden. Click the **⚙ Configure** toggle to reveal it without stopping the run.

---

## Live Results

Results stream in as each request completes. The results panel is divided into collapsible **Iteration Blocks**.

![Runner results panel — live](images/runner-results.png)

### Iteration Blocks

Each iteration is a collapsible block with a summary badge:

| Badge colour | Meaning |
|---|---|
| Red | One or more network errors in this iteration |
| Yellow | Some tests failed |
| Green | All tests passed |
| Grey | No tests defined — shows request count instead |

The header also shows data row values when a data file was used (e.g. `username=alice | expectedRole=admin`).

### Request Rows

Each request row shows:

| Column | Description |
|---|---|
| **Status** | HTTP status code, colour-coded (green = 2xx, yellow = 4xx, red = 5xx, `ERR` if network error) |
| **Method** | HTTP method |
| **Name** | Request name |
| **Response time** | Time in ms |
| **Retried badge** | Amber **retried ×N** pill — shown only when the request was retried at least once |
| **Test badge** | `passed/total` count — green if all passed, red if any failed |

Click a row to expand it and see individual test results.

### Test Results

Each test result shows:

| Indicator | Meaning |
|---|---|
| `✓` green | Test passed |
| `✗` red | Test failed — error message shown inline |
| `~` grey italic | Test skipped via `apx.test.skip()` (or a schema check skipped because the response body was empty) |
| `!` amber | Response schema violation in `warn` mode — the test counts as passing and the message is shown inline |

Tests added by the runner itself (`Schema: 200`, ...) carry a `schema` badge. When there are schema warnings, the run summary shows a **Schema warnings** counter.

### Child Requests

If **Execute Child Requests** is enabled and a script calls `apx.executeRequest()`, child requests appear nested under the parent with a tree connector. Each child row shows:

- Status, method, name, response time
- A tag badge: `pre` (blue) for requests fired from a pre-request script, `test` (purple) for requests fired from a test script
- Expandable test results

### setNextRequest Jump Indicators

When a request's script calls `apx.execution.setNextRequest('Target')`, a jump indicator is shown immediately after that request row:

```
↪  setNextRequest  →  Target Name
```

This makes the execution flow easy to trace visually, even in complex branching scenarios.

---

## Performance Metrics

After a run completes (or while it is still running), the **⚡ Performance Metrics** panel appears below the iteration blocks.

![Performance metrics panel](images/runner-performance-metrics.png)

### Statistics

| Stat | Description |
|---|---|
| **Min** | Fastest request in the run |
| **Avg** | Mean response time across all successful requests |
| **Max** | Slowest request in the run |
| **P50** | Median response time |
| **P95** | 95th percentile — 95% of requests were faster than this |
| **P99** | 99th percentile — 99% of requests were faster than this |

> Failed requests (network errors) are excluded from performance metrics. Retried requests contribute only the final attempt's response time. Child requests are included and shown in a distinct colour.

### Bar Chart

A bar chart plots the response time of every request in run order. Bar colour indicates speed:

**Parent requests:**
- Green — < 200 ms
- Orange — 200–800 ms
- Red — > 800 ms

**Child requests** (triggered by `apx.executeRequest()`):
- Cyan — < 200 ms
- Purple — 200–800 ms
- Pink — > 800 ms

Hover a bar to see the tooltip: `Request Name (METHOD): 123ms`.

---

## Execution Control from Scripts

Scripts can control the runner's flow dynamically. These calls are no-ops when a request is sent individually (outside the runner).

### Skip a Request

Call `apx.execution.skipRequest()` in a **pre-request script** to skip the HTTP request entirely. The request is still listed in the results but no HTTP call is made.

```js
// Pre-request script — skip if a required variable is missing
const userId = apx.environment.get('userId');
if (!userId) {
  console.warn('userId not set — skipping request');
  apx.execution.skipRequest();
}
```

### Jump to a Named Request

Call `apx.execution.setNextRequest(name)` in a **test script** to jump to a different request next, instead of proceeding sequentially.

```js
// Test script — loop back to a polling endpoint until job is done
const json = apx.response.json();
if (json.status === 'processing') {
  // Keep polling — come back to this same request
  apx.execution.setNextRequest('Poll Job Status');
} else {
  // Job done — proceed to the next step
  apx.execution.setNextRequest('GET /jobs/:id/result');
}
```

### Stop the Run

Pass `null` to stop the runner after the current request. No further requests or iterations execute.

```js
// Test script — abort the run on auth failure
apx.test("Auth check", () => {
  if (apx.response.code === 401) {
    console.error('Unexpected 401 — stopping run');
    apx.execution.setNextRequest(null);
  }
  apx.response.to.have.status(200);
});
```

### Jump by Request ID

For collections where multiple requests share the same name, use the ID-based variant. IDs are stable even if request names change.

```js
apx.execution.setNextRequestById('a1b2c3d4-...');
```

---

## Run History and Saved Runs

Apilix automatically tracks the last 5 completed runs per workspace and lets you save any run under a custom name for later review or re-execution.

### Automatic Recent Runs

Every run that completes or is stopped is automatically added to the **Recent** list in the Runner Runs sidebar. Up to 5 runs are kept; once the limit is reached the oldest entry is replaced.

Recent runs are saved without any manual action on your part — they are there the moment the run finishes.

### Saving a Run Manually

To preserve a run beyond the 5-entry rolling limit, save it with a custom name:

1. After a run completes (or is stopped), click the **Save Run** button that appears in the top-right corner of the results panel.
2. Type a name in the **Save Run** dialog (e.g. `Baseline v1.2 — staging`).
3. Press **Enter** or click **Save**.

The run is added to the **Saved** section of the Runner Runs sidebar and persists indefinitely until you delete it.

> **Tip:** The name field is pre-filled with the auto-generated label (`Collection Name — HH:MM:SS`) so you can see what you're naming before committing.

### Browsing Runs in the Sidebar

Click the **▶ Runner** icon in the Activity Bar to open the Runner panel. When runs exist, the sidebar shows two sections:

| Section | Contents |
|---|---|
| **Recent** | Up to 5 auto-saved runs, newest first. A **(N/5)** badge shows how full the buffer is. Click **Clear** to remove all recent entries. |
| **Saved** | All manually saved runs, newest first. Each row has a delete button (hover to reveal). |

Each run row shows:

| Element | Description |
|---|---|
| **Name** | Custom name (saved runs) or auto-generated label (recent runs) |
| **Collection name** | The collection the run was executed against |
| **Relative time** | e.g. `3m ago`, `2h ago`, `1d ago` |
| **Summary badge** | Total requests, passing tests (✓), failing tests (✗), and network errors (!). Badge is green when all tests pass, yellow when some fail, red when there are errors. |

### Loading a Past Run

Click any run row in the sidebar to load it into the Runner panel:

1. The Runner panel opens (or comes into focus).
2. The configuration is restored to match the original run: collection, selected requests, execution order, iterations, delay, retry settings, and advanced settings.
3. The original results are displayed in the results panel.
4. A **Viewing saved run** notice appears at the top of the results panel as a reminder that you are looking at historical data.

From this state you can:

- **Analyse the results** as-is.
- **Click Run** to re-execute with the same configuration. The notice disappears and new live results replace the historical ones. The new run is automatically added to Recent.
- **Modify any config** before re-running (e.g. change the iteration count or target environment).
- **Dismiss the notice** by clicking **×** without triggering a run.

### Re-running Only the Failed Requests

When a run has failures, click **Re-run failed (N)** in the results toolbar, or the circular-arrow icon on the run's row in the sidebar. Only the requests that failed run again, and only in the iterations where they failed.

- A request counts as failed when it has an error or at least one failed test.
- Each re-run iteration keeps the **data row** and the **iteration number** of the original run, so you can compare it with the first run. Iterations with no failure are skipped. A CSV or JSON data file does not need to be selected again.
- The new run is listed in Recent like any other run. Its configuration records which run it re-ran (`rerunOf`) and the environment that was active.
- If the active environment is not the one the original run used, a warning appears before the run starts. The run is not blocked.
- The button is disabled, with the reason in its tooltip, when the failed requests no longer exist in the collection. Runs recorded before request ids existed are matched by name, method and URL, and the tooltip says the match may be inexact.
- Conditional execution is off for a re-run, and a `setNextRequest()` that points to a request that is not re-run behaves as an unknown target.

> **Limit:** every iteration starts with empty variables. A request that depended on a value set by an earlier request of the same iteration (a login token, for example) can fail when it runs alone. Re-run the whole collection in that case. The CLI has the same feature: see `--rerun-failed` in [Re-run Failed Requests from the CLI](#re-run-failed-requests-from-the-cli).

### Comparing Two Runs

With results on screen (a finished run, or one loaded from the sidebar), pick another run of the same collection in the **Compare with…** list of the results toolbar. The list holds the recent and saved runs. A **Comparison** panel opens above the summary:

- Counters for **Regressions** (passed before, fails now, or a test that newly fails), **Fixed**, **Still failing**, **Slower** and **Faster**, and the average response time of both runs.
- One line per request that differs, with the status change, the response times, the error, and the tests that now fail, now pass, were added or removed. **Only differences** (on by default) hides the unchanged requests.
- Requests are matched inside the same iteration number, by request id; runs recorded before ids existed are matched by name, method and URL, and the panel says so. A request counts as slower or faster only when its response time changed by at least 100 ms and 25 %.

The on-screen results are the newer run and the one you pick is the reference. The comparison closes when you start another run. The same logic is available in a pipeline: see [Compare Two Runs from the CLI](#compare-two-runs-from-the-cli).

### Performance Budgets in the Runner

The **Performance budgets** row of the Runner configuration sets two optional limits, in milliseconds (empty or `0` = off):

- **Each request ≤**: every request that answers slower fails a synthetic `Budget: response time <= N ms` test, listed with its other tests and counted as a failed test.
- **p95 ≤**: the 95th percentile of the response times of the whole run must stay under the limit.

When a run finishes with budgets set, a **Performance budgets met / exceeded** panel above the metrics lists the slow requests and the measured p95. The limits are stored with the run, so loading a saved run restores them and **Re-run failed** keeps them. They behave like the CLI options described in [Performance Budgets from the CLI](#performance-budgets-from-the-cli); only the exit code `3` is specific to the CLI.

### Persistence and Limits

| Detail | Value |
|---|---|
| Recent run buffer | 5 runs per workspace (oldest dropped automatically) |
| Saved run limit | Unlimited — delete manually when no longer needed |
| Persistence debounce | 500 ms after each change |
| Workspace isolation | Each workspace has its own independent run history |

**Storage locations:**

| Mode | File |
|---|---|
| Desktop (Electron) | `<userData>/workspaces/<workspaceId>/runner-recent.json` and `runner-saved.json` |
| Browser / Web mode | `localStorage` keys `apilix_runner_recent_<workspaceId>` and `apilix_runner_saved_<workspaceId>` |

Workspace transitions (create, switch, duplicate) reset both recent and saved run lists in memory. The files for the previous workspace are preserved on disk and reloaded if you switch back.

---

## Common Patterns

### Pattern 1 — Login Once, Use Token Everywhere

Place a login request first. Its test script captures the token. All subsequent requests inherit it via `{{accessToken}}`.

**POST /auth/login — test script:**
```js
const json = apx.response.json();
apx.environment.set('accessToken', json.token);
apx.environment.set('userId', String(json.user.id));
```

All other requests use `Bearer {{accessToken}}` in their Auth tab (set to **Inherit** from collection, which has Bearer `{{accessToken}}`).

---

### Pattern 2 — Data-driven CRUD Test

Use a CSV or JSON data file to create, update, and delete resources with different data for each iteration.

**`users.csv`:**
```csv
name,email,role
Alice,alice@example.com,admin
Bob,bob@example.com,user
```

Or equivalently, **`users.json`:**

```json
[
  { "name": "Alice", "email": "alice@example.com", "role": "admin" },
  { "name": "Bob",   "email": "bob@example.com",   "role": "user"  }
]
```

**POST /users — test script:**
```js
// Store the created user's ID for subsequent requests in this iteration
const json = apx.response.json();
apx.environment.set('createdUserId', String(json.id));
```

**GET /users/:id — uses `{{createdUserId}}`**

**DELETE /users/:id — uses `{{createdUserId}}`**

Each data row runs through all three requests independently.

---

### Pattern 3 — Polling Loop

Use `setNextRequest()` to keep polling until a condition is met, then continue.

**POST /jobs — test script:**
```js
const json = apx.response.json();
apx.environment.set('jobId', json.id);
```

**GET /jobs/:id — test script:**
```js
const json = apx.response.json();
if (json.status === 'processing') {
  // Check again on the next iteration cycle
  apx.execution.setNextRequest('GET /jobs/:id');
} else if (json.status === 'failed') {
  console.error('Job failed:', json.error);
  apx.execution.setNextRequest(null);
} else {
  // Completed — proceed to fetch results
  apx.execution.setNextRequest('GET /jobs/:id/result');
}
```

> Set a **Delay** of 1000 ms or more to avoid hammering the polling endpoint.

---

### Pattern 4 — Stop on First Failure

Stop the entire run as soon as a critical request fails, to avoid cascading errors with a broken auth token or missing resource.

```js
// Test script on POST /auth/login
apx.test("Login OK", () => {
  apx.response.to.have.status(200);
});

if (apx.response.code !== 200) {
  console.error('Login failed — stopping run');
  apx.execution.setNextRequest(null);
}
```

---

### Pattern 5 — Retry Flaky Requests

Use retry to handle transient failures such as rate-limited endpoints, cold-start latency, or eventual-consistency delays.

**UI:** Set **Max Retries** to `3`, **Delay** to `1000`, **Backoff** to `Exponential`, **Retry on** to `Both`.

**CLI:**

```bash
apilix run ./collection.json \
  -e ./environment.json \
  --retry 3 \
  --retry-delay 1000 \
  --retry-backoff exponential \
  --retry-on both \
  --reporter json
```

The retry behaviour:

- If a request succeeds on the first attempt, no retry occurs and `retryAttempts` is `0`.
- If a retry succeeds, the run continues with the successful result. The amber **retried ×N** badge records how many extra attempts were needed.
- If all retries are exhausted and the request is still failing, the final (failed) result is recorded and the run continues to the next request (or stops, if `--bail` is active).
- Exponential delays: attempt 1 waits 1 s, attempt 2 waits 2 s, attempt 3 waits 4 s (capped at 30 s).

---

## See Also

- [Scripting](Scripting) — full `apx.execution.*` and `apx.iterationData` API reference
- [Variables & Environments](Variables-and-Environments) — scope hierarchy and data row variables
- [Mock Server](Mock-Server) — run the collection against mock responses
- [Response Schemas](Response-Schemas) — schema library, per-status links, `--schema-mode`, and reporter output
- [Collections & Requests](Collections-and-Requests) — managing collections and request scripts
- [MongoDB Requests](MongoDB-Requests) — MongoDB operations, CLI flags, and mixed-collection patterns
