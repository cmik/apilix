'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildAgentExtra } = require('../src/request-engine');

const cfg = {
  clientCertificates: [{ host: 'api.example.com', cert: 'C', key: 'K', passphrase: '{{certPass}}' }],
};

test('buildAgentExtra resolves {{variables}} in the client certificate passphrase', () => {
  const extra = buildAgentExtra('https://api.example.com/x', cfg, { certPass: 's3cret' });
  assert.strictEqual(extra.passphrase, 's3cret');
});

test('buildAgentExtra keeps a literal passphrase when no variables are given', () => {
  const extra = buildAgentExtra('https://api.example.com/x', { clientCertificates: [{ host: 'api.example.com', cert: 'C', key: 'K', passphrase: 'plain' }] });
  assert.strictEqual(extra.passphrase, 'plain');
});
