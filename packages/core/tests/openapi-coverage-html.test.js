'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeCoverage } = require('../src/openapi-coverage');
const { buildCoverageHtml } = require('../src/openapi-coverage-html');
const core = require('../src/index');

const spec = {
  openapi: '3.0.3',
  info: { title: 'Shop <b>', version: '1.0' },
  paths: {
    '/users': { get: { responses: { 200: {}, 401: {} } }, post: { responses: { 201: {} } } },
    '/users/{id}': { get: { responses: { 200: {}, 404: {} } }, delete: { deprecated: true, responses: { 204: {} } } },
  },
};
const req = (id, name, method, url, tests) => ({
  id, name, request: { method, url: { raw: url } },
  ...(tests ? { event: [{ listen: 'test', script: { exec: [tests] } }] } : {}),
});
const collection = {
  item: [
    req('a', 'List <img src=x onerror=alert(1)>', 'GET', '/users', 'apx.expect(apx.response.code).to.equal(200)'),
    req('b', 'one', 'GET', '/users/7'),
    req('c', 'secret', 'GET', 'https://u:pw@h.test/legacy?token=TOPSECRET&q=1'),
  ],
};
const analysis = analyzeCoverage(spec, collection);

test('the page is self-contained: CSP, no script, deterministic', () => {
  const html = buildCoverageHtml(analysis);
  assert.match(html, /Content-Security-Policy/);
  assert.doesNotMatch(html, /<script|<link|<img|<iframe|<form/i);
  assert.equal(html, buildCoverageHtml(analysis));
  assert.equal(core.buildCoverageHtml, buildCoverageHtml);
});

test('spec and collection text is escaped', () => {
  const html = buildCoverageHtml(analysis);
  assert.doesNotMatch(html, /Shop <b>|<img src=x/);
  assert.match(html, /Shop &lt;b&gt;/);
  assert.match(html, /List &lt;img src=x onerror=alert\(1\)&gt;/);
});

test('shows the operations with their state, and counts per tab', () => {
  const html = buildCoverageHtml(analysis);
  assert.match(html, /50%/);
  assert.match(html, /Not covered \(2\)/);
  assert.match(html, /Responses untested \(2\)/);
  assert.match(html, /Fully covered \(0\)/);
  assert.match(html, /class="is-missing"><td class="m">POST/);
  assert.match(html, /class="is-partial"><td class="m">GET<\/td><td class="p">\/users</);
  assert.match(html, /class="chip u"[^>]*>401</);
  assert.match(html, /class="chip t"[^>]*>200</);
  assert.match(html, /deprecated/);
});

test('ignoreDeprecated hides deprecated operations from the table', () => {
  const html = buildCoverageHtml(analyzeCoverage(spec, collection, { ignoreDeprecated: true }), { ignoreDeprecated: true });
  assert.doesNotMatch(html, /DELETE/);
  assert.match(html, /All \(3\)/);
});

test('URLs of unmatched requests are masked unless credentials are included', () => {
  const masked = buildCoverageHtml(analysis);
  assert.doesNotMatch(masked, /TOPSECRET|u:pw/);
  assert.match(masked, /q=1/);
  const raw = buildCoverageHtml(analysis, { includeCredentials: true });
  assert.match(raw, /TOPSECRET/);
});

test('undocumented statuses and a required threshold are shown', () => {
  const report = { iterations: [{ results: [{ requestId: 'b', name: 'one', method: 'GET', url: '/users/7', status: 500 }] }] };
  const html = buildCoverageHtml(analyzeCoverage(spec, collection, { report }), { minCoverage: 90 });
  assert.match(html, /Statuses returned by the run that the specification does not document/);
  assert.match(html, /GET \/users\/\{id\}<\/code>: 500/);
  assert.match(html, /required: 90%/);
  assert.match(html, /class="pct bad"/);
});

test('an empty or odd input still gives a page', () => {
  assert.match(buildCoverageHtml(undefined), /The specification has no operation/);
  assert.match(buildCoverageHtml({}), /<\/html>/);
});

test('a request named after its URL does not leak the secret in it', () => {
  const named = { item: [req('n', 'GET https://h.test/x?token=NAMESECRET', 'GET', '/users'), req('m', 'GET https://h.test/y?token=NAMESECRET2', 'GET', '/nowhere?x=1')] };
  const html = buildCoverageHtml(analyzeCoverage(spec, named));
  assert.doesNotMatch(html, /NAMESECRET/);
  assert.match(buildCoverageHtml(analyzeCoverage(spec, named), { includeCredentials: true }), /NAMESECRET2/);
});

test('the tab filters only hide rows of the table body, never its header', () => {
  const html = buildCoverageHtml(analysis);
  assert.match(html, /\.list tbody tr:not\(\.is-missing\)/);
  assert.doesNotMatch(html, /\.list tr:not\(/);
});
