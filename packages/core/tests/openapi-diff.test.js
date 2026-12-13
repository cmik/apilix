'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { diffSpecs, normalizePath } = require('../src/openapi-diff');
const core = require('../src/index');

const clone = (o) => JSON.parse(JSON.stringify(o));
const base = () => ({
  openapi: '3.0.3',
  info: { title: 'Shop', version: '1.0' },
  components: { schemas: {
    User: { type: 'object', required: ['id', 'name'], properties: { id: { type: 'integer' }, name: { type: 'string' }, role: { type: 'string', enum: ['admin', 'user'] } } },
  } },
  paths: {
    '/users': {
      get: { responses: { 200: { content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/User' } } } } } } },
      post: { requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } }, responses: { 201: {}, 400: {} } },
    },
    '/users/{id}': {
      get: { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } }, 404: {} } },
      delete: { responses: { 204: {} } },
    },
  },
});
const find = (r, code) => r.changes.filter(c => c.code === code);
const severityOf = (r, code) => find(r, code)[0] && find(r, code)[0].severity;

test('two identical specifications have no difference', () => {
  const r = diffSpecs(base(), base());
  assert.deepEqual(r.changes, []);
  assert.equal(r.summary.total, 0);
  assert.equal(r.summary.operationsOld, 4);
  assert.equal(core.diffSpecs, diffSpecs);
});

test('removed and added operations', () => {
  const b = base();
  delete b.paths['/users/{id}'].delete;
  b.paths['/orders'] = { get: { responses: { 200: {} } } };
  const r = diffSpecs(base(), b);
  assert.equal(severityOf(r, 'operation-removed'), 'breaking');
  assert.equal(find(r, 'operation-removed')[0].method, 'DELETE');
  assert.equal(severityOf(r, 'operation-added'), 'info');
  assert.equal(r.summary.breaking, 1);
});

test('renaming a path parameter is not a removal', () => {
  const b = base();
  b.paths['/users/{userId}'] = b.paths['/users/{id}'];
  delete b.paths['/users/{id}'];
  b.paths['/users/{userId}'].get.parameters[0].name = 'userId';
  const r = diffSpecs(base(), b);
  assert.equal(find(r, 'operation-removed').length, 0);
  assert.equal(find(r, 'operation-added').length, 0);
  assert.equal(find(r, 'path-parameter-renamed').length, 2);
  assert.equal(r.summary.breaking, 0);
});

test('parameters: a new required one breaks, an optional one does not, optional to required breaks', () => {
  const b = base();
  b.paths['/users'].get.parameters = [{ name: 'page', in: 'query', schema: { type: 'integer' } }, { name: 'tenant', in: 'header', required: true, schema: { type: 'string' } }];
  const r = diffSpecs(base(), b);
  assert.equal(severityOf(r, 'parameter-added'), 'info');
  assert.equal(severityOf(r, 'required-parameter-added'), 'breaking');
  const c = clone(b);
  c.paths['/users'].get.parameters[0].required = true;
  assert.equal(severityOf(diffSpecs(b, c), 'parameter-became-required'), 'breaking');
  assert.equal(severityOf(diffSpecs(c, b), 'parameter-became-optional'), 'info');
  const d = clone(b);
  d.paths['/users'].get.parameters.shift();
  assert.equal(severityOf(diffSpecs(b, d), 'parameter-removed'), 'warning');
});

test('a changed parameter type breaks, widening integer to number does not', () => {
  const b = base();
  b.paths['/users/{id}'].get.parameters[0].schema = { type: 'string' };
  assert.equal(severityOf(diffSpecs(base(), b), 'type-changed'), 'breaking');
  const w = base();
  w.paths['/users/{id}'].get.parameters[0].schema = { type: 'number' };
  assert.equal(severityOf(diffSpecs(base(), w), 'type-changed'), 'info');
});

test('request body: a new required property or a stricter requirement breaks', () => {
  const b = base();
  b.components.schemas.User.properties.email = { type: 'string' };
  b.components.schemas.User.required = ['id', 'name', 'email'];
  const r = diffSpecs(base(), b);
  const added = find(r, 'required-property-added').find(c => c.method === 'POST');
  assert.equal(added.severity, 'breaking');
  assert.match(added.location, /request body \(application\/json\)\.email/);
  // the same schema is returned by GET: there it is only a new property
  assert.ok(find(r, 'response-property-added').some(c => c.method === 'GET'));

  const c = base();
  c.components.schemas.User.required = ['id', 'name', 'role'];
  assert.ok(find(diffSpecs(base(), c), 'property-became-required').some(x => x.severity === 'breaking' && x.method === 'POST'));
});

