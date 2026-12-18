'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { dbTlsOptions, setAppCAs, getSystemCAs } = require('../src/tls-utils');

const PEM = (name) => `-----BEGIN CERTIFICATE-----\n${name}\n-----END CERTIFICATE-----`;

test('dbTlsOptions is undefined while TLS is off, unless forced', () => {
  assert.equal(dbTlsOptions({ ssl: false }), undefined);
  assert.equal(dbTlsOptions({}), undefined);
  assert.deepEqual(dbTlsOptions({}, true), process.platform === 'win32' ? { rejectUnauthorized: true, ca: getSystemCAs() } : { rejectUnauthorized: true });
});

test('verification stays on by default and "accept invalid" turns it off without a trust list', () => {
  assert.equal(dbTlsOptions({ ssl: true }).rejectUnauthorized, true);
  assert.deepEqual(dbTlsOptions({ ssl: true, sslRejectUnauthorized: false }), { rejectUnauthorized: false });
});

test('the CA file, the PEM of the connection and the app CAs complete the system trust', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbtls-'));
  const file = path.join(dir, 'ca.pem');
  fs.writeFileSync(file, PEM('FILE'));
  try {
    setAppCAs(PEM('APP'));
    const { ca, rejectUnauthorized } = dbTlsOptions({ ssl: true, sslCAPath: file, sslCert: PEM('INLINE') });
    assert.equal(rejectUnauthorized, true);
    for (const p of [PEM('FILE'), PEM('INLINE'), PEM('APP')]) assert.ok(ca.includes(p));
    assert.ok(ca.length > 3, 'Node roots are kept');
  } finally {
    setAppCAs('');
  }
});

test('an unreadable CA file gives a clear error', () => {
  assert.throws(() => dbTlsOptions({ ssl: true, sslCAPath: '/nonexistent/ca.pem' }), (e) => e.message === 'Cannot read the CA file "/nonexistent/ca.pem"');
});

test('the app CAs are shared with the Mongo engine setting', () => {
  const engine = require('../src/mongo-engine');
  try {
    engine.setCustomCAs(PEM('SHARED'));
    assert.ok(dbTlsOptions({ ssl: true }).ca.includes(PEM('SHARED')));
  } finally {
    engine.setCustomCAs('');
  }
});
