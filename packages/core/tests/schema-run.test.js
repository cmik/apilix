'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { prepareCollectionRun, executePreparedCollectionRun, resolveSchemaLink, buildSchemaTest } = require('../src/collection-runner');
const { runScript } = require('../src/script-runtime');
const { summarizeRun, buildJUnitReport, buildJsonReport } = require('../src/runner-reporters');

const PET = { id: 's1', name: 'Pet', schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } };

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((res, rej) => server.listen(0, '127.0.0.1', err => err ? rej(err) : res()));
  try { await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(res => server.close(res)); }
}

function payload(base, extra = {}, links = [{ schemaId: 's1', match: '2xx' }]) {
  return {
    collection: {
      info: { name: 'S' },
      item: [{ id: 'r1', name: 'Get pet', request: { method: 'GET', url: `${base}/pet`, apilix: { schemaLinks: links } } }],
      apilix: { schemas: [PET] },
    },
    environment: {}, collectionVariables: {}, globals: {}, cookies: {}, delay: 0, iterations: 1,
    ...extra,
  };
}

async function run(p) {
  const prepared = prepareCollectionRun(p);
  return executePreparedCollectionRun(prepared, {});
}

const respond = (status, body) => (_req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body); };

test('resolveSchemaLink: exact, then Nxx, then default', () => {
  const links = [{ schemaId: 'd', match: 'default' }, { schemaId: 'c', match: '2xx' }, { schemaId: 'e', match: '201' }];
  assert.equal(resolveSchemaLink(links, 201).schemaId, 'e');
  assert.equal(resolveSchemaLink(links, 200).schemaId, 'c');
  assert.equal(resolveSchemaLink(links, 500).schemaId, 'd');
  assert.equal(resolveSchemaLink([{ schemaId: 'c', match: '2xx' }], 404), null);
  assert.equal(resolveSchemaLink(undefined, 200), null);
});

test('default mode (warn): valid body gives a passing synthetic test', async () => {
  await withServer(respond(200, '{"name":"rex"}'), async base => {
    const out = await run(payload(base));
    const tr = out.iterations[0].results[0].testResults;
    assert.deepEqual(tr, [{ name: 'Schema: 200', passed: true, error: null, synthetic: true }]);
  });
});

test('warn: violation is visible, not failing, counted in schemaWarnings', async () => {
  await withServer(respond(200, '{"name":42}'), async base => {
    const out = await run(payload(base));
    const t = out.iterations[0].results[0].testResults[0];
    assert.equal(t.passed, true);
    assert.equal(t.schemaSeverity, 'warn');
    assert.match(t.error, /does not match schema "Pet"/i);
    assert.ok(!t.error.includes('42'));
    const summary = summarizeRun(out.iterations);
    assert.equal(summary.failed, 0);
    assert.equal(summary.schemaWarnings, 1);
  });
});

test('strict: violation fails the test', async () => {
  await withServer(respond(200, '{"name":42}'), async base => {
    const out = await run(payload(base, { schemaMode: 'strict' }));
    const t = out.iterations[0].results[0].testResults[0];
    assert.equal(t.passed, false);
    assert.equal(t.schemaSeverity, 'fail');
    assert.equal(summarizeRun(out.iterations).failed, 1);
  });
});

test('off: no synthetic test', async () => {
  await withServer(respond(200, '{"name":42}'), async base => {
    const out = await run(payload(base, { schemaMode: 'off' }));
    assert.deepEqual(out.iterations[0].results[0].testResults, []);
  });
});

test('no matching link or non-JSON body', async () => {
  await withServer(respond(404, '{}'), async base => {
    const out = await run(payload(base, { schemaMode: 'strict' }));
    assert.deepEqual(out.iterations[0].results[0].testResults, []);
  });
  await withServer(respond(200, 'not json'), async base => {
    const out = await run(payload(base, { schemaMode: 'strict' }));
    const t = out.iterations[0].results[0].testResults[0];
    assert.equal(t.passed, false);
    assert.match(t.error, /not valid JSON/);
  });
});

