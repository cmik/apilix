'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { InputError, prepareCollectionRun, executePreparedCollectionRun, isResultFailed, collectFailedPairs } = require('../src/collection-runner');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makePayload(overrides = {}) {
  return {
    collection: {
      info: { name: 'Test' },
      item: [
        { id: 'r1', name: 'Request 1', request: { method: 'GET', url: 'http://localhost/test' } },
      ],
    },
    environment: {},
    collectionVariables: {},
    globals: {},
    cookies: {},
    delay: 0,
    iterations: 1,
    ...overrides,
  };
}

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((res, rej) => server.listen(0, '127.0.0.1', err => err ? rej(err) : res()));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); }
  finally { await new Promise((res, rej) => server.close(err => err ? rej(err) : res())); }
}

function getEventScript(item, listen) {
  const event = (item.event || []).find(ev => ev.listen === listen);
  if (!event || !event.script) return '';
  const exec = event.script.exec;
  return Array.isArray(exec) ? exec.join('\n') : (exec || '');
}

// ─── InputError ───────────────────────────────────────────────────────────────

test('InputError is an Error subclass with name "InputError"', () => {
  const err = new InputError('test message');
  assert.ok(err instanceof Error);
  assert.ok(err instanceof InputError);
  assert.equal(err.name, 'InputError');
  assert.equal(err.message, 'test message');
});

// ─── prepareCollectionRun ─────────────────────────────────────────────────────

test('prepareCollectionRun - throws InputError when payload is null', () => {
  assert.throws(
    () => prepareCollectionRun(null),
    (e) => e instanceof InputError && /missing collection/i.test(e.message),
  );
});

test('prepareCollectionRun - throws when collection.item is missing', () => {
  assert.throws(
    () => prepareCollectionRun({ collection: { info: {} } }),
    (e) => e instanceof InputError,
  );
});

test('prepareCollectionRun - returns runId, requests and dataRows for valid payload', () => {
  const result = prepareCollectionRun(makePayload());
  assert.ok(typeof result.runId === 'string' && result.runId.length > 0);
  assert.ok(Array.isArray(result.requests));
  assert.ok(Array.isArray(result.dataRows));
  assert.equal(result.dataRows.length, 1);
});

test('prepareCollectionRun - uses caller-provided runId when given', () => {
  const result = prepareCollectionRun(makePayload(), { runId: 'fixed-run-id' });
  assert.equal(result.runId, 'fixed-run-id');
});

test('prepareCollectionRun - generates unique runId on successive calls', () => {
  const a = prepareCollectionRun(makePayload());
  const b = prepareCollectionRun(makePayload());
  assert.notEqual(a.runId, b.runId);
});

test('prepareCollectionRun - preserves ancestor scripts from full tree while keeping selected order', () => {
  const fullTree = [
    {
      id: 'folder-1',
      name: 'Folder',
      event: [{ listen: 'prerequest', script: { exec: ['folderPrerequest();'] } }],
      item: [
        {
          id: 'r1',
          name: 'Request 1',
          request: { method: 'GET', url: 'http://localhost/r1' },
          event: [{ listen: 'test', script: { exec: ['requestOneTest();'] } }],
        },
        {
          id: 'r2',
          name: 'Request 2',
          request: { method: 'GET', url: 'http://localhost/r2' },
        },
      ],
    },
  ];

  const payload = makePayload({
    collection: {
      info: { name: 'Ordered' },
      event: [{ listen: 'prerequest', script: { exec: ['collectionPrerequest();'] } }],
      // Simulates RunnerPanel payload: selected requests as flat ordered list
      item: [
        { id: 'r2', name: 'Request 2', request: { method: 'GET', url: 'http://localhost/r2' } },
        { id: 'r1', name: 'Request 1', request: { method: 'GET', url: 'http://localhost/r1' } },
      ],
    },
    allCollectionItems: fullTree,
  });

  const prepared = prepareCollectionRun(payload);

  assert.deepEqual(prepared.requests.map(r => r.id), ['r2', 'r1']);
  assert.equal(getEventScript(prepared.requests[1], 'prerequest'), 'collectionPrerequest();\n\nfolderPrerequest();');
  assert.equal(getEventScript(prepared.requests[1], 'test'), 'requestOneTest();');
});

