'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { executeRequest, setExecutorConfig } = require('@apilix/core');

// Server that answers with the headers it received.
async function withEchoServer(runTest) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.headers));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await runTest(`http://127.0.0.1:${server.address().port}/test`);
  } finally {
    await new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  }
}

function ctx(environment = {}) {
  return {
    environment, collectionVariables: {}, globals: {}, dataRow: {}, collVars: [],
    cookies: {}, collectionItems: [], conditionalExecution: true, mockBase: null,
  };
}

function item(url, preScript, extra = {}) {
  return {
    name: 'upsert',
    request: { method: 'GET', url, ...extra },
    event: [{ listen: 'prerequest', script: { type: 'text/javascript', exec: preScript } }],
  };
}

const sentHeaders = r => JSON.parse(r.body);

test('apx.request.headers.upsert() adds a header to the outgoing request', async () => {
  setExecutorConfig({ followRedirects: false, requestTimeout: 3000, sslVerification: false });
  await withEchoServer(async url => {
    const r = await executeRequest(
      item(url, ["apx.request.headers.upsert({ key: 'X-Correlation-Id', value: 'abc-123' });"]),
      ctx(),
    );
    assert.equal(r.error, null);
    assert.equal(sentHeaders(r)['x-correlation-id'], 'abc-123');
    assert.equal(r.requestHeaders['X-Correlation-Id'], 'abc-123');
  });
});

test('upsert overwrites a header of the request, whatever the case of its name', async () => {
  setExecutorConfig({ followRedirects: false, requestTimeout: 3000, sslVerification: false });
  await withEchoServer(async url => {
    const r = await executeRequest(
      item(url, ["apx.request.headers.upsert({ key: 'authorization', value: 'Bearer fresh' });"], {
        header: [{ key: 'Authorization', value: 'Bearer old' }],
      }),
      ctx(),
    );
    assert.equal(sentHeaders(r).authorization, 'Bearer fresh');
    assert.deepEqual(Object.keys(r.requestHeaders).filter(k => k.toLowerCase() === 'authorization'), ['authorization']);
  });
});

test('upsert overrides a header produced by the request authentication', async () => {
  setExecutorConfig({ followRedirects: false, requestTimeout: 3000, sslVerification: false });
  await withEchoServer(async url => {
    const r = await executeRequest(
      item(url, ["apx.request.headers.upsert({ key: 'Authorization', value: 'Bearer from-script' });"], {
        auth: { type: 'bearer', bearer: [{ key: 'token', value: 'from-auth' }] },
      }),
      ctx(),
    );
    assert.equal(sentHeaders(r).authorization, 'Bearer from-script');
  });
});

test('the last upsert of the same header wins, and the value is sent as a string', async () => {
  setExecutorConfig({ followRedirects: false, requestTimeout: 3000, sslVerification: false });
  await withEchoServer(async url => {
    const r = await executeRequest(
      item(url, [
        "apx.request.headers.upsert({ key: 'X-N', value: 1 });",
        "apx.request.headers.upsert({ key: 'x-n', value: 2 });",
      ]),
      ctx(),
    );
    assert.equal(sentHeaders(r)['x-n'], '2');
  });
});

test('upsert ignores a call without a usable key', async () => {
  setExecutorConfig({ followRedirects: false, requestTimeout: 3000, sslVerification: false });
  await withEchoServer(async url => {
    const r = await executeRequest(
      item(url, ["apx.request.headers.upsert({ value: 'orphan' });", "apx.request.headers.upsert({ key: '  ', value: 'blank' });"]),
      ctx(),
    );
    assert.equal(r.error, null);
    assert.ok(!Object.values(sentHeaders(r)).includes('orphan'));
    assert.ok(!Object.values(sentHeaders(r)).includes('blank'));
  });
});

test('upsert can use values read from the environment', async () => {
  setExecutorConfig({ followRedirects: false, requestTimeout: 3000, sslVerification: false });
  await withEchoServer(async url => {
    const r = await executeRequest(item(url, ["apx.request.headers.upsert({ key: 'X-Api-Key', value: apx.environment.get('key') });"]), ctx({ key: 'k-42' }));
    assert.equal(sentHeaders(r)['x-api-key'], 'k-42');
  });
});

test('a request without upsert is unchanged', async () => {
  setExecutorConfig({ followRedirects: false, requestTimeout: 3000, sslVerification: false });
  await withEchoServer(async url => {
    const r = await executeRequest(item(url, ["console.log('noop');"], { header: [{ key: 'X-Keep', value: 'yes' }] }), ctx());
    assert.equal(sentHeaders(r)['x-keep'], 'yes');
  });
});