test('run mode is a ceiling: warn downgrades strict links, strict applies link modes, off disables all', async () => {
  await withServer(respond(200, '{"name":42}'), async base => {
    const link = mode => [{ schemaId: 's1', match: '200', ...(mode ? { mode } : {}) }];
    const first = async (schemaMode, mode) => (await run(payload(base, { schemaMode }, link(mode)))).iterations[0].results[0].testResults[0];
    // warn ceiling: a strict link is downgraded
    let t = await first('warn', 'strict');
    assert.equal(t.passed, true); assert.equal(t.schemaSeverity, 'warn');
    // strict ceiling: link mode applies; no link mode inherits strict
    t = await first('strict', 'warn');
    assert.equal(t.passed, true); assert.equal(t.schemaSeverity, 'warn');
    t = await first('strict', 'strict');
    assert.equal(t.passed, false);
    t = await first('strict', undefined);
    assert.equal(t.passed, false);
    // a link set to off disables that link whatever the run mode
    assert.deepEqual((await run(payload(base, { schemaMode: 'strict' }, link('off')))).iterations[0].results[0].testResults, []);
    // run off disables a strict link
    assert.deepEqual((await run(payload(base, { schemaMode: 'off' }, link('strict')))).iterations[0].results[0].testResults, []);
  });
});

test('effectiveSchemaMode truth table', () => {
  const { effectiveSchemaMode } = require('../src/collection-runner');
  const exp = { 'off/off': 'off', 'off/strict': 'off', 'warn/strict': 'warn', 'warn/warn': 'warn', 'warn/-': 'warn', 'warn/off': 'off', 'strict/strict': 'strict', 'strict/warn': 'warn', 'strict/-': 'strict', 'strict/off': 'off' };
  for (const [k, v] of Object.entries(exp)) {
    const [run, link] = k.split('/');
    assert.equal(effectiveSchemaMode(run, link === '-' ? undefined : link), v, k);
  }
});

test('empty body under a link is a skipped synthetic test, not a violation; non-JSON text stays a violation', async () => {
  await withServer((_q, res) => { res.writeHead(204); res.end(); }, async base => {
    const out = await run(payload(base, { schemaMode: 'strict' }, [{ schemaId: 's1', match: 'default' }]));
    const t = out.iterations[0].results[0].testResults[0];
    assert.equal(t.synthetic, true);
    assert.equal(t.skipped, true);
    assert.notEqual(t.passed, false);
    assert.match(t.error, /empty body, nothing to validate/);
    const summary = summarizeRun(out.iterations);
    assert.equal(summary.failed, 0);
    assert.equal(summary.skipped, 1);
  });
  assert.equal(buildSchemaTest({ status: 200, body: '   ' }, [{ schemaId: 's1', match: '200' }], [PET], 'strict').skipped, true);
  assert.equal(buildSchemaTest({ status: 200, body: 'oops' }, [{ schemaId: 's1', match: '200' }], [PET], 'strict').passed, false);
});

test('per-link mode override (strict ceiling) and missing schema', async () => {
  await withServer(respond(200, '{"name":42}'), async base => {
    const out = await run(payload(base, { schemaMode: 'strict' }, [{ schemaId: 's1', match: '200', mode: 'strict' }]));
    assert.equal(out.iterations[0].results[0].testResults[0].passed, false);
    const out2 = await run(payload(base, { schemaMode: 'strict' }, [{ schemaId: 'gone', match: 'default' }]));
    assert.match(out2.iterations[0].results[0].testResults[0].error, /not found/);
  });
});

test('payload.links keyed by request id and payload.schemas are honoured', async () => {
  await withServer(respond(200, '{"name":42}'), async base => {
    const p = payload(base, { schemaMode: 'strict', schemas: [PET], links: { r1: [{ schemaId: 's1', match: 'default' }] } }, []);
    const out = await run(p);
    assert.equal(out.iterations[0].results[0].testResults[0].passed, false);
  });
});

test('buildSchemaTest skips errored responses', () => {
  assert.equal(buildSchemaTest({ error: 'x', status: 200 }, [{ schemaId: 's1', match: '200' }], [PET], 'strict'), null);
});

