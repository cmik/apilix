'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildMockRoutes, toMockPath, valueFor } = require('../src/openapi-mock');

const PET = {
  type: 'object',
  required: ['id', 'name'],
  properties: {
    id: { type: 'integer', format: 'int64', minimum: 1 },
    name: { type: 'string' },
    tag: { type: 'string', enum: ['dog', 'cat'] },
    born: { type: 'string', format: 'date' },
    email: { type: 'string', format: 'email' },
    tags: { type: 'array', items: { type: 'string' } },
  },
};

const SPEC = {
  openapi: '3.0.3',
  info: { title: 'Pets', version: '1' },
  servers: [{ url: 'https://api.example.com/v1' }],
  paths: {
    '/pets': {
      get: {
        summary: 'List pets',
        responses: {
          200: { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Pet' } } } } },
          500: { description: 'boom', content: { 'application/json': { example: { error: 'down' } } } },
        },
      },
      post: { responses: { 201: { description: 'created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } }, 400: { description: 'bad' } } },
    },
    '/pets/{petId}': {
      get: { operationId: 'getPet', responses: { 200: { description: 'ok', content: { 'application/json': { examples: { one: { value: { id: 7, name: 'Rex' } } } } } }, 404: { description: 'none' } } },
      delete: { responses: { 204: { description: 'gone' } } },
    },
  },
  components: { schemas: { Pet: PET } },
};

test('toMockPath turns {param} into :param', () => {
  assert.equal(toMockPath('/pets/{petId}/toys/{toy}'), '/pets/:petId/toys/:toy');
  assert.equal(toMockPath('/a/{unclosed'), '/a/{unclosed');
  assert.equal(toMockPath('/plain'), '/plain');
});

test('one live route per operation (lowest 2xx), error responses switched off, server path as prefix', () => {
  const { routes } = buildMockRoutes(SPEC);
  const live = routes.filter(r => r.enabled).map(r => `${r.method} ${r.path} ${r.statusCode}`);
  assert.deepEqual(live, ['GET /v1/pets 200', 'POST /v1/pets 201', 'GET /v1/pets/:petId 200', 'DELETE /v1/pets/:petId 204']);
  const off = routes.filter(r => !r.enabled).map(r => `${r.method} ${r.path} ${r.statusCode}`);
  assert.deepEqual(off, ['GET /v1/pets 500', 'POST /v1/pets 400', 'GET /v1/pets/:petId 404']);
});

test('includeErrors: false leaves only the live routes; useServerPath: false drops the prefix', () => {
  const { routes } = buildMockRoutes(SPEC, { includeErrors: false, useServerPath: false });
  assert.equal(routes.length, 4);
  assert.ok(routes.every(r => r.enabled && !r.path.startsWith('/v1')));
});

test('bodies: example wins, then schema values (types, enum, formats, minimum, refs, arrays)', () => {
  const { routes } = buildMockRoutes(SPEC);
  const byKey = (m, p, c) => routes.find(r => r.method === m && r.path === p && r.statusCode === c);
  assert.deepEqual(JSON.parse(byKey('GET', '/v1/pets/:petId', 200).responseBody), { id: 7, name: 'Rex' });
  assert.deepEqual(JSON.parse(byKey('GET', '/v1/pets', 500).responseBody), { error: 'down' });
  const list = JSON.parse(byKey('GET', '/v1/pets', 200).responseBody);
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], { id: 1, name: 'string', tag: 'dog', born: '2024-01-01', email: 'user@example.com', tags: ['string'] });
  assert.deepEqual(byKey('GET', '/v1/pets', 200).responseHeaders, [{ key: 'Content-Type', value: 'application/json' }]);
  assert.equal(byKey('DELETE', '/v1/pets/:petId', 204).responseBody, '');
  assert.deepEqual(byKey('DELETE', '/v1/pets/:petId', 204).responseHeaders, []);
});

test('generation is deterministic', () => {
  assert.deepEqual(buildMockRoutes(SPEC), buildMockRoutes(SPEC));
});

test('Swagger 2: basePath prefix, schema and examples', () => {
  const spec = {
    swagger: '2.0', basePath: '/api', produces: ['application/json'],
    paths: { '/u/{id}': { get: { responses: { 200: { description: 'ok', schema: { type: 'object', properties: { id: { type: 'integer' } } } }, 404: { description: 'x' } } } } },
  };
  const { routes } = buildMockRoutes(spec);
  assert.equal(routes[0].path, '/api/u/:id');
  assert.deepEqual(JSON.parse(routes[0].responseBody), { id: 0 });
  const withExample = { swagger: '2.0', paths: { '/a': { get: { responses: { 200: { description: 'ok', examples: { 'application/json': { hello: 'world' } } } } } } } };
  assert.deepEqual(JSON.parse(buildMockRoutes(withExample).routes[0].responseBody), { hello: 'world' });
});

test('an operation with no response still gets a live route; "default" is used when there is no 2xx', () => {
  const spec = { openapi: '3.0.0', paths: { '/a': { get: {} }, '/b': { get: { responses: { default: { description: 'any', content: { 'application/json': { example: { x: 1 } } } } } } } } };
  const { routes } = buildMockRoutes(spec);
  assert.deepEqual(routes.map(r => [r.path, r.enabled, r.statusCode]), [['/a', true, 200], ['/b', true, 200]]);
});

test('allOf is merged; oneOf takes the first; a reference loop ends; deep nesting is cut', () => {
  const spec = {
    openapi: '3.0.0',
    components: { schemas: {
      Base: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
      Cat: { allOf: [{ $ref: '#/components/schemas/Base' }, { type: 'object', properties: { lives: { type: 'integer', minimum: 9 } } }] },
      Node: { type: 'object', properties: { next: { $ref: '#/components/schemas/Node' }, v: { type: 'string' } } },
    } },
    paths: {},
  };
  const v = (schema) => valueFor(spec, schema, { nodes: 0 }, 0, new Set());
  assert.deepEqual(JSON.parse(JSON.stringify(v({ $ref: '#/components/schemas/Cat' }))), { id: 0, lives: 9 });
  assert.deepEqual(v({ oneOf: [{ type: 'string' }, { type: 'integer' }] }), 'string');
  assert.deepEqual(JSON.parse(JSON.stringify(v({ $ref: '#/components/schemas/Node' }))), { next: null, v: 'string' });
  let deep = { type: 'string' };
  for (let i = 0; i < 30; i++) deep = { type: 'object', properties: { a: deep } };
  assert.ok(JSON.stringify(v(deep)).length < 1000);
});

test('a hostile specification: __proto__ property, external $ref, huge schema, too many paths', () => {
  const spec = {
    openapi: '3.0.0',
    paths: { '/a': { get: { responses: { 200: { description: 'x', content: { 'application/json': { schema: JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"x":{"$ref":"http://evil.example/s.json"},"y":{"$ref":"file:///etc/passwd"}}}') } } } } } } },
  };
  const { routes } = buildMockRoutes(spec);
  const body = JSON.parse(routes[0].responseBody);
  assert.equal(Object.getPrototypeOf(body), Object.prototype);
  assert.equal(body.x, null);
  assert.equal(body.y, null);
  assert.equal({}.polluted, undefined);
  const wide = { type: 'object', properties: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`p${i}`, { type: 'string' }])) };
  const big = buildMockRoutes({ openapi: '3.0.0', paths: { '/w': { get: { responses: { 200: { description: 'x', content: { 'application/json': { schema: wide } } } } } } } });
  assert.ok(Object.keys(JSON.parse(big.routes[0].responseBody)).length <= 40);
  const paths = {};
  for (let i = 0; i < 2500; i++) paths[`/p${i}`] = { get: { responses: { 200: { description: 'x' } } } };
  const many = buildMockRoutes({ openapi: '3.0.0', paths });
  assert.equal(many.routes.length, 2000);
  assert.equal(many.truncated, true);
  assert.match(many.warnings[0], /first 2000/);
});

test('not a specification: a warning and no routes', () => {
  assert.deepEqual(buildMockRoutes(null).routes, []);
  assert.match(buildMockRoutes({ hello: 1 }).warnings[0], /paths/);
});

test('non-JSON media: an example string is used as is, with its media type; no schema value is invented', () => {
  const spec = { openapi: '3.0.0', paths: { '/x': { get: { responses: { 200: { description: 'x', content: { 'text/plain': { example: 'pong' } } } } } }, '/y': { get: { responses: { 200: { description: 'x', content: { 'application/xml': { schema: { type: 'object' } } } } } } } } };
  const { routes } = buildMockRoutes(spec);
  assert.deepEqual([routes[0].responseBody, routes[0].responseHeaders], ['pong', [{ key: 'Content-Type', value: 'text/plain' }]]);
  assert.equal(routes[1].responseBody, '');
});
