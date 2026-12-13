'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { convertScript, removeTests } = require('../src/assertion-convert');
const { evaluateAssertions } = require('../src/assertions');
const { runScript } = require('../src/script-runtime');

// ─── The whole point: a converted test gives the same verdict as the script, on any response ────────────────────────

const BODY = {
  data: {
    id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', name: 'Ada', age: 36, n: '36', one: 1, str1: '1', t: 'true', f: false, active: true,
    none: null, tags: ['a', 'b'], obj: { a: 1 }, 'a b': 'space', empty: '', text: 'hello world',
  },
  items: [{ id: 1 }, { id: 2 }],
  list: [1, 2, 3],
};

const RESPONSES = {
  ok: { status: 200, statusText: 'OK', responseTime: 120, headers: { 'content-type': 'application/json; charset=utf-8', 'X-Request-Id': 'abc-123', 'set-cookie': ['a=1', 'b=2'] }, body: JSON.stringify(BODY) },
  created: { status: 201, statusText: 'Created', responseTime: 499, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: { id: 5, name: '5', one: '1', active: 'true', tags: 'a,b', none: 0 } }) },
  notFound: { status: 404, statusText: 'Not Found', responseTime: 900, headers: {}, body: '{"error":"nope"}' },
  text: { status: 200, statusText: 'OK', responseTime: 5, headers: { 'content-type': 'text/plain', etag: '"v1"' }, body: 'plain hello world text' },
  empty: { status: 204, statusText: 'No Content', responseTime: 0, headers: {}, body: '' },
  html: { status: 500, statusText: 'Server Error', responseTime: 3000, headers: { 'content-type': 'text/html' }, body: '<html>oops</html>' },
  jsonNull: { status: 200, statusText: 'OK', responseTime: 10, headers: {}, body: 'null' },
  array: { status: 200, statusText: 'OK', responseTime: 10, headers: { 'content-type': 'application/json' }, body: '[1,2,3]' },
  nested: { status: 302, statusText: 'Found', responseTime: 1, headers: { location: '/x' }, body: JSON.stringify({ data: { tags: [], obj: null, name: 'Ada Lovelace', age: 36.5, one: true } }) },
};

async function scriptVerdict(script, res) {
  let jsonData = res.body;
  try { jsonData = JSON.parse(res.body); } catch { /* the engine keeps the text */ }
  const out = await runScript(script, { code: res.status, status: res.statusText, responseTime: res.responseTime, headers: res.headers, body: res.body, jsonData }, {}, { context: {} });
  return out.tests.every(t => t.passed);
}

const wrap = (body) => `apx.test("t", () => {\n${body}\n});\n`;