test('reporters: JSON keeps synthetic flag, JUnit has testcase with failure / system-out', async () => {
  await withServer(respond(200, '{"name":42}'), async base => {
    for (const mode of ['warn', 'strict']) {
      const out = await run(payload(base, { schemaMode: mode }));
      const json = buildJsonReport({ version: 'x', runId: 'r', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), summary: summarizeRun(out.iterations), iterations: out.iterations, errors: [] });
      const t = json.iterations[0].results[0].testResults[0];
      assert.equal(t.synthetic, true);
      const xml = buildJUnitReport({ collectionName: 'S', iterations: out.iterations, errors: [] });
      assert.match(xml, /Schema: 200/);
      if (mode === 'strict') assert.match(xml, /<failure /);
      else assert.match(xml, /<system-out>\[schema warning\]/);
    }
  });
});

test("matchSchema('name') uses the registry; unknown name has a clear error; object and not.* still work", async () => {
  const reg = [{ name: 'Pet', schema: PET.schema }];
  const resp = { code: 200, status: 'OK', responseTime: 1, headers: {}, body: '{}', jsonData: {} };
  const code = `
    apx.test('named ok', () => apx.expect({ name: 'a' }).to.matchSchema('Pet'));
    apx.test('named bad', () => apx.expect({ name: 1 }).to.matchSchema('Pet'));
    apx.test('negated', () => apx.expect({ name: 1 }).to.not.matchSchema('Pet'));
    apx.test('unknown', () => apx.expect({}).to.matchSchema('Nope'));
    apx.test('object', () => apx.expect({ name: 'a' }).to.matchSchema({ type: 'object', required: ['name'] }));
  `;
  const r = await runScript(code, resp, {}, { context: {}, schemaRegistry: reg });
  const by = Object.fromEntries(r.tests.map(t => [t.name, t]));
  assert.equal(by['named ok'].passed, true);
  assert.equal(by['named bad'].passed, false);
  assert.equal(by.negated.passed, true);
  assert.equal(by.unknown.passed, false);
  assert.match(by.unknown.error, /unknown schema "Nope".*Pet/);
  assert.equal(by.object.passed, true);
});

// ─── Requests launched by a script (apx.executeRequest) ─────────────────────────

function childPayload(base, extra = {}, mode) {
  const pre = "apx.executeRequest('Get pet', function () {});";
  return {
    collection: {
      info: { name: 'S' },
      item: [
        { id: 'child', name: 'Get pet', request: { method: 'GET', url: `${base}/pet`, apilix: { schemaLinks: [{ schemaId: 's1', match: '2xx' }] } } },
        { id: 'parent', name: 'Parent', event: [{ listen: 'test', script: { exec: [pre] } }], request: { method: 'GET', url: `${base}/other` } },
      ],
      apilix: { schemas: [PET] },
    },
    environment: {}, collectionVariables: {}, globals: {}, cookies: {}, delay: 0, iterations: 1,
    executeChildRequests: true,
    ...(mode ? { schemaMode: mode } : {}),
    ...extra,
  };
}

const petThenOther = (petBody) => (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(req.url === '/pet' ? petBody : '{}');
};

async function parentResult(p) {
  const out = await run(p);
  return out.iterations[0].results.find(r => r.name === 'Parent');
}

test('child request: a strict violation fails the calling request', async () => {
  await withServer(petThenOther('{"name":42}'), async base => {
    const r = await parentResult(childPayload(base, {}, 'strict'));
    const t = r.testResults.find(x => x.name === 'Schema: 200 (Get pet)');
    assert.ok(t, JSON.stringify(r.testResults));
    assert.equal(t.passed, false);
    assert.match(t.error, /Does not match schema "Pet"/);
  });
});

test('child request: warn mode shows the violation without failing', async () => {
  await withServer(petThenOther('{"name":42}'), async base => {
    const r = await parentResult(childPayload(base, {}, 'warn'));
    const t = r.testResults.find(x => x.name === 'Schema: 200 (Get pet)');
    assert.equal(t.passed, true);
    assert.equal(t.schemaSeverity, 'warn');
  });
});

