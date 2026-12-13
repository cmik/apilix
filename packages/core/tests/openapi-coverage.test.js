'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeCoverage, listOperations, requestSegments, matchScore, codesInScript } = require('../src/openapi-coverage');

const spec = {
  openapi: '3.0.3',
  info: { title: 'Shop', version: '1.2' },
  servers: [{ url: 'https://api.shop.test/v1' }],
  paths: {
    '/users': {
      get: { tags: ['users'], responses: { 200: {}, 401: {} } },
      post: { tags: ['users'], responses: { 201: {}, 400: {}, default: {} } },
    },
    '/users/me': { get: { tags: ['users'], responses: { 200: {} } } },
    '/users/{id}': {
      get: { tags: ['users'], responses: { 200: {}, 404: {} } },
      delete: { deprecated: true, responses: { '2XX': {}, 404: {} } },
    },
    '/files/{name}.json': { get: { responses: { 200: {} } } },
    'x-internal': {},
  },
};

const req = (id, method, url, extra = {}) => ({ id, name: `${method} ${url}`, request: { method, url: typeof url === 'string' ? { raw: url } : url }, ...extra });
const test200 = (code) => [{ listen: 'test', script: { exec: [`apx.test('is ${code}', () => apx.expect(apx.response.code).to.equal(${code}));`] } }];

test('lists the operations of OpenAPI 3 and Swagger 2 documents', () => {
  const ops = listOperations(spec);
  assert.deepEqual(ops.map(o => `${o.method} ${o.path}`), ['GET /users', 'POST /users', 'GET /users/me', 'GET /users/{id}', 'DELETE /users/{id}', 'GET /files/{name}.json']);
  assert.equal(ops[4].deprecated, true);
  assert.deepEqual(ops[1].documentedStatuses, ['201', '400', 'DEFAULT']);
  const swagger = listOperations({ swagger: '2.0', paths: { '/a': { get: { responses: { 200: {} } } } } });
  assert.equal(swagger.length, 1);
  assert.throws(() => listOperations({}), /Not a recognised/);
  assert.throws(() => listOperations(null), /Not a recognised/);
});

test('request path extraction: host, variables, query and fragment', () => {
  assert.deepEqual(requestSegments('https://h.test/a/b?x=1#f'), ['a', 'b']);
  assert.deepEqual(requestSegments('{{baseUrl}}/a/b'), ['a', 'b']);
  assert.deepEqual(requestSegments('/a/b/'), ['a', 'b']);
  assert.deepEqual(requestSegments('{{baseUrl}}'), []);
  assert.deepEqual(requestSegments('{{baseUrl}}/users/{{id}}?q={{x}}'), ['users', '{{id}}']);
  assert.equal(requestSegments(''), null);
  assert.equal(requestSegments(undefined), null);
});

test('matching: literals, variables, :params, partial segments and specificity', () => {
  assert.equal(matchScore(['users', '42'], ['users', '{id}']), 1);
  assert.equal(matchScore(['users', '{{id}}'], ['users', '{id}']), 1);
  assert.equal(matchScore(['users', ':id'], ['users', '{id}']), 1);
  assert.equal(matchScore(['users', 'me'], ['users', 'me']), 2);
  assert.equal(matchScore(['users'], ['users', '{id}']), -1);
  assert.equal(matchScore(['orders', '1'], ['users', '{id}']), -1);
  assert.equal(matchScore(['files', 'a.json'], ['files', '{name}.json']), 1);
  assert.equal(matchScore(['files', 'a.txt'], ['files', '{name}.json']), -1);
  assert.equal(matchScore(['files', '.json'], ['files', '{name}.json']), -1, 'a parameter is not empty');
  assert.equal(matchScore(['v', 'a-b'], ['v', '{x}-{y}']), 1);
  assert.equal(matchScore(['v', 'ab'], ['v', '{x}{y}']), 1);
  assert.equal(matchScore(['v', 'a'], ['v', '{x}{y}']), -1);
  assert.equal(matchScore(['v', 'pre-1-mid-2-end'], ['v', 'pre-{a}-mid-{b}-end']), 1);
  assert.equal(matchScore(['v', 'pre-1-end'], ['v', 'pre-{a}-mid-{b}-end']), -1);
});

test('odd and hostile input stays fast and does not throw', () => {
  const t = Date.now();
  const evil = '{{'.repeat(50000);
  assert.deepEqual(requestSegments(`${evil}/a`).length >= 0, true);
  assert.equal(matchScore(['/'.repeat(10)], ['{a}'.repeat(5000)]) <= 1, true);
  assert.deepEqual(requestSegments('/'.repeat(100000)), []);
  const s = { openapi: '3.0.0', servers: [{ url: `https://x/${'{'.repeat(50000)}` }, { url: '{{{{' + 'x'.repeat(10) }], paths: { ['/' + '{a}'.repeat(2000)]: { get: { responses: { 200: {} } } } } };
  assert.doesNotThrow(() => analyzeCoverage(s, { item: [req('a', 'GET', '{{u}}/' + 'a'.repeat(5000))] }));
  assert.ok(Date.now() - t < 3000, 'took too long');
});