test('response: a removed property, a property that may disappear, a new enum value and a removed success response break', () => {
  const b = base();
  delete b.components.schemas.User.properties.name;
  b.components.schemas.User.required = [];
  b.components.schemas.User.properties.role.enum = ['admin', 'user', 'guest'];
  delete b.paths['/users'].post.responses[201];
  const r = diffSpecs(base(), b);
  assert.equal(severityOf(r, 'response-property-removed'), 'breaking');
  assert.equal(severityOf(r, 'response-property-optional'), 'breaking');
  assert.ok(find(r, 'enum-values-added').some(c => c.severity === 'breaking' && /guest/.test(c.message)));
  assert.equal(severityOf(r, 'success-response-removed'), 'breaking');
});

test('request enum: removing a value breaks, adding one does not', () => {
  const b = base();
  b.components.schemas.User.properties.role.enum = ['admin'];
  const r = diffSpecs(base(), b);
  assert.ok(find(r, 'enum-values-removed').some(c => c.method === 'POST' && c.severity === 'breaking'));
  assert.ok(find(r, 'enum-values-removed').some(c => c.method === 'GET' && c.severity === 'info'));
});

test('tightened request constraints break', () => {
  const a = base();
  a.components.schemas.User.properties.name.maxLength = 100;
  const b = clone(a);
  b.components.schemas.User.properties.name.maxLength = 50;
  assert.ok(find(diffSpecs(a, b), 'constraint-tightened').some(c => c.method === 'POST' && c.severity === 'breaking'));
  assert.equal(find(diffSpecs(b, a), 'constraint-tightened').length, 0);
});

test('security, deprecation and servers', () => {
  const b = base();
  b.paths['/users'].get.security = [{ bearer: [] }];
  b.paths['/users'].post.deprecated = true;
  b.servers = [{ url: 'https://api.test/v2' }];
  const r = diffSpecs(base(), b);
  assert.equal(severityOf(r, 'security-added'), 'breaking');
  assert.equal(severityOf(r, 'operation-deprecated'), 'warning');
  assert.equal(severityOf(r, 'servers-changed'), 'warning');
});

test('a request body that becomes required breaks; a removed media type breaks', () => {
  const a = base();
  a.paths['/users'].post.requestBody.required = false;
  const b = base();
  assert.equal(severityOf(diffSpecs(a, b), 'request-body-became-required'), 'breaking');
  const c = base();
  c.paths['/users'].get.responses[200].content['text/csv'] = { schema: { type: 'string' } };
  assert.equal(severityOf(diffSpecs(base(), c), 'response-media-type-added'), 'info');
  assert.equal(severityOf(diffSpecs(c, base()), 'response-media-type-removed'), 'breaking');
});

test('Swagger 2.0: body parameter, response schema and definitions', () => {
  const sw = () => ({
    swagger: '2.0', info: { title: 'Old', version: '1' },
    definitions: { Pet: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },
    paths: { '/pets': { post: {
      parameters: [{ in: 'body', name: 'body', required: true, schema: { $ref: '#/definitions/Pet' } }, { in: 'query', name: 'dry', type: 'boolean' }],
      responses: { 200: { schema: { $ref: '#/definitions/Pet' } } },
    } } },
  });
  const b = sw();
  b.definitions.Pet.properties.age = { type: 'integer' };
  b.definitions.Pet.required = ['name', 'age'];
  b.paths['/pets'].post.parameters[1].type = 'string';
  const r = diffSpecs(sw(), b);
  assert.equal(r.old.format, 'Swagger 2.0');
  assert.ok(find(r, 'required-property-added').some(c => c.severity === 'breaking' && /request body/.test(c.location)));
  assert.equal(severityOf(r, 'type-changed'), 'breaking');
});

test('allOf is merged: a property added through allOf is seen', () => {
  const a = base();
  a.components.schemas.Admin = { allOf: [{ $ref: '#/components/schemas/User' }, { type: 'object', properties: { level: { type: 'integer' } } }] };
  a.paths['/admins'] = { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Admin' } } } } } } };
  const b = clone(a);
  delete b.components.schemas.Admin.allOf[1].properties.level;
  const r = diffSpecs(a, b);
  assert.ok(find(r, 'response-property-removed').some(c => /\.level$/.test(c.location)));
});

test('a recursive schema and a loop of references do not hang', () => {
  const a = base();
  a.components.schemas.Node = { type: 'object', properties: { next: { $ref: '#/components/schemas/Node' }, v: { type: 'string' } } };
  a.components.schemas.Loop = { $ref: '#/components/schemas/Loop2' };
  a.components.schemas.Loop2 = { $ref: '#/components/schemas/Loop' };
  a.paths['/tree'] = { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } } }, 201: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Loop' } } } } } } };
  const b = clone(a);
  b.components.schemas.Node.properties.v = { type: 'integer' };
  const r = diffSpecs(a, b);
  assert.equal(find(r, 'type-changed').length, 1);
});

