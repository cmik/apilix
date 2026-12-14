'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDocModel } = require('../src/docs/doc-model');

test('API documentation skips gRPC requests and says so', () => {
  const model = buildDocModel({
    info: { name: 'C' },
    item: [
      { id: 'h', name: 'Http', request: { method: 'GET', url: { raw: 'http://api.test/x' } } },
      { id: 'g', name: 'Hello', request: { method: 'GRPC', requestType: 'grpc', grpc: { target: 'h:1', proto: { source: 'x' }, service: 'S', method: 'M', message: '{}' } } },
    ],
  });
  assert.deepEqual(model.requests.map(r => r.name), ['Http']);
  assert.match(model.warnings.join('\n'), /Skipped non-HTTP request "Hello" \(grpc\)/);
});