test('prepareCollectionRun - excludes requests absent from collection.item (deselected) when allCollectionItems is provided', () => {
  const fullTree = [
    {
      id: 'folder-1',
      name: 'Folder',
      item: [
        { id: 'r1', name: 'Selected', request: { method: 'GET', url: 'http://localhost/r1' } },
        { id: 'r2', name: 'Deselected', request: { method: 'GET', url: 'http://localhost/r2' } },
        { id: 'r3', name: 'Also Selected', request: { method: 'GET', url: 'http://localhost/r3' } },
      ],
    },
  ];

  const payload = makePayload({
    collection: {
      info: { name: 'Partial' },
      // Only r1 and r3 are selected; r2 is deselected
      item: [
        { id: 'r3', name: 'Also Selected', request: { method: 'GET', url: 'http://localhost/r3' } },
        { id: 'r1', name: 'Selected', request: { method: 'GET', url: 'http://localhost/r1' } },
      ],
    },
    allCollectionItems: fullTree,
  });

  const prepared = prepareCollectionRun(payload);

  assert.deepEqual(prepared.requests.map(r => r.id), ['r3', 'r1']);
  assert.ok(!prepared.requests.some(r => r.id === 'r2'), 'deselected request r2 must not appear');
});

test('prepareCollectionRun - preserves ID-less requests from allCollectionItems after ordered set', () => {
  const noIdRequest = { name: 'No ID', request: { method: 'GET', url: 'http://localhost/noid' } };
  const fullTree = [
    { id: 'r1', name: 'Has ID', request: { method: 'GET', url: 'http://localhost/r1' } },
    noIdRequest,
  ];

  const payload = makePayload({
    collection: {
      info: { name: 'Mixed' },
      item: [{ id: 'r1', name: 'Has ID', request: { method: 'GET', url: 'http://localhost/r1' } }],
    },
    allCollectionItems: fullTree,
  });

  const prepared = prepareCollectionRun(payload);

  assert.equal(prepared.requests.length, 2);
  assert.equal(prepared.requests[0].id, 'r1');
  assert.equal(prepared.requests[1].name, 'No ID');
  assert.ok(!prepared.requests[1].id, 'ID-less request should have no id');
});

// ─── parseRunDataRows via prepareCollectionRun ────────────────────────────────

test('parseRunDataRows - default is a single empty-object row', () => {
  const result = prepareCollectionRun(makePayload());
  assert.deepEqual(result.dataRows, [{}]);
});

test('parseRunDataRows - iteration count from payload (capped at 100)', () => {
  const result = prepareCollectionRun(makePayload({ iterations: 5 }), { csvText: null });
  assert.equal(result.dataRows.length, 5);
});

test('parseRunDataRows - iteration count clamped to max 100', () => {
  const result = prepareCollectionRun(makePayload({ iterations: 9999 }), { csvText: null });
  assert.equal(result.dataRows.length, 100);
});

test('parseRunDataRows - iteration count clamped to min 1', () => {
  const result = prepareCollectionRun(makePayload({ iterations: 0 }), { csvText: null });
  assert.equal(result.dataRows.length, 1);
});

test('parseRunDataRows - parses CSV rows with correct column mapping', () => {
  const csv = 'city,country\nParis,France\nBerlin,Germany\n';
  const result = prepareCollectionRun(makePayload(), { csvText: csv });
  assert.equal(result.dataRows.length, 2);
  assert.equal(result.dataRows[0].city, 'Paris');
  assert.equal(result.dataRows[0].country, 'France');
  assert.equal(result.dataRows[1].city, 'Berlin');
});

test('parseRunDataRows - throws InputError for malformed CSV', () => {
  const badCsv = 'col\n"unclosed';
  assert.throws(
    () => prepareCollectionRun(makePayload(), { csvText: badCsv }),
    (e) => e instanceof InputError && /invalid csv/i.test(e.message),
  );
});

test('parseRunDataRows - jsonRows overrides csvText', () => {
  const csv = 'name\nAlice\n';
  const result = prepareCollectionRun(makePayload(), {
    jsonRows: [{ name: 'Bob' }],
    csvText: csv,
  });
  assert.equal(result.dataRows.length, 1);
  assert.equal(result.dataRows[0].name, 'Bob');
});

test('parseRunDataRows - throws InputError for empty jsonRows array', () => {
  assert.throws(
    () => prepareCollectionRun(makePayload(), { jsonRows: [] }),
    (e) => e instanceof InputError && /non-empty/i.test(e.message),
  );
});

test('parseRunDataRows - throws InputError when jsonRows is not an array', () => {
  assert.throws(
    () => prepareCollectionRun(makePayload(), { jsonRows: { name: 'x' } }),
    (e) => e instanceof InputError,
  );
});

// ─── executePreparedCollectionRun — basic execution ──────────────────────────

test('executePreparedCollectionRun - executes a single GET request and records result', async (t) => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'Exec Test' },
        item: [{ id: 'r1', name: 'Get', request: { method: 'GET', url: `${baseUrl}/` } }],
      },
    });
    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);

    assert.equal(run.errors.length, 0);
    assert.equal(run.stopped, false);
    assert.equal(run.iterations.length, 1);
    const res = run.iterations[0].results[0];
    assert.equal(res.status, 200);
    assert.equal(res.name, 'Get');
  });
});