test('child request: a valid body gives a passing test, and the message never holds the value', async () => {
  await withServer(petThenOther('{"name":"rex"}'), async base => {
    const r = await parentResult(childPayload(base, {}, 'strict'));
    assert.equal(r.testResults.find(x => x.name === 'Schema: 200 (Get pet)').passed, true);
  });
  await withServer(petThenOther('{"name":"s3cret-value-42"}'), async base => {
    const bad = { ...PET, schema: { type: 'object', properties: { name: { type: 'number' } } } };
    const p = childPayload(base, {}, 'strict');
    p.collection.apilix.schemas = [bad];
    const r = await parentResult(p);
    const t = r.testResults.find(x => x.name === 'Schema: 200 (Get pet)');
    assert.equal(t.passed, false);
    assert.ok(!JSON.stringify(t).includes('s3cret-value-42'));
  });
});

test('child request: mode off adds no schema test', async () => {
  await withServer(petThenOther('{"name":42}'), async base => {
    const r = await parentResult(childPayload(base, {}, 'off'));
    assert.deepEqual(r.testResults.filter(x => /^Schema/.test(x.name)), []);
  });
});

test('child request: the run mode is a ceiling (warn downgrades a strict link)', async () => {
  await withServer(petThenOther('{"name":42}'), async base => {
    const p = childPayload(base, {}, 'warn');
    p.collection.item[0].request.apilix.schemaLinks = [{ schemaId: 's1', match: '2xx', mode: 'strict' }];
    const r = await parentResult(p);
    assert.equal(r.testResults.find(x => x.name === 'Schema: 200 (Get pet)').passed, true);
  });
});

test('child request: a request without a link is left alone', async () => {
  await withServer(petThenOther('{"name":42}'), async base => {
    const p = childPayload(base, {}, 'strict');
    p.collection.item[0].request.apilix.schemaLinks = [];
    const r = await parentResult(p);
    assert.deepEqual(r.testResults.filter(x => /^Schema/.test(x.name)), []);
  });
});

test('child request: the checker is shared, so a schema that timed out is not retried for each child', async () => {
  const { createSchemaChecker } = require('../src/schema-link');
  const ctx = { registry: [], timedOut: new Map([['s1', 'Schema "Pet" could not be checked: too slow (skipped for the rest of this run)']]) };
  const check = createSchemaChecker({ schemas: [PET], mode: 'strict', ctx });
  const item = { id: 'c', request: { apilix: { schemaLinks: [{ schemaId: 's1', match: '2xx' }] } } };
  const t = check(item, { status: 200, body: '{"name":"rex"}' });
  assert.equal(t.passed, false);
  assert.match(t.error, /skipped for the rest of this run/);
});

test('createSchemaChecker: null when off, null without a result', () => {
  const { createSchemaChecker } = require('../src/schema-link');
  assert.equal(createSchemaChecker({ schemas: [PET], mode: 'off' }), null);
  const check = createSchemaChecker({ schemas: [PET], mode: 'strict' });
  assert.equal(check({ id: 'x' }, null), null);
});

test('child request: its own scripts can use the named schemas', async () => {
  await withServer(petThenOther('{"name":"rex"}'), async base => {
    const p = childPayload(base, {}, 'off');
    p.collection.item[0].event = [{ listen: 'test', script: { exec: ["apx.test('named', () => apx.expect({ name: 'a' }).to.matchSchema('Pet'));"] } }];
    p.collection.item[1].event = [{ listen: 'test', script: { exec: [
      "apx.executeRequest('Get pet', function (err, res) { apx.test('child tests passed', () => { if (!res.testResults.every(t => t.passed)) throw new Error(JSON.stringify(res.testResults)); }); });",
    ] } }];
    const r = await parentResult(p);
    const t = r.testResults.find(x => x.name === 'child tests passed');
    assert.ok(t, JSON.stringify(r.testResults));
    assert.equal(t.passed, true, t.error);
  });
});