test('covers operations through the base path of the server, with or without it in the URL', () => {
  const c = {
    item: [{ name: 'Folder', item: [
      req('a', 'GET', '{{baseUrl}}/users'),
      req('b', 'POST', 'https://api.shop.test/v1/users'),
      req('c', 'GET', '{{baseUrl}}/v1/users/42'),
    ] }],
  };
  const out = analyzeCoverage(spec, c);
  const byOp = Object.fromEntries(out.operations.map(o => [`${o.method} ${o.path}`, o.requests.map(r => r.id)]));
  assert.deepEqual(byOp['GET /users'], ['a']);
  assert.deepEqual(byOp['POST /users'], ['b']);
  assert.deepEqual(byOp['GET /users/{id}'], ['c']);
  assert.deepEqual(byOp['GET /users/me'], []);
  assert.equal(out.summary.covered, 3);
  assert.equal(out.summary.operations, 6);
  assert.equal(out.summary.coveragePct, 50);
  assert.deepEqual(out.spec, { title: 'Shop', version: '1.2', format: 'OpenAPI 3.0.3' });
});

test('the most specific path wins and the method must match', () => {
  const out = analyzeCoverage(spec, { item: [req('m', 'GET', '{{baseUrl}}/users/me'), req('x', 'PUT', '{{baseUrl}}/users/me')] });
  const me = out.operations.find(o => o.path === '/users/me');
  assert.deepEqual(me.requests.map(r => r.id), ['m']);
  assert.equal(out.operations.find(o => o.path === '/users/{id}' && o.method === 'GET').covered, false);
  assert.deepEqual(out.unmatchedRequests.map(r => r.id), ['x']);
});

test('requests that match no operation are listed; non-HTTP items and folders are ignored', () => {
  const c = { item: [
    req('legacy', 'GET', '{{baseUrl}}/legacy'),
    { id: 'mongo', name: 'Mongo', request: { mongo: {} } },
    { name: 'Empty folder', item: [] },
    { id: 'nourl', name: 'No url', request: { method: 'GET' } },
  ] };
  const out = analyzeCoverage(spec, c);
  assert.deepEqual(out.unmatchedRequests.map(r => r.id), ['legacy']);
  assert.equal(out.summary.unmatchedRequests, 1);
});

test('documented statuses: tested through test scripts and saved examples; ranges and default', () => {
  const c = { item: [
    req('list', 'GET', '{{baseUrl}}/users', { event: test200(200) }),
    req('create', 'POST', '{{baseUrl}}/users', { event: test200(201), response: [{ code: 400 }] }),
    req('one', 'GET', '{{baseUrl}}/users/1', { event: test200(200) }),
    req('del', 'DELETE', '{{baseUrl}}/users/1', { event: test200(204) }),
  ] };
  const out = analyzeCoverage(spec, c);
  const op = (m, p) => out.operations.find(o => o.method === m && o.path === p);
  assert.deepEqual(op('GET', '/users').testedStatuses, ['200']);
  assert.deepEqual(op('GET', '/users').untestedStatuses, ['401']);
  assert.deepEqual(op('POST', '/users').testedStatuses, ['201', '400']);
  assert.deepEqual(op('POST', '/users').untestedStatuses, []);
  assert.deepEqual(op('GET', '/users/{id}').untestedStatuses, ['404']);
  assert.deepEqual(op('DELETE', '/users/{id}').testedStatuses, ['2XX']);
  assert.deepEqual(op('GET', '/users/me').untestedStatuses, [], 'an uncovered operation has nothing to report here');
  assert.equal(out.summary.responsesDocumented, 10);
});

test('codesInScript reads status codes, not numbers inside other numbers or words', () => {
  assert.deepEqual([...codesInScript('to.equal(404); status(500) // v2 1234 abc404')].sort(), [404, 500]);
});

test('a run report adds the statuses really returned and the undocumented ones', () => {
  const c = { item: [req('list', 'GET', '{{baseUrl}}/users'), req('create', 'POST', '{{baseUrl}}/users')] };
  const result = (id, name, status) => ({ requestId: id, name, method: name.split(' ')[0], url: `https://api.shop.test/v1${name.split(' ')[1]}`, status });
  const report = { iterations: [
    { iteration: 1, results: [result('list', 'GET /users', 200), result('create', 'POST /users', 418)] },
    { iteration: 2, results: [result('list', 'GET /users', 200), result('list', 'GET /users', 503), result('create', 'POST /users', 201)] },
  ] };
  const out = analyzeCoverage(spec, c, { report });
  const list = out.operations.find(o => o.method === 'GET' && o.path === '/users');
  assert.deepEqual(list.testedStatuses, ['200']);
  assert.deepEqual(out.undocumentedResponses, [{ method: 'GET', path: '/users', status: 503, count: 1, requests: ['GET {{baseUrl}}/users'] }]);
  // POST /users documents "default": any status is documented
  assert.ok(!out.undocumentedResponses.some(u => u.method === 'POST'));
  assert.equal(out.summary.undocumentedResponses, 1);
});

