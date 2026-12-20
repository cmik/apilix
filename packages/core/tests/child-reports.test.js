'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeRun, descendantsOf, buildJUnitReport } = require('../src/runner-reporters');

const kid = (name, result = {}) => ({ name, method: 'GET', result: { status: 200, responseTime: 1, testResults: [], ...result } });
// Loop launched itself twice: Loop -> Loop -> Loop, the last one failing a test
const chain = kid('Loop', { testChildRequests: [kid('Loop', { testChildRequests: [kid('Loop', { testResults: [{ name: 'depth', passed: false, error: 'stop' }] })] })] });
const iterations = [{ iteration: 1, dataRow: {}, results: [{ name: 'Loop', method: 'GET', status: 200, responseTime: 1, testResults: [], testChildRequests: [chain] }] }];

test('every request launched under a result is listed, at any depth', () => {
  assert.equal(descendantsOf(iterations[0].results[0]).length, 3);
  assert.deepEqual(descendantsOf({}), []);
});

test('the summary counts the nested requests and their tests', () => {
  const s = summarizeRun(iterations);
  assert.equal(s.requests, 4);
  assert.equal(s.failed, 1);
});

test('the JUnit report has a case for each nested request', () => {
  const xml = buildJUnitReport({ collectionName: 'C', iterations, errors: [] });
  assert.equal((xml.match(/\[child-request\]/g) || []).length, 3);
  assert.match(xml, /\[child-test\] Loop :: depth/);
});

test('a result that contains itself does not loop forever', () => {
  const loop = kid('x');
  loop.result.testChildRequests = [loop];
  assert.ok(descendantsOf({ testChildRequests: [loop] }).length < 500);
});