test('child request called from a pre-request script: a strict violation counts on the calling request', async () => {
  await withServer(petThenOther('{"name":42}'), async base => {
    const p = childPayload(base, {}, 'strict');
    p.collection.item[1].event = [{ listen: 'prerequest', script: { exec: ["apx.executeRequest('Get pet', function () {});"] } }];
    const r = await parentResult(p);
    const t = r.testResults.find(x => x.name === 'Schema: 200 (Get pet)');
    assert.ok(t, JSON.stringify(r.testResults));
    assert.equal(t.passed, false);
  });
});

test('child request called from a pre-request script: other tests of that script are still not kept', async () => {
  await withServer(petThenOther('{"name":"rex"}'), async base => {
    const p = childPayload(base, {}, 'strict');
    p.collection.item[1].event = [{ listen: 'prerequest', script: { exec: ["apx.test('in pre', () => {});", "apx.executeRequest('Get pet', function () {});"] } }];
    const r = await parentResult(p);
    assert.deepEqual(r.testResults.map(x => x.name), ['Schema: 200 (Get pet)']);
  });
});

test('child request called from a pre-request script that then skips the request: the violation is still reported', async () => {
  await withServer(petThenOther('{"name":42}'), async base => {
    const p = childPayload(base, { conditionalExecution: true }, 'strict');
    p.collection.item[1].event = [{ listen: 'prerequest', script: { exec: ["apx.executeRequest('Get pet', function () {});", 'apx.execution.skipRequest();'] } }];
    const r = await parentResult(p);
    assert.equal(r.skipped === true || r.status === 0, true);
    const t = (r.testResults || []).find(x => x.name === 'Schema: 200 (Get pet)');
    assert.ok(t, JSON.stringify(r));
    assert.equal(t.passed, false);
  });
});

// ─── Database results and XML responses ─────────────────────────────────────────

const ROWS = { id: 's1', name: 'Rows', schema: { type: 'object', required: ['rowCount', 'rows'], properties: { rowCount: { type: 'integer' }, rows: { type: 'array', items: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } } } } } };
const dbResult = (protocol, payload, over = {}) => ({ protocol, status: 2200, statusText: 'X_SUCCESS', body: JSON.stringify(payload, null, 2), ...over });

test('database results: a success is checked as status 200, whatever the engine', () => {
  const { schemaStatus } = require('../src/schema-link');
  const links = [{ schemaId: 's1', match: '200' }];
  for (const protocol of ['sql', 'redis', 'dynamodb', 'mongodb']) {
    assert.equal(schemaStatus(dbResult(protocol, {})), 200, protocol);
  }
  const good = buildSchemaTest(dbResult('sql', { rowCount: 1, rows: [{ id: 1 }] }), links, [ROWS], 'strict');
  assert.deepEqual(good, { name: 'Schema: 200', passed: true, error: null, synthetic: true });
  const bad = buildSchemaTest(dbResult('sql', { rowCount: 1, rows: [{ id: 'x' }] }), links, [ROWS], 'strict');
  assert.equal(bad.passed, false);
  assert.match(bad.error, /Does not match schema "Rows"/);
  assert.ok(!bad.error.includes('"x"'));
});

test('database results: default and 2xx links apply; a result cut at the size limit, a failure or another protocol is not checked', () => {
  const { schemaStatus } = require('../src/schema-link');
  assert.equal(buildSchemaTest(dbResult('redis', { result: 'OK' }), [{ schemaId: 's1', match: 'default' }], [ROWS], 'strict').name, 'Schema: 200');
  assert.equal(buildSchemaTest(dbResult('mongodb', { rows: [] }), [{ schemaId: 's1', match: '2xx' }], [ROWS], 'warn').name, 'Schema: 200');
  assert.equal(schemaStatus(dbResult('mongodb', {}, { status: 2400 })), null);
  assert.equal(schemaStatus(dbResult('sql', {}, { error: 'boom' })), null);
  assert.equal(schemaStatus({ protocol: 'websocket', status: 200 }), null);
  assert.equal(schemaStatus({ status: 404 }), 404);
  assert.equal(buildSchemaTest(dbResult('sql', {}, { status: 2400 }), [{ schemaId: 's1', match: 'default' }], [ROWS], 'strict').skipped, true);
});