// [what is written in the test body]: each must be converted and give the same verdicts as the script
const SAME = [
  'apx.response.to.have.status(200);',
  'apx.response.to.have.status(404);',
  'apx.response.to.be.ok();',
  'apx.response.to.have.header("content-type");',
  'apx.response.to.have.header("Content-Type", "application/json");',
  'apx.response.to.have.header("X-Request-Id", "abc-123");',
  'apx.response.to.have.header("missing");',
  'apx.response.to.have.body("hello");',
  'apx.response.to.have.body("oops");',
  'apx.response.to.have.jsonBody();',
  'apx.expect(apx.response.code).to.equal(200);',
  'apx.expect(apx.response.code).to.eql(404);',
  'apx.expect(apx.response.code).to.not.equal(404);',
  'apx.expect(apx.response.code).to.be.oneOf([200, 201]);',
  'apx.expect(apx.response.code).to.be.oneOf([404, 500]);',
  'pm.expect(pm.response.code).to.equal(204);',
  'apx.expect(apx.response.responseTime).to.be.below(500);',
  'apx.expect(apx.response.responseTime).to.be.lessThan(10);',
  'apx.expect(apx.response.responseTime).to.be.at.most(120);',
  'apx.expect(apx.response.responseTime).to.be.below(0.5);',
  'apx.expect(apx.response.headers.get("content-type")).to.exist;',
  'apx.expect(apx.response.headers.get("X-REQUEST-ID")).to.exist;',
  'apx.expect(apx.response.headers.get("x-request-id")).to.not.exist;',
  "apx.expect(apx.response.headers.get(\"etag\")).to.equal('\"v1\"');",
  "apx.expect(apx.response.headers.get('content-type')).to.equal('text/plain');",
  'apx.expect(apx.response.headers.get("content-type")).to.include("json");',
  'apx.expect(apx.response.headers.get("content-type")).to.contain("text");',
  'apx.expect(apx.response.headers.get("content-type")).to.startWith("application");',
  'apx.expect(apx.response.headers.get("location")).to.startWith("/");',
  'apx.expect(apx.response.text()).to.include("hello");',
  'apx.expect(apx.response.text()).to.not.include("hello");',
  'apx.expect(apx.response.text()).to.equal("");',
  'apx.expect(apx.response.text()).to.equal("null");',
  'apx.expect(apx.response.json().data.name).to.equal("Ada");',
  'apx.expect(apx.response.json().data.age).to.equal(36);',
  'apx.expect(apx.response.json().data.age).to.equal(36.5);',
  'apx.expect(apx.response.json().data.n).to.equal("36");',
  'apx.expect(apx.response.json().data.n).to.equal(36);',
  'apx.expect(apx.response.json().data.one).to.equal(1);',
  'apx.expect(apx.response.json().data.one).to.equal("1");',
  'apx.expect(apx.response.json().data.one).to.equal(true);',
  'apx.expect(apx.response.json().data.active).to.equal(true);',
  'apx.expect(apx.response.json().data.active).to.equal("true");',
  'apx.expect(apx.response.json().data.active).to.be.true;',
  'apx.expect(apx.response.json().data.f).to.be.false;',
  'apx.expect(apx.response.json().data.none).to.be.null;',
  'apx.expect(apx.response.json().data.none).to.equal(null);',
  'apx.expect(apx.response.json().data.none).to.equal(0);',
  'apx.expect(apx.response.json().data.empty).to.equal("");',
  'apx.expect(apx.response.json().data.tags).to.equal("a,b");',
  'apx.expect(apx.response.json().data.tags).to.be.an("array");',
  'apx.expect(apx.response.json().data.tags).to.be.a("string");',
  'apx.expect(apx.response.json().data.name).to.be.a("string");',
  'apx.expect(apx.response.json().data.age).to.be.a("number");',
  'apx.expect(apx.response.json().data.active).to.be.a("boolean");',
  'apx.expect(apx.response.json().data.obj).to.be.a("string");',
  'apx.expect(apx.response.json().items[0].id).to.equal(1);',
  'apx.expect(apx.response.json().items[1].id).to.be.a("number");',
  'apx.expect(apx.response.json().items[5].id).to.equal(1);',
  'apx.expect(apx.response.json()["data"]["a b"]).to.equal("space");',
  'apx.expect(apx.response.json().data).to.have.property("name");',
  'apx.expect(apx.response.json().data).to.have.property("nope");',
  'apx.expect(apx.response.json()).to.have.property("data");',
  'apx.expect(apx.response.json()).to.have.property("error");',
  'apx.expect(apx.response.json().data).to.have.property("name", "Ada");',
  'apx.expect(apx.response.json().data).to.have.property("age", 36);',
  'apx.expect(apx.response.json().data).to.have.property("one", 1);',
  'apx.expect(apx.response.json().data).to.have.property("active", true);',
  'apx.expect(apx.response.json().data).to.have.property("none", null);',
  'apx.expect(apx.response.json().data.name).to.be.a("string").and.equal("Ada");',
  'apx.response.to.have.status(200);\n  apx.expect(apx.response.json().data.id).to.be.a("string");',
  'const json = apx.response.json();\n  apx.expect(json.data.name).to.equal("Ada");\n  apx.expect(json.data).to.have.property("age");',
  'var jsonData = pm.response.json();\n  pm.expect(jsonData.data.age).to.eql(36);',
  'const data = apx.response.json().data;\n  apx.expect(data.name).to.equal("Ada");\n  apx.expect(data.tags).to.be.an("array");',
];

for (const body of SAME) {
  test(`same verdict as the script: ${body.replace(/\s+/g, ' ').slice(0, 90)}`, async () => {
    const script = wrap(body);
    const c = convertScript(script);
    assert.equal(c.tests.length, 1, `not converted: ${JSON.stringify(c.kept)}`);
    assert.equal(c.remaining, '');
    for (const [label, res] of Object.entries(RESPONSES)) {
      const expected = await scriptVerdict(script, res);
      const got = evaluateAssertions(c.tests[0].assertions, res).every(r => r.passed);
      assert.equal(got, expected, `${label}: the script says ${expected}, the assertions say ${got}`);
    }
  });
}