test('executePreparedCollectionRun - forwards dbRedisCommandFn for database requests', async () => {
  const calls = [];
  const payload = makePayload({
    collection: {
      info: { name: 'Redis Collection Run' },
      item: [{
        id: 'r1',
        name: 'Redis command',
        request: {
          requestType: 'database',
          method: 'REDIS',
          url: { raw: '' },
          database: {
            connectionId: 'redis-1',
            databaseType: 'redis',
            operation: 'command',
            command: 'GET',
            args: '["users:1"]',
            resultView: 'json',
          },
        },
      }],
    },
    dbRedisCommandFn: async (connectionId, command, args) => {
      calls.push({ connectionId, command, args });
      return { result: '{"id":1}' };
    },
  });

  const prepared = prepareCollectionRun(payload);
  const run = await executePreparedCollectionRun(prepared);

  assert.equal(run.errors.length, 0);
  assert.deepEqual(calls, [{ connectionId: 'redis-1', command: 'GET', args: ['users:1'] }]);
  assert.equal(run.iterations[0].results[0].statusText, 'REDIS_SUCCESS');
});

test('executePreparedCollectionRun - forwards dbDynamoOperationFn for database requests', async () => {
  const calls = [];
  const payload = makePayload({
    collection: {
      info: { name: 'Dynamo Collection Run' },
      item: [{
        id: 'r1',
        name: 'Dynamo query',
        request: {
          requestType: 'database',
          method: 'DYNAMODB',
          url: { raw: '' },
          database: {
            connectionId: 'ddb-1',
            databaseType: 'dynamodb',
            operation: 'Scan',
            input: '{"TableName":"Users"}',
            resultView: 'json',
          },
        },
      }],
    },
    dbDynamoOperationFn: async (connectionId, operation, input) => {
      calls.push({ connectionId, operation, input });
      return { result: { Count: 2 } };
    },
  });

  const prepared = prepareCollectionRun(payload);
  const run = await executePreparedCollectionRun(prepared);

  assert.equal(run.errors.length, 0);
  assert.deepEqual(calls, [{ connectionId: 'ddb-1', operation: 'Scan', input: { TableName: 'Users' } }]);
  assert.equal(run.iterations[0].results[0].statusText, 'DYNAMODB_SUCCESS');
});

test('executePreparedCollectionRun - forwards databases for named mongodb connections', async () => {
  const payload = makePayload({
    collection: {
      info: { name: 'Mongo Named Connection Collection Run' },
      item: [{
        id: 'r1',
        name: 'Mongo count',
        request: {
          requestType: 'mongodb',
          method: 'MONGO',
          url: { raw: '' },
          mongodb: {
            connection: { mode: 'named', connectionId: 'mongo-1' },
            database: 'sample',
            collection: 'users',
            operation: 'count',
            filter: '{}',
            maxTimeMS: 1,
          },
        },
      }],
    },
    databases: [{
      _id: 'mongo-1',
      type: 'mongodb',
      connectionUri: 'mongodb://127.0.0.1:1',
      database: 'sample',
    }],
  });

  const prepared = prepareCollectionRun(payload);
  const run = await executePreparedCollectionRun(prepared);
  const result = run.iterations[0].results[0];

  assert.equal(result.protocol, 'mongodb');
  assert.equal(result.mongoStatus, 'error');
  assert.doesNotMatch(result.error || '', /named connection .* not found/i);
});

test('executePreparedCollectionRun - resolves :path params from request.url.variable entries', async () => {
  let seenPath = '';
  await withServer((req, res) => {
    seenPath = req.url || '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'Path Params Test' },
        item: [{
          id: 'r1',
          name: 'Get User',
          request: {
            method: 'GET',
            url: {
              raw: `${baseUrl}/users/:id`,
              variable: [{ key: 'id', value: '{{userId}}' }],
            },
          },
        }],
      },
      environment: { userId: '123' },
    });

    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);

    assert.equal(run.errors.length, 0);
    assert.equal(run.iterations[0].results[0].status, 200);
    assert.equal(seenPath, '/users/123');
    assert.equal(run.iterations[0].results[0].resolvedUrl, `${baseUrl}/users/123`);
  });
});

test('executePreparedCollectionRun - resolves :path params for URL objects without raw', async () => {
  let seenPath = '';
  await withServer((req, res) => {
    seenPath = req.url || '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'Path Params Non-Raw Test' },
        item: [{
          id: 'r1',
          name: 'Get User',
          request: {
            method: 'GET',
            url: {
              protocol: 'https',
              host: ['api', 'example', 'com'],
              path: ['users', ':id'],
              variable: [{ key: 'id', value: '{{userId}}' }],
            },
          },
        }],
      },
      environment: { userId: '123' },
      mockBase: baseUrl,
    });

    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);

    assert.equal(run.errors.length, 0);
    assert.equal(run.iterations[0].results[0].status, 200);
    assert.equal(seenPath, '/users/123');
    assert.equal(run.iterations[0].results[0].resolvedUrl, `${baseUrl}/users/123`);
  });
});