const ORDER = { id: 's2', name: 'Order', schema: { type: 'object', required: ['order'], properties: { order: { type: 'object', required: ['id', 'item'], properties: { id: { type: 'string', pattern: '^[0-9]+$' }, '@status': { enum: ['new', 'paid'] }, item: { type: 'array', items: { type: 'string' } } } } } } };
const xmlResult = (body) => ({ status: 200, body, headers: { 'content-type': 'application/xml' } });

test('XML responses are checked as the object they convert to', () => {
  const links = [{ schemaId: 's2', match: '2xx' }];
  const ok = buildSchemaTest(xmlResult('<?xml version="1.0"?><order status="paid"><id>42</id><item>a</item><item>b</item></order>'), links, [ORDER], 'strict');
  assert.equal(ok.passed, true, JSON.stringify(ok));
  const bad = buildSchemaTest(xmlResult('<order status="gone"><id>x</id><item>a</item></order>'), links, [ORDER], 'strict');
  assert.equal(bad.passed, false);
  assert.match(bad.error, /\/order\/@status|\/order\/id/);
});

test('XML responses: a bad document and a DOCTYPE are violations that say why; JSON and plain text keep their message', () => {
  const links = [{ schemaId: 's2', match: '2xx' }];
  const t = (body) => buildSchemaTest(xmlResult(body), links, [ORDER], 'strict');
  assert.match(t('<order><id>1</order>').error, /neither JSON nor valid XML \(.*does not match/);
  assert.match(t('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><order/>').error, /DOCTYPE or an entity declaration is not allowed/);
  assert.equal(t('not json at all').error, 'Response body is not valid JSON');
  assert.equal(t('{"order":{"id":"1","item":["a"]}}').passed, true);
});

test('XML through the Runner: a server answering XML is validated end to end', async () => {
  const handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<order><id>7</id><item>a</item><item>b</item></order>'); };
  await withServer(handler, async base => {
    const p = payload(base, {}, [{ schemaId: 's2', match: '2xx' }]);
    p.collection.apilix.schemas = [ORDER];
    const out = await run({ ...p, schemaMode: 'strict' });
    assert.deepEqual(out.iterations[0].results[0].testResults, [{ name: 'Schema: 200', passed: true, error: null, synthetic: true }]);
  });
});

test('a schema inferred from one XML element also accepts the same element repeated', () => {
  const { xmlToObject, widenInferredSchema } = require('../src/xml-object');
  const { inferFromSamples } = require('../src/schema-inference');
  const one = xmlToObject('<orders><order><id>1</id></order></orders>').data;
  const schema = widenInferredSchema(inferFromSamples([one], {}));
  const entry = { id: 's3', name: 'Orders', schema };
  const links = [{ schemaId: 's3', match: '2xx' }];
  const check = (body) => buildSchemaTest({ status: 200, body }, links, [entry], 'strict');
  assert.equal(check('<orders><order><id>1</id></order></orders>').passed, true);
  assert.equal(check('<orders><order><id>1</id></order><order><id>2</id></order></orders>').passed, true);
  assert.equal(check('<orders><order><id>1</id></order><order><name>x</name></order></orders>').passed, false);
});

test('a database result cut at the size limit is reported as skipped, not silently passed', () => {
  const t = buildSchemaTest({ protocol: 'mongodb', status: 2400, body: '[{"a":1}\n/* truncated */' }, [{ schemaId: 's1', match: '2xx' }], [ROWS], 'strict');
  assert.deepEqual(t, { name: 'Schema: 200', passed: null, error: 'result cut at the size limit, not checked', synthetic: true, skipped: true });
  assert.equal(buildSchemaTest({ protocol: 'mongodb', status: 2400, body: 'x' }, [], [ROWS], 'strict'), null);
});

test('an HTML error page under a linked schema is "not valid JSON", not a DOCTYPE complaint', () => {
  const t = buildSchemaTest({ status: 200, body: '<!DOCTYPE html><html><body>502</body></html>' }, [{ schemaId: 's1', match: '2xx' }], [ROWS], 'strict');
  assert.equal(t.error, 'Response body is not valid JSON');
});