// ─── What must NOT be converted: the assertion would not mean the same ───────────────────────────────────────────────

const KEPT = [
  ['apx.expect(apx.response.json().data.name).to.exist;', 'null is not "present" for the script, it is for the assertion'],
  ['apx.expect(apx.response.json().data.name).to.not.equal("x");', 'a missing field passes the script, fails the assertion'],
  ['apx.expect(apx.response.json().data.age).to.be.above(18);', 'a number compared as text by the script'],
  ['apx.expect(apx.response.json().data.tags).to.have.lengthOf(2);', 'an object has no length in the script'],
  ['apx.expect(apx.response.json().data.tags.length).to.equal(2);', 'read from the prototype'],
  ['apx.expect(apx.response.json().data.obj).to.be.an("object");', 'null is an object for the script'],
  ['apx.expect(apx.response.json().data.name).to.include("A");', 'an array and a string differ'],
  ['apx.expect(apx.response.json().data).to.not.have.property("zzz");', 'a path that is missing does not behave the same'],
  ['apx.expect(apx.response.json().data).to.have.property("0");', 'an index'],
  ['apx.expect(apx.response.json().data).to.have.property("toString");', 'inherited'],
  ['apx.expect(apx.response.json().data.obj).to.eql({ a: 1 });', 'an object'],
  ['apx.expect(apx.response.code).to.be.above(199);', 'no such assertion on the status'],
  ['apx.expect(apx.response.code).to.equal("200");', 'a text for a number'],
  ['apx.expect(apx.response.headers.get("set-cookie")).to.exist;', 'several values'],
  ['apx.expect(apx.response.headers.get("x")).to.not.equal("a");', 'a missing header passes the script'],
  ['apx.expect(apx.response.headers.get("x")).to.not.include("a");', 'a missing header'],
  ['apx.expect(apx.response.responseTime).to.be.above(1);', 'no such assertion'],
  ['apx.expect(apx.response.text()).to.match(/x/);', 'a pattern'],
  ['apx.expect(apx.response.json().data.name).to.equal("{{name}}");', 'a {{variable}} is resolved by an assertion, not by the script'],
  ['apx.expect(apx.response.json().data.name).to.equal("a\\u0041");', 'an escape'],
  ['apx.expect(apx.response.json().data.name).to.equal(`Ada`);', 'a template'],
  ['apx.expect(apx.response.json().data.age).to.equal(1e3);', 'an exponent'],
  ['apx.expect(apx.response.json().data.age).to.equal(1 + 1);', 'an expression'],
  ['apx.expect(apx.response.json().data.age).to.equal(Number("36"));', 'a call'],
  ['apx.expect(apx.response.json().data.name).to.be.ok.and.equal("Ada");', 'a check hidden in the chain'],
  ['apx.expect(apx.response.json().data.name).to.equal("Ada") && x;', 'something after the check'],
  ['apx.expect(apx.response.json().data.name).to.equal("Ada"); apx.environment.set("a", 1);', 'a variable is saved'],
  ['for (const t of apx.response.json().data.tags) { apx.expect(t).to.be.a("string"); }', 'a loop'],
  ['if (apx.response.code === 200) { apx.expect(1).to.equal(1); }', 'a condition'],
  ['apx.expect(apx.response.json().data["__proto__"]).to.equal("x");', 'prototype'],
  ['apx.expect(apx.response.json().data.name).to.equal("Ada")\n  apx.expect(1).to.equal(1);', 'a value that is not from the response'],
  ['apx.expect(apx.response.json().data.name).to.equal("Ada") apx.expect(apx.response.code).to.equal(200);', 'two statements on a line'],
  ['let j = apx.response.json(); j = null; apx.expect(j.a).to.equal(1);', 'reassigned'],
  ['apx.response.to.have.status(99);', 'not a status'],
  ['apx.response.to.have.header("Set-Cookie");', 'several values'],
  ['apx.expect(apx.response.json().data.name).to.be.a("object");', 'a type that is read differently'],
  ['apx.expect(apx.response.json().data.name).to.be.a("undefined");', 'a type that is read differently'],
];