test('external references and prototype keys are ignored, not followed', () => {
  const a = base();
  a.paths['/x'] = { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: 'http://evil.test/s.json' } } } } } } };
  a.paths['/y'] = { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: '#/__proto__/polluted' } } } } } } };
  assert.doesNotThrow(() => diffSpecs(a, clone(a)));
  assert.equal(({}).polluted, undefined);
});

test('breaking changes come first and an unrecognised document is refused', () => {
  const b = base();
  b.paths['/new'] = { get: { responses: { 200: {} } } };
  delete b.paths['/users/{id}'].delete;
  const r = diffSpecs(base(), b);
  assert.deepEqual(r.changes.map(c => c.severity), ['breaking', 'info']);
  assert.throws(() => diffSpecs({}, base()), /old document/);
  assert.throws(() => diffSpecs(base(), { info: {} }), /new document/);
});

test('normalizePath', () => {
  assert.equal(normalizePath('/a/{id}/b/{x}.json'), '/a/{}/b/{}.json');
  assert.equal(normalizePath('/a/{broken'), '/a/{broken');
});

test('an allOf that contains itself many times is cut, not expanded', () => {
  const parts = Array.from({ length: 40 }, () => ({ $ref: '#/components/schemas/Self' }));
  const a = base();
  a.components.schemas.Self = { type: 'object', allOf: parts, properties: { a: { type: 'string' } } };
  a.paths['/self'] = { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Self' } } } } } } };
  const started = Date.now();
  const r = diffSpecs(a, clone(a));
  assert.deepEqual(r.changes, []);
  assert.ok(Date.now() - started < 2000);
});

test('renaming a path parameter in both the path and the parameter is not a change', () => {
  const b = base();
  b.paths['/users/{userId}'] = clone(b.paths['/users/{id}']);
  delete b.paths['/users/{id}'];
  b.paths['/users/{userId}'].get.parameters[0].name = 'userId';
  const r = diffSpecs(base(), b);
  assert.equal(r.summary.breaking, 0);
  assert.equal(r.summary.warning, 0);
  assert.equal(find(r, 'parameter-removed').length, 0);
  assert.equal(find(r, 'required-parameter-added').length, 0);
  // a real change of that parameter is still seen
  b.paths['/users/{userId}'].get.parameters[0].schema = { type: 'string' };
  assert.equal(severityOf(diffSpecs(base(), b), 'type-changed'), 'breaking');
});

test('a constraint declared in an allOf branch is compared', () => {
  const make = (min) => {
    const a = base();
    a.components.schemas.Name = { type: 'string', minLength: min };
    a.components.schemas.User.properties.name = { allOf: [{ $ref: '#/components/schemas/Name' }] };
    return a;
  };
  const r = diffSpecs(make(2), make(20));
  assert.ok(find(r, 'constraint-tightened').some(c => c.method === 'POST' && c.severity === 'breaking' && /minLength/.test(c.message)));
  assert.equal(find(diffSpecs(make(20), make(2)), 'constraint-tightened').length, 0);
});

test('a parameter described with content instead of schema is compared', () => {
  const make = (type) => {
    const a = base();
    a.paths['/users'].get.parameters = [{ name: 'filter', in: 'query', content: { 'application/json': { schema: { type } } } }];
    return a;
  };
  assert.equal(severityOf(diffSpecs(make('string'), make('integer')), 'type-changed'), 'breaking');
  assert.equal(diffSpecs(make('string'), make('string')).changes.length, 0);
});

test('security: changed scopes and a narrower set of alternatives are reported, a wider one is not a warning', () => {
  const make = (security) => { const a = base(); a.paths['/users'].get.security = security; return a; };
  const scopes = diffSpecs(make([{ oauth: ['read'] }]), make([{ oauth: ['read', 'write'] }]));
  assert.equal(severityOf(scopes, 'security-changed'), 'warning');
  assert.match(find(scopes, 'security-changed')[0].message, /oauth\[read,write\]/);
  // OR -> AND
  const and = diffSpecs(make([{ a: [] }, { b: [] }]), make([{ a: [], b: [] }]));
  assert.equal(severityOf(and, 'security-changed'), 'warning');
  // one more way to authenticate
  const wider = diffSpecs(make([{ a: [] }]), make([{ a: [] }, { b: [] }]));
  assert.equal(severityOf(wider, 'security-alternative-added'), 'info');
  assert.equal(wider.summary.warning, 0);
  assert.equal(diffSpecs(make([{ a: ['x'] }]), make([{ a: ['x'] }])).changes.length, 0);
});
