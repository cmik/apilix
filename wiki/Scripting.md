# Scripting

Apilix has a built-in JavaScript scripting engine that lets you automate work before and after every HTTP request. Scripts run inside a sandboxed environment with full access to response data, variable stores, and a rich assertion API.

---

## Table of Contents

- [Scripting](#scripting)
  - [Table of Contents](#table-of-contents)
  - [Overview](#overview)
  - [Script Execution Order](#script-execution-order)
  - [The Script Editor](#the-script-editor)
  - [Pre-request Scripts](#pre-request-scripts)
  - [Test Scripts](#test-scripts)
  - [Response Object](#response-object)
  - [Request Object in Tests](#request-object-in-tests)
  - [XML Response Parsing](#xml-response-parsing)
  - [Assertion Chains — `apx.expect()`](#assertion-chains--apxexpect)
    - [Chainable Words (no-op)](#chainable-words-no-op)
    - [Boolean Getters](#boolean-getters)
    - [Number Guards](#number-guards)
    - [Equality \& Comparison](#equality--comparison)
    - [String Assertions](#string-assertions)
    - [Array Assertions](#array-assertions)
    - [Object Assertions](#object-assertions)
    - [Type Assertions](#type-assertions)
    - [JSON Schema Validation](#json-schema-validation)
    - [Custom Predicate](#custom-predicate)
    - [Negation](#negation)
  - [Response Helpers](#response-helpers)
  - [Soft Assertions](#soft-assertions)
  - [Skipping Tests](#skipping-tests)
  - [Variable Stores](#variable-stores)
  - [Execution Control (Runner)](#execution-control-runner)
  - [`apx.sendRequest()`](#apxsendrequest)
  - [`apx.db` Database API](#apxdb-database-api)
  - [Modifying the Request from a Script](#modifying-the-request-from-a-script)
  - [Console Output](#console-output)
  - [Test Results Display](#test-results-display)
  - [Snippet Library](#snippet-library)
  - [MongoDB Request Scripts](#mongodb-request-scripts)
  - [Common Patterns](#common-patterns)
  - [See Also](#see-also)

---

## Overview

Apilix scripts are plain JavaScript (ES2022+) with:

- **Top-level `async/await`** support — no wrapper function needed.
- **Dual prefix** — `apx.*` and `pm.*` are identical aliases. The `apx.*` prefix is the canonical form used throughout this documentation.
- **Monaco editor** with syntax highlighting, IntelliSense, and auto-complete for all `apx.*` APIs.
- **No external dependencies** — the Web Crypto API, `btoa`/`atob`, and standard globals are available.

Each script starts from a clean context: nothing is shared between two scripts except the variables. A few things of Node.js and browsers are not there:

- `require`, `import()`, `process`, `fetch` and WebAssembly. Use [`apx.sendRequest()`](#apxsendrequest) for HTTP calls.
- Timers: `setTimeout` and `setInterval` do nothing. A script that waits for something that can never happen ends with an error.
- `eval(text)` and `new Function(...)` run code in the same sandbox, but `eval` does not see the local variables of the script around it. Pass values with `new Function('name', ...)`, or use the value `eval` returns.

There are two script slots per request:

| Script | Timing | `apx.response` available? |
|---|---|---|
| **Pre-request Script** | Runs before the HTTP request is sent | ❌ No |
| **Test Script** | Runs after the full response is received | ✅ Yes |

Both share the same variable stores (`apx.environment`, `apx.globals`, etc.).

![Script editor tabs — pre-request and test](images/scripting-editor-tabs.png)

---

> Scripts that come from an imported file stay disabled until you review them. See [Import and Export](Import-and-Export#imported-scripts-are-disabled-until-you-review-them).

## Script Execution Order

Scripts execute in the following order for every request send:

```
1. Collection pre-request script
2. Folder pre-request script(s)  (outer → inner)
3. Request pre-request script

→ HTTP request is sent →

4. Request test script
5. Folder test script(s)         (inner → outer)
6. Collection test script
```

Collection and folder scripts are useful for shared setup and teardown logic (e.g. setting a timestamp at the collection level so every request has it).

---

## The Script Editor

Click the **Pre-request** or **Tests** tab in the Request Builder to open the script editor.

![Script editor with IntelliSense](images/scripting-editor.png)

Key editor features:

- **IntelliSense** — type `apx.` to see all available methods with documentation tooltips.
- **Snippets button** — open the Snippet Library to insert ready-made code blocks.
- **Run** — scripts execute automatically whenever you click **Send**; there is no separate "run script" button.
- **Errors** — runtime errors and uncaught exceptions appear in the **Console** panel.

---

## Pre-request Scripts

Pre-request scripts run before the HTTP request is sent. Common uses:

- Injecting dynamic values (timestamps, UUIDs, signatures) into environment variables.
- Computing auth signatures (HMAC, JWT) just before each request.
- Fetching a fresh token if the current one is absent or expired.
- Setting headers or body fields that depend on the current time.

**Example — inject a timestamp and UUID:**

```js
// Inject Unix timestamp (ms)
apx.environment.set('timestamp', Date.now().toString());

// Generate UUID v4
const uuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
  const r = Math.random() * 16 | 0;
  return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
});
apx.environment.set('requestId', uuid);
```

**Example — HMAC-SHA256 signature using the Web Crypto API:**

```js
const secret  = apx.environment.get('hmacSecret') ?? 'my-secret';
const message = apx.environment.get('timestamp')  ?? Date.now().toString();

const key = await crypto.subtle.importKey(
  'raw',
  new TextEncoder().encode(secret),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign']
);
const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
const hex = Array.from(new Uint8Array(sig))
  .map(b => b.toString(16).padStart(2, '0')).join('');

apx.environment.set('hmacSignature', hex);
```

**Example — generate a signed JWT (HS256):**

```js
const secret = apx.environment.get('jwtSecret') ?? 'my-secret';
const payload = {
  sub: apx.environment.get('userId') ?? '1234567890',
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 3600,
};

function base64url(data) {
  return btoa(JSON.stringify(data))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

const header       = base64url({ alg: 'HS256', typ: 'JWT' });
const body         = base64url(payload);
const signingInput = `${header}.${body}`;

const key = await crypto.subtle.importKey(
  'raw',
  new TextEncoder().encode(secret),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign']
);
const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput));
const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

apx.environment.set('jwt', `${signingInput}.${sigB64}`);
```

---

## Test Scripts

Test scripts run after the response is received. They contain one or more named test blocks, each of which passes or fails independently.

```js
apx.test("Status is 200 OK", () => {
  apx.response.to.have.status(200);
});

apx.test("Response body has a user id", () => {
  const json = apx.response.json();
  apx.expect(json.id).to.be.a('number').and.positive;
});

apx.test("Response time is acceptable", () => {
  apx.expect(apx.response.responseTime).to.be.below(500);
});
```

Key rules:

- **`apx.test(name, fn)`** — any thrown `Error` inside `fn` marks the test failed. A normal return marks it passed.
- Multiple `apx.test()` blocks are **independent** — a failure in one does not stop the others.
- Scripts support **top-level `async/await`**.

### Declarative assertions (no script)

A request can carry checks that are data, not code: `item.apilix.assertions` in the collection. They run after the request, in the Runner, the CLI, the MCP server and a single send, and their results are ordinary test results (they appear next to your script tests, count in the summary, trigger retries and `--bail`, and are tracked by flaky detection). You build them in the **Assertions** tab of the request (no script): pick the check, the condition and the value; a row is saved as soon as it is complete (an incomplete one says what is missing), can be switched off with its checkbox, and shows whether it passed on the last response. **Suggest from the last response** adds a starting set: the status, the content type, a time limit with room to spare, and the type (or format: UUID, e-mail, date) of each JSON field, without copying any value. They are stored in the collection file as below, so they can also be written by hand.

They also run on other results: a **gRPC call** (checked like an HTTP response, with its HTTP-like status and `grpc-status` header), a **database result** (SQL, MongoDB, Redis, DynamoDB: the `json` check reads the result, for example `rows[0].name`, and the status counts as **200**, not its own 2200; a result cut at the size limit is not checked), and an **XML response**, which the `json` check reads as the object it converts to (`user.name`, `user.tag` for repeated elements), with the same size and depth limits as the schema check.

```json
"apilix": { "assertions": [
  { "type": "status", "op": "class", "value": "2xx" },
  { "type": "time",   "op": "lt", "value": "500" },
  { "type": "header", "op": "contains", "name": "content-type", "value": "json" },
  { "type": "json",   "op": "format", "path": "data.id", "value": "uuid" },
  { "type": "json",   "op": "equals", "path": "data.owner", "value": "{{userName}}" },
  { "type": "json",   "op": "length-gt", "path": "items", "value": "0" }
] }
```

| `type` | `op` |
|---|---|
| `status` | `equals`, `not-equals`, `in` (a list of codes), `class` (`2xx`) |
| `time` | `lt`, `lte` (milliseconds) |
| `header` (`name`, case-insensitive) | `exists`, `not-exists`, `equals`, `not-equals`, `contains`, `starts-with` |
| `body` (raw text) | `contains`, `not-contains`, `equals`, `is-json`, `is-empty`, `not-empty` |
| `json` (`path`) | `exists`, `not-exists`, `equals`, `not-equals`, `contains`, `not-contains`, `gt`, `gte`, `lt`, `lte`, `type` (`string`, `number`, `boolean`, `object`, `array`, `null`), `length-equals`, `length-gt`, `length-lt`, `format` (`uuid`, `iso-date`, `email`, `url`) |

A `path` is written `data.items[0].id`, `$.a["b c"]` or `[0].x`. `{{variables}}` work in `value`. `body` and `json` checks read the response text as it was sent, not the re-indented version the response viewer shows. `"enabled": false` turns an assertion off. At most 100 per request; a malformed assertion is ignored rather than failing the run. Test names are generated (`Status is 200`, `JSON data.id is uuid`) and stay the same from one run to the next.

### Convert script tests to assertions

When the **Tests** tab holds tests that are plain checks, a bar above the editor says so (*2 tests can become assertions*) and **Convert to assertions…** opens a preview: each test with the assertions it would become, and the tests that stay scripts with the reason. Tick what you want, click **Convert**: the tests leave the script and the assertions are added to the **Assertions** tab. Nothing changes before that. The assertions are saved on the request at once; the change to the script stays in the editor until you save the request.

Only what means exactly the same is converted, on any response (this is checked by running every form of the list below against the real script engine and the assertion evaluator, on nine different responses). A test is converted only when **every** statement of it is in the list; otherwise it stays a script, whole. The name of a converted test is replaced by the description of its assertion (the name is what flaky detection tracks).

| In the test | Becomes |
|---|---|
| `apx.response.to.have.status(200)`, `.to.be.ok()`, `apx.expect(apx.response.code).to.equal(200)` / `.to.not.equal(404)` / `.to.be.oneOf([200, 201])` | `status` equals, is in class 2xx, not-equals, in |
| `apx.expect(apx.response.responseTime).to.be.below(500)` / `.to.be.at.most(500)` | `time` lt, lte |
| `apx.response.to.have.header("X")`, `apx.expect(apx.response.headers.get("X")).to.exist` / `.to.not.exist` / `.to.equal("v")` / `.to.include("v")` / `.to.startWith("v")` | `header` exists, not-exists, equals, contains, starts-with |
| `apx.response.to.have.body("t")`, `.to.have.jsonBody()`, `apx.expect(apx.response.text()).to.include("t")` / `.to.not.include("t")` / `.to.equal("t")` | `body` contains, is-json, not-contains, equals |
| `apx.expect(json.a.b[0]).to.be.a("string")` (also number, boolean, array), `.to.equal(literal)`, `.to.be.true` / `.false` / `.null`, `apx.expect(json).to.have.property("name"[, literal])` | `json` type, equals (with a type check, so that `"1"` and `1` stay different), exists |

`json` is `apx.response.json()`, or a constant that holds it (`const json = apx.response.json();`, also `const data = json.data`). `pm` works like `apx`. A test that reads a value the script changes (`json.data.name = "x"`, `delete`, `push`, or the value handed to a function that could change it) stays a script, wherever in the script that happens: it would not check the response any more. Simply reading the value elsewhere (`apx.environment.set("id", json.data.id)`, `console.log`, a comparison) does not prevent the conversion. If the same assertion already exists but is switched off, the conversion switches it on. What is **not** converted, because an assertion would not say the same: a check on a number (`above`, `below` on a field: a script compares text as numbers), `to.exist` on a field (a `null` value passes the assertion but not the script), `not.equal` on a field (a missing field passes the script only), lengths, `an("object")`, regular expressions, `{{variables}}`, anything with an escape or a template string, loops, conditions, variables and calls.

### Suggest tests from a response

After a request completes, the **Suggest tests** button in the response toolbar (the checkbox icon) proposes assertions inferred from that response. It works offline and uses no AI: the same response always gives the same suggestions.

- **What it suggests**: the status code, the `Content-Type`, the type of each field of the JSON body (objects up to 3 levels deep; for arrays, the first item), well-known formats (UUID, ISO date, email, URL), stable enum-like fields such as `status` or `type`, and variables worth saving (`id`, `*_id`, tokens).
- **Volatile values are never asserted**: ids, timestamps and tokens only get a type/format check, and are labelled *may change*. Response time is offered with a generous budget but is unchecked by default, as are captures.
- **Nothing is written until you click Add.** The chosen tests are appended to the request's Tests tab, and a test that is already there (same code, or a test with the same name) is not added again.

---

## Response Object

`apx.response` is available in test scripts only (it is `null` in pre-request scripts).

| Property / Method | Type | Description |
|---|---|---|
| `apx.response.code` | `number` | HTTP status code (e.g. `200`) |
| `apx.response.status` | `string` | Status text (e.g. `"OK"`) |
| `apx.response.responseTime` | `number` | Time from request send to full body receipt in ms |
| `apx.response.size` | `number` | Response body size in bytes |
| `apx.response.json()` | `any` | Parses and returns the body as JSON (throws if invalid) |
| `apx.response.text()` | `string` | Raw body as a string |
| `apx.response.headers.get(name)` | `string \| undefined` | Get a header value (case-insensitive name) |
| `apx.response.headers.has(name)` | `boolean` | Check whether a header is present |

```js
const json = apx.response.json();
const ct   = apx.response.headers.get('content-type');
console.log(`${apx.response.code} in ${apx.response.responseTime}ms — ${ct}`);
```

---

## Request Object in Tests

In **test scripts** (not pre-request scripts), `apx.request` describes the request **as it was sent**: variables such as `{{token}}` are already resolved, and the values are read-only copies.

| Property / Method | Type | Description |
|---|---|---|
| `apx.request.url` | `string` | URL sent |
| `apx.request.method` | `string` | HTTP method |
| `apx.request.body` | `string` | Body as sent; `""` when there is no body, or when it is a file or multipart form |
| `apx.request.json()` | `any` | Body parsed as JSON; `null` when empty or not valid JSON (does not throw) |
| `apx.request.headers.get(name)` | `string \| undefined` | Header as sent (case-insensitive name) |
| `apx.request.headers.has(name)` | `boolean` | Whether the header was sent |
| `apx.request.headers.toObject()` | `object` | Copy of all headers sent |

```js
const sent = apx.request.json();
apx.test('echoes the name we sent', () => {
  apx.expect(apx.response.json().name).to.equal(sent.name);
});
```

Notes:
- If the server redirects (301/302/303) and the request becomes a `GET`, `apx.request` still shows the **original** request.
- Headers include what Apilix added itself (authentication, cookies), so `Authorization` is visible to test scripts.
- In pre-request scripts `apx.request.body` is `""`, and `url`, `method` and the header readers have no value: the request does not exist yet at that point.

---

## XML Response Parsing

`apx.response.xml()`, `apx.response.xmlPath()`, and `apx.response.xmlPathAll()` are available in test scripts only. They require the response body to contain well-formed XML (including SOAP envelopes).

| Method | Returns | Description |
|---|---|---|
| `apx.response.xml()` | `Document` | Parses the body with `@xmldom/xmldom` and returns a W3C DOM Document object |
| `apx.response.xmlPath(expr)` | `string \| null` | Parses body, evaluates the XPath expression, returns text of the first match or `null` |
| `apx.response.xmlPathAll(expr)` | `string[]` | Parses body, evaluates the XPath expression, returns text of all matches |

A **`xpath`** global object is also available with the full `xpath` library surface:

| Function | Description |
|---|---|
| `xpath.select(expr, doc)` | Returns an array of matching nodes |
| `xpath.select1(expr, doc)` | Returns the first matching node or `undefined` |
| `xpath.value(expr, doc)` | Returns the text content of the first match or `''` |

```js
// Extract a SOAP token after login
apx.test("Token is present", () => {
  const doc = apx.response.xml();
  apx.expect(doc != null).to.be.true;                    // guard: parse succeeded

  const token = xpath.value('//token', doc);             // full xpath API
  apx.expect(token).to.be.a('string').and.not.empty;
  apx.environment.set('authToken', token);
});

// One-liner shorthand
const token = apx.response.xmlPath('//token');           // null if not found
apx.environment.set('authToken', token);

// All matches
const ids = apx.response.xmlPathAll('//item/id');
console.log('Item IDs:', ids);
```

> **Note:** XPath expressions must target plain element names (e.g. `//token`) or use namespace-agnostic predicates (`//*[local-name()='token']`) for namespaced elements. The parser uses `text/xml` mode so namespace declarations in the envelope are preserved.

---

## Assertion Chains — `apx.expect()`

`apx.expect(value)` returns a chainable assertion object. Methods and getters can be combined naturally:

```js
apx.expect(json.count).to.be.a('number').and.above(0);
apx.expect(json.items).to.have.lengthOf(3);
apx.expect(json.status).to.not.equal('deleted');
```

### Chainable Words (no-op)

These words exist purely for readability and can be inserted anywhere in a chain:

`to` · `be` · `been` · `is` · `that` · `which` · `and` · `has` · `have` · `with` · `at` · `of` · `same` · `does` · `still` · `also` · `deep`

### Boolean Getters

| Getter | Passes when |
|---|---|
| `.ok` | value is truthy (not `null`, `false`, `0`, or `""`) |
| `.true` | `value === true` |
| `.false` | `value === false` |
| `.null` | `value === null` |
| `.undefined` | `value === undefined` |
| `.NaN` | `Number.isNaN(value)` |
| `.exist` | `value != null` |
| `.empty` | `""`, `[]`, or `{}` with length/key count of 0 |

### Number Guards

| Getter | Passes when |
|---|---|
| `.positive` | `typeof value === 'number' && value > 0` |
| `.negative` | `typeof value === 'number' && value < 0` |
| `.integer` | `Number.isInteger(value)` |
| `.finite` | `Number.isFinite(value)` |

```js
apx.expect(json.count).to.be.positive;
apx.expect(json.offset).to.be.integer;
apx.expect(json.ratio).to.be.finite;
```

### Equality & Comparison

| Method | Aliases | Passes when |
|---|---|---|
| `.equal(v)` | `.equals(v)`, `.eq(v)` | `value === v` (strict equality) |
| `.eql(v)` | `.eqls(v)`, `.deep.equal(v)` | Deep equal via `JSON.stringify` |
| `.above(n)` | `.gt(n)`, `.greaterThan(n)` | `value > n` |
| `.below(n)` | `.lt(n)`, `.lessThan(n)` | `value < n` |
| `.least(n)` | `.gte(n)` | `value >= n` |
| `.most(n)` | `.lte(n)` | `value <= n` |
| `.within(lo, hi)` | — | `value >= lo && value <= hi` |
| `.closeTo(exp, delta)` | — | `Math.abs(value - exp) <= delta` |

```js
apx.expect(apx.response.responseTime).to.be.below(500);
apx.expect(json.score).to.be.within(0, 100);
apx.expect(json.pi).to.be.closeTo(3.14, 0.01);
```

### String Assertions

| Method | Passes when |
|---|---|
| `.include(s)` / `.contain(s)` | string contains `s` as a substring |
| `.startWith(s)` | string starts with `s` |
| `.endWith(s)` | string ends with `s` |
| `.match(regex)` | `regex.test(value)` |
| `.string(s)` | alias for `.include(s)` on strings |
| `.lengthOf(n)` | `value.length === n` |

```js
apx.expect(json.avatarUrl).to.startWith('https://');
apx.expect(json.filename).to.endWith('.pdf');
apx.expect(json.code).to.match(/^[A-Z]{3}-\d{4}$/);
```

### Array Assertions

| Method | Passes when |
|---|---|
| `.include(v)` | array contains element `v` (strict equality) |
| `.members(arr)` | both arrays contain the same elements (order-independent, deep) |
| `.includeMembers(arr)` | array is a superset of `arr` |
| `.oneOf(arr)` | **scalar** `value` is one of the elements in `arr` |
| `.everyItem(fn)` | all array elements pass predicate `fn(item)` |
| `.someItem(fn)` | at least one element passes predicate `fn(item)` |
| `.lengthOf(n)` | `value.length === n` |
| `.empty` | `value.length === 0` |

```js
apx.expect(json.roles).to.members(['admin', 'user', 'viewer']);    // exact set
apx.expect(json.roles).to.includeMembers(['admin']);               // superset
apx.expect(json.status).to.oneOf(['active', 'pending']);           // scalar
apx.expect(json.items).to.everyItem(i => i.id && i.name);         // all pass
apx.expect(json.tags).to.someItem(t => t === 'featured');          // any pass
```

### Object Assertions

| Method | Passes when |
|---|---|
| `.property(key, val?)` | key exists; optional value checked with `===` |
| `.deepProperty(path, val?)` | dot-path resolves (e.g. `'user.address.city'`); optional deep-equal value check |
| `.subset(obj)` | every own key in `obj` appears in `value` with matching value (recursive) |
| `.keys(arr)` / `.key(k)` | all listed keys exist in the object |
| `.eql(obj)` / `.deep.equal(obj)` | full deep equality |
| `.empty` | `Object.keys(value).length === 0` |

```js
apx.expect(json).to.have.property('id');
apx.expect(json).to.have.property('role', 'admin');

// Deep path — arrays via index: 'items.0.id'
apx.expect(json).to.deepProperty('user.address.city');
apx.expect(json).to.deepProperty('user.address.city', 'Paris');

// Partial match — extra keys in the response are allowed
apx.expect(json).to.subset({ status: 'active', role: 'user' });

apx.expect(json).to.have.keys(['id', 'email', 'role']);
```

### Type Assertions

| Method | Passes when |
|---|---|
| `.a(type)` / `.an(type)` | `typeof value === type` or `type === 'array'` + `Array.isArray(value)` |
| `.instanceOf(ctor)` | `value instanceof ctor` |

```js
apx.expect(json.count).to.be.a('number');
apx.expect(json.tags).to.be.an('array');
apx.expect(json.createdAt).to.be.an.instanceOf(Date);
```

### JSON Schema Validation

`.matchSchema(schema)` validates the value against a [JSON Schema](https://json-schema.org/) draft-7 object using `ajv`. Standard format keywords (`email`, `uri`, `date`, `uuid`, etc.) are also validated.

```js
apx.test("Response matches schema", () => {
  apx.expect(apx.response.json()).to.matchSchema({
    type: 'object',
    required: ['id', 'email'],
    properties: {
      id:    { type: 'integer' },
      email: { type: 'string', format: 'email' },
      role:  { type: 'string', enum: ['admin', 'user'] },
    },
    additionalProperties: false,
  });
});
```

The first schema violation is reported in the failure message with the instance path, e.g.:  
`Expected value to match schema: /email must match format "email"`

Instead of an inline object you can pass the **name** of a schema from the workspace [schema library](Response-Schemas), and negate the check with `.not`:

```js
apx.test("Body matches the User schema", () => {
  apx.expect(apx.response.json()).to.matchSchema("User");
});

apx.test("Error body is not a User", () => {
  apx.expect(apx.response.json()).to.not.matchSchema("User");
});
```

- Named schemas can `$ref` each other by name (`{ "$ref": "Address" }`). Names are case-sensitive.
- An unknown name throws `matchSchema: unknown schema "Name". Available schemas: ...` (inside `apx.test()` this fails the test).
- A schema that cannot be compiled, or a validation that exceeds the [validation time limit](Response-Schemas#validation-time-limit), throws an error starting with `matchSchema:`.
- Requests run with `apx.executeRequest()` receive the named schemas too, and are checked against their linked schema (see [Child requests](Response-Schemas#child-requests)).

See [Response Schemas](Response-Schemas) for linking schemas to requests so the Runner and CLI check responses without a script.

### Custom Predicate

`.satisfy(fn)` / `.satisfies(fn)` — calls `fn(value)` and asserts the return value is truthy.

```js
apx.expect(json.discount).to.satisfy(v => v >= 0 && v <= 100);
apx.expect(json.slug).to.satisfy(s => /^[a-z0-9-]+$/.test(s));
```

### Negation

Prepend `.not` anywhere in the chain to invert the immediately following assertion:

```js
apx.expect(json.error).to.not.exist;
apx.expect(json.status).to.not.equal('deleted');
apx.expect(json).to.not.subset({ hidden: true });
apx.expect(json).to.not.matchSchema({ type: 'string' });
```

`.not` applies to all methods and getters including `matchSchema`, `subset`, `deepProperty`, `members`, `oneOf`, and the boolean/number getters.

---

## Response Helpers

Sugar assertions applied directly on `apx.response` — no `apx.expect()` wrapper needed. These throw on failure and are therefore used inside `apx.test()` blocks.

```js
apx.test("Status OK",       () => apx.response.to.have.status(200));
apx.test("JSON body",       () => apx.response.to.have.jsonBody());
apx.test("Has token header",() => apx.response.to.have.header('X-Token'));
```

Full reference:

```js
apx.response.to.have.status(200);
apx.response.to.have.status(201);
apx.response.to.have.header('X-Token');
apx.response.to.have.header('Content-Type', 'application/json');  // check value too
apx.response.to.have.body('userId');       // body text includes the substring
apx.response.to.have.jsonBody();           // body is valid JSON
apx.response.to.be.ok();                   // status is 2xx
```

---

## Soft Assertions

By default, the first failing `apx.expect()` call throws immediately and stops the rest of the test body. **Soft assertions** collect all failures and report them together, so every check runs regardless.

```js
apx.test("All fields are valid", () => {
  const json = apx.response.json();

  apx.softExpect(json.id).to.be.positive;
  apx.softExpect(json.email).to.be.a('string');
  apx.softExpect(json.status).to.oneOf(['active', 'inactive']);

  // Must be called explicitly — flushes the buffer and throws a
  // single error listing all failures.
  apx.assertAll('field validation');
});
```

If all soft assertions passed, `apx.assertAll()` is a no-op. If any failed, it throws with a combined message:

```
field validation: 2 soft assertion(s) failed:
  - Expected "not-an-email" to be a string
  - Expected "suspended" to be one of ["active","inactive"]
```

> Soft assertion failures are scoped to the enclosing `apx.test()` block. Unflushed failures (because an earlier hard assertion threw before `apx.assertAll()` was reached) are discarded and do not affect subsequent tests.

---

## Skipping Tests

Mark a test as skipped without removing it from the script. Skipped tests appear in the results panel with a `~` indicator in muted/italic style and are **excluded from the pass/fail count** — they never turn the badge red.

```js
// Unconditional skip
apx.test.skip("Feature not yet released");

// Conditional skip based on environment
const isV2 = apx.environment.get('apiVersion') === 'v2';

if (isV2) {
  apx.test("New pagination cursor", () => {
    apx.expect(apx.response.json()).to.have.property('cursor');
  });
} else {
  apx.test.skip("New pagination cursor (v2 only)");
}
```

`apx.test.skip(name)` accepts an optional callback argument (for documentation purposes), but the callback is **never executed**.

---

## Variable Stores

All stores support the same interface:

| Method | Description |
|---|---|
| `.get(key)` | Read a value (returns `undefined` if absent) |
| `.set(key, value)` | Write a value (stored as string) |
| `.unset(key)` | Remove a key. On `environment`, `collectionVariables` and `globals` the saved variable is removed too (`apx.variables` only forgets what this script wrote). `{{key}}` then takes the value of the next scope that has it |
| `.has(key)` | Returns `true` if the key exists |
| `.clear()` | Remove all keys (namespaced stores only). [Secret variables](#secret-variables) stay: remove one with `.unset()` |
| `.toObject()` | Snapshot as a plain JS object |

> **Key trimming:** All store methods automatically trim leading and trailing whitespace from the `key` argument. `apx.environment.set('  token  ', value)` stores under the key `token`, and `apx.environment.get('  token  ')` reads the same entry. Non-string keys are coerced to string before trimming.

| Store | Scope | Notes |
|---|---|---|
| `apx.environment` | Active environment | Most commonly used for per-environment config |
| `apx.globals` | Global variables | Shared across all workspaces and environments |
| `apx.collection` / `apx.collectionVariables` | Collection-level | Scoped to the current collection |
| `apx.variables` | Generic | Routes to `collectionVariables` for unknown keys |
| `apx.flow` | Variables of a flow | Only in the [Script block](Flows#scripts) of a flow |
| `apx.iterationData` | Runner CSV row | **Read-only**: `.get()` and `.has()` only |

```js
// In a test script — extract a token and store it for subsequent requests
const json = apx.response.json();
apx.environment.set('accessToken', json.token);
apx.environment.set('userId',      String(json.user.id));

// In the next request's pre-request script — read it back
const token = apx.environment.get('accessToken');
```

See [Variables & Environments](Variables-and-Environments) for the full scope resolution hierarchy.

---

## Execution Control (Runner)

These methods only affect **Collection Runner** behaviour. They are no-ops when a request is sent individually.

| Method | Effect |
|---|---|
| `apx.execution.skipRequest()` | Skip the HTTP request for this item (pre-request script still runs) |
| `apx.execution.setNextRequest(name)` | Jump to a named request next, overriding sequential order |
| `apx.execution.setNextRequest(null)` | Stop the runner run after this request |

```js
// In a test script — abort the run if auth failed
apx.test("Auth check", () => {
  if (apx.response.code === 401) {
    console.error('Auth failed — stopping run');
    apx.execution.setNextRequest(null);
  }
  apx.response.to.have.status(200);
});
```

```js
// In a pre-request script — skip unauthenticated requests in a guest environment
if (!apx.environment.get('authToken')) {
  apx.execution.skipRequest();
}
```

See [Collection Runner](Collection-Runner) for full details on runner flow control.

---

## `apx.sendRequest()`

Make additional HTTP calls from within a script. This is useful for fetching tokens, looking up data, or hitting a setup/teardown endpoint.

```js
apx.sendRequest(
  {
    url: 'https://api.example.com/token',
    method: 'POST',
    header: [{ key: 'Content-Type', value: 'application/json' }],
    body: {
      mode: 'raw',
      raw: JSON.stringify({
        grant_type: 'client_credentials',
        client_id:     apx.environment.get('clientId'),
        client_secret: apx.environment.get('clientSecret'),
      }),
    },
  },
  (err, response) => {
    if (err) {
      console.error('Token request failed:', err);
      return;
    }
    apx.environment.set('accessToken', response.json().access_token);
  }
);
```

**Request object fields:**

| Field | Type | Description |
|---|---|---|
| `url` | `string` | Full URL including query string |
| `method` | `string` | HTTP method (`GET`, `POST`, etc.) |
| `header` | `Array<{key, value}>` | Request headers |
| `body.mode` | `'raw' \| 'urlencoded' \| 'formdata'` | Body encoding |
| `body.raw` | `string` | Raw string body (JSON, text, etc.) |
| `body.urlencoded` | `Array<{key, value}>` | URL-encoded form fields |

The callback receives `(err, response)` where `response` exposes the same interface as `apx.response` (`.json()`, `.text()`, `.code`, `.headers`, etc.).

> `apx.sendRequest()` in a **pre-request script** executes before the main request is sent; the callback must complete before the main request fires.

---

## `apx.db` Database API

Use `apx.db` to execute database operations against saved connections configured in **Activity Bar → Database**.

`apx.db` currently exposes two script helpers: `query` for SQL-like backends and `mongoQuery` for MongoDB. Redis and DynamoDB are available as database request types in collections and in the Database panel query editor, but they are not exposed as `apx.db.*` helpers yet.

### `apx.db.query(connectionId, sql, params?)`

Execute a SQL-like query (MySQL, PostgreSQL, SQLite, Cassandra CQL, Oracle, or MSSQL) against a saved connection ID.

```js
const out = await apx.db.query(
  'main_mysql',
  'SELECT id, email FROM users WHERE id = ?',
  [123]
);

apx.test('SQL query succeeded', () => {
  apx.expect(out.success).to.equal(true);
  apx.expect(out.rowCount).to.be.above(0);
});
```

Return shape:

| Field | Type | Description |
|---|---|---|
| `success` | `boolean` | `true` on success, `false` on error |
| `rows` | `object[]` | Result rows (on success) |
| `columns` | `string[]` | Column names (on success) |
| `rowCount` | `number` | Row count (on success) |
| `error` | `string` | Error message (on failure) |

### `apx.db.mongoQuery(connectionId, operation, document, options?)`

Execute a MongoDB operation.

```js
const out = await apx.db.mongoQuery(
  'main_mongo',
  'find',
  {
    database: 'app',
    collection: 'users',
    query: { status: 'active' },
  },
  { limit: 10 }
);

apx.test('Mongo query succeeded', () => {
  apx.expect(out.success).to.equal(true);
  apx.expect(Array.isArray(out.data)).to.equal(true);
});
```

Return shape:

| Field | Type | Description |
|---|---|---|
| `success` | `boolean` | `true` on success, `false` on error |
| `data` | `any` | Operation result payload (on success) |
| `error` | `string` | Error message (on failure) |

Supported Mongo operations:

- `findOne`
- `find`
- `insertOne`
- `insertMany`
- `updateOne`
- `updateMany`
- `deleteOne`
- `deleteMany`
- `countDocuments`
- `distinct`
- `aggregate`

### Variable resolution in DB connections

Connection fields can contain `{{variable}}` tokens.

- Tokens are resolved at execution time using the current script context.
- In collection runs, runner row values (`iterationData`) are included in resolution.
- This applies to saved connection fields such as host, username, password, database, MongoDB URI, SQLite file path, and DynamoDB endpoint.

### Error handling pattern

`apx.db.*` methods return `{ success: false, error }` on errors instead of throwing by default.

```js
const out = await apx.db.query('main_pg', 'SELECT 1');
if (!out.success) {
  throw new Error(`DB error: ${out.error}`);
}
```

---

## Modifying the Request from a Script

A pre-request script can add or overwrite headers on the outgoing request using `apx.request.headers.upsert()`:

```js
// Inject a correlation ID
apx.request.headers.upsert({
  key:   'X-Correlation-Id',
  value: apx.environment.get('uuid') ?? crypto.randomUUID(),
});

// Set a dynamic authorization header
const token = apx.environment.get('accessToken');
if (!token) throw new Error('accessToken is not set');
apx.request.headers.upsert({ key: 'Authorization', value: `Bearer ${token}` });
```

How it behaves:
- The header is added to the request when it is sent. If the request already has a header with that name (the name is matched without regard to case), including one produced by the request's **Auth** tab or a cookie, the script's value **replaces** it.
- Calling it twice for the same header keeps the last value. The value is sent as text; calls without a `key` are ignored.
- It only works in **pre-request** scripts. The value is not resolved for `{{variables}}`: pass the final text.

---

## Console Output

All four standard console methods are available. Output appears in the **Console** panel (bottom of the UI) grouped per request, with level badges.

```js
console.log('Response time:', apx.response.responseTime, 'ms');
console.info('Token stored:', apx.environment.get('accessToken'));
console.warn('Missing optional field — id:', json.id);
console.error('Unexpected status:', apx.response.code);
```

The Console panel supports pop-out mode and preserves the full log history for the session.

If **Settings → Requests → Mask secret variable values in console, logs, and history** is enabled (default), known secret values are redacted as `••••••••` in console URLs, request details, and script log lines (including the pop-out console window).

![Console panel with script output](images/scripting-console.png)

---

## Test Results Display

After a request completes, the **Tests** tab shows results for all `apx.test()` blocks.

| Indicator | Meaning |
|---|---|
| `✓` green | Test passed |
| `✗` red | Test failed — error message shown inline |
| `~` grey italic | Test skipped via `apx.test.skip()` |

The **tab label** uses the format `Tests (passed/total +skipped)` — e.g. `Tests (4/5 +1)`.

The **status bar badge** shows `Tests: 4/5 passed (1 skipped)` and turns red only when `failed > 0`.

![Test results in the Tests tab](images/scripting-test-results.png)

---

## Snippet Library

Click the **Snippets** button in the script editor to open the Snippet Library. Select any snippet to insert it at the cursor.

![Snippet Library panel](images/scripting-snippets-library.png)

**Pre-request snippet categories:**

| Category | Snippets |
|---|---|
| **Variables & Environment** | Inject Timestamp, Generate UUID, Random Integer, ISO Date String, Decode JWT Payload, Random String, Formatted Date (UTC) |
| **Hashing & Encoding** | Base64 Encode, Base64 Decode, HMAC-SHA256 Signature, MD5 Hash |
| **Authentication** | Generate JWT (HS256), Set Bearer from Env, Basic Auth Header, API Key Header |
| **Apilix Functions** | Get/Set/Unset env, Get/Set global, Get/Set collection variable, `apx.sendRequest()`, Add/Upsert header, Console log |

**Test snippet categories:**

| Category | Snippets |
|---|---|
| **Status Code** | Status is 200, Status is 2xx, Status is 201 Created |
| **Response Time** | < 500ms, < 1s |
| **JSON Body** | Response is JSON, Property exists, Property equals value, Array not empty, Store value from response |
| **Apilix apx.* functions** | Get/Set/Unset env, Parse JSON, Get text, Decode JWT Payload, Generate Random String, Generate Formatted Date (UTC), Skip request, Set next request |
| **Headers** | Content-Type is JSON, Header exists, Store header value |
| **Advanced Assertions** | JSON Schema validation, Partial object match, Deep property check, Array has exact members, Array includes members, Value is one of, Every array item satisfies predicate, Custom predicate assertion, Number type guards, String starts/ends with, Soft assertions block |
| **Test Control** | Skip a test, Conditionally skip test |
| **XML / SOAP Responses** | Parse XML with XPath, Extract XML value (one-liner), Extract all XML values |

---

## Common Patterns

### Pattern 1 — Capture a Token After Login

A common workflow: log in, capture the token, use it in all subsequent requests.

**POST /auth/login — test script:**

```js
apx.test("Login succeeded", () => {
  apx.response.to.have.status(200);
  apx.response.to.have.jsonBody();
});

const json = apx.response.json();
apx.environment.set('accessToken', json.token);
apx.environment.set('userId', String(json.user.id));
console.log('Token captured and stored');
```

All requests that use `Bearer {{accessToken}}` will automatically pick up the stored token.

---

### Pattern 2 — Fetch a Fresh Token Lazily

Fetch a token only when one is not already in the environment. Runs in the pre-request script of each protected request (or at the collection level).

```js
// Pre-request script
const token = apx.environment.get('accessToken');

if (!token) {
  await new Promise((resolve, reject) => {
    apx.sendRequest(
      {
        url: apx.environment.get('tokenUrl'),
        method: 'POST',
        header: [{ key: 'Content-Type', value: 'application/x-www-form-urlencoded' }],
        body: {
          mode: 'urlencoded',
          urlencoded: [
            { key: 'grant_type',    value: 'client_credentials' },
            { key: 'client_id',     value: apx.environment.get('clientId') },
            { key: 'client_secret', value: apx.environment.get('clientSecret') },
          ],
        },
      },
      (err, res) => {
        if (err) return reject(err);
        apx.environment.set('accessToken', res.json().access_token);
        resolve();
      }
    );
  });
}
```

---

### Pattern 3 — Controlled Runner Flow

Branch the run based on an environment flag or previous response.

```js
// Test script — redirect the runner based on feature flag
const useV2 = apx.environment.get('apiVersion') === 'v2';
apx.execution.setNextRequest(useV2 ? 'GET /v2/users' : 'GET /v1/users');
```

```js
// Test script — stop the run early on auth failure
if (apx.response.code === 401) {
  console.error('Unexpected 401 — stopping run');
  apx.execution.setNextRequest(null);
}
```

---

### Pattern 4 — JSON Schema Contract Test

Validate that a response matches the agreed API contract on every run:

```js
apx.test("GET /users/:id — schema v2", () => {
  apx.expect(apx.response.json()).to.matchSchema({
    type: 'object',
    required: ['id', 'email', 'role', 'createdAt'],
    properties: {
      id:        { type: 'integer', minimum: 1 },
      email:     { type: 'string', format: 'email' },
      role:      { type: 'string', enum: ['admin', 'user', 'viewer'] },
      createdAt: { type: 'string', format: 'date-time' },
    },
    additionalProperties: false,
  });
});
```

---

### Pattern 5 — Data-driven Soft Assertions

Run all checks and get a single combined failure report instead of stopping at the first error:

```js
apx.test("Full response validation", () => {
  const json = apx.response.json();

  apx.softExpect(apx.response.code).to.equal(200);
  apx.softExpect(json.id).to.be.a('number').and.positive;
  apx.softExpect(json.email).to.match(/.+@.+\..+/);
  apx.softExpect(json.role).to.oneOf(['admin', 'user', 'viewer']);
  apx.softExpect(json.createdAt).to.be.a('string');

  apx.assertAll('user object validation');
});
```

---

### Pattern 6 — Parse a SOAP Response

Extract a security token returned inside a SOAP envelope and store it for subsequent requests.

**POST /auth/soap — test script:**

```js
apx.test("SOAP login succeeded", () => {
  apx.response.to.have.status(200);
});

// Parse the SOAP envelope and extract the token
const token = apx.response.xmlPath('//token');
if (!token) {
  console.error('Token not found in SOAP response');
} else {
  apx.environment.set('authToken', token);
  console.log('Token captured from SOAP response');
}
```

For responses with XML namespaces, use the `xpath` global with a namespace-agnostic predicate:

```js
const doc = apx.response.xml();
const node = xpath.select1('//*[local-name()="SessionToken"]', doc);
if (node) {
  apx.environment.set('sessionToken', node.textContent || node.nodeValue || '');
}
```

---

## MongoDB Request Scripts

Pre-request and test scripts work exactly the same way for MongoDB requests as for HTTP requests. The `apx.response` object in test scripts contains the MongoDB operation result as the response body.

MongoDB `operation: "script"` requests run in the same kind of [sandbox](Security-and-Encrypted-Data#script-sandbox-isolation). Top-level `await` is not available in that script body. For async MongoDB calls, return an async IIFE (or a Promise chain). The resolved return value becomes the response body; if nothing is returned, Apilix falls back to the `result` variable.

> **Cross-database access:** Inside a Mongo `operation: "script"` body, `db.getSiblingDB('otherDb')` returns a wrapped DB API for a different database on the same connection. It is **not** available in pre-request/test scripts (use a second `apx.db.mongoQuery` call with a different `database` field there).

**Mongo `script`: async wrapper pattern:**

```js
(async () => {
  const account = await db.collection('accounts')
    .find({ _id: 'VI_41833' })
    .limit(1)
    .toArray();

  const contacts = await db.collection('contacts')
    .find({ accountId: 'VI_41833' })
    .toArray();

  return {
    account,
    contacts,
    summary: {
      accountCount: account.length,
      contactCount: contacts.length,
    },
  };
})()
```

**Important:** Avoid placing unresolved Promises inside objects (for example `result = { query }` where `query` is still `toArray()` Promise), because nested Promises are not recursively awaited.

**Assert returned documents:**

```js
apx.test('Returns active users', () => {
  const docs = apx.response.json();
  apx.expect(docs).to.be.an('array');
  apx.expect(docs.every(d => d.status === 'active')).to.be.true;
});
```

**Capture inserted document ID:**

```js
const result = apx.response.json();
apx.environment.set('newDocumentId', String(result.insertedId));
```

**Assert count result:**

```js
apx.test('Has records', () => {
  apx.expect(apx.response.json().count).to.be.above(0);
});
```

**Assert operation status:**

```js
// MongoDB success status code is 2200 (MONGO_SUCCESS)
apx.test('Operation succeeded', () => {
  apx.expect(apx.response.status).to.equal(2200);
});
```

**Pre-request: compute dynamic filter values:**

```js
// Set a timestamp window for the filter in the MongoDB request body
const now = Date.now();
apx.environment.set('now', now.toString());
apx.environment.set('yesterday', (now - 86400000).toString());
```

See [MongoDB Requests](MongoDB-Requests#scripting-for-mongodb-requests) for the full scripting reference specific to MongoDB operations.

---

## See Also

- [Variables & Environments](Variables-and-Environments) — variable stores and scope hierarchy
- [Authentication](Authentication) — `apx.sendRequest()` for scripted token flows
- [Collection Runner](Collection-Runner) — `apx.execution.setNextRequest()` and CSV iteration data
- [Response Schemas](Response-Schemas) — schema library, per-status links, and `matchSchema("Name")`
- [Collections & Requests](Collections-and-Requests) — where scripts are attached (collection, folder, request)
- [MongoDB Requests](MongoDB-Requests#scripting-for-mongodb-requests) — scripting patterns for MongoDB operations

---

## Secret variables

Scripts cannot read a variable marked **secret** (environment, global or collection variable). `apx.environment.get` returns `undefined` for it and the console says why; the request itself still uses the value. In `apx.request`, secret values and the `Authorization` header are masked (a value shorter than 4 characters is left as it is, it would match too much).

To let scripts read them, for example to sign a request:

- **One collection:** open its settings, Pre-request Script or Tests tab, and tick **Scripts of this collection may read secret variables**. The choice is stored in your app settings, not in the collection, so an imported file cannot grant it to itself.
- **Everywhere:** untick **Settings > Requests > Hide secret variables from scripts**. This wins over the collection settings.
- **CLI and MCP:** pass `--allow-script-secrets` to `apilix run`, `load`, `monitor` or `mcp`.

This limits what a script reads through `apx` / `pm`. It does not isolate scripts, and it does not stop a secret from being sent: the request still carries it, and a response that echoes it can be read. Only enable scripts you have read.

---

## Allowed domains

Each collection has a list of the domains it may call. A request or a script that targets another one is blocked, and the app offers to add it (response panel and Runner); send or run again afterwards.

- **The list:** collection settings, **Domains** tab. One per line: `api.example.com` (any port), `localhost:3000`, `*.example.org` (subdomains, not `example.org` itself). It is stored in your app settings, not in the collection.
- **First start:** the collections you already have are filled with the domains written in their request and token URLs and collection variables. Collections added later start empty.
- **What is checked:** HTTP requests, redirects, the OAuth 2.0 token call made before a request, `apx.sendRequest` and `apx.executeRequest`. Schedules use the list of the app.
- **Not checked:** database, MongoDB and gRPC requests, the mock server, a schema fetched from the editor. In the web version the browser follows redirects itself, so only the address called is checked.
- **Turn it off:** untick **Settings > Requests > Only call the allowed domains of each collection**.
- **CLI:** nothing is checked unless you pass `--allow-domain` (repeatable) to `run`, `load` or `monitor`. MCP keeps its own `--allow-host`.

This is a guard rail, not an isolation of scripts.