test('executePreparedCollectionRun - leaves :path param untouched when URL variable is disabled', async () => {
  let seenPath = '';
  await withServer((req, res) => {
    seenPath = req.url || '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'Path Params Disabled Test' },
        item: [{
          id: 'r1',
          name: 'Get User',
          request: {
            method: 'GET',
            url: {
              raw: `${baseUrl}/users/:id`,
              variable: [{ key: 'id', value: '123', disabled: true }],
            },
          },
        }],
      },
    });

    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);

    assert.equal(run.errors.length, 0);
    assert.equal(run.iterations[0].results[0].status, 200);
    assert.equal(seenPath, '/users/:id');
    assert.equal(run.iterations[0].results[0].resolvedUrl, `${baseUrl}/users/:id`);
  });
});

test('executePreparedCollectionRun - emits run-id event with correct runId', async () => {
  await withServer((req, res) => {
    res.writeHead(200); res.end();
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'Events Test' },
        item: [{ id: 'r1', name: 'Get', request: { method: 'GET', url: `${baseUrl}/` } }],
      },
    });
    const prepared = prepareCollectionRun(payload, { runId: 'evt-run-1' });
    const events = [];
    await executePreparedCollectionRun(prepared, {
      onEvent(event, data) { events.push({ event, data }); },
    });

    const runIdEvent = events.find(e => e.event === 'run-id');
    assert.ok(runIdEvent, 'should emit run-id event');
    assert.equal(runIdEvent.data.runId, 'evt-run-1');
  });
});

test('executePreparedCollectionRun - emits done event on success', async () => {
  await withServer((req, res) => {
    res.writeHead(200); res.end();
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'Done Test' },
        item: [{ id: 'r1', name: 'Get', request: { method: 'GET', url: `${baseUrl}/` } }],
      },
    });
    const prepared = prepareCollectionRun(payload);
    const events = [];
    await executePreparedCollectionRun(prepared, {
      onEvent(event, data) { events.push({ event, data }); },
    });
    assert.ok(events.some(e => e.event === 'done'), 'should emit done event');
  });
});

test('executePreparedCollectionRun - runs multiple iterations with CSV data', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  }, async (baseUrl) => {
    const csv = 'label\nFirst\nSecond\nThird\n';
    const payload = makePayload({
      collection: {
        info: { name: 'CSV Iter' },
        item: [{ id: 'r1', name: 'Get', request: { method: 'GET', url: `${baseUrl}/` } }],
      },
    });
    const prepared = prepareCollectionRun(payload, { csvText: csv });
    const run = await executePreparedCollectionRun(prepared);
    assert.equal(run.iterations.length, 3);
    assert.equal(run.iterations[0].dataRow.label, 'First');
    assert.equal(run.iterations[1].dataRow.label, 'Second');
    assert.equal(run.iterations[2].dataRow.label, 'Third');
  });
});

// ─── environment mutation propagation ─────────────────────────────────────────

test('executePreparedCollectionRun - env mutation from test script propagates to next request', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ token: 'abc123' }));
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'Env Propagation' },
        item: [
          {
            id: 'r1',
            name: 'Set Token',
            request: { method: 'GET', url: `${baseUrl}/` },
            event: [{
              listen: 'test',
              script: { exec: [
                "const body = JSON.parse(apx.response.text());",
                "apx.environment.set('token', body.token);",
              ] },
            }],
          },
          {
            id: 'r2',
            name: 'Use Token',
            request: {
              method: 'GET',
              url: `${baseUrl}/`,
              header: [{ key: 'Authorization', value: 'Bearer {{token}}' }],
            },
            event: [{
              listen: 'test',
              script: { exec: [
                "apx.test('token is set', () => {",
                "  apx.expect(apx.environment.get('token')).to.equal('abc123');",
                "});",
              ] },
            }],
          },
        ],
      },
    });
    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);
    assert.equal(run.iterations[0].results[1].testResults[0].passed, true);
  });
});

// ─── bail option ──────────────────────────────────────────────────────────────

test('executePreparedCollectionRun - bail stops run when first test fails', async () => {
  let callCount = 0;
  await withServer((req, res) => {
    callCount++;
    res.writeHead(200); res.end('{}');
  }, async (baseUrl) => {
    const payload = makePayload({
      bail: true,
      collection: {
        info: { name: 'Bail Test' },
        item: [
          {
            id: 'r1',
            name: 'Fail',
            request: { method: 'GET', url: `${baseUrl}/` },
            event: [{ listen: 'test', script: { exec: [
              "apx.test('fail', () => { apx.expect(1).to.equal(2); });",
            ] } }],
          },
          { id: 'r2', name: 'Skip', request: { method: 'GET', url: `${baseUrl}/skip` } },
        ],
      },
    });
    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);
    assert.equal(callCount, 1, 'should stop after first request');
    assert.equal(run.stopped, true);
  });
});