for (const [body, why] of KEPT) {
  test(`stays a script (${why}): ${body.replace(/\s+/g, ' ').slice(0, 70)}`, () => {
    const script = wrap(body);
    const c = convertScript(script);
    assert.equal(c.tests.length, 0, JSON.stringify(c.tests));
    assert.equal(c.remaining, script);
    assert.ok(c.kept.length <= 1); // a test that cannot even be read (a template literal) is not listed
  });
}

// ─── The script around the tests ─────────────────────────────────────────────────────────────────────────────────────

test('only the convertible tests leave the script; the rest, and everything around, is kept as written', () => {
  const script = [
    '// checks for the user API',
    'const json = apx.response.json();',
    '',
    'apx.test("Status is 200", () => {',
    '  apx.response.to.have.status(200);',
    '});',
    '',
    'apx.test("Keeps a variable", function () {',
    '  apx.environment.set("id", json.data.id);',
    '});',
    '',
    'pm.test("Has a name", function () {',
    '  pm.expect(json.data.name).to.be.a("string");',
    '  pm.expect(json.data.age).to.equal(36);',
    '});',
    'console.log("done");',
    '',
  ].join('\n');
  const c = convertScript(script);
  assert.deepEqual(c.tests.map(t => t.name), ['Status is 200', 'Has a name']);
  assert.deepEqual(c.kept.map(t => t.name), ['Keeps a variable']);
  assert.deepEqual(c.tests[1].assertions.map(a => `${a.type}:${a.op}:${a.path ?? ''}`), ['json:type:data.name', 'json:type:data.age', 'json:equals:data.age']);
  assert.equal(c.remaining, [
    '// checks for the user API',
    'const json = apx.response.json();',
    '',
    'apx.test("Keeps a variable", function () {',
    '  apx.environment.set("id", json.data.id);',
    '});',
    '',
    'console.log("done");',
    '',
  ].join('\n'));
});

test('a script where everything converts becomes empty', () => {
  const c = convertScript('apx.test("a", () => { apx.response.to.have.status(200); });\napx.test("b", function () { apx.response.to.be.ok(); });\n');
  assert.equal(c.tests.length, 2);
  assert.equal(c.remaining, '');
});

test('tests that are not statements of their own are left alone', () => {
  for (const script of [
    'if (x) { apx.test("a", () => { apx.response.to.have.status(200); }); }',
    'const r = apx.test("a", () => { apx.response.to.have.status(200); });',
    'apx.test("a", () => { apx.response.to.have.status(200); }).x();',
    'foo(apx.test("a", () => { apx.response.to.have.status(200); }));',
    'apx.test("a", async () => { apx.response.to.have.status(200); });',
    'apx.test("a", (done) => { apx.response.to.have.status(200); });',
    'apx.test(name, () => { apx.response.to.have.status(200); });',
    'apx.test("a", () => { apx.response.to.have.status(200); }, 1);',
    'apx.test("a", () => apx.response.to.have.status(200));',
    'apx.test("a", () => {});',
  ]) {
    const c = convertScript(script);
    assert.equal(c.tests.length, 0, script);
    assert.equal(c.remaining, script);
  }
});

test('nothing after a template literal or a "/" outside the tests is converted: the rest cannot be read safely', () => {
  const t = 'apx.test("a", () => { apx.response.to.have.status(200); });\n';
  const a = convertScript(`const s = \`${t}\`;\n${t}`);
  assert.equal(a.tests.length, 0);
  assert.match(a.unread, /template/);
  const b = convertScript(`const half = 4 / 2;\n${t}`);
  assert.equal(b.tests.length, 0);
  assert.match(b.unread, /"\/"/);
  const c = convertScript(`${t}const half = 4 / 2;\n${t.replace('"a"', '"b"')}`);
  assert.deepEqual(c.tests.map(x => x.name), ['a']);
});

test('comments and strings with braces or fake tests do not fool the reader', () => {
  const real = 'apx.test("real", () => { apx.response.to.have.status(200); });\n';
  const script = `// apx.test("fake", () => { apx.response.to.have.status(500); });\n/* ${real} */\nconst s = 'apx.test("x", () => {})';\n${real}`;
  const c = convertScript(script);
  assert.deepEqual(c.tests.map(t => t.name), ['real']);
  assert.ok(c.remaining.includes('"fake"') && c.remaining.includes("const s = 'apx.test"));
  assert.ok(!c.remaining.includes('"real"\n') || c.remaining.split('"real"').length === 2); // only the one in the comment is left
});