test('ignoreDeprecated leaves deprecated operations out of the numbers, not out of the list', () => {
  const out = analyzeCoverage(spec, { item: [] }, { ignoreDeprecated: true });
  assert.equal(out.operations.length, 6);
  assert.equal(out.summary.operations, 5);
  assert.equal(out.summary.ignoredDeprecated, 1);
  assert.equal(out.summary.coveragePct, 0);
});

test('an empty specification is 100% covered, an empty collection is fine', () => {
  const out = analyzeCoverage({ openapi: '3.0.0', paths: {} }, {});
  assert.equal(out.summary.coveragePct, 100);
  assert.equal(analyzeCoverage(spec, null).summary.covered, 0);
});

test('Swagger 2: basePath is honoured', () => {
  const sw = { swagger: '2.0', basePath: '/api', info: { title: 'S' }, paths: { '/pets/{id}': { get: { responses: { 200: {} } } } } };
  const out = analyzeCoverage(sw, { item: [req('p', 'GET', 'http://h/api/pets/3')] });
  assert.equal(out.summary.covered, 1);
  assert.equal(out.spec.format, 'Swagger 2.0');
});

test('server variables use their default', () => {
  const s = { openapi: '3.0.0', servers: [{ url: 'https://x/{ver}', variables: { ver: { default: 'v2' } } }], paths: { '/a': { get: { responses: { 200: {} } } } } };
  assert.equal(analyzeCoverage(s, { item: [req('a', 'GET', '{{u}}/v2/a')] }).summary.covered, 1);
});

test('path-level and operation-level servers replace the root servers for their operations', () => {
  const s = {
    openapi: '3.0.3',
    servers: [{ url: 'https://api.test/v1' }],
    paths: {
      '/a': { get: { responses: { 200: {} } } },
      '/b': { servers: [{ url: 'https://files.test/files' }], get: { responses: { 200: {} } } },
      '/c': {
        servers: [{ url: 'https://files.test/files' }],
        get: { servers: [{ url: 'https://x.test/special' }], responses: { 200: {} } },
      },
    },
  };
  const col = { item: [req('1', 'GET', '{{baseUrl}}/files/b'), req('2', 'GET', '{{baseUrl}}/v1/c'), req('3', 'GET', '{{baseUrl}}/special/c')] };
  const out = analyzeCoverage(s, col);
  const byPath = Object.fromEntries(out.operations.map(o => [o.path, o]));
  assert.equal(byPath['/b'].covered, true, 'path-level override prefix matches');
  assert.equal(byPath['/c'].covered, true, 'operation-level override prefix matches');
  assert.deepEqual(byPath['/c'].requests.map(r => r.id), ['3']);
  assert.deepEqual(out.unmatchedRequests.map(r => r.id), ['2'], 'the root prefix no longer covers an overridden operation');
  assert.equal(Object.prototype.propertyIsEnumerable.call(byPath['/b'], 'bases'), false);
});

test('a run result only counts when it hit the operation the request targets today', () => {
  // the request kept its id but now points at GET /users; the run was made when it was GET /users/7/orders
  const c = { item: [req('r', 'GET', '{{baseUrl}}/users')] };
  const stale = { iterations: [{ iteration: 1, results: [
    { requestId: 'r', name: 'x', method: 'GET', url: 'https://api.shop.test/v1/users/7/orders', status: 404 },
    { requestId: 'r', name: 'x', method: 'POST', url: 'https://api.shop.test/v1/users', status: 401 },
  ] }] };
  const out = analyzeCoverage(spec, c, { report: stale });
  const list = out.operations.find(o => o.method === 'GET' && o.path === '/users');
  assert.deepEqual(list.testedStatuses, [], 'the old responses are not evidence');
  assert.equal(out.summary.undocumentedResponses, 0);
  const fresh = { iterations: [{ iteration: 1, results: [{ requestId: 'r', name: 'x', method: 'get', url: 'https://api.shop.test/v1/users?page=2', status: 401 }] }] };
  assert.deepEqual(analyzeCoverage(spec, c, { report: fresh }).operations.find(o => o.path === '/users' && o.method === 'GET').testedStatuses, ['401']);
});

test('a Path Item that is a $ref still lists its operations', () => {
  const { listOperations } = require('../src/openapi-coverage');
  const spec = { openapi: '3.1.0', info: {}, components: { pathItems: { Item: { get: { responses: { 200: {} } }, post: { responses: { 201: {} } } } } }, paths: { '/things': { $ref: '#/components/pathItems/Item' }, '/loop': { $ref: '#/paths/~1loop' } } };
  assert.deepEqual(listOperations(spec).map(o => `${o.method} ${o.path}`), ['GET /things', 'POST /things']);
});