// ─── collectResults / collectIterations options ───────────────────────────────

test('executePreparedCollectionRun - collectResults=false does not retain results', async () => {
  await withServer((req, res) => {
    res.writeHead(200); res.end('{}');
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'No Results' },
        item: [{ id: 'r1', name: 'R', request: { method: 'GET', url: `${baseUrl}/` } }],
      },
    });
    const prepared = prepareCollectionRun(payload);
    const events = [];
    const run = await executePreparedCollectionRun(prepared, {
      collectResults: false,
      onEvent(event, data) { events.push({ event, data }); },
    });
    assert.equal(run.iterations[0].results.length, 0);
    assert.ok(events.some(e => e.event === 'result'), 'result events still fire');
  });
});

test('executePreparedCollectionRun - collectIterations=false does not store iteration records', async () => {
  await withServer((req, res) => {
    res.writeHead(200); res.end('{}');
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'No Iters' },
        item: [{ id: 'r1', name: 'R', request: { method: 'GET', url: `${baseUrl}/` } }],
      },
    });
    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared, { collectIterations: false });
    assert.equal(run.iterations.length, 0);
  });
});

// ─── setNextRequest (name-based conditional flow) ────────────────────────────

test('executePreparedCollectionRun - setNextRequest jumps to named request', async () => {
  const visited = [];
  await withServer((req, res) => {
    visited.push(req.url);
    res.writeHead(200); res.end('{}');
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'Jump Test' },
        item: [
          {
            id: 'r1', name: 'First',
            request: { method: 'GET', url: `${baseUrl}/first` },
            event: [{ listen: 'test', script: { exec: ["apx.execution.setNextRequest('Third');"] } }],
          },
          { id: 'r2', name: 'Second', request: { method: 'GET', url: `${baseUrl}/second` } },
          { id: 'r3', name: 'Third', request: { method: 'GET', url: `${baseUrl}/third` } },
        ],
      },
    });
    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);
    // First jumps over Second directly to Third
    assert.ok(visited.includes('/first'));
    assert.ok(!visited.includes('/second'), 'second should be skipped');
    assert.ok(visited.includes('/third'));
  });
});

test('executePreparedCollectionRun - setNextRequest(null) stops iteration', async () => {
  const visited = [];
  await withServer((req, res) => {
    visited.push(req.url);
    res.writeHead(200); res.end('{}');
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'Stop Test' },
        item: [
          {
            id: 'r1', name: 'First',
            request: { method: 'GET', url: `${baseUrl}/first` },
            event: [{ listen: 'test', script: { exec: ['apx.execution.setNextRequest(null);'] } }],
          },
          { id: 'r2', name: 'Second', request: { method: 'GET', url: `${baseUrl}/second` } },
        ],
      },
    });
    const prepared = prepareCollectionRun(payload);
    await executePreparedCollectionRun(prepared);
    assert.ok(visited.includes('/first'));
    assert.ok(!visited.includes('/second'), 'second should be skipped after null');
  });
});

// ─── setNextRequestById ───────────────────────────────────────────────────────

test('executePreparedCollectionRun - setNextRequestById jumps to target by id', async () => {
  const visited = [];
  await withServer((req, res) => {
    visited.push(req.url);
    res.writeHead(200); res.end('{}');
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'ById Test' },
        item: [
          {
            id: 'r1', name: 'First',
            request: { method: 'GET', url: `${baseUrl}/first` },
            event: [{ listen: 'test', script: { exec: ["apx.execution.setNextRequestById('r3');"] } }],
          },
          { id: 'r2', name: 'Second', request: { method: 'GET', url: `${baseUrl}/second` } },
          { id: 'r3', name: 'Third', request: { method: 'GET', url: `${baseUrl}/third` } },
        ],
      },
    });
    const prepared = prepareCollectionRun(payload);
    await executePreparedCollectionRun(prepared);
    assert.ok(visited.includes('/first'));
    assert.ok(!visited.includes('/second'));
    assert.ok(visited.includes('/third'));
  });
});

// ─── retry logic ─────────────────────────────────────────────────────────────

test('executePreparedCollectionRun - retryAttempts is 0 when maxRetries not set', async () => {
  await withServer((req, res) => {
    res.writeHead(200); res.end('{}');
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'No Retry' },
        item: [{ id: 'r1', name: 'Get', request: { method: 'GET', url: `${baseUrl}/` } }],
      },
    });
    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);
    assert.equal(run.iterations[0].results[0].retryAttempts, 0);
  });
});

