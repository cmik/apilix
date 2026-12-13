'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkConformance } = require('../src/openapi-conformance');
const core = require('../src/index');

const spec = () => ({
  openapi: '3.0.3',
  info: { title: 'Shop', version: '1.0' },
  components: { schemas: {
    User: { type: 'object', required: ['id', 'name'], properties: { id: { type: 'integer' }, name: { type: 'string' }, nick: { type: 'string', nullable: true }, role: { type: 'string', enum: ['admin', 'user'] } } },
    Team: { type: 'object', properties: { lead: { $ref: '#/components/schemas/User' }, parent: { $ref: '#/components/schemas/Team' } } },
  } },
  paths: {
    '/users/{id}': { get: { responses: {
      200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } },
      404: { description: 'not found' },
      '5XX': { content: { 'application/json': { schema: { type: 'object', required: ['error'], properties: { error: { type: 'string' } } } } } },
    } } },
    '/users': { get: { responses: { 200: { content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/User' } } } } } } } },
    '/teams/{id}': { get: { responses: { default: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Team' } } } } } } },
    '/file': { get: { responses: { 200: { content: { 'text/csv': { schema: { type: 'string' } } } } } } },
  },
});
const result = (url, status, body, extra = {}) => ({
  name: `GET ${url}`, method: 'GET', url: `http://h.test${url}`, status,
  body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'Content-Type': 'application/json; charset=utf-8' }, ...extra,
});
const report = (...results) => ({ iterations: [{ results }] });
const run = (...results) => checkConformance(spec(), report(...results));

test('a conforming response and one with several violations; messages never contain the values', () => {
  const r = run(
    result('/users/1', 200, { id: 1, name: 'Ada', nick: null }),
    result('/users/2', 200, { id: 'SECRET-ID', nick: 42 }),
  );
  assert.equal(core.checkConformance, checkConformance);
  assert.equal(r.summary.checked, 2);
  assert.equal(r.summary.conforming, 1);
  assert.equal(r.summary.violating, 1);
  const v = r.violations[0];
  assert.equal(v.path, '/users/{id}');
  const text = v.errors.map(e => `${e.path}: ${e.message}`);
  assert.ok(text.includes(': missing required property "name"'));
  assert.ok(text.includes('/id: must be integer'));
  assert.ok(text.includes('/nick: must be string or null'));
  assert.doesNotMatch(JSON.stringify(r), /SECRET-ID/);
});

test('nullable and enum', () => {
  assert.equal(run(result('/users/1', 200, { id: 1, name: 'a', role: 'admin' })).summary.violating, 0);
  const bad = run(result('/users/1', 200, { id: 1, name: 'a', role: 'root' }));
  assert.equal(bad.summary.violating, 1);
  assert.match(bad.violations[0].errors[0].message, /allowed values/);
});

test('arrays, references to references and recursive schemas', () => {
  assert.equal(run(result('/users', 200, [{ id: 1, name: 'a' }, { id: 2, name: 'b' }])).summary.violating, 0);
  const bad = run(result('/users', 200, [{ id: 1, name: 'a' }, { id: 2 }]));
  assert.equal(bad.violations[0].errors[0].path, '/1');
  const team = run(result('/teams/3', 200, { lead: { id: 1, name: 'a' }, parent: { parent: { lead: { id: 'x', name: 'n' } } } }));
  assert.equal(team.summary.violating, 1);
  assert.equal(team.violations[0].errors[0].path, '/parent/parent/lead/id');
});

test('the schema documented for the status is used: exact code, then NXX, then default', () => {
  assert.equal(run(result('/users/1', 503, { error: 'down' })).summary.conforming, 1);
  assert.equal(run(result('/users/1', 503, { oops: 1 })).summary.violating, 1);
  assert.equal(run(result('/teams/1', 418, { lead: { id: 'bad', name: 'x' } })).summary.violating, 1);
});

test('what is not checked is counted with its reason', () => {
  const r = run(
    result('/users/1', 404, { any: 1 }),            // documented, no schema
    result('/users/1', 201, { id: 1 }),             // status not documented
    result('/nothing', 200, {}),                    // no operation
    result('/users/1', 200, ''),                    // empty body
    result('/file', 200, 'a,b', { headers: { 'content-type': 'text/csv' } }), // not JSON
  );
  assert.equal(run(result('/file', 200, 'a,b', { headers: {} })).summary.skippedReasons['no JSON schema documented'], 1);
  assert.equal(r.summary.checked, 0);
  assert.deepEqual(r.summary.skippedReasons, {
    'no schema documented': 1,
    'status not documented': 1,
    'no operation matches the request': 1,
    'empty body': 1,
    'text/csv is not checked (only JSON)': 1,
  });
});

test('a body that is not JSON is a violation', () => {
  const r = run(result('/users/1', 200, '<html>oops</html>'));
  assert.equal(r.summary.violating, 1);
  assert.equal(r.violations[0].errors[0].message, 'the body is not valid JSON');
});

test('the response content type picks the media type; without one the JSON schema is used', () => {
  const s = spec();
  s.paths['/users/{id}'].get.responses[200].content['application/problem+json'] = { schema: { type: 'object', required: ['title'] } };
  const r = checkConformance(s, report(
    result('/users/1', 200, { title: 't' }, { headers: { 'content-type': 'application/problem+json' } }),
    result('/users/1', 200, { id: 1, name: 'a' }, { headers: {} }),
  ));
  assert.equal(r.summary.conforming, 2);
});

test('Swagger 2.0 schemas, definitions and x-nullable', () => {
  const sw = {
    swagger: '2.0', info: { title: 'Old', version: '1' },
    definitions: { Pet: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, tag: { type: 'string', 'x-nullable': true } } } },
    paths: { '/pets/{id}': { get: { responses: { 200: { description: 'ok', schema: { $ref: '#/definitions/Pet' } } } } } },
  };
  const ok = checkConformance(sw, report(result('/pets/1', 200, { name: 'Rex', tag: null })));
  assert.equal(ok.summary.conforming, 1);
  assert.equal(ok.spec.format, 'Swagger 2.0');
  assert.equal(checkConformance(sw, report(result('/pets/1', 200, { tag: 'x' }))).summary.violating, 1);
});

test('OpenAPI 3.0 exclusive bounds and unknown formats', () => {
  const s = spec();
  s.paths['/users'].get.responses[200].content['application/json'].schema = { type: 'object', properties: { n: { type: 'integer', format: 'int64', minimum: 0, exclusiveMinimum: true }, d: { type: 'string', format: 'date' } } };
  const check = (body) => checkConformance(s, report(result('/users', 200, body))).summary;
  assert.equal(check({ n: 1, d: '2026-12-13' }).violating, 0);
  assert.equal(check({ n: 0 }).violating, 1);
  assert.equal(check({ d: 'tomorrow' }).violating, 1);
});

test('unresolvable references accept any value and are counted; external references are not fetched', () => {
  const s = spec();
  s.paths['/users'].get.responses[200].content['application/json'].schema = { type: 'object', properties: { a: { $ref: 'http://evil.test/x.json' }, b: { $ref: '#/components/missing' }, c: { $ref: '#/__proto__/x' } } };
  const r = checkConformance(s, report(result('/users', 200, { a: 1, b: 'x', c: null })));
  assert.equal(r.summary.violating, 0);
  assert.equal(r.summary.unresolvedReferences, 3);
});

test('a schema with a pattern prone to backtracking is not run', () => {
  const s = spec();
  s.paths['/users'].get.responses[200].content['application/json'].schema = { type: 'object', properties: { v: { type: 'string', pattern: '^(a+)+$' } } };
  const started = Date.now();
  const r = checkConformance(s, report(result('/users', 200, { v: `${'a'.repeat(40)}!` })));
  assert.ok(Date.now() - started < 8000);
  assert.equal(r.summary.violating, 0);
  assert.equal(r.summary.checked, 0);
  assert.equal(r.summary.skipped, 1);
});

test('a huge or cyclic schema is refused, not expanded', () => {
  const s = spec();
  let node = { type: 'string' };
  for (let i = 0; i < 100; i++) node = { type: 'object', properties: { x: node } };
  s.paths['/users'].get.responses[200].content['application/json'].schema = node;
  const r = checkConformance(s, report(result('/users', 200, {})));
  assert.equal(r.summary.skipped, 1);
  assert.match(Object.keys(r.summary.skippedReasons)[0], /too large or too deeply nested/);
});

test('results without a status, and odd input, are ignored', () => {
  const r = checkConformance(spec(), { iterations: [{ results: [null, { name: 'x' }, { method: 'GET', url: '/users', status: 'abc' }] }, null] });
  assert.equal(r.entries.length, 0);
  assert.equal(checkConformance(spec(), undefined).entries.length, 0);
  assert.throws(() => checkConformance({}, report()), /recognised/);
});

test('a Path Item that is a $ref is checked, not skipped', () => {
  const s = spec();
  s.components.pathItems = { Item: s.paths['/users/{id}'] };
  s.paths['/users/{id}'] = { $ref: '#/components/pathItems/Item' };
  const r = checkConformance(s, report(result('/users/1', 200, { id: 'bad', name: 'a' })));
  assert.equal(r.summary.checked, 1);
  assert.equal(r.summary.violating, 1);
});

test('OpenAPI 3.1: keywords next to a $ref apply; 3.0 ignores them', () => {
  const make = (version) => {
    const s = spec();
    s.openapi = version;
    s.paths['/users'].get.responses[200].content['application/json'].schema = { $ref: '#/components/schemas/Team', minProperties: 1 };
    return s;
  };
  assert.equal(checkConformance(make('3.1.0'), report(result('/users', 200, {}))).summary.violating, 1);
  assert.equal(checkConformance(make('3.1.0'), report(result('/users', 200, { lead: { id: 1, name: 'a' } }))).summary.violating, 0);
  assert.equal(checkConformance(make('3.0.3'), report(result('/users', 200, {}))).summary.violating, 0);
});

test('OpenAPI 3.1 boolean schemas, referenced or not, are enforced', () => {
  const s = spec();
  s.openapi = '3.1.0';
  s.components.schemas.Never = false;
  s.components.schemas.Any = true;
  s.paths['/users'].get.responses[200].content['application/json'].schema = { type: 'object', properties: { no: { $ref: '#/components/schemas/Never' }, yes: { $ref: '#/components/schemas/Any' }, direct: false } };
  const check = (body) => checkConformance(s, report(result('/users', 200, body))).summary;
  assert.equal(check({ yes: 1 }).violating, 0);
  assert.equal(check({ no: 1 }).violating, 1);
  assert.equal(check({ direct: 1 }).violating, 1);
  assert.equal(check({ yes: 1 }).unresolvedReferences, 0);
});

test('deadlineMs bounds the whole check: what is left is reported as not checked', () => {
  const s = spec();
  const many = Array.from({ length: 5 }, (_, i) => result(`/users/${i}`, 200, { id: 1, name: 'a' }));
  const r = checkConformance(s, report(...many), { deadlineMs: -1 });
  assert.equal(r.summary.checked, 0);
  assert.deepEqual(r.summary.skippedReasons, { 'the time limit for the whole check was reached': 5 });
  assert.equal(checkConformance(s, report(...many), { deadlineMs: 60000 }).summary.checked, 5);
});
