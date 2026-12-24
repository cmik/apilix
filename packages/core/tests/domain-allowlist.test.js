'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { executeRequest } = require('../src/request-engine');
const { isDomainAllowed, normalizePattern } = require('../src/domain-allowlist');

async function withServer(fn) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.headers.host.split(':')[0]}${req.url}`);
    if (req.url === '/away') { res.writeHead(302, { Location: `http://localhost:${server.address().port}/landed` }); return res.end(); }
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, hits, server.address().port); } finally { server.close(); }
}
const item = (url, events = []) => ({ id: 'i', name: 'i', request: { method: 'GET', url: { raw: url } }, event: events });
const script = (listen, lines) => ({ listen, script: { exec: lines } });

test('patterns: host, port, wildcard', () => {
  assert.ok(isDomainAllowed('https://API.example.com./x', ['api.example.com']));
  assert.ok(isDomainAllowed('http://localhost:3000/x', ['localhost:3000']));
  assert.ok(!isDomainAllowed('http://localhost:3001/x', ['localhost:3000']));
  assert.ok(isDomainAllowed('https://a.b.example.com', ['*.example.com']));
  assert.ok(!isDomainAllowed('https://example.com', ['*.example.com']));
  assert.ok(!isDomainAllowed('https://evilexample.com', ['*.example.com']));
  assert.ok(!isDomainAllowed('https://api.example.com@evil.test/', ['api.example.com']));
  assert.strictEqual(normalizePattern('https://Example.com/path'), 'example.com');
  assert.strictEqual(normalizePattern('*'), null);
});

test('a request to a domain outside the list is not sent', async () => {
  await withServer(async (base, hits) => {
    const result = await executeRequest(item(`${base}/x`), { allowedDomains: [] });
    assert.match(result.error, /^Blocked: 127\.0\.0\.1:/);
    assert.strictEqual(result.blockedHosts.length, 1);
    assert.strictEqual(hits.length, 0);
    const open = await executeRequest(item(`${base}/x`), {});
    assert.strictEqual(open.status, 200);
  });
});

test('a redirect out of the list is not followed', async () => {
  await withServer(async (base, hits, port) => {
    const result = await executeRequest(item(`${base}/away`), { allowedDomains: ['127.0.0.1'] });
    assert.deepStrictEqual(result.blockedHosts, [`localhost:${port}`]);
    assert.deepStrictEqual(hits, ['127.0.0.1/away']);
  });
});

test('script requests, their redirects and launched requests follow the list', async () => {
  await withServer(async (base, hits, port) => {
    const child = item(`http://localhost:${port}/child`);
    child.name = 'child';
    const result = await executeRequest(item(`${base}/main`, [script('test', [
      `apx.sendRequest('http://localhost:${port}/direct', (e) => console.log(e ? e.message.slice(0, 8) : 'sent'));`,
      `apx.sendRequest('${base}/away', (e) => console.log(e ? 'refused' : 'sent'));`,
      'apx.executeRequest("child", () => {});',
    ])]), { allowedDomains: ['127.0.0.1'], collectionItems: [child] });
    assert.deepStrictEqual(result.blockedHosts, [`localhost:${port}`]);
    assert.ok(!hits.some((h) => h.startsWith('localhost')), hits.join());
    assert.ok(result.scriptLogs.some((l) => l.args[0] === 'Blocked:'));
    assert.ok(result.scriptLogs.some((l) => l.args[0] === 'refused'));
  });
});

test('the OAuth token address follows the list', async () => {
  await withServer(async (base, hits, port) => {
    const withAuth = item(`${base}/x`);
    withAuth.request.auth = { type: 'oauth2', oauth2: { grantType: 'client_credentials', tokenUrl: `http://localhost:${port}/token`, clientId: 'id', clientSecret: 's' } };
    const result = await executeRequest(withAuth, { allowedDomains: ['127.0.0.1'] });
    assert.deepStrictEqual(result.blockedHosts, [`localhost:${port}`]);
    assert.strictEqual(hits.length, 0);
  });
});