test('executePreparedCollectionRun - retries up to maxRetries times on test failure', async () => {
  let callCount = 0;
  await withServer((req, res) => {
    callCount++;
    res.writeHead(200); res.end('{}');
  }, async (baseUrl) => {
    const payload = makePayload({
      maxRetries: 3,
      retryOn: 'failures',
      retryDelay: 0,
      collection: {
        info: { name: 'Retry Test' },
        item: [{
          id: 'r1', name: 'AlwaysFail',
          request: { method: 'GET', url: `${baseUrl}/` },
          event: [{ listen: 'test', script: { exec: [
            "apx.test('fails', () => { apx.expect(1).to.equal(999); });",
          ] } }],
        }],
      },
    });
    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);
    assert.equal(callCount, 4); // 1 original + 3 retries
    assert.equal(run.iterations[0].results[0].retryAttempts, 3);
  });
});

test('executePreparedCollectionRun - exponential backoff multiplies delay', async () => {
  // We just verify the config parsing doesn't crash; actual timing not asserted
  let callCount = 0;
  await withServer((req, res) => {
    callCount++;
    res.writeHead(200); res.end('{}');
  }, async (baseUrl) => {
    const payload = makePayload({
      maxRetries: 1,
      retryOn: 'failures',
      retryDelay: 0,
      retryBackoff: 'exponential',
      collection: {
        info: { name: 'Exponential' },
        item: [{
          id: 'r1', name: 'Fail',
          request: { method: 'GET', url: `${baseUrl}/` },
          event: [{ listen: 'test', script: { exec: [
            "apx.test('fail', () => { apx.expect(1).to.equal(2); });",
          ] } }],
        }],
      },
    });
    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);
    assert.equal(callCount, 2);
    assert.equal(run.iterations[0].results[0].retryAttempts, 1);
  });
});

// ─── loop detection ───────────────────────────────────────────────────────────

test('executePreparedCollectionRun - circular setNextRequest detected and aborts', async () => {
  await withServer((req, res) => {
    res.writeHead(200); res.end('{}');
  }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'Loop Test' },
        item: [
          {
            id: 'r1', name: 'Loop',
            request: { method: 'GET', url: `${baseUrl}/` },
            event: [{ listen: 'test', script: { exec: ["apx.execution.setNextRequest('Loop');"] } }],
          },
        ],
      },
    });
    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);
    assert.ok(run.errors.length > 0, 'should record a loop error');
    assert.ok(/circular/i.test(run.errors[0]));
  });
});

// ─── ancestor script execution (folder + collection scripts) ──────────────────

test('executePreparedCollectionRun - folder pre-request script runs before request', async () => {
  // The folder pre-request script sets an env variable.
  // The request test script asserts the variable was set.
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  }, async (baseUrl) => {
    const fullTree = [
      {
        id: 'folder-1',
        name: 'Folder',
        event: [
          {
            listen: 'prerequest',
            script: { type: 'text/javascript', exec: ["apx.environment.set('fromFolder', 'yes');"] },
          },
        ],
        item: [
          {
            id: 'r1',
            name: 'Request',
            request: { method: 'GET', url: `${baseUrl}/` },
            event: [
              {
                listen: 'test',
                script: { type: 'text/javascript', exec: [
                  "apx.test('folder prerequest ran', () => {",
                  "  apx.expect(apx.environment.get('fromFolder')).to.equal('yes');",
                  "});",
                ] },
              },
            ],
          },
        ],
      },
    ];

    const payload = makePayload({
      collection: {
        info: { name: 'Folder Script Test' },
        // flat selected items (simulating RunnerPanel behaviour)
        item: [{ id: 'r1', name: 'Request', request: { method: 'GET', url: `${baseUrl}/` } }],
      },
      allCollectionItems: fullTree,
      environment: {},
    });

    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);

    assert.equal(run.iterations[0].results[0].testResults[0].passed, true,
      'folder pre-request script must have run and set the env variable');
  });
});

test('executePreparedCollectionRun - collection-level test script runs after request', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  }, async (baseUrl) => {
    const fullTree = [
      {
        id: 'r1',
        name: 'Request',
        request: { method: 'GET', url: `${baseUrl}/` },
      },
    ];

    const payload = makePayload({
      collection: {
        info: { name: 'Collection Script Test' },
        event: [
          {
            listen: 'test',
            script: { type: 'text/javascript', exec: [
              "apx.test('collection test ran', () => {",
              "  apx.expect(apx.response.code).to.equal(200);",
              "});",
            ] },
          },
        ],
        item: [{ id: 'r1', name: 'Request', request: { method: 'GET', url: `${baseUrl}/` } }],
      },
      allCollectionItems: fullTree,
    });

    const prepared = prepareCollectionRun(payload);
    const run = await executePreparedCollectionRun(prepared);

    assert.equal(run.iterations[0].results[0].testResults[0].passed, true,
      'collection-level test script must have run');
  });
});