test('hostile or huge input is bounded and never throws', () => {
  assert.doesNotThrow(() => {
    convertScript('x'.repeat(400000));
    convertScript('apx.test("a", () => {'.repeat(5000));
    convertScript('['.repeat(100000));
    convertScript('/*');
    convertScript('"');
    convertScript(null);
    convertScript(undefined);
    convertScript('apx.test(');
    convertScript(`apx.test("a", () => { apx.expect(apx.response.json()${'.a'.repeat(100)}).to.be.a("string"); });`);
  });
  assert.equal(convertScript('x'.repeat(400000)).tests.length, 0);
  assert.match(convertScript('x'.repeat(400000)).unread, /too long/);
  assert.equal(convertScript(`apx.test("a", () => { apx.expect(apx.response.json()${'.a'.repeat(100)}).to.be.a("string"); });`).tests.length, 0);
});

test('Windows line endings and tabs are handled', () => {
  const c = convertScript('apx.test("a", () => {\r\n\tapx.response.to.have.status(200);\r\n});\r\nconsole.log(1);\r\n');
  assert.equal(c.tests.length, 1);
  assert.equal(c.remaining, 'console.log(1);\r\n');
});

test('the converted test is named by its assertions, which are valid and bounded', () => {
  const c = convertScript('apx.test("Name", () => { apx.expect(apx.response.json().a).to.equal("x"); });');
  assert.equal(c.tests[0].assertions.length, 1);
  assert.deepEqual(c.tests[0].assertions[0], { type: 'json', op: 'equals', path: 'a', value: 'x' });
});

test('removeTests takes out only the chosen tests, and ignores spans that do not fit the script', () => {
  const script = 'apx.test("a", () => { apx.response.to.have.status(200); });\napx.test("b", () => { apx.response.to.be.ok(); });\nconsole.log(1);\n';
  const c = convertScript(script);
  assert.equal(removeTests(script, [c.tests[1]]), 'apx.test("a", () => { apx.response.to.have.status(200); });\nconsole.log(1);\n');
  assert.equal(removeTests(script, c.tests), 'console.log(1);\n');
  assert.equal(removeTests(script, []), script);
  assert.equal(removeTests(script, [{ start: -1, end: 5 }, { start: 3, end: 99999 }, { start: 4, end: 4 }, null, {}]), script);
  assert.equal(removeTests(null, c.tests), null);
});

test('a response value the script changes, or hands to code that could, is not converted', () => {
  const T = 'apx.test("n", () => { apx.expect(json.data.name).to.equal("Ada"); });\n';
  const hostile = [
    'json.data.name = "Ada";',
    'json.data.name += "x";',
    'json.data.n++;',
    'delete json.data.name;',
    'json.items.push(1);',
    'Object.assign(json.data, { name: "Ada" });',
    'mutate(json);',
    'mutate(json.data);',
    'const d = json.data; d.name = "Ada";',
    'const other = json.data; other.name = "Ada";',
    'function f() { json.data.name = "Ada"; }\nf();',
    'apx.test("sets it", () => { json.data.name = "Ada"; });',
  ];
  for (const change of hostile) {
    for (const [before, after] of [[change + '\n', ''], ['', change + '\n']]) {
      const script = `const json = apx.response.json();\n${before}${T}${after}`;
      const c = convertScript(script);
      assert.equal(c.tests.length, 0, `converted although the script does: ${change}`);
    }
  }
  // a function written before the constant is still called after it
  const hoisted = `function f() { json.data.name = "Ada"; }\nconst json = apx.response.json();\nf();\n${T}`;
  assert.equal(convertScript(hoisted).tests.length, 0);
  // the reason is given, and the test stays whole in the script
  const c = convertScript(`const json = apx.response.json();\njson.data.name = "Ada";\n${T}`);
  assert.match(c.kept[0].reason, /changes the response/);
  assert.ok(c.remaining.includes('apx.test("n"'));
});

test('reading the response elsewhere in the script does not stop a test from being converted', () => {
  const script = [
    'const json = apx.response.json();',
    'apx.test("n", () => { apx.expect(json.data.name).to.equal("Ada"); });',
    'apx.environment.set("id", json.data.id);',
    'console.log(json.data.name);',
    'if (json.data.ok === true) { apx.environment.set("ok", json.data.ok); }',
    '',
  ].join('\n');
  assert.equal(convertScript(script).tests.length, 1);
});