test('executePreparedCollectionRun - results carry the requestId, so duplicate names can be told apart', async () => {
  await withServer((req, res) => { res.writeHead(200); res.end('ok'); }, async (baseUrl) => {
    const payload = makePayload({
      collection: {
        info: { name: 'Ids' },
        item: [
          { id: 'a1', name: 'Same name', request: { method: 'GET', url: `${baseUrl}/one` } },
          { id: 'b2', name: 'Same name', request: { method: 'GET', url: `${baseUrl}/two` } },
          { name: 'No id', request: { method: 'GET', url: `${baseUrl}/three` } },
        ],
      },
    });
    const run = await executePreparedCollectionRun(prepareCollectionRun(payload));
    const results = run.iterations[0].results;
    assert.deepEqual(results.map(r => r.requestId), ['a1', 'b2', undefined]);
    assert.deepEqual(results.map(r => r.name), ['Same name', 'Same name', 'No id']);
  });
});

test('requestId survives into the JSON report, so a CLI report can be matched later', async () => {
  const { buildJsonReport } = require('../src/runner-reporters');
  await withServer((req, res) => { res.writeHead(200); res.end('ok'); }, async (baseUrl) => {
    const payload = makePayload({
      collection: { info: { name: 'R' }, item: [{ id: 'r9', name: 'One', request: { method: 'GET', url: `${baseUrl}/` } }] },
    });
    const run = await executePreparedCollectionRun(prepareCollectionRun(payload));
    const report = buildJsonReport({
      version: 'x', runId: run.runId, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      collectionName: 'R', environmentName: '', summary: {}, iterations: run.iterations, errors: run.errors, stopped: run.stopped, config: {},
    });
    const roundTripped = JSON.parse(JSON.stringify(report));
    assert.equal(roundTripped.iterations[0].results[0].requestId, 'r9');
  });
});

// ─── Re-run failed ────────────────────────────────────────────────────────────

function rerunCollection(baseUrl, extraItems = []) {
  return {
    info: { name: 'Rerun' },
    item: [
      { id: 'a', name: 'A', request: { method: 'GET', url: `${baseUrl}/a` } },
      { id: 'b', name: 'B', request: { method: 'GET', url: `${baseUrl}/b` } },
      { id: 'c', name: 'C', request: { method: 'GET', url: `${baseUrl}/c` } },
      ...extraItems,
    ],
  };
}

test('re-run - runs only the listed requests, keeps the original iteration numbers and skips iterations without work', async () => {
  const hits = [];
  await withServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('ok'); }, async (baseUrl) => {
    const payload = makePayload({
      collection: rerunCollection(baseUrl),
      only: [{ iteration: 2, requestId: 'b' }, { iteration: 4, requestId: 'a' }, { iteration: 4, requestId: 'c' }],
      iterationNumbers: [2, 4],
    });
    const prepared = prepareCollectionRun(payload, { jsonRows: [{ n: 'two' }, { n: 'four' }] });
    const events = [];
    const run = await executePreparedCollectionRun(prepared, { onEvent: (e, d) => events.push([e, d.iteration]) });

    assert.deepEqual(hits, ['/b', '/a', '/c']);
    assert.deepEqual(run.iterations.map(it => it.iteration), [2, 4]);
    assert.deepEqual(run.iterations[0].dataRow, { n: 'two' });
    assert.deepEqual(run.iterations[1].results.map(r => r.requestId), ['a', 'c']);
    assert.deepEqual(events.filter(([e]) => e === 'iteration-start').map(([, n]) => n), [2, 4]);
  });
});

test('re-run - an iteration with no requested request is skipped entirely', async () => {
  const hits = [];
  await withServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('ok'); }, async (baseUrl) => {
    const payload = makePayload({
      collection: rerunCollection(baseUrl),
      only: [{ iteration: 2, requestId: 'a' }],
      iterationNumbers: [1, 2],
    });
    const run = await executePreparedCollectionRun(prepareCollectionRun(payload, { jsonRows: [{}, {}] }));
    assert.deepEqual(hits, ['/a']);
    assert.deepEqual(run.iterations.map(it => it.iteration), [2]);
  });
});

test('re-run - a setNextRequest target that was not selected behaves like a missing target', async () => {
  const hits = [];
  await withServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('ok'); }, async (baseUrl) => {
    const collection = rerunCollection(baseUrl);
    collection.item[0].event = [{ listen: 'test', script: { exec: ["apx.execution.setNextRequest('C');"] } }];
    const payload = makePayload({ collection, only: [{ iteration: 1, requestId: 'a' }, { iteration: 1, requestId: 'b' }], iterationNumbers: [1] });
    const events = [];
    await executePreparedCollectionRun(prepareCollectionRun(payload), { onEvent: (e, d) => events.push([e, d.reason]) });
    assert.deepEqual(hits, ['/a']);
    assert.ok(events.some(([e, reason]) => e === 'conditional-flow' && reason === 'target-not-found'));
  });
});

test('re-run - invalid selection is an InputError', () => {
  const base = makePayload();
  const bad = (extra) => () => prepareCollectionRun({ ...base, ...extra });
  const isInput = (e) => e instanceof InputError;
  assert.throws(bad({ only: 'x' }), isInput);
  assert.throws(bad({ only: [{ iteration: 0, requestId: 'a' }] }), isInput);
  assert.throws(bad({ only: [{ iteration: 1 }] }), isInput);
  assert.throws(bad({ iterationNumbers: [1, 2] }), isInput);
  assert.throws(bad({ iterationNumbers: [0] }), isInput);
  assert.doesNotThrow(bad({ only: [{ iteration: 1, requestId: 'r1' }], iterationNumbers: [1] }));
});

test('re-run - a run without "only" is unchanged and numbers iterations from 1', async () => {
  const hits = [];
  await withServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('ok'); }, async (baseUrl) => {
    const run = await executePreparedCollectionRun(prepareCollectionRun(makePayload({ collection: rerunCollection(baseUrl), iterations: 2 })));
    assert.equal(hits.length, 6);
    assert.deepEqual(run.iterations.map(it => it.iteration), [1, 2]);
  });
});

test('isResultFailed - error or failed test', () => {
  assert.equal(isResultFailed({ testResults: [{ passed: true }] }), false);
  assert.equal(isResultFailed({ testResults: [{ passed: true }, { passed: false }] }), true);
  assert.equal(isResultFailed({ error: 'boom', testResults: [] }), true);
  assert.equal(isResultFailed({}), false);
  assert.equal(isResultFailed(null), false);
});

test('collectFailedPairs - maps failures by requestId and returns the data rows and original numbers', () => {
  const requests = [{ id: 'a', name: 'A', request: { method: 'GET', url: 'u/a' } }, { id: 'b', name: 'B', request: { method: 'GET', url: 'u/b' } }];
  const iterations = [
    { iteration: 1, dataRow: { x: '1' }, results: [{ requestId: 'a', name: 'A', testResults: [{ passed: true }] }, { requestId: 'b', name: 'B', testResults: [] }] },
    { iteration: 2, dataRow: { x: '2' }, results: [{ requestId: 'a', name: 'A', testResults: [{ passed: false }] }, { requestId: 'b', name: 'B', error: 'timeout', testResults: [] }] },
    { iteration: 3, dataRow: { x: '3' }, results: [{ requestId: 'a', name: 'A', testResults: [] }] },
  ];
  const r = collectFailedPairs(iterations, requests);
  assert.deepEqual(r.pairs, [{ iteration: 2, requestId: 'a' }, { iteration: 2, requestId: 'b' }]);
  assert.deepEqual(r.dataRows, [{ x: '2' }]);
  assert.deepEqual(r.iterationNumbers, [2]);
  assert.deepEqual(r.unmapped, []);
  assert.equal(r.legacy, false);
});

test('collectFailedPairs - legacy results (no requestId) match by name, method, url and occurrence', () => {
  const requests = [
    { id: 'a1', name: 'Same', request: { method: 'GET', url: 'u/x' } },
    { id: 'a2', name: 'Same', request: { method: 'GET', url: 'u/x' } },
    { id: 'z', name: 'Other', request: { method: 'POST', url: { raw: 'u/z' } } },
  ];
  const iterations = [{
    iteration: 1, dataRow: {}, results: [
      { name: 'Same', method: 'GET', url: 'u/x', testResults: [{ passed: true }] },
      { name: 'Same', method: 'GET', url: 'u/x', testResults: [{ passed: false }] },
      { name: 'Other', method: 'POST', url: 'u/z', testResults: [{ passed: false }] },
    ],
  }];
  const r = collectFailedPairs(iterations, requests);
  assert.deepEqual(r.pairs, [{ iteration: 1, requestId: 'a2' }, { iteration: 1, requestId: 'z' }]);
  assert.equal(r.legacy, true);
});

test('collectFailedPairs - a failure that no longer maps to a request is reported, not guessed', () => {
  const requests = [{ id: 'a', name: 'A', request: { method: 'GET', url: 'u/a' } }];
  const iterations = [{
    iteration: 1, dataRow: {}, results: [
      { requestId: 'gone', name: 'Deleted', testResults: [{ passed: false }] },
      { name: 'Renamed', method: 'GET', url: 'u/a', testResults: [{ passed: false }] },
    ],
  }];
  const r = collectFailedPairs(iterations, requests);
  assert.deepEqual(r.pairs, []);
  assert.deepEqual(r.unmapped, [{ iteration: 1, name: 'Deleted' }, { iteration: 1, name: 'Renamed' }]);
  assert.deepEqual(r.dataRows, []);
});

test('collectFailedPairs - empty input', () => {
  assert.deepEqual(collectFailedPairs([], []), { pairs: [], dataRows: [], iterationNumbers: [], unmapped: [], legacy: false });
  assert.deepEqual(collectFailedPairs(undefined, undefined).pairs, []);
});
